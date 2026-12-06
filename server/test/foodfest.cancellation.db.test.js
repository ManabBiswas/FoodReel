/**
 * DB regression for event cancellation: the event must flip once, paid unused
 * tickets must queue for refund, pending payments must be cancelled so the
 * webhook cannot turn them valid, and used tickets must stay used.
 *
 * Also covers the repair path: a payment verification already in flight when
 * the cancel ran can leave a valid ticket behind. The sweeper must re-queue it.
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
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_cancellation_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[foodfest.cancellation.db] skipping: ${unavailableReason}`);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const needsDb = { skip: connected ? false : unavailableReason };

const FoodFestEvent = (await import('../src/models/FoodFestEvent.model.js')).default;
const FoodFestTicket = (await import('../src/models/FoodFestTicket.model.js')).default;
const { cancelEventAndQueueRefunds } = await import('../src/services/foodfest.cancellation.service.js');
const { sweepOnce } = await import('../src/services/foodfest.sweeper.js');

const oid = () => new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;

const makeEvent = (over = {}) => FoodFestEvent.create({
    name: 'Night Market',
    venue: { address: '1 Main Street', city: 'Pune' },
    startTime: new Date(Date.now() + DAY),
    endTime: new Date(Date.now() + DAY + 4 * 60 * 60 * 1000),
    salesStart: new Date(Date.now() - DAY),
    salesEnd: new Date(Date.now() + DAY),
    status: 'published',
    organizer: oid(),
    ...over
});

const makeTicket = (event, over = {}) => FoodFestTicket.create({
    eventId: event._id,
    tierId: oid(),
    user: oid(),
    status: 'valid',
    priceAtPurchase: 500,
    ...over
});

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([
        FoodFestEvent.deleteMany({}),
        FoodFestTicket.deleteMany({})
    ]);
});

test('cancelling queues paid unused tickets and cancels unpaid ones', needsDb, async () => {
    const event = await makeEvent();
    const valid = await makeTicket(event, { status: 'valid' });
    const used = await makeTicket(event, { status: 'used' });
    const pending = await makeTicket(event, { status: 'pending_payment' });

    const result = await cancelEventAndQueueRefunds({
        eventId: event._id,
        by: 'organizer',
        reason: 'Severe weather warning'
    });

    assert.equal(result.ok, true);
    assert.equal(result.refunding, 1);
    assert.equal(result.cancelledPending, 1);

    const stored = await FoodFestEvent.findById(event._id).lean();
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.cancelledBy, 'organizer');
    assert.equal(stored.cancellationReason, 'Severe weather warning');

    assert.equal((await FoodFestTicket.findById(valid._id).lean()).status, 'refund_pending');
    assert.equal((await FoodFestTicket.findById(pending._id).lean()).status, 'cancelled');
    assert.equal((await FoodFestTicket.findById(used._id).lean()).status, 'used', 'attended tickets are not refunded');
});

test('a completed event cannot be cancelled and its tickets are untouched', needsDb, async () => {
    const event = await makeEvent({ status: 'completed' });
    const valid = await makeTicket(event);

    const result = await cancelEventAndQueueRefunds({
        eventId: event._id,
        by: 'admin',
        reason: 'Requested after the event ended'
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal((await FoodFestEvent.findById(event._id).lean()).status, 'completed');
    assert.equal((await FoodFestTicket.findById(valid._id).lean()).status, 'valid');
});

test('the sweeper re-queues a valid ticket left by an in-flight payment', needsDb, async () => {
    const event = await makeEvent({
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelledBy: 'admin',
        cancellationReason: 'Venue closed'
    });
    // No payment id: this keeps the refund drain off the gateway. The repair
    // path itself is what this test asserts.
    const late = await makeTicket(event, { status: 'valid' });

    const result = await sweepOnce();

    assert.equal(result.queued, 1);
    assert.equal((await FoodFestTicket.findById(late._id).lean()).status, 'refund_pending');
});
