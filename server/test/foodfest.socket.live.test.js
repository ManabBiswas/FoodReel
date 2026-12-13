/**
 * Live Socket.IO regression.
 *
 * `realtime.wiring.test.js` only proves both sides use the same strings. This
 * test opens real sockets against a real HTTP server and Mongo, and proves the
 * parts that a string match cannot: handshake auth, room authorization,
 * delivery, leave and room scoping.
 *
 * The Node client comes from the app's own dependency tree (Client/node_modules);
 * no new package is added to the server.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'socket-live-test-secret';
process.env.FRONTEND_URL = 'http://localhost:5173';
delete process.env.EMAIL_USER;
delete process.env.EMAIL_PASS;

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT = path.join(ROOT, '..', 'Client');

let ioClient = null;
try {
    const clientRequire = createRequire(path.join(CLIENT, 'package.json'));
    ioClient = clientRequire('socket.io-client').io;
} catch {
    // Guarded by skip below; the server test suite must not require a Client install.
}

const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);

let mongoServer;
let connected = false;
let unavailableReason = 'socket.io-client is not installed in Client/node_modules';

if (ioClient) {
    try {
        const { MongoMemoryServer } = await import('mongodb-memory-server');
        mongoServer = await MongoMemoryServer.create();
        await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_socket_live' });
        connected = true;
    } catch (error) {
        unavailableReason = `database unavailable (${error.message})`;
        console.error(`[foodfest.socket.live] skipping: ${unavailableReason}`);
    }
}

const needsStack = { skip: connected ? false : unavailableReason };

let jwt;
let User;
let Admin;
let FoodFestEvent;
let FoodFestTicket;
let initSocketIO;
let emitTicketSold;
let emitZoneUpdate;
let emitZoneAlert;
let server;
let ioServer;
let url;

let organizer;
let coOrganizer;
let buyer;
let stranger;
let blockedUser;
let admin;
let deactivatedAdmin;
let event;
let otherEvent;

if (connected) {
    ({ default: jwt } = await import('jsonwebtoken'));
    ({ default: User } = await import('../src/models/user.Model.js'));
    ({ default: Admin } = await import('../src/models/admin.model.js'));
    ({ default: FoodFestEvent } = await import('../src/models/FoodFestEvent.model.js'));
    ({ default: FoodFestTicket } = await import('../src/models/FoodFestTicket.model.js'));
    ({
        initSocketIO,
        emitTicketSold,
        emitZoneUpdate,
        emitZoneAlert,
    } = await import('../src/services/foodfest.socket.service.js'));
    const { default: app } = await import('../src/app.js');

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    ioServer = initSocketIO(server);
    url = `http://127.0.0.1:${server.address().port}`;

    [organizer, coOrganizer, buyer, stranger, blockedUser] = await Promise.all([
        User.create({ firstName: 'Olive', lastName: 'Organizer', email: 'socket-organizer@test.local', password: 'x' }),
        User.create({ firstName: 'Casey', lastName: 'Co-organizer', email: 'socket-co@test.local', password: 'x' }),
        User.create({ firstName: 'Bea', lastName: 'Buyer', email: 'socket-buyer@test.local', password: 'x' }),
        User.create({ firstName: 'Sam', lastName: 'Stranger', email: 'socket-stranger@test.local', password: 'x' }),
        User.create({ firstName: 'Bla', lastName: 'Blocked', email: 'socket-blocked@test.local', password: 'x', isBlocked: true }),
    ]);
    admin = await Admin.create({
        firstName: 'Ada',
        lastName: 'Admin',
        email: 'socket-admin@test.local',
        adminId: 'SOCKET-A1',
        code: 'SOCKET-LIVE-ADMIN',
    });
    deactivatedAdmin = await Admin.create({
        firstName: 'Dee',
        lastName: 'Deactivated',
        email: 'socket-deactivated-admin@test.local',
        adminId: 'SOCKET-A2',
        code: 'SOCKET-LIVE-DEACTIVATED',
        isActive: false,
    });

    const baseEvent = {
        venue: { address: '1 Socket Road', city: 'Testville' },
        startTime: new Date('2027-01-10T10:00:00Z'),
        endTime: new Date('2027-01-10T20:00:00Z'),
        salesStart: new Date('2026-12-01T00:00:00Z'),
        salesEnd: new Date('2027-01-09T00:00:00Z'),
        status: 'live',
        organizer: organizer._id,
        organizerType: 'user',
        organizerAccess: true,
    };
    event = await FoodFestEvent.create({
        ...baseEvent,
        name: 'Socket Live Event',
        coOrganizers: [coOrganizer._id],
    });
    otherEvent = await FoodFestEvent.create({
        ...baseEvent,
        name: 'Socket Other Event',
        organizer: coOrganizer._id,
    });

    await FoodFestTicket.create({
        eventId: event._id,
        tierId: new mongoose.Types.ObjectId(),
        user: buyer._id,
        status: 'valid',
        priceAtPurchase: 0,
    });
}

after(async () => {
    try { ioServer?.close(); } catch { /* already closed */ }
    if (server?.listening) {
        await new Promise((resolve) => server.close(resolve)).catch(() => {});
    }
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

/* ------------------------------------------------------------------ helpers */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate, timeout = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (predicate()) return;
        await delay(15);
    }
    throw new Error('timed out waiting for condition');
};

const tokenFor = (id, tv = 0) => jwt.sign({ id: String(id), tv }, process.env.JWT_SECRET);

const openSocket = (token, cookieName = 'userToken') => ioClient(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: token ? { Cookie: `${cookieName}=${token}` } : {},
});

const opened = (socket) => new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
});

const rejected = (socket) => new Promise((resolve) => socket.once('connect_error', resolve));

/* -------------------------------------------------------------------- tests */

test('the handshake rejects every invalid credential shape', needsStack, async () => {
    const cases = [
        { label: 'missing cookie', token: null, expected: 'Authentication required' },
        { label: 'garbage token', token: 'not-a-jwt', expected: 'Invalid token' },
        { label: 'blocked user', token: tokenFor(blockedUser._id), expected: 'Account blocked' },
        { label: 'stale token version', token: tokenFor(buyer._id, 99), expected: 'Session expired' },
        {
            label: 'deactivated admin',
            token: tokenFor(deactivatedAdmin._id),
            cookieName: 'adminToken',
            expected: 'Account deactivated',
        },
    ];

    for (const entry of cases) {
        const socket = openSocket(entry.token, entry.cookieName);
        const error = await rejected(socket);
        assert.equal(error.message, entry.expected, entry.label);
        socket.close();
    }
});

test('a signed-in stranger connects but cannot join an event room', needsStack, async () => {
    const socket = openSocket(tokenFor(stranger._id));
    await opened(socket);

    const errors = [];
    let sold = 0;
    socket.on('event:error', (payload) => errors.push(payload));
    socket.on('ticket.sold', () => { sold += 1; });

    socket.emit('joinEvent', String(event._id));
    await waitFor(() => errors.length === 1);
    assert.match(errors[0].message, /cannot join/i);

    emitTicketSold(String(event._id), { probe: 'stranger' });
    await delay(200);
    assert.equal(sold, 0, 'a rejected socket must not receive room traffic');

    socket.close();
});

test('a ticket holder receives every event emitted into the room', needsStack, async () => {
    const socket = openSocket(tokenFor(buyer._id));
    await opened(socket);

    const seen = new Map();
    for (const name of ['ticket.sold', 'zone.update', 'zone.alert']) {
        socket.on(name, (payload) => seen.set(name, payload));
    }

    socket.emit('joinEvent', String(event._id));
    await delay(150);

    emitTicketSold(String(event._id), { kind: 'ticket.sold' });
    emitZoneUpdate(String(event._id), { kind: 'zone.update' });
    emitZoneAlert(String(event._id), { kind: 'zone.alert' });

    await waitFor(() => seen.size === 3);
    assert.deepEqual(seen.get('zone.alert'), { kind: 'zone.alert' });

    socket.close();
});

test('a session revoked after connect cannot join an event room', needsStack, async () => {
    const late = await User.create({
        firstName: 'Late', lastName: 'Revoked', email: 'socket-late@test.local', password: 'x'
    });
    const socket = openSocket(tokenFor(late._id));
    await opened(socket);

    const errors = [];
    socket.on('event:error', (payload) => errors.push(payload));

    await User.updateOne({ _id: late._id }, { $inc: { tokenVersion: 1 } });
    socket.emit('joinEvent', String(event._id));
    await waitFor(() => errors.length === 1);
    assert.match(errors[0].message, /Session expired/i);

    await User.updateOne({ _id: late._id }, { $set: { isBlocked: true } });
    socket.emit('joinEvent', String(event._id));
    await waitFor(() => errors.length === 2);
    assert.match(errors[1].message, /Account blocked/i);

    socket.close();
});

test('organizer, co-organizer and admin join; another event room stays silent', needsStack, async () => {
    const connections = {
        organizer: openSocket(tokenFor(organizer._id)),
        coOrganizer: openSocket(tokenFor(coOrganizer._id)),
        admin: openSocket(tokenFor(admin._id), 'adminToken'),
    };
    await Promise.all(Object.values(connections).map(opened));

    const received = { organizer: [], coOrganizer: [], admin: [] };
    for (const [name, socket] of Object.entries(connections)) {
        socket.on('zone.update', (payload) => received[name].push(payload));
        socket.emit('joinEvent', String(event._id));
    }
    await delay(150);

    emitZoneUpdate(String(otherEvent._id), { room: 'other' });
    emitZoneUpdate(String(event._id), { room: 'event' });

    await waitFor(() => Object.values(received).every((list) => list.length === 1));
    assert.deepEqual(received.organizer[0], { room: 'event' });
    assert.deepEqual(received.coOrganizer[0], { room: 'event' });
    assert.deepEqual(received.admin[0], { room: 'event' });

    for (const socket of Object.values(connections)) socket.close();
});

test('leaving the room stops delivery', needsStack, async () => {
    const socket = openSocket(tokenFor(buyer._id));
    await opened(socket);

    let sold = 0;
    socket.on('ticket.sold', () => { sold += 1; });

    socket.emit('joinEvent', String(event._id));
    await delay(150);
    emitTicketSold(String(event._id), { probe: 'before-leave' });
    await waitFor(() => sold === 1);

    socket.emit('leaveEvent', String(event._id));
    await delay(150);
    emitTicketSold(String(event._id), { probe: 'after-leave' });
    await delay(200);
    assert.equal(sold, 1, 'a socket that left must not receive further room traffic');

    socket.close();
});
