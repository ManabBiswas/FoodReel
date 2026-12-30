/**
 * DB-backed regression: organizer powers for user-hosted FoodFest events.
 *
 * Covers the promise made at approval time:
 *  - an approved proposal's owner can manage the whole event
 *  - foreign events are invisible, revoked access is refused
 *  - ticket tiers and venue zones are fully manageable by the organizer
 *  - attendees and revenue are scoped to the organizer's event
 *  - lifecycle actions follow draft -> published -> live -> completed
 *  - an admin can revoke and restore access without touching the event
 *
 * Uses MongoMemoryReplSet like the other DB tests; skips cleanly when the
 * binary cannot start.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'organizer-test-secret';

const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);

let mongoServer;
let connected = false;
let unavailableReason = 'database not started';

try {
    const { MongoMemoryReplSet } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_organizer_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[foodfest.organizer.db] skipping: ${unavailableReason}`);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const needsDb = { skip: connected ? false : unavailableReason };

const organizer = await import('../src/controllers/foodfest/organizer.controller.js');
const { scanTicket, checkoutTicket } = await import('../src/controllers/foodfest/scan.gate.controller.js');
const qrService = (await import('../src/services/foodfest.qr.service.js')).default;
const { setOrganizerAccess } = await import('../src/controllers/foodfest/event.admin.controller.js');
const FoodFestEvent = (await import('../src/models/FoodFestEvent.model.js')).default;
const FoodFestTier = (await import('../src/models/FoodFestTier.model.js')).default;
const FoodFestZone = (await import('../src/models/FoodFestZone.model.js')).default;
const FoodFestTicket = (await import('../src/models/FoodFestTicket.model.js')).default;
const FoodFestCheckIn = (await import('../src/models/FoodFestCheckIn.model.js')).default;
const FoodFestStallApplication = (await import('../src/models/FoodFestStallApplication.model.js')).default;
const FoodPartner = (await import('../src/models/foodPartner.Model.js')).default;
const User = (await import('../src/models/user.Model.js')).default;

if (connected) {
    await Promise.all([
        FoodFestEvent.init(),
        FoodFestTier.init(),
        FoodFestZone.init(),
        FoodFestTicket.init(),
        FoodFestCheckIn.init(),
        FoodFestStallApplication.init(),
        FoodPartner.init(),
        User.init()
    ]);
}

const base = Date.now();
const at = (minutes) => new Date(base + minutes * 60 * 1000);

const userId = new mongoose.Types.ObjectId();
const otherUserId = new mongoose.Types.ObjectId();
const adminId = new mongoose.Types.ObjectId();

let buyerId;
let buyerEmail;

const makeEvent = (over = {}) => FoodFestEvent.create({
    name: 'Test FoodFest',
    venue: {
        address: '1 Main Street',
        city: 'Bengaluru',
        gpsLoc: '12.9716,77.5946',
        maxCapacity: 500
    },
    startTime: at(60),
    endTime: at(180),
    salesStart: at(-60),
    salesEnd: at(30),
    organizer: userId,
    organizerType: 'user',
    organizerAccess: true,
    ...over
});

const makeTier = (eventId, over = {}) => FoodFestTier.create({
    eventId,
    name: 'General Admission',
    price: 500,
    quantity: 10,
    ...over
});

const makeZone = (eventId, over = {}) => FoodFestZone.create({
    eventId,
    name: 'Main lawn',
    capacity: 100,
    ...over
});

const makeTicket = (eventId, tierId, over = {}) => FoodFestTicket.create({
    eventId,
    tierId,
    user: buyerId,
    status: 'valid',
    priceAtPurchase: 500,
    ...over
});

const call = async (handler, {
    user = { _id: userId },
    admin = { _id: adminId },
    params = {},
    body = {},
    query = {}
} = {}) => {
    let statusCode = 200;
    let payload;
    const res = {
        status(code) { statusCode = code; return this; },
        json(value) { payload = value; return this; }
    };
    await handler({ user, admin, params, body, query }, res);
    return { statusCode, payload };
};

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([
        FoodFestCheckIn.deleteMany({}),
        FoodFestTicket.deleteMany({}),
        FoodFestZone.deleteMany({}),
        FoodFestTier.deleteMany({}),
        FoodFestEvent.deleteMany({}),
        FoodFestStallApplication.deleteMany({}),
        FoodPartner.deleteMany({}),
        User.deleteMany({})
    ]);

    const buyer = await User.create({
        firstName: 'Asha',
        lastName: 'Rao',
        email: `buyer-${new mongoose.Types.ObjectId()}@example.com`,
        password: 'not-used-in-tests'
    });
    buyerId = buyer._id;
    buyerEmail = buyer.email;
});

test('listMyEvents returns only the user\'s own user-hosted events', needsDb, async () => {
    const own = await makeEvent({ name: 'Own draft' });
    await makeEvent({ name: 'Other user', organizer: otherUserId });
    await makeEvent({ name: 'Admin event', organizer: userId, organizerType: 'admin' });

    const { statusCode, payload } = await call(organizer.listMyEvents);

    assert.equal(statusCode, 200);
    assert.deepEqual(payload.events.map((event) => event.name), ['Own draft']);
    assert.equal(String(payload.events[0]._id), String(own._id));
});

test('foreign events are 404 and revoked access is 403', needsDb, async () => {
    const foreign = await makeEvent({ name: 'Foreign', organizer: otherUserId });
    const revoked = await makeEvent({ name: 'Revoked', organizerAccess: false });
    const adminHosted = await makeEvent({
        name: 'Admin hosted',
        organizer: userId,
        organizerType: 'admin'
    });

    assert.equal(
        (await call(organizer.getMyEvent, { params: { eventId: String(foreign._id) } })).statusCode,
        404
    );
    assert.equal(
        (await call(organizer.getMyEvent, { params: { eventId: String(revoked._id) } })).statusCode,
        403
    );
    assert.equal(
        (await call(organizer.getMyEvent, { params: { eventId: String(adminHosted._id) } })).statusCode,
        404
    );
    assert.equal(
        (await call(organizer.getMyEvent, { params: { eventId: 'not-an-id' } })).statusCode,
        404
    );

    const foreignTier = await makeTier(foreign._id);
    const foreignZone = await makeZone(foreign._id);

    assert.equal(
        (await call(organizer.updateMyTier, {
            params: { tierId: String(foreignTier._id) },
            body: { price: 1 }
        })).statusCode,
        404
    );
    assert.equal(
        (await call(organizer.updateMyZone, {
            params: { zoneId: String(foreignZone._id) },
            body: { capacity: 1 }
        })).statusCode,
        404
    );
});

test('an organizer can edit a draft event and venue fields merge', needsDb, async () => {
    const event = await makeEvent();

    const res = await call(organizer.updateMyEvent, {
        params: { eventId: String(event._id) },
        body: { name: 'Renamed festival', venue: { city: 'Mumbai' } }
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.event.name, 'Renamed festival');
    assert.equal(res.payload.event.venue.address, '1 Main Street');
    assert.equal(res.payload.event.venue.city, 'Mumbai');
    assert.equal(res.payload.event.venue.maxCapacity, 500);
});

test('event edits are blocked once live and invalid windows are rejected', needsDb, async () => {
    const live = await makeEvent({ name: 'Already live', status: 'live' });

    const liveRes = await call(organizer.updateMyEvent, {
        params: { eventId: String(live._id) },
        body: { name: 'Nope' }
    });

    assert.equal(liveRes.statusCode, 409);
    assert.equal((await FoodFestEvent.findById(live._id)).name, 'Already live');

    const draft = await makeEvent({ name: 'Draft event' });
    const bad = await call(organizer.updateMyEvent, {
        params: { eventId: String(draft._id) },
        body: { startTime: at(180), endTime: at(60) }
    });

    assert.equal(bad.statusCode, 400);
    assert.match(bad.payload.message, /startTime must be before endTime/);
});

test('co-organizers can manage the event but cannot change the co-organizer list or gate staff', needsDb, async () => {
    const coOrganizer = await User.create({
        firstName: 'Ravi',
        lastName: 'Kumar',
        email: 'co-organizer@example.com',
        password: 'not-used-in-tests'
    });
    const event = await makeEvent({ coOrganizers: [coOrganizer._id] });

    const listed = await call(organizer.listMyEvents, { user: { _id: coOrganizer._id } });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.payload.events.map((item) => item.name), ['Test FoodFest']);

    const detail = await call(organizer.getMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) }
    });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.payload.event.coOrganizers[0].email, 'co-organizer@example.com');

    const updated = await call(organizer.updateMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) },
        body: { description: 'Changed by co-organizer' }
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.payload.event.stats?.totalRevenue, undefined);

    const gateDenied = await call(organizer.updateMyGateStaff, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) },
        body: { gateStaff: ['co-organizer@example.com'] }
    });
    assert.equal(gateDenied.statusCode, 403);
    assert.equal(gateDenied.payload.message, 'Only the event creator can change gate staff');
    assert.equal((await FoodFestEvent.findById(event._id)).gateStaff.length, 0);

    const denied = await call(organizer.updateMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) },
        body: { description: 'Should not save', coOrganizers: [] }
    });
    assert.equal(denied.statusCode, 403);
    assert.equal(
        (await FoodFestEvent.findById(event._id)).description,
        'Changed by co-organizer'
    );
});

test('the event creator can set co-organizers by email', needsDb, async () => {
    const creator = await User.create({
        firstName: 'Meera',
        lastName: 'Shah',
        email: 'creator@example.com',
        password: 'not-used-in-tests'
    });
    const coOrganizer = await User.create({
        firstName: 'Ravi',
        lastName: 'Kumar',
        email: 'Ravi@Example.com',
        password: 'not-used-in-tests'
    });
    const event = await makeEvent({ organizer: creator._id });

    const added = await call(organizer.updateMyEvent, {
        user: { _id: creator._id },
        params: { eventId: String(event._id) },
        body: { coOrganizers: ['ravi@example.com'] }
    });
    assert.equal(added.statusCode, 200);
    assert.equal(
        String((await FoodFestEvent.findById(event._id)).coOrganizers[0]),
        String(coOrganizer._id)
    );

    const unknown = await call(organizer.updateMyEvent, {
        user: { _id: creator._id },
        params: { eventId: String(event._id) },
        body: { coOrganizers: ['nobody@example.com'] }
    });
    assert.equal(unknown.statusCode, 400);

    const self = await call(organizer.updateMyEvent, {
        user: { _id: creator._id },
        params: { eventId: String(event._id) },
        body: { coOrganizers: ['creator@example.com'] }
    });
    assert.equal(self.statusCode, 400);
});

test('an organizer can create, edit, pause and delete ticket tiers', needsDb, async () => {
    const event = await makeEvent();

    const created = await call(organizer.createMyTier, {
        params: { eventId: String(event._id) },
        body: { name: 'General admission', price: 499, quantity: 100 }
    });

    assert.equal(created.statusCode, 201);
    assert.equal(created.payload.tier.name, 'General admission');
    assert.equal(created.payload.tier.quantity, 100);

    const missing = await call(organizer.createMyTier, {
        params: { eventId: String(event._id) },
        body: { name: 'Incomplete' }
    });
    assert.equal(missing.statusCode, 400);

    const paused = await call(organizer.updateMyTier, {
        params: { tierId: String(created.payload.tier._id) },
        body: { active: false, price: 599 }
    });
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.payload.tier.active, false);
    assert.equal(paused.payload.tier.price, 599);

    const deleted = await call(organizer.deleteMyTier, {
        params: { tierId: String(created.payload.tier._id) }
    });
    assert.equal(deleted.statusCode, 200);
    assert.equal(await FoodFestTier.countDocuments(), 0);
});

test('a tier cannot shrink below sold + reserved and cannot be deleted after sales', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id, { quantity: 10, sold: 4, reserved: 2 });

    const rejected = await call(organizer.updateMyTier, {
        params: { tierId: String(tier._id) },
        body: { quantity: 5 }
    });
    assert.equal(rejected.statusCode, 409);
    assert.equal((await FoodFestTier.findById(tier._id)).quantity, 10);

    const allowed = await call(organizer.updateMyTier, {
        params: { tierId: String(tier._id) },
        body: { quantity: 6 }
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.payload.tier.quantity, 6);

    await makeTicket(event._id, tier._id, { status: 'valid' });

    const blocked = await call(organizer.deleteMyTier, {
        params: { tierId: String(tier._id) }
    });
    assert.equal(blocked.statusCode, 409);
    assert.equal(await FoodFestTier.countDocuments({ _id: tier._id }), 1);
});

test('an organizer can manage zones but cannot delete one with check-ins', needsDb, async () => {
    const event = await makeEvent();

    const created = await call(organizer.createMyZone, {
        params: { eventId: String(event._id) },
        body: {
            name: 'Main lawn',
            capacity: 300,
            warningThreshold: 75,
            criticalThreshold: 90
        }
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.payload.zone.capacity, 300);

    const updated = await call(organizer.updateMyZone, {
        params: { zoneId: String(created.payload.zone._id) },
        body: { capacity: 350, tracksExit: true }
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.payload.zone.capacity, 350);
    assert.equal(updated.payload.zone.tracksExit, true);

    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, tier._id, { status: 'used' });

    await FoodFestCheckIn.create({
        ticketId: ticket._id,
        zoneId: created.payload.zone._id,
        eventId: event._id,
        gateStaffId: adminId,
        gateStaffModel: 'Admin',
        action: 'admit'
    });

    const blocked = await call(organizer.deleteMyZone, {
        params: { zoneId: String(created.payload.zone._id) }
    });
    assert.equal(blocked.statusCode, 409);
    assert.equal(await FoodFestZone.countDocuments({ _id: created.payload.zone._id }), 1);

    await FoodFestCheckIn.deleteMany({});
    const deleted = await call(organizer.deleteMyZone, {
        params: { zoneId: String(created.payload.zone._id) }
    });
    assert.equal(deleted.statusCode, 200);
    assert.equal(await FoodFestZone.countDocuments({ _id: created.payload.zone._id }), 0);
});

test('attendee list is scoped to the event and summary counts only paid tickets', needsDb, async () => {
    const event = await makeEvent();
    const other = await makeEvent({ name: 'Other event' });
    const tier = await makeTier(event._id, { quantity: 100, sold: 4, reserved: 1 });
    const otherTier = await makeTier(other._id, { name: 'Other tier' });

    await makeTicket(event._id, tier._id, { status: 'valid', priceAtPurchase: 500 });
    await makeTicket(event._id, tier._id, { status: 'used', priceAtPurchase: 700 });
    await makeTicket(event._id, tier._id, { status: 'pending_payment', priceAtPurchase: 500 });
    await makeTicket(event._id, tier._id, { status: 'refunded', priceAtPurchase: 500 });
    await makeTicket(other._id, otherTier._id, { status: 'valid', priceAtPurchase: 999 });

    const list = await call(organizer.listMyEventTickets, {
        params: { eventId: String(event._id) }
    });

    assert.equal(list.statusCode, 200);
    assert.equal(list.payload.tickets.length, 4);
    assert.ok(list.payload.tickets.every(
        (ticket) => String(ticket.eventId) === String(event._id)
    ));
    assert.ok(list.payload.tickets.every((ticket) => ticket.tierId?.name === tier.name));
    assert.ok(list.payload.tickets.every((ticket) => ticket.user?.firstName === 'Asha'));

    const filtered = await call(organizer.listMyEventTickets, {
        params: { eventId: String(event._id) },
        query: { status: 'valid' }
    });
    assert.equal(filtered.statusCode, 200);
    assert.equal(filtered.payload.tickets.length, 1);

    const summary = await call(organizer.getMyEventSummary, {
        params: { eventId: String(event._id) }
    });

    assert.equal(summary.statusCode, 200);
    assert.equal(summary.payload.summary.revenue, 1200);
    assert.equal(summary.payload.summary.sold, 4);
    assert.equal(summary.payload.summary.reserved, 1);
    assert.equal(summary.payload.summary.capacity, 100);
    assert.equal(summary.payload.summary.checkedIn, 1);
    assert.equal(summary.payload.summary.byStatus.valid, 1);
    assert.equal(summary.payload.summary.byStatus.used, 1);
    assert.equal(summary.payload.summary.byStatus.pending_payment, 1);
    assert.equal(summary.payload.summary.byStatus.refunded, 1);
});

test('publishing requires a tier and warns when tiers exceed zone capacity', needsDb, async () => {
    const event = await makeEvent();

    const noTier = await call(organizer.publishMyEvent, {
        params: { eventId: String(event._id) }
    });
    assert.equal(noTier.statusCode, 400);

    await makeTier(event._id, { quantity: 100 });

    const published = await call(organizer.publishMyEvent, {
        params: { eventId: String(event._id) }
    });
    assert.equal(published.statusCode, 200);
    assert.equal(published.payload.event.status, 'published');
    assert.deepEqual(published.payload.warnings, []);

    const second = await makeEvent({ name: 'Second draft' });
    await makeTier(second._id, { quantity: 100 });
    await makeZone(second._id, { capacity: 40 });

    const warned = await call(organizer.publishMyEvent, {
        params: { eventId: String(second._id) }
    });
    assert.equal(warned.statusCode, 200);
    assert.equal(warned.payload.warnings.length, 1);
    assert.match(warned.payload.warnings[0], /exceeds venue capacity/);
});

test('lifecycle transitions follow draft -> published -> live -> completed', needsDb, async () => {
    const upcoming = await makeEvent({ name: 'Upcoming' });
    await makeTier(upcoming._id, { quantity: 10 });
    await call(organizer.publishMyEvent, {
        params: { eventId: String(upcoming._id) }
    });

    const early = await call(organizer.goLiveMyEvent, {
        params: { eventId: String(upcoming._id) }
    });
    assert.equal(early.statusCode, 400);
    assert.match(early.payload.message, /outside event date range/);

    const running = await makeEvent({
        name: 'Running now',
        startTime: at(-10),
        endTime: at(180)
    });
    await makeTier(running._id, { quantity: 10 });
    await call(organizer.publishMyEvent, {
        params: { eventId: String(running._id) }
    });

    const live = await call(organizer.goLiveMyEvent, {
        params: { eventId: String(running._id) }
    });
    assert.equal(live.statusCode, 200);
    assert.equal(live.payload.event.status, 'live');

    const completed = await call(organizer.completeMyEvent, {
        params: { eventId: String(running._id) }
    });
    assert.equal(completed.statusCode, 200);
    assert.equal(completed.payload.event.status, 'completed');

    const again = await call(organizer.publishMyEvent, {
        params: { eventId: String(running._id) }
    });
    assert.equal(again.statusCode, 400);
});

test('revoked organizer access blocks management but leaves the event intact', needsDb, async () => {
    const event = await makeEvent({ status: 'draft' });
    await FoodFestEvent.findByIdAndUpdate(
        event._id,
        { $set: { organizerAccess: false } }
    );

    const publish = await call(organizer.publishMyEvent, {
        params: { eventId: String(event._id) }
    });
    assert.equal(publish.statusCode, 403);

    const tier = await call(organizer.createMyTier, {
        params: { eventId: String(event._id) },
        body: { name: 'GA', price: 100, quantity: 10 }
    });
    assert.equal(tier.statusCode, 403);

    const stored = await FoodFestEvent.findById(event._id);
    assert.equal(stored.status, 'draft');
    assert.equal(stored.organizerAccess, false);
    assert.equal(await FoodFestTier.countDocuments({ eventId: event._id }), 0);
});

test('an admin can revoke and restore access without touching the event', needsDb, async () => {
    const event = await makeEvent();
    const before = await FoodFestEvent.findById(event._id);

    const revoke = await call(setOrganizerAccess, {
        params: { eventId: String(event._id) },
        body: { granted: false, reason: 'Policy violation' }
    });

    assert.equal(revoke.statusCode, 200);
    assert.equal(revoke.payload.event.organizerAccess, false);
    assert.equal(revoke.payload.event.name, before.name);
    assert.equal(String(revoke.payload.event.organizer), String(userId));
    assert.equal(revoke.payload.event.status, 'draft');
    assert.equal(revoke.payload.event.organizerAccessRevokedReason, 'Policy violation');
    assert.equal(
        revoke.payload.event.organizerAccessRevokedBy.toString(),
        adminId.toString()
    );
    assert.ok(revoke.payload.event.organizerAccessRevokedAt instanceof Date);

    const blocked = await call(organizer.getMyEvent, {
        params: { eventId: String(event._id) }
    });
    assert.equal(blocked.statusCode, 403);

    const restore = await call(setOrganizerAccess, {
        params: { eventId: String(event._id) },
        body: { granted: true }
    });

    assert.equal(restore.statusCode, 200);
    assert.equal(restore.payload.event.organizerAccess, true);
    assert.equal(
        restore.payload.event.organizerAccessGrantedBy.toString(),
        adminId.toString()
    );
    assert.ok(restore.payload.event.organizerAccessGrantedAt instanceof Date);

    const allowed = await call(organizer.getMyEvent, {
        params: { eventId: String(event._id) }
    });
    assert.equal(allowed.statusCode, 200);
});

test('admin access changes validate the event and input', needsDb, async () => {
    const adminHosted = await makeEvent({
        name: 'Admin hosted',
        organizer: adminId,
        organizerType: 'admin'
    });
    const userHosted = await makeEvent({ name: 'User hosted' });

    assert.equal(
        (await call(setOrganizerAccess, {
            params: { eventId: String(adminHosted._id) },
            body: { granted: true }
        })).statusCode,
        400
    );
    assert.equal(
        (await call(setOrganizerAccess, {
            params: { eventId: String(userHosted._id) },
            body: {}
        })).statusCode,
        400
    );
    // Revoking is the destructive direction: a reason is mandatory and must be
    // long enough to mean something.
    assert.equal(
        (await call(setOrganizerAccess, {
            params: { eventId: String(userHosted._id) },
            body: { granted: false }
        })).statusCode,
        400
    );
    assert.equal(
        (await call(setOrganizerAccess, {
            params: { eventId: String(userHosted._id) },
            body: { granted: false, reason: 'no' }
        })).statusCode,
        400
    );
    assert.equal(
        (await call(setOrganizerAccess, {
            params: { eventId: String(userHosted._id) },
            body: { granted: false, reason: 'x'.repeat(301) }
        })).statusCode,
        400
    );
    assert.equal(
        (await call(setOrganizerAccess, {
            params: { eventId: 'not-an-id' },
            body: { granted: true }
        })).statusCode,
        404
    );
    assert.equal(
        (await call(setOrganizerAccess, {
            params: { eventId: String(new mongoose.Types.ObjectId()) },
            body: { granted: true }
        })).statusCode,
        404
    );
});

// Organizer routes are the only user-facing gate: these handlers receive
// req.user (never req.admin), so drive them without the shared admin default.
const callOrganizerGate = async (handler, { user, body = {} }) => {
    let statusCode = 200;
    let payload;
    const res = {
        status(code) { statusCode = code; return this; },
        json(value) { payload = value; return this; }
    };
    await handler({ user, body, params: {} }, res);
    return { statusCode, payload };
};

test('organizers can scan and check out tickets for their own live event', needsDb, async () => {
    const event = await makeEvent({ status: 'live' });
    const tier = await makeTier(event._id);
    const zone = await makeZone(event._id, { tracksExit: true, capacity: 10 });
    const ticket = await makeTicket(event._id, tier._id);
    const qrToken = qrService.generateQRToken(String(ticket._id), String(event._id), event.endTime);

    const admitted = await callOrganizerGate(scanTicket, {
        user: { _id: userId },
        body: { qrToken, zoneId: String(zone._id) }
    });

    assert.equal(admitted.statusCode, 200);
    assert.equal(admitted.payload.admitted, true);
    const used = await FoodFestTicket.findById(ticket._id);
    assert.equal(used.status, 'used');
    assert.equal(used.checkedInByModel, 'User');
    assert.equal(String(used.checkedInBy), String(userId));
    const admitLog = await FoodFestCheckIn.findOne({ ticketId: ticket._id, action: 'admit' });
    assert.equal(admitLog.gateStaffModel, 'User');
    assert.equal(String(admitLog.gateStaffId), String(userId));
    assert.equal((await FoodFestZone.findById(zone._id)).currentCount, 1);

    const checkedOut = await callOrganizerGate(checkoutTicket, {
        user: { _id: userId },
        body: { qrToken, zoneId: String(zone._id) }
    });

    assert.equal(checkedOut.statusCode, 200);
    assert.equal((await FoodFestZone.findById(zone._id)).currentCount, 0);
    const releaseLog = await FoodFestCheckIn.findOne({ ticketId: ticket._id, action: 'release' });
    assert.equal(releaseLog.gateStaffModel, 'User');
});

test('organizers cannot scan or check out another event or after access is revoked', needsDb, async () => {
    const event = await makeEvent({ status: 'live' });
    const tier = await makeTier(event._id);
    const zone = await makeZone(event._id, { tracksExit: true, capacity: 10 });
    const ticket = await makeTicket(event._id, tier._id);
    const qrToken = qrService.generateQRToken(String(ticket._id), String(event._id), event.endTime);

    const foreignScan = await callOrganizerGate(scanTicket, {
        user: { _id: otherUserId },
        body: { qrToken, zoneId: String(zone._id) }
    });
    assert.equal(foreignScan.statusCode, 404);
    assert.equal((await FoodFestTicket.findById(ticket._id)).status, 'valid');
    assert.equal(await FoodFestCheckIn.countDocuments({ eventId: event._id }), 0);

    const foreignCheckout = await callOrganizerGate(checkoutTicket, {
        user: { _id: otherUserId },
        body: { qrToken, zoneId: String(zone._id) }
    });
    assert.equal(foreignCheckout.statusCode, 404);

    await FoodFestEvent.findByIdAndUpdate(event._id, { $set: { organizerAccess: false } });
    const revokedScan = await callOrganizerGate(scanTicket, {
        user: { _id: userId },
        body: { qrToken, zoneId: String(zone._id) }
    });
    assert.equal(revokedScan.statusCode, 403);
    const revokedCheckout = await callOrganizerGate(checkoutTicket, {
        user: { _id: userId },
        body: { qrToken, zoneId: String(zone._id) }
    });
    assert.equal(revokedCheckout.statusCode, 403);
    assert.equal((await FoodFestTicket.findById(ticket._id)).status, 'valid');
    assert.equal(await FoodFestCheckIn.countDocuments({ eventId: event._id }), 0);
});

test('organizers assign gate staff by email and list gate events for assigned users', needsDb, async () => {
    const volunteer = await User.create({
        firstName: 'Vikram',
        lastName: 'Vol',
        email: 'Volunteer@Example.com',
        password: 'not-used-in-tests'
    });
    const event = await makeEvent();
    const zone = await makeZone(event._id);

    const saved = await call(organizer.updateMyGateStaff, {
        params: { eventId: String(event._id) },
        body: { gateStaff: ['volunteer@example.com', 'VOLUNTEER@example.com'] }
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.payload.gateStaff.length, 1);
    assert.equal(saved.payload.gateStaff[0].email, 'volunteer@example.com');

    const stored = await FoodFestEvent.findById(event._id);
    assert.equal(stored.gateStaff.length, 1);
    assert.equal(String(stored.gateStaff[0]), String(volunteer._id));

    const detail = await call(organizer.getMyEvent, {
        params: { eventId: String(event._id) }
    });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.payload.event.gateStaff[0].email, 'volunteer@example.com');

    const unknown = await call(organizer.updateMyGateStaff, {
        params: { eventId: String(event._id) },
        body: { gateStaff: ['nobody@example.com'] }
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal((await FoodFestEvent.findById(event._id)).gateStaff.length, 1);

    const foreign = await call(organizer.updateMyGateStaff, {
        user: { _id: otherUserId },
        params: { eventId: String(event._id) },
        body: { gateStaff: [] }
    });
    assert.equal(foreign.statusCode, 404);

    const gateEvents = await call(organizer.listMyGateEvents, { user: { _id: volunteer._id } });
    assert.equal(gateEvents.statusCode, 200);
    assert.deepEqual(gateEvents.payload.events.map((item) => String(item._id)), [String(event._id)]);
    assert.equal(gateEvents.payload.events[0].zones.length, 1);
    assert.equal(gateEvents.payload.events[0].zones[0].name, zone.name);
    const gateVenue = gateEvents.payload.events[0].venue;
    assert.equal(gateVenue.address, '1 Main Street');
    assert.equal(gateVenue.city, 'Bengaluru');
    assert.equal(gateVenue.gpsLoc, undefined);
    assert.equal(gateVenue.maxCapacity, undefined);
    assert.equal(gateVenue.latitude, undefined);
    assert.equal(gateVenue.longitude, undefined);

    const strangerEvents = await call(organizer.listMyGateEvents, { user: { _id: otherUserId } });
    assert.equal(strangerEvents.statusCode, 200);
    assert.deepEqual(strangerEvents.payload.events, []);

    // Gate staff can be changed while live, but not on a closed event.
    await FoodFestEvent.findByIdAndUpdate(event._id, { $set: { status: 'live' } });
    const liveSaved = await call(organizer.updateMyGateStaff, {
        params: { eventId: String(event._id) },
        body: { gateStaff: ['volunteer@example.com'] }
    });
    assert.equal(liveSaved.statusCode, 200);
    await FoodFestEvent.findByIdAndUpdate(event._id, { $set: { status: 'completed' } });
    const closed = await call(organizer.updateMyGateStaff, {
        params: { eventId: String(event._id) },
        body: { gateStaff: [] }
    });
    assert.equal(closed.statusCode, 409);
});

test('assigned gate staff can scan and check out their event but cannot manage it or scan others', needsDb, async () => {
    const volunteer = await User.create({
        firstName: 'Vikram',
        lastName: 'Vol',
        email: 'volunteer@example.com',
        password: 'not-used-in-tests'
    });
    const event = await makeEvent({ status: 'live', gateStaff: [volunteer._id] });
    const tier = await makeTier(event._id);
    const zone = await makeZone(event._id, { tracksExit: true, capacity: 10 });
    const ticket = await makeTicket(event._id, tier._id);
    const qrToken = qrService.generateQRToken(String(ticket._id), String(event._id), event.endTime);

    const listed = await call(organizer.listMyEvents, { user: { _id: volunteer._id } });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.payload.events, []);
    const managed = await call(organizer.getMyEvent, {
        user: { _id: volunteer._id },
        params: { eventId: String(event._id) }
    });
    assert.equal(managed.statusCode, 404);

    const foreignEvent = await makeEvent({ name: 'Other live', status: 'live', organizer: otherUserId });
    const foreignTier = await makeTier(foreignEvent._id);
    const foreignZone = await makeZone(foreignEvent._id);
    const foreignTicket = await makeTicket(foreignEvent._id, foreignTier._id);
    const foreignToken = qrService.generateQRToken(
        String(foreignTicket._id),
        String(foreignEvent._id),
        foreignEvent.endTime
    );
    const denied = await callOrganizerGate(scanTicket, {
        user: { _id: volunteer._id },
        body: { qrToken: foreignToken, zoneId: String(foreignZone._id) }
    });
    assert.equal(denied.statusCode, 404);
    assert.equal(await FoodFestCheckIn.countDocuments({ eventId: foreignEvent._id }), 0);

    const admitted = await callOrganizerGate(scanTicket, {
        user: { _id: volunteer._id },
        body: { qrToken, zoneId: String(zone._id) }
    });
    assert.equal(admitted.statusCode, 200);
    const used = await FoodFestTicket.findById(ticket._id);
    assert.equal(used.status, 'used');
    assert.equal(used.checkedInByModel, 'User');
    assert.equal(String(used.checkedInBy), String(volunteer._id));
    const admitLog = await FoodFestCheckIn.findOne({ ticketId: ticket._id, action: 'admit' });
    assert.equal(admitLog.gateStaffModel, 'User');
    assert.equal(String(admitLog.gateStaffId), String(volunteer._id));

    const checkedOut = await callOrganizerGate(checkoutTicket, {
        user: { _id: volunteer._id },
        body: { qrToken, zoneId: String(zone._id) }
    });
    assert.equal(checkedOut.statusCode, 200);
    const releaseLog = await FoodFestCheckIn.findOne({ ticketId: ticket._id, action: 'release' });
    assert.equal(releaseLog.gateStaffModel, 'User');
    assert.equal(String(releaseLog.gateStaffId), String(volunteer._id));

    await FoodFestEvent.findByIdAndUpdate(event._id, { $set: { organizerAccess: false } });
    const revoked = await callOrganizerGate(scanTicket, {
        user: { _id: volunteer._id },
        body: { qrToken, zoneId: String(zone._id) }
    });
    assert.equal(revoked.statusCode, 403);
});

test('co-organizers see attendee and bid details without contact info or revenue', needsDb, async () => {
    const coOrganizer = await User.create({
        firstName: 'Ravi',
        lastName: 'Kumar',
        email: 'co-organizer@example.com',
        password: 'not-used-in-tests'
    });
    const partner = await FoodPartner.create({
        companyName: 'Chai Point',
        email: 'partner@example.com',
        password: 'not-used-in-tests',
        mobile: '9876543210',
        address: '2 Stall Street'
    });
    const event = await makeEvent({
        coOrganizers: [coOrganizer._id],
        stats: { totalRevenue: 5000, ticketsSold: 1 }
    });
    const tier = await makeTier(event._id);
    await makeTicket(event._id, tier._id, {
        status: 'valid',
        priceAtPurchase: 500,
        paymentDetails: {
            razorpayOrderId: 'order_t1',
            razorpayPaymentId: 'pay_t1',
            razorpayAmount: 50000,
            paidAt: new Date()
        },
        refundId: 'rfnd_t1'
    });
    await FoodFestStallApplication.create({
        eventId: event._id,
        foodPartner: partner._id,
        proposedItems: [],
        position: 'Gate A',
        bidAmount: 5000,
        status: 'pending',
        paymentDetails: {
            razorpayOrderId: 'order_s1',
            razorpayPaymentId: 'pay_s1',
            razorpayAmount: 500000,
            razorpaySignature: 'sig_s1',
            paidAt: new Date()
        },
        refundId: 'rfnd_s1'
    });

    const creatorList = await call(organizer.listMyEvents);
    assert.equal(creatorList.payload.events[0].stats.totalRevenue, 5000);
    const coList = await call(organizer.listMyEvents, { user: { _id: coOrganizer._id } });
    assert.equal(coList.statusCode, 200);
    assert.equal(coList.payload.events[0].stats.totalRevenue, undefined);
    assert.equal(coList.payload.events[0].stats.ticketsSold, 1);

    const creatorDetail = await call(organizer.getMyEvent, {
        params: { eventId: String(event._id) }
    });
    assert.equal(creatorDetail.payload.event.stats.totalRevenue, 5000);
    const coDetail = await call(organizer.getMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) }
    });
    assert.equal(coDetail.statusCode, 200);
    assert.equal(coDetail.payload.event.stats.totalRevenue, undefined);
    assert.equal(coDetail.payload.summary.revenue, undefined);
    assert.equal(coDetail.payload.summary.escrow, undefined);

    const creatorTickets = await call(organizer.listMyEventTickets, {
        params: { eventId: String(event._id) }
    });
    assert.equal(creatorTickets.payload.tickets[0].user.email, buyerEmail);
    assert.equal(creatorTickets.payload.tickets[0].priceAtPurchase, 500);
    assert.equal(creatorTickets.payload.tickets[0].paymentDetails.razorpayPaymentId, 'pay_t1');
    const coTickets = await call(organizer.listMyEventTickets, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) }
    });
    assert.equal(coTickets.statusCode, 200);
    assert.equal(coTickets.payload.tickets[0].user.email, undefined);
    assert.equal(coTickets.payload.tickets[0].user.firstName, 'Asha');
    assert.equal(coTickets.payload.tickets[0].status, 'valid');
    assert.equal(coTickets.payload.tickets[0].priceAtPurchase, undefined);
    assert.equal(coTickets.payload.tickets[0].paymentDetails, undefined);
    assert.equal(coTickets.payload.tickets[0].refundId, undefined);

    const creatorStalls = await call(organizer.listMyStalls, {
        params: { eventId: String(event._id) }
    });
    assert.equal(creatorStalls.payload.stalls[0].foodPartner.email, 'partner@example.com');
    assert.equal(creatorStalls.payload.stalls[0].foodPartner.mobile, '9876543210');
    assert.equal(creatorStalls.payload.stalls[0].paymentDetails.razorpayPaymentId, 'pay_s1');
    assert.equal(creatorStalls.payload.stalls[0].refundId, 'rfnd_s1');
    const coStalls = await call(organizer.listMyStalls, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) }
    });
    assert.equal(coStalls.statusCode, 200);
    assert.equal(coStalls.payload.stalls[0].foodPartner.companyName, 'Chai Point');
    assert.equal(coStalls.payload.stalls[0].foodPartner.email, undefined);
    assert.equal(coStalls.payload.stalls[0].foodPartner.mobile, undefined);
    assert.equal(coStalls.payload.stalls[0].bidAmount, 5000);
    assert.equal(coStalls.payload.stalls[0].status, 'pending');
    assert.equal(coStalls.payload.stalls[0].position, 'Gate A');
    assert.equal(coStalls.payload.stalls[0].paymentDetails, undefined);
    assert.equal(coStalls.payload.stalls[0].refundId, undefined);

    const emailService = (await import('../src/services/email.service.js')).default;
    const realSendEmail = emailService.sendEmail;
    emailService.sendEmail = async () => {};
    let coDecision;
    try {
        coDecision = await call(organizer.decideMyStall, {
            user: { _id: coOrganizer._id },
            params: { eventId: String(event._id), appId: String(coStalls.payload.stalls[0]._id) },
            body: { decision: 'rejected', reason: 'Menu does not fit' }
        });
    } finally {
        emailService.sendEmail = realSendEmail;
    }
    assert.equal(coDecision.statusCode, 200);
    assert.equal(coDecision.payload.application.foodPartner.companyName, 'Chai Point');
    assert.equal(coDecision.payload.application.foodPartner.email, undefined);
    assert.equal(coDecision.payload.application.foodPartner.mobile, undefined);
    assert.equal(coDecision.payload.application.paymentDetails, undefined);
    assert.equal(coDecision.payload.application.refundId, undefined);

    const creatorSummary = await call(organizer.getMyEventSummary, {
        params: { eventId: String(event._id) }
    });
    assert.equal(creatorSummary.payload.summary.revenue, 500);
    assert.ok(creatorSummary.payload.summary.escrow !== undefined);
    const coSummary = await call(organizer.getMyEventSummary, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(event._id) }
    });
    assert.equal(coSummary.statusCode, 200);
    assert.equal(coSummary.payload.summary.revenue, undefined);
    assert.equal(coSummary.payload.summary.escrow, undefined);
    assert.equal(coSummary.payload.summary.totalTickets, 1);
});

test('co-organizers can publish and go live but only the creator can complete or cancel', needsDb, async () => {
    const coOrganizer = await User.create({
        firstName: 'Ravi',
        lastName: 'Kumar',
        email: 'co-organizer@example.com',
        password: 'not-used-in-tests'
    });
    const draft = await makeEvent({ name: 'Team draft', coOrganizers: [coOrganizer._id] });
    await makeTier(draft._id);

    const published = await call(organizer.publishMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(draft._id) }
    });
    assert.equal(published.statusCode, 200);
    assert.equal(published.payload.event.status, 'published');
    assert.equal(published.payload.event.stats?.totalRevenue, undefined);

    const running = await makeEvent({
        name: 'Team live',
        status: 'published',
        coOrganizers: [coOrganizer._id],
        startTime: at(-10),
        endTime: at(180)
    });
    const live = await call(organizer.goLiveMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(running._id) }
    });
    assert.equal(live.statusCode, 200);
    assert.equal(live.payload.event.status, 'live');
    assert.equal(live.payload.event.stats?.totalRevenue, undefined);

    const deniedComplete = await call(organizer.completeMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(running._id) }
    });
    assert.equal(deniedComplete.statusCode, 403);
    assert.equal((await FoodFestEvent.findById(running._id)).status, 'live');

    const deniedCancel = await call(organizer.cancelMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(running._id) },
        body: { reason: 'Team decision to cancel' }
    });
    assert.equal(deniedCancel.statusCode, 403);
    assert.equal((await FoodFestEvent.findById(running._id)).status, 'live');

    const creatorComplete = await call(organizer.completeMyEvent, {
        params: { eventId: String(running._id) }
    });
    assert.equal(creatorComplete.statusCode, 200);
    assert.equal(creatorComplete.payload.event.status, 'completed');

    const cancelTarget = await makeEvent({
        name: 'Team cancel',
        status: 'published',
        coOrganizers: [coOrganizer._id]
    });
    const coCancel = await call(organizer.cancelMyEvent, {
        user: { _id: coOrganizer._id },
        params: { eventId: String(cancelTarget._id) },
        body: { reason: 'Team decision to cancel' }
    });
    assert.equal(coCancel.statusCode, 403);
    const creatorCancel = await call(organizer.cancelMyEvent, {
        params: { eventId: String(cancelTarget._id) },
        body: { reason: 'Creator decision to cancel' }
    });
    assert.equal(creatorCancel.statusCode, 200);
    assert.equal(creatorCancel.payload.event.status, 'cancelled');
});
