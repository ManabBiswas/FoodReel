/**
 * HTTP-level regression for the single admin role.
 *
 * Admin is the only unrestricted account role: there are no admin sub-roles
 * (the old `super`/`gate` split is gone), and per-event power sharing lives in
 * explicit event fields (organizer/coOrganizers/gateStaff). Legacy admin
 * documents that still carry a `role` field must keep full access.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'admin-roles-test-secret';
process.env.FRONTEND_URL = 'http://localhost:5173';

const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);
const http = await import('node:http');
const jwt = (await import('jsonwebtoken')).default;

let mongoServer;
let server;
let basePort;
let connected = false;
let unavailableReason = 'database not started';

try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_admin_roles_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[admin.roles] skipping: ${unavailableReason}`);
}

const Admin = (await import('../src/models/admin.model.js')).default;
const adminController = (await import('../src/controllers/admin.controller.js')).default;
const { default: app } = await import('../src/app.js');

after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve)).catch(() => {});
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const needsDb = { skip: connected ? false : unavailableReason };
const oid = () => new mongoose.Types.ObjectId();

before(async () => {
    if (!connected) return;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    basePort = server.address().port;
});

beforeEach(async () => {
    if (!connected) return;
    await Admin.deleteMany({});
});

const makeAdmin = (over = {}) => Admin.create({
    firstName: 'Test',
    lastName: 'Admin',
    adminId: `ADM-${oid()}`,
    email: `admin-${oid()}@test.local`,
    code: String(oid()),
    ...over
});

const cookieFor = (admin) => {
    const token = jwt.sign(
        { id: String(admin._id), tv: admin.tokenVersion ?? 0 },
        process.env.JWT_SECRET,
        { expiresIn: '10m' }
    );
    return `adminToken=${token}`;
};

const request = (method, path, { cookie, body } = {}) =>
    new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request({
            host: '127.0.0.1',
            port: basePort,
            method,
            path,
            headers: {
                'Content-Type': 'application/json',
                ...(cookie ? { Cookie: cookie } : {}),
                ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
            }
        }, (res) => {
            let raw = '';
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', () => {
                let json = {};
                try { json = JSON.parse(raw); } catch { /* empty body */ }
                resolve({ status: res.statusCode, body: json });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });

test('admin model has no role field', needsDb, async () => {
    assert.equal(Admin.schema.path('role'), undefined);

    const admin = await makeAdmin({ role: 'gate' });
    assert.equal(admin.role, undefined, 'a stray role value must not be stored');
    const stored = await Admin.collection.findOne({ _id: admin._id });
    assert.equal(stored.role, undefined);
});

test('every active admin reaches platform, escrow, email and gate routes', needsDb, async () => {
    const admin = await makeAdmin();
    const cookie = cookieFor(admin);

    for (const [method, path, body] of [
        ['GET', '/api/admin/users', undefined],
        ['GET', '/api/admin/dashboard', undefined],
        ['GET', '/api/admin/refunds/pending', undefined],
        ['GET', '/api/foodfest/admin/events', undefined],
        ['GET', '/api/foodfest/admin/proposals', undefined]
    ]) {
        const res = await request(method, path, { cookie, body });
        assert.equal(res.status, 200, `${method} ${path} must be open to any admin`);
    }

    const escrowRes = await request('GET', `/api/foodfest/admin/events/${oid()}/escrow`, { cookie });
    assert.equal(escrowRes.status, 404, 'admin reaches the escrow handler (404 for unknown event)');

    const createRes = await request('POST', '/api/foodfest/admin/events', { cookie, body: {} });
    assert.equal(createRes.status, 400, 'admin reaches event validation');

    const emailRes = await request('POST', '/api/emails/send', { cookie, body: {} });
    assert.equal(emailRes.status, 400, 'admin reaches the email handler');

    const scanRes = await request('POST', '/api/foodfest/gate/scan', { cookie, body: {} });
    assert.equal(scanRes.status, 400, 'admin reaches the gate scanner handler');
    assert.match(scanRes.body.message, /qrToken and zoneId/i);
});

test('legacy admin with a leftover role keeps full access and responses expose no role', needsDb, async () => {
    const legacyId = oid();
    await Admin.collection.insertOne({
        _id: legacyId,
        firstName: 'Legacy',
        lastName: 'Admin',
        adminId: `LEGACY-${legacyId}`,
        email: `legacy-${legacyId}@test.local`,
        code: `LEGACY-${legacyId}`,
        isActive: true,
        tokenVersion: 0,
        role: 'gate'
    });
    const legacyCookie = `adminToken=${jwt.sign(
        { id: String(legacyId), tv: 0 },
        process.env.JWT_SECRET,
        { expiresIn: '10m' }
    )}`;

    assert.equal((await request('GET', '/api/admin/users', { cookie: legacyCookie })).status, 200);
    assert.equal((await request('GET', '/api/foodfest/admin/events', { cookie: legacyCookie })).status, 200);
    const escrowRes = await request('GET', `/api/foodfest/admin/events/${oid()}/escrow`, { cookie: legacyCookie });
    assert.equal(escrowRes.status, 404, 'legacy admin reaches the escrow handler');

    const verifyRes = await request('GET', '/api/auth/admin/verify', { cookie: legacyCookie });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.admin.role, undefined);

    const profileRes = await request('GET', '/api/admin/profile', { cookie: legacyCookie });
    assert.equal(profileRes.status, 200);
    assert.equal(profileRes.body.admin.role, undefined);

    const logoutRes = await request('POST', '/api/admin/logout', { cookie: legacyCookie });
    assert.equal(logoutRes.status, 200);
});

test('the last active admin cannot be deactivated', needsDb, async () => {
    const first = await makeAdmin();
    const second = await makeAdmin();

    const fakeRes = () => {
        const res = { statusCode: 200, body: null };
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (body) => { res.body = body; return res; };
        return res;
    };

    const allowed = fakeRes();
    await adminController.toggleAdminActive(
        { params: { adminId: String(second._id) }, admin: { email: first.email } },
        allowed
    );
    assert.equal(allowed.statusCode, 200);
    assert.equal((await Admin.findById(second._id)).isActive, false);

    const blocked = fakeRes();
    await adminController.toggleAdminActive(
        { params: { adminId: String(first._id) }, admin: { email: first.email } },
        blocked
    );
    assert.equal(blocked.statusCode, 400);
    assert.match(blocked.body.error, /last active admin/i);
    assert.equal((await Admin.findById(first._id)).isActive, true);
});
