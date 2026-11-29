/**
 * Regression for audit Must-fix #5: resetPassword read the account, checked
 * tokenVersion, then wrote the new password filtered only by _id. Two requests
 * holding the same link could both pass the check and both write.
 *
 * The check now lives in the update filter, so only one write can match.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'reset-race-test-secret';
const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);

let mongoServer;
let connected = false;
let unavailableReason = 'database not started';

try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_reset_race_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[auth.reset.race] skipping: ${unavailableReason}`);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const needsDb = { skip: connected ? false : unavailableReason };

const bcrypt = (await import('bcrypt')).default;
const jwt = (await import('jsonwebtoken')).default;
const userModel = (await import('../src/models/user.Model.js')).default;
const authController = (await import('../src/controllers/auth.controller.js')).default;
const { resetPassword } = authController;

const makeUser = (over = {}) => userModel.create({
    firstName: 'Test',
    lastName: 'User',
    email: `reset-${new mongoose.Types.ObjectId()}@example.com`,
    password: 'old-password',
    ...over
});

const resetToken = (account) => jwt.sign(
    {
        id: account._id,
        kind: 'user',
        purpose: 'reset',
        tv: account.tokenVersion ?? 0
    },
    process.env.JWT_SECRET,
    { expiresIn: '10m' }
);

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};

const callReset = (token, password) => {
    const res = fakeRes();
    return resetPassword({ body: { token, password } }, res).then(() => res);
};

beforeEach(async () => {
    if (connected) await userModel.deleteMany({});
});

test('the same reset link cannot be used twice', needsDb, async () => {
    const user = await makeUser();
    const token = resetToken(user);

    const [first, second] = await Promise.all([
        callReset(token, 'new-password-a'),
        callReset(token, 'new-password-b')
    ]);

    assert.deepEqual(
        [first.statusCode, second.statusCode].sort(),
        [200, 400],
        'exactly one request may consume the link'
    );

    const stored = await userModel.findById(user._id).lean();
    assert.equal(stored.tokenVersion, 1);
    const winningPassword = first.statusCode === 200 ? 'new-password-a' : 'new-password-b';
    assert.equal(await bcrypt.compare(winningPassword, stored.password), true);
});

test('a used reset link is rejected on reuse', needsDb, async () => {
    const user = await makeUser();
    const token = resetToken(user);

    assert.equal((await callReset(token, 'new-password')).statusCode, 200);
    assert.equal((await callReset(token, 'another-password')).statusCode, 400);
});

test('an account with no tokenVersion field can still reset', needsDb, async () => {
    const user = await makeUser();
    await userModel.collection.updateOne({ _id: user._id }, { $unset: { tokenVersion: 1 } });

    const token = resetToken({ ...user.toObject(), tokenVersion: undefined });
    const res = await callReset(token, 'legacy-password');

    assert.equal(res.statusCode, 200);
    const stored = await userModel.findById(user._id).lean();
    assert.equal(stored.tokenVersion, 1);
});
