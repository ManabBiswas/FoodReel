/**
 * DB-backed regression for audit Must-fix #7: on a standalone mongod (no
 * transactions) the sweeper marked a ticket expired and decremented
 * tier.reserved as two separate writes. A crash in between leaked the seat
 * forever, and nothing repaired it.
 *
 * Runs on MongoMemoryServer (standalone, not a replica set) because that is
 * the deployment where the two writes are not atomic.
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
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_sweeper_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[foodfest.sweeper.db] skipping: ${unavailableReason}`);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const needsDb = { skip: connected ? false : unavailableReason };

const FoodFestTier = (await import('../src/models/FoodFestTier.model.js')).default;
const FoodFestTicket = (await import('../src/models/FoodFestTicket.model.js')).default;
const { sweepOnce } = await import('../src/services/foodfest.sweeper.js');
const { supportsTransactions } = await import('../src/services/transactionSupport.js');

const oid = () => new mongoose.Types.ObjectId();

const makeTier = (over = {}) => FoodFestTier.create({
    eventId: oid(),
    name: 'General Admission',
    price: 500,
    quantity: 10,
    active: true,
    ...over
});

const makeTicket = (tier, over = {}) => FoodFestTicket.create({
    eventId: tier.eventId,
    tierId: tier._id,
    user: oid(),
    status: 'pending_payment',
    priceAtPurchase: 500,
    ...over
});

// Bypass mongoose timestamps so the sweeper sees a genuinely old ticket.
const ageTicket = (ticketId) => FoodFestTicket.collection.updateOne(
    { _id: ticketId },
    { $set: { createdAt: new Date(Date.now() - 20 * 60 * 1000) } }
);

const reservedOf = async (tierId) =>
    (await FoodFestTier.findById(tierId).lean()).reserved;

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([
        FoodFestTicket.deleteMany({}),
        FoodFestTier.deleteMany({})
    ]);
});

test('the suite runs without transactions (the risky deployment)', needsDb, async () => {
    assert.equal(await supportsTransactions(), false);
});

test('a stale pending ticket expires and returns its seat', needsDb, async () => {
    const tier = await makeTier({ reserved: 1 });
    const ticket = await makeTicket(tier);
    await ageTicket(ticket._id);

    const result = await sweepOnce();

    assert.equal(result.expired, 1);
    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'expired');
    assert.ok(!stored.seatReleasePending, 'the repair flag is cleared');
    assert.equal(await reservedOf(tier._id), 0);
});

test('a crash after expiry is repaired on the next sweep', needsDb, async () => {
    // reserved=2: this ticket's seat plus one genuine live reservation.
    const tier = await makeTier({ reserved: 2 });
    const ticket = await makeTicket(tier, { status: 'expired', seatReleasePending: true });

    const first = await sweepOnce();

    assert.equal(first.repaired, 1);
    assert.equal(await reservedOf(tier._id), 1);
    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.ok(!stored.seatReleasePending);

    await sweepOnce();
    assert.equal(await reservedOf(tier._id), 1, 'a second sweep must not release another seat');
});

test('a crash after the decrement does not decrement twice', needsDb, async () => {
    // reserved=1 belongs to another ticket; this ticket's id is already in the
    // tier's release memory, meaning its seat was returned before the crash.
    const tier = await makeTier({ reserved: 1 });
    const ticket = await makeTicket(tier, { status: 'expired', seatReleasePending: true });
    await FoodFestTier.updateOne(
        { _id: tier._id },
        { $addToSet: { releasedTicketIds: ticket._id } }
    );

    await sweepOnce();

    assert.equal(await reservedOf(tier._id), 1);
    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.ok(!stored.seatReleasePending);
});

test('historical expired tickets without the flag are left alone', needsDb, async () => {
    const tier = await makeTier({ reserved: 1 });
    const ticket = await makeTicket(tier, { status: 'expired' });

    await sweepOnce();

    assert.equal(await reservedOf(tier._id), 1);
    assert.equal((await FoodFestTicket.findById(ticket._id).lean()).status, 'expired');
});
