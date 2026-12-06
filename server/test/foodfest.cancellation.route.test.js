/**
 * HTTP-level regression for event cancellation.
 *
 * The service test covers the refund queue; this one proves the two routes are
 * wired, authenticated, validated and scoped: an admin can cancel any event,
 * an organizer only their own, and a malformed reason never reaches MongoDB.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'cancellation-route-test-secret';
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
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_cancel_route_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[foodfest.cancellation.route] skipping: ${unavailableReason}`);
}

const FoodFestEvent = (await import('../src/models/FoodFestEvent.model.js')).default;
const FoodFestTicket = (await import('../src/models/FoodFestTicket.model.js')).default;
const Admin = (await import('../src/models/admin.model.js')).default;
const User = (await import('../src/models/user.Model.js')).default;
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
const DAY = 24 * 60 * 60 * 1000;

const makeUser = (over = {}) => User.create({
    firstName: 'Organizer', lastName: 'Tester', email: `org-${oid()}@test.local`,
    mobile: '9876500077', password: 'x', isBlocked: false, ...over
});

const makeAdmin = (over = {}) => Admin.create({
    firstName: 'Root', lastName: 'Admin', email: `admin-${oid()}@test.local`, code: '1234', ...over
});

const makeEvent = (organizer, over = {}) => FoodFestEvent.create({
    name: 'Night Market',
    venue: { address: '1 Main Street', city: 'Pune' },
    startTime: new Date(Date.now() + DAY),
    endTime: new Date(Date.now() + DAY + 4 * 60 * 60 * 1000),
    salesStart: new Date(Date.now() - DAY),
    salesEnd: new Date(Date.now() + DAY),
    status: 'published',
    organizerType: 'user',
    organizer: organizer._id,
    organizerAccess: true,
    ...over
});

const makeTicket = (event, over = {}) => FoodFestTicket.create({
    eventId: event._id, tierId: oid(), user: oid(), status: 'valid',
    priceAtPurchase: 500, ...over
});

const tokenFor = (id) => jwt.sign({ id: String(id), tv: 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });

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

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([
        FoodFestEvent.deleteMany({}),
        FoodFestTicket.deleteMany({}),
        Admin.deleteMany({}),
        User.deleteMany({})
    ]);
});

test('the route boots and rejects missing auth before touching the database', needsDb, async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    basePort = server.address().port;

    const res = await request('PATCH', `/api/foodfest/admin/events/${oid()}/cancel`, {
        body: { reason: 'Weather warning' }
    });
    assert.equal(res.status, 401);
});

test('admin cancel validates the reason, queues refunds and is not repeatable', needsDb, async () => {
    const admin = await makeAdmin();
    const organizer = await makeUser();
    const event = await makeEvent(organizer);
    const valid = await makeTicket(event);
    const used = await makeTicket(event, { status: 'used' });
    const pending = await makeTicket(event, { status: 'pending_payment' });
    const cookie = `adminToken=${tokenFor(admin._id)}`;
    const path = `/api/foodfest/admin/events/${event._id}/cancel`;

    const short = await request('PATCH', path, { cookie, body: { reason: 'no' } });
    assert.equal(short.status, 400, 'a short reason must be a 400, not a 500');

    const ok = await request('PATCH', path, { cookie, body: { reason: 'Severe weather warning' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);
    assert.equal(ok.body.refunding, 1);

    const stored = await FoodFestEvent.findById(event._id).lean();
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.cancelledBy, 'admin');
    assert.equal(stored.cancellationReason, 'Severe weather warning');
    assert.equal((await FoodFestTicket.findById(valid._id).lean()).status, 'refund_pending');
    assert.equal((await FoodFestTicket.findById(pending._id).lean()).status, 'cancelled');
    assert.equal((await FoodFestTicket.findById(used._id).lean()).status, 'used');

    const again = await request('PATCH', path, { cookie, body: { reason: 'Second attempt' } });
    assert.equal(again.status, 409);
    assert.equal(again.body.success, false);
});

test('an organizer can cancel only their own event', needsDb, async () => {
    const owner = await makeUser();
    const stranger = await makeUser();
    const own = await makeEvent(owner);
    const foreign = await makeEvent(stranger);
    await makeTicket(foreign);

    const cookie = `userToken=${tokenFor(owner._id)}`;

    const denied = await request('PATCH', `/api/foodfest/organizer/events/${foreign._id}/cancel`, {
        cookie, body: { reason: 'Not my event' }
    });
    assert.equal(denied.status, 404);
    assert.equal((await FoodFestEvent.findById(foreign._id).lean()).status, 'published');

    const allowed = await request('PATCH', `/api/foodfest/organizer/events/${own._id}/cancel`, {
        cookie, body: { reason: 'Lost the venue' }
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.success, true);
    assert.equal((await FoodFestEvent.findById(own._id).lean()).status, 'cancelled');
});
