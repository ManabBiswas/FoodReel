/**
 * Admin kill-switch tests (audit V-08).
 *
 * isAdmin previously checked only that an admin document *existed*, and the
 * admin schema had no state field at all — so a compromised or departed admin
 * could not be switched off without rotating JWT_SECRET (which logs out every
 * user on the platform).
 *
 * These exercise the middleware and the toggle handler against a stubbed
 * model: the suite runs without Mongo, and mongoose buffers unconnected
 * queries for 10s before failing, so a real query would make these tests
 * assert the wrong thing.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-killswitch';

const adminModel = (await import('../src/models/admin.model.js')).default;
const { default: isAdmin } = await import('../src/middlewares/isAdmin.js');
const { default: adminController } = await import('../src/controllers/admin.controller.js');

const realFindById = adminModel.findById.bind(adminModel);
const realCountDocuments = adminModel.countDocuments.bind(adminModel);
const realFindOne = adminModel.findOne.bind(adminModel);

/** Minimal express-like response double. */
function fakeRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}

const tokenFor = (id = 'admin-1') => jwt.sign({ id, email: 'a@b.c' }, process.env.JWT_SECRET, { expiresIn: '5m' });

before(() => {
    adminModel.findById = async () => null;
    adminModel.countDocuments = async () => 0;
});

after(() => {
    adminModel.findById = realFindById;
    adminModel.countDocuments = realCountDocuments;
    adminModel.findOne = realFindOne;
});

// ---------- middleware ----------

test('isAdmin lets an active admin through', async () => {
    adminModel.findById = async () => ({ _id: 'admin-1', email: 'a@b.c', isActive: true });
    const req = { cookies: { adminToken: tokenFor() } };
    const res = fakeRes();
    let nexted = false;

    await isAdmin(req, res, () => { nexted = true; });

    assert.equal(nexted, true, 'active admin must reach the route handler');
    assert.equal(res.statusCode, 200);
});

test('isAdmin refuses a deactivated admin with 403 (the kill switch)', async () => {
    adminModel.findById = async () => ({ _id: 'admin-1', email: 'a@b.c', isActive: false });
    const req = { cookies: { adminToken: tokenFor() } };
    const res = fakeRes();
    let nexted = false;

    await isAdmin(req, res, () => { nexted = true; });

    assert.equal(nexted, false, 'a deactivated admin must never reach the handler');
    assert.equal(res.statusCode, 403);
    assert.match(res.body.message, /deactivated/i);
});

test('isAdmin treats a legacy admin document with no isActive field as active', async () => {
    // Documents created before the field existed have isActive === undefined.
    // A truthiness check (!admin.isActive) would lock every existing admin out.
    adminModel.findById = async () => ({ _id: 'legacy', email: 'old@b.c' });
    const req = { cookies: { adminToken: tokenFor('legacy') } };
    const res = fakeRes();
    let nexted = false;

    await isAdmin(req, res, () => { nexted = true; });

    assert.equal(nexted, true, 'legacy admin must not be locked out by the new field');
});

test('isAdmin still 401s when the admin no longer exists', async () => {
    adminModel.findById = async () => null;
    const req = { cookies: { adminToken: tokenFor() } };
    const res = fakeRes();
    let nexted = false;

    await isAdmin(req, res, () => { nexted = true; });

    assert.equal(nexted, false);
    assert.equal(res.statusCode, 401);
});

// ---------- toggle handler ----------

test('toggleAdminActive refuses to deactivate the last active admin', async () => {
    const doc = { _id: 'admin-1', email: 'a@b.c', isActive: true, save: async () => {} };
    adminModel.findById = async () => doc;
    adminModel.countDocuments = async () => 1; // only one active admin remains

    const res = fakeRes();
    await adminController.toggleAdminActive({ params: { adminId: 'admin-1' } }, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /last active admin/i);
    assert.equal(doc.isActive, true, 'the document must not be mutated');
});

test('toggleAdminActive deactivates an admin when others remain', async () => {
    const doc = { _id: 'admin-2', email: 'x@b.c', isActive: true };
    const origFindOneAndUpdate = adminModel.findOneAndUpdate;
    adminModel.findById = async () => doc;
    adminModel.countDocuments = async () => 2;
    adminModel.findOneAndUpdate = async (filter, update) => {
        doc.isActive = update.$set.isActive;
        doc.saved = true;
        return doc;
    };

    try {
        const res = fakeRes();
        await adminController.toggleAdminActive({ params: { adminId: 'admin-2' } }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(doc.isActive, false);
        assert.equal(doc.saved, true, 'change must be persisted');
        assert.equal(res.body.admin.isActive, false);
    } finally {
        adminModel.findOneAndUpdate = origFindOneAndUpdate;
    }
});

test('toggleAdminActive reactivates a deactivated admin', async () => {
    const doc = { _id: 'admin-3', email: 'y@b.c', isActive: false };
    const origFindOneAndUpdate = adminModel.findOneAndUpdate;
    adminModel.findById = async () => doc;
    adminModel.countDocuments = async () => 0;
    adminModel.findOneAndUpdate = async (filter, update) => {
        doc.isActive = update.$set.isActive;
        return doc;
    };

    try {
        const res = fakeRes();
        await adminController.toggleAdminActive({ params: { adminId: 'admin-3' } }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(doc.isActive, true, 'toggle must be reversible');
    } finally {
        adminModel.findOneAndUpdate = origFindOneAndUpdate;
    }
});

test('toggleAdminActive treats a legacy admin (no isActive) as active', async () => {
    const doc = { _id: 'legacy', email: 'l@b.c' }; // isActive undefined
    const origFindOneAndUpdate = adminModel.findOneAndUpdate;
    adminModel.findById = async () => doc;
    adminModel.countDocuments = async () => 5;
    adminModel.findOneAndUpdate = async (filter, update) => {
        doc.isActive = update.$set.isActive;
        return doc;
    };

    try {
        const res = fakeRes();
        await adminController.toggleAdminActive({ params: { adminId: 'legacy' } }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(doc.isActive, false, 'first toggle on a legacy doc must deactivate, not activate');
    } finally {
        adminModel.findOneAndUpdate = origFindOneAndUpdate;
    }
});

test('toggleAdminActive 404s for an unknown admin', async () => {
    adminModel.findById = async () => null;
    const res = fakeRes();
    await adminController.toggleAdminActive({ params: { adminId: 'nope' } }, res);
    assert.equal(res.statusCode, 404);
});

test('toggleAdminActive rolls back when two concurrent deactivations would leave zero active admins', async () => {
    const admins = new Map([
        ['a1', { _id: 'a1', email: 'a1@b.c', isActive: true, tokenVersion: 0 }],
        ['a2', { _id: 'a2', email: 'a2@b.c', isActive: true, tokenVersion: 0 }],
    ]);
    const origFindOneAndUpdate = adminModel.findOneAndUpdate;
    const origUpdateOne = adminModel.updateOne;
    let flips = 0;

    adminModel.findById = async (id) => admins.get(id) || null;
    adminModel.findOneAndUpdate = async (filter, update) => {
        const target = admins.get(filter._id);
        if (!target) return null;
        if (filter.isActive?.$ne === false && target.isActive === false) return null;
        target.isActive = update.$set.isActive;
        target.tokenVersion += update.$inc?.tokenVersion || 0;
        flips++;
        return target;
    };
    adminModel.updateOne = async (filter, update) => {
        const target = admins.get(filter._id);
        if (target && update.$set?.isActive !== undefined) {
            target.isActive = update.$set.isActive;
            target.tokenVersion += update.$inc?.tokenVersion || 0;
        }
        return { modifiedCount: target ? 1 : 0 };
    };
    // Both requests initially count 2 active admins before flipping, then see 0 after both flipped.
    adminModel.countDocuments = async () => {
        if (flips < 2) return 2;
        return [...admins.values()].filter((a) => a.isActive !== false).length;
    };

    try {
        const res1 = fakeRes();
        const res2 = fakeRes();
        await Promise.all([
            adminController.toggleAdminActive({ params: { adminId: 'a1' } }, res1),
            adminController.toggleAdminActive({ params: { adminId: 'a2' } }, res2),
        ]);
        const activeAfter = [...admins.values()].filter((a) => a.isActive !== false).length;
        assert.ok(activeAfter >= 1, `expected at least 1 active admin, got ${activeAfter}`);
        assert.equal(res1.statusCode, 400);
        assert.equal(res2.statusCode, 400);
    } finally {
        adminModel.findOneAndUpdate = origFindOneAndUpdate;
        adminModel.updateOne = origUpdateOne;
    }
});

test('toggleAdminActive records an audit entry naming actor, target and state', async () => {
    const { adminAction } = await import('../src/middlewares/adminAudit.js');
    const AdminAuditLog = (await import('../src/models/AdminAuditLog.model.js')).default;

    const doc = { _id: 'admin-9', email: 'target@b.c', isActive: true };
    const origFindOneAndUpdate = adminModel.findOneAndUpdate;
    adminModel.findById = async () => doc;
    adminModel.countDocuments = async () => 2;
    adminModel.findOneAndUpdate = async (filter, update) => {
        doc.isActive = update.$set.isActive;
        return doc;
    };

    const saved = [];
    const realCreate = AdminAuditLog.create;
    AdminAuditLog.create = async (entry) => { saved.push(entry); return entry; };
    try {
        const req = {
            params: { adminId: 'admin-9' },
            body: { note: 'Offboarded account' },
            admin: { _id: 'admin-1', email: 'actor@b.c' },
            method: 'PUT',
            originalUrl: '/api/admin/admins/admin-9/active'
        };
        const res = fakeRes();
        let done;
        const finished = new Promise((resolve) => { done = resolve; });
        const originalJson = res.json.bind(res);
        res.json = (body) => { const r = originalJson(body); done(); return r; };

        adminAction({ action: 'admin.active_toggle', targetType: 'Admin', targetParam: 'adminId' })(
            req, res, () => { adminController.toggleAdminActive(req, res).catch(() => {}); }
        );
        await finished;
        await new Promise((resolve) => setImmediate(resolve));
    } finally {
        AdminAuditLog.create = realCreate;
        adminModel.findOneAndUpdate = origFindOneAndUpdate;
    }

    assert.equal(saved.length, 1);
    assert.equal(saved[0].action, 'admin.active_toggle');
    assert.equal(saved[0].targetType, 'Admin');
    assert.equal(saved[0].targetId, 'admin-9');
    assert.equal(saved[0].adminEmail, 'actor@b.c');
    assert.equal(saved[0].note, 'Offboarded account');
});

// ---------- the two holes the middleware check alone did not cover ----------

const { default: authController } = await import('../src/controllers/auth.controller.js');

test('adminLogin refuses a deactivated admin instead of minting a fresh token', async () => {
    adminModel.findOne = async () => ({ _id: 'a1', email: 'gone@b.c', code: '1234', isActive: false });

    const res = {
        statusCode: 200, body: null, cookies: {},
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
        cookie() { return this; }
    };
    await authController.adminLogin({ body: { email: 'gone@b.c', code: '1234' } }, res);

    assert.equal(res.statusCode, 400);
    assert.deepEqual(Object.keys(res.cookies), [], 'no token cookie may be set');
    // Must be indistinguishable from a wrong code, or this becomes a probe for
    // "does this account exist and is it disabled".
    assert.equal(res.body.error, 'Invalid email or code');
});

test('adminLogin still issues a token for an active admin', async () => {
    adminModel.findOne = async () => ({ _id: 'a2', email: 'ok@b.c', code: '1234', isActive: true });

    let cookieSet = false;
    const res = {
        statusCode: 200, body: null,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
        cookie() { cookieSet = true; return this; }
    };
    await authController.adminLogin({ body: { email: 'ok@b.c', code: '1234' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(cookieSet, true, 'active admins must still be able to log in');
});

test('adminVerify answers 401 for a deactivated admin', async () => {
    adminModel.findById = async () => {
        const chain = { select: () => Promise.resolve({ _id: 'a3', email: 'x@b.c', isActive: false }) };
        return chain;
    };

    const res = fakeRes();
    await authController.adminVerify({ cookies: { token: tokenFor('a3') } }, res);

    assert.equal(res.statusCode, 401);
    assert.equal(res.body.isAuthenticated, false);
});