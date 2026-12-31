/**
 * Admin mutation audit guard: every admin write must carry a short note and a
 * successful write must leave an AdminAuditLog row. Failed writes stay unaudited.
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
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_audit_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[admin.audit] skipping: ${unavailableReason}`);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const needsDb = { skip: connected ? false : unavailableReason };

const AdminAuditLog = (await import('../src/models/AdminAuditLog.model.js')).default;
const { adminAction, recordAdminAudit } = await import('../src/middlewares/adminAudit.js');

beforeEach(async () => {
    if (connected) await AdminAuditLog.deleteMany({});
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null, finished: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; if (res.finished) res.finished(body); return res; };
    return res;
};

test('adminAction rejects a missing or too-short note before the handler runs', () => {
    for (const body of [{}, { note: '  ' }, { note: 'no' }]) {
        const req = { body, params: { userId: 'u1' }, admin: { _id: 'a1', email: 'a@b.c' } };
        const res = fakeRes();
        let nexted = false;
        adminAction({ action: 'user.block_toggle', targetType: 'User', targetParam: 'userId' })(
            req, res, () => { nexted = true; }
        );
        assert.equal(nexted, false);
        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /note of at least 3/i);
    }
});

test('adminAction uses the FoodFest error shape when configured', () => {
    const req = { body: {}, params: {}, admin: { _id: 'a1' } };
    const res = fakeRes();
    let nexted = false;
    adminAction({ action: 'foodfest.event.cancel', targetType: 'FoodFestEvent', style: 'foodfest' })(
        req, res, () => { nexted = true; }
    );
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /note of at least 3/i);
});

test('a successful admin write persists the note, actor and target', needsDb, async () => {
    const req = {
        method: 'PUT',
        originalUrl: '/api/admin/users/u1/block',
        params: { userId: 'u1' },
        body: { note: 'Repeated abuse reports' },
        admin: { _id: new mongoose.Types.ObjectId(), email: 'actor@b.c' }
    };
    const res = fakeRes();
    const finished = new Promise((resolve) => { res.finished = resolve; });

    adminAction({ action: 'user.block_toggle', targetType: 'User', targetParam: 'userId' })(
        req, res, () => { res.status(200).json({ message: 'done' }); }
    );
    const body = await finished;
    assert.deepEqual(body, { message: 'done' });

    const rows = await AdminAuditLog.find({}).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'user.block_toggle');
    assert.equal(rows[0].targetType, 'User');
    assert.equal(rows[0].targetId, 'u1');
    assert.equal(rows[0].note, 'Repeated abuse reports');
    assert.equal(rows[0].adminEmail, 'actor@b.c');
    assert.equal(String(rows[0].admin), String(req.admin._id));
});

test('a failed admin write is not audited', needsDb, async () => {
    const req = {
        method: 'DELETE',
        params: { userId: 'u404' },
        body: { note: 'Clean up stale account' },
        admin: { _id: new mongoose.Types.ObjectId(), email: 'actor@b.c' }
    };
    const res = fakeRes();
    adminAction({ action: 'user.delete', targetType: 'User', targetParam: 'userId' })(
        req, res, () => { res.status(404).json({ error: 'User not found' }); }
    );
    assert.equal(res.statusCode, 404);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await AdminAuditLog.countDocuments({}), 0);
});

test('existing reason/message text is reused as the note and the created id is the target', needsDb, async () => {
    const req = {
        method: 'POST',
        params: { eventId: 'evt1' },
        body: { name: 'Zone A' },
        admin: { _id: new mongoose.Types.ObjectId(), email: 'actor@b.c' }
    };
    const res = fakeRes();
    const finished = new Promise((resolve) => { res.finished = resolve; });

    adminAction({ action: 'foodfest.zone.create', targetType: 'FoodFestZone', style: 'foodfest' })(
        req, res, () => {
            // Note comes from the request body; here we exercise the message key branch.
            res.status(201).json({ success: true, zone: { _id: 'zone1' } });
        }
    );
    await finished;
    // Missing note in name-only body should have been rejected.
    assert.equal(res.statusCode, 400);

    const req2 = {
        method: 'PATCH',
        params: {},
        body: { message: 'Customer asked for a reply' },
        admin: { _id: new mongoose.Types.ObjectId(), email: 'actor@b.c' }
    };
    const res2 = fakeRes();
    const finished2 = new Promise((resolve) => { res2.finished = resolve; });
    adminAction({ action: 'foodfest.zone.create', targetType: 'FoodFestZone', style: 'foodfest' })(
        req2, res2, () => { res2.status(201).json({ success: true, zone: { _id: 'zone1' } }); }
    );
    await finished2;

    const row = await AdminAuditLog.findOne({ action: 'foodfest.zone.create' }).lean();
    assert.ok(row);
    assert.equal(row.note, 'Customer asked for a reply');
    assert.equal(row.targetId, 'zone1');
});

test('recordAdminAudit rejects when persistence fails', async () => {
    const realCreate = AdminAuditLog.create;
    AdminAuditLog.create = async () => { throw new Error('db down'); };
    try {
        await assert.rejects(
            recordAdminAudit({
                req: { method: 'PUT', params: {}, admin: { _id: 'a1' } },
                action: 'user.block_toggle',
                targetType: 'User',
                targetId: 'u1',
                note: 'Valid note'
            }),
            /db down/
        );
    } finally {
        AdminAuditLog.create = realCreate;
    }
});

test('adminAction returns 500 instead of 2xx when the audit row cannot be written', async () => {
    const realCreate = AdminAuditLog.create;
    AdminAuditLog.create = async () => { throw new Error('db down'); };
    const realError = console.error;
    console.error = () => {};
    try {
        const req = {
            method: 'POST',
            params: { userId: 'u1' },
            body: { note: 'Customer requested account removal' },
            admin: { _id: 'a1', email: 'actor@b.c' }
        };
        const res = fakeRes();
        const finished = new Promise((resolve) => { res.finished = resolve; });

        adminAction({ action: 'user.block_toggle', targetType: 'User', targetParam: 'userId' })(
            req, res, () => { res.status(200).json({ ok: true }); }
        );
        const body = await finished;

        assert.equal(res.statusCode, 500);
        assert.match(body.error, /may have been applied/i);
        assert.match(body.error, /audit log/i);
        assert.equal(body.ok, undefined);
    } finally {
        AdminAuditLog.create = realCreate;
        console.error = realError;
    }
});
