/**
 * Regression for audit finding 25: admin delete used to hard-delete a user or
 * partner with no referential check, orphaning orders (and a partner's menu).
 * The handlers now refuse while those references exist; the admin can block
 * the account instead.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);

let mongoServer;
let connected = false;
let unavailableReason = 'database not started';

try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_admin_delete_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[admin.delete.guard.db] skipping: ${unavailableReason}`);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    }
    await mongoServer?.stop();
});

const needsDb = connected ? {} : { skip: unavailableReason };

const adminController = (await import('../src/controllers/admin.controller.js')).default;
const userModel = (await import('../src/models/user.Model.js')).default;
const foodPartnerModel = (await import('../src/models/foodPartner.Model.js')).default;
const orderModel = (await import('../src/models/order.model.js')).default;
const foodModel = (await import('../src/models/food.model.js')).default;

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([
        userModel.deleteMany({}),
        foodPartnerModel.deleteMany({}),
        orderModel.deleteMany({}),
        foodModel.deleteMany({})
    ]);
});

const call = async (handler, params) => {
    let statusCode = 200;
    let payload;
    const res = {
        status(code) { statusCode = code; return this; },
        json(body) { payload = body; return this; }
    };
    await handler({ params }, res);
    return { statusCode, payload };
};

test('deleteUser refuses a user with order history', needsDb, async () => {
    const userId = new mongoose.Types.ObjectId();
    await userModel.collection.insertOne({ _id: userId, email: 'keep@test.dev' });
    await orderModel.collection.insertOne({ _id: new mongoose.Types.ObjectId(), user: userId });

    const { statusCode, payload } = await call(adminController.deleteUser, { userId: String(userId) });

    assert.equal(statusCode, 409);
    assert.match(payload.error, /orders/);
    assert.ok(await userModel.findById(userId), 'the user must survive');
});

test('deleteUser still removes a user with no orders', needsDb, async () => {
    const userId = new mongoose.Types.ObjectId();
    await userModel.collection.insertOne({ _id: userId, email: 'delete@test.dev' });

    const { statusCode } = await call(adminController.deleteUser, { userId: String(userId) });

    assert.equal(statusCode, 200);
    assert.equal(await userModel.countDocuments({ _id: userId }), 0);
});

test('deletePartner refuses a partner with menu items', needsDb, async () => {
    const partnerId = new mongoose.Types.ObjectId();
    await foodPartnerModel.collection.insertOne({ _id: partnerId, companyName: 'Kitchen' });
    await foodModel.collection.insertOne({ _id: new mongoose.Types.ObjectId(), foodPartner: partnerId });

    const { statusCode, payload } = await call(adminController.deletePartner, { partnerId: String(partnerId) });

    assert.equal(statusCode, 409);
    assert.match(payload.error, /menu items or orders/);
    assert.ok(await foodPartnerModel.findById(partnerId), 'the partner must survive');
});

test('deletePartner refuses a partner with order history', needsDb, async () => {
    const partnerId = new mongoose.Types.ObjectId();
    await foodPartnerModel.collection.insertOne({ _id: partnerId, companyName: 'Kitchen' });
    await orderModel.collection.insertOne({
        _id: new mongoose.Types.ObjectId(),
        items: [{ foodPartner: partnerId }]
    });

    const { statusCode } = await call(adminController.deletePartner, { partnerId: String(partnerId) });

    assert.equal(statusCode, 409);
    assert.ok(await foodPartnerModel.findById(partnerId), 'the partner must survive');
});

test('deletePartner still removes a partner with no menu and no orders', needsDb, async () => {
    const partnerId = new mongoose.Types.ObjectId();
    await foodPartnerModel.collection.insertOne({ _id: partnerId, companyName: 'Kitchen' });

    const { statusCode } = await call(adminController.deletePartner, { partnerId: String(partnerId) });

    assert.equal(statusCode, 200);
    assert.equal(await foodPartnerModel.countDocuments({ _id: partnerId }), 0);
});
