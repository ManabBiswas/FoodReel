/**
 * DB-backed regression: escrow accrual (Phase 1b).
 *
 * The ledger is append-only and derived. These tests lock the rules that keep
 * it honest:
 *  - one credit per settled ticket/stall, in captured paise
 *  - webhook/verify replays never double count
 *  - a refund reverses only money that was credited
 *  - late captures and duplicate captures never push escrow negative
 *  - only a completed event makes the balance releasable
 *  - ledger rows block event deletion
 *
 * Uses MongoMemoryReplSet like the other FoodFest DB tests; skips cleanly when
 * the binary cannot start.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'escrow-test-secret';
delete process.env.EMAIL_USER;
delete process.env.EMAIL_PASS;

const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);

let mongoServer;
let connected = false;
let unavailableReason = 'database not started';

try {
    const { MongoMemoryReplSet } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_escrow_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[foodfest.escrow.db] skipping: ${unavailableReason}`);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const needsDb = { skip: connected ? false : unavailableReason };

const paymentService = (await import('../src/services/payment.service.js')).default;
const qrService = (await import('../src/services/foodfest.qr.service.js')).default;
const { finalizeTicketPayment, refundUnfinalisedTicket } = await import('../src/services/foodfest.ticket.service.js');
const { finalizeStallPayment, refundUnfinalisedStall } = await import('../src/services/foodfest.stall.service.js');
const { getEventEscrow } = await import('../src/services/foodfest.escrow.service.js');
const FoodFestTicket = (await import('../src/models/FoodFestTicket.model.js')).default;
const FoodFestTier = (await import('../src/models/FoodFestTier.model.js')).default;
const FoodFestEvent = (await import('../src/models/FoodFestEvent.model.js')).default;
const FoodFestStallApplication = (await import('../src/models/FoodFestStallApplication.model.js')).default;
const FoodFestEscrowEntry = (await import('../src/models/FoodFestEscrowEntry.model.js')).default;
const organizer = await import('../src/controllers/foodfest/organizer.controller.js');
const eventAdmin = await import('../src/controllers/foodfest/event.admin.controller.js');

// Transactions use mongod's 5ms lock timeout. On a fresh database the async
// index builds hold a catalog lock, so wait for them once before any test.
if (connected) {
    await Promise.all([
        FoodFestTicket.init(),
        FoodFestTier.init(),
        FoodFestEvent.init(),
        FoodFestStallApplication.init(),
        FoodFestEscrowEntry.init()
    ]);
}

const originalQRImage = qrService.createQRImage;
qrService.createQRImage = async () => 'https://img.test/qr.png';

const originalRefund = paymentService.refundPayment;
const originalListRefunds = paymentService.listRefunds;
let refundCalls = [];

paymentService.refundPayment = async (paymentId, amount) => {
    refundCalls.push([paymentId, amount]);
    return { success: true, refund: { id: `rfnd_${paymentId}`, amount } };
};
paymentService.listRefunds = async () => ({ success: true, items: [] });

after(() => {
    qrService.createQRImage = originalQRImage;
    paymentService.refundPayment = originalRefund;
    paymentService.listRefunds = originalListRefunds;
});

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([
        FoodFestEscrowEntry.deleteMany({}),
        FoodFestTicket.deleteMany({}),
        FoodFestTier.deleteMany({}),
        FoodFestStallApplication.deleteMany({}),
        FoodFestEvent.deleteMany({})
    ]);
    refundCalls = [];
});

const base = Date.now();
const makeEvent = (over = {}) => FoodFestEvent.create({
    name: 'Escrow Fest',
    venue: { address: '1 Main Street', city: 'Pune' },
    startTime: new Date(base + 86400_000),
    endTime: new Date(base + 2 * 86400_000),
    salesStart: new Date(base - 86400_000),
    salesEnd: new Date(base + 86400_000),
    status: 'published',
    organizerType: 'user',
    organizer: new mongoose.Types.ObjectId(),
    organizerAccess: true,
    ...over
});

const makeTier = (eventId, over = {}) => FoodFestTier.create({
    eventId,
    name: 'GA',
    price: 500,
    quantity: 10,
    reserved: 1,
    ...over
});

const makeTicket = (eventId, over = {}) => FoodFestTicket.create({
    eventId,
    tierId: new mongoose.Types.ObjectId(),
    user: new mongoose.Types.ObjectId(),
    status: 'pending_payment',
    priceAtPurchase: 500,
    currency: 'INR',
    paymentDetails: {
        razorpayOrderId: `order_${new mongoose.Types.ObjectId()}`,
        razorpayAmount: 50000
    },
    ...over
});

const call = async (handler, { user, params = {}, body = {} } = {}) => {
    let statusCode = 200;
    let payload;
    const res = {
        status(code) { statusCode = code; return this; },
        json(value) { payload = value; return this; }
    };
    await handler({ user, params, body }, res);
    return { statusCode, payload };
};

const entriesFor = (eventId) => FoodFestEscrowEntry.find({ eventId }).lean();

test('a finalised ticket credits the organizer in captured paise, once', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    const orderId = ticket.paymentDetails.razorpayOrderId;

    const first = await finalizeTicketPayment(orderId, 'pay_ticket_1', 'sig');
    assert.equal(first.success, true, first.message);

    const entries = await entriesFor(event._id);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'ticket_sale');
    assert.equal(entries[0].amountPaise, 50000, 'the gateway amount is authoritative');
    assert.equal(entries[0].sourceType, 'ticket');
    assert.equal(String(entries[0].sourceId), String(ticket._id));
    assert.equal(String(entries[0].organizer), String(event.organizer));
    assert.equal(entries[0].organizerType, 'user');

    // A webhook/verify replay must heal, not double count.
    const second = await finalizeTicketPayment(orderId, 'pay_ticket_1', 'sig');
    assert.equal(second.success, true);
    assert.equal(second.alreadyFinalised, true);
    assert.equal(await FoodFestEscrowEntry.countDocuments({ eventId: event._id }), 1);
});

test('a refunded sale is reversed so collected - refunded === net', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    await finalizeTicketPayment(ticket.paymentDetails.razorpayOrderId, 'pay_ticket_2', 'sig');

    // Event cancellation queues valid tickets for refund; the sweeper calls the
    // refund service with that snapshot.
    await FoodFestTicket.updateOne({ _id: ticket._id }, { $set: { status: 'refund_pending' } });
    const pending = await FoodFestTicket.findById(ticket._id).lean();

    const result = await refundUnfinalisedTicket(pending, 'pay_ticket_2');
    assert.equal(result.refunded, true);
    assert.equal(refundCalls.length, 1);

    const escrow = await getEventEscrow(event, { includeEntries: true });
    assert.equal(escrow.collectedPaise, 50000);
    assert.equal(escrow.refundedPaise, 50000);
    assert.equal(escrow.netPaise, 0);
    assert.equal(
        escrow.collectedPaise - escrow.refundedPaise,
        escrow.netPaise,
        'the invariant must hold by construction'
    );
    const reversal = escrow.entries.find((entry) => entry.kind === 'ticket_refund');
    assert.ok(reversal);
    assert.equal(reversal.amountPaise, -50000);
    assert.equal(reversal.refundId, 'rfnd_pay_ticket_2');
    assert.equal((await FoodFestTicket.findById(ticket._id).lean()).status, 'refunded');
});

test('a late capture is refunded with no ledger row, never a negative balance', needsDb, async () => {
    const event = await makeEvent();
    const ticket = await makeTicket(event._id, { status: 'expired' });

    const result = await finalizeTicketPayment(
        ticket.paymentDetails.razorpayOrderId,
        'pay_late',
        'sig'
    );

    assert.equal(result.success, false);
    assert.equal(result.code, 'TICKET_EXPIRED');
    assert.equal(result.refunded, true);
    assert.equal(await FoodFestEscrowEntry.countDocuments({ eventId: event._id }), 0);

    const escrow = await getEventEscrow(event);
    assert.equal(escrow.netPaise, 0);
});

test('a duplicate capture refunds the extra money without debiting the sale', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    const orderId = ticket.paymentDetails.razorpayOrderId;
    await finalizeTicketPayment(orderId, 'pay_settled', 'sig');

    const result = await finalizeTicketPayment(
        orderId,
        'pay_duplicate',
        null,
        null,
        { amount: 50000, currency: 'INR' }
    );

    assert.equal(result.success, true);
    assert.equal(result.duplicateRefunded, true);
    assert.equal(refundCalls.length, 1);
    assert.equal(await FoodFestEscrowEntry.countDocuments({ eventId: event._id }), 1);

    const escrow = await getEventEscrow(event);
    assert.equal(escrow.netPaise, 50000, 'the settled sale is untouched by the extra refund');
});

test('a paid stall credits and refunds exactly like a ticket', needsDb, async () => {
    const event = await makeEvent();
    const application = await FoodFestStallApplication.create({
        eventId: event._id,
        foodPartner: new mongoose.Types.ObjectId(),
        bidAmount: 1500,
        status: 'payment_pending',
        paymentExpiresAt: new Date(base + 3600_000),
        paymentDetails: {
            razorpayOrderId: 'order_stall_1',
            razorpayAmount: 150000
        }
    });

    const paid = await finalizeStallPayment('order_stall_1', 'pay_stall_1');
    assert.equal(paid.success, true);

    const credit = await FoodFestEscrowEntry.findOne({ eventId: event._id, kind: 'stall_fee' }).lean();
    assert.ok(credit);
    assert.equal(credit.amountPaise, 150000);
    assert.equal(credit.sourceType, 'stall');
    assert.equal(String(credit.sourceId), String(application._id));

    // Replay does not double count.
    await finalizeStallPayment('order_stall_1', 'pay_stall_1');
    assert.equal(await FoodFestEscrowEntry.countDocuments({ eventId: event._id }), 1);

    // Cancellation queues the paid stall; the refund reverses the credit.
    await FoodFestStallApplication.updateOne(
        { _id: application._id },
        { $set: { status: 'refund_pending' } }
    );
    const pending = await FoodFestStallApplication.findById(application._id).lean();
    const refunded = await refundUnfinalisedStall(pending, 'pay_stall_1');
    assert.equal(refunded.refunded, true);

    const escrow = await getEventEscrow(event);
    assert.equal(escrow.collectedPaise, 150000);
    assert.equal(escrow.refundedPaise, 150000);
    assert.equal(escrow.netPaise, 0);
});

test('an expired stall payment refunds without touching escrow', needsDb, async () => {
    const event = await makeEvent();
    const application = await FoodFestStallApplication.create({
        eventId: event._id,
        foodPartner: new mongoose.Types.ObjectId(),
        bidAmount: 1500,
        status: 'expired',
        paymentDetails: {
            razorpayOrderId: 'order_stall_late',
            razorpayAmount: 150000
        }
    });

    const refunded = await refundUnfinalisedStall(application, 'pay_stall_late');
    assert.equal(refunded.refunded, true);
    assert.equal(await FoodFestEscrowEntry.countDocuments({ eventId: event._id }), 0);
});

test('only a completed event makes the balance releasable', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    await finalizeTicketPayment(ticket.paymentDetails.razorpayOrderId, 'pay_ticket_3', 'sig');

    const accruing = await getEventEscrow(event);
    assert.equal(accruing.heldPaise, 50000);
    assert.equal(accruing.releasablePaise, 0);
    assert.equal(accruing.netPaise, 50000);

    event.status = 'completed';
    await event.save();

    const completed = await getEventEscrow(event);
    assert.equal(completed.heldPaise, 0);
    assert.equal(completed.releasablePaise, 50000);
});

test('an admin-hosted event keeps its organizer attribution', needsDb, async () => {
    const adminId = new mongoose.Types.ObjectId();
    const event = await makeEvent({ organizerType: 'admin', organizer: adminId });
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    await finalizeTicketPayment(ticket.paymentDetails.razorpayOrderId, 'pay_admin_event', 'sig');

    const credit = await FoodFestEscrowEntry.findOne({ eventId: event._id }).lean();
    assert.equal(credit.organizerType, 'admin');
    assert.equal(String(credit.organizer), String(adminId));
});

test('the organizer summary carries the escrow totals', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    await finalizeTicketPayment(ticket.paymentDetails.razorpayOrderId, 'pay_summary', 'sig');

    const { statusCode, payload } = await call(organizer.getMyEventSummary, {
        user: { _id: event.organizer },
        params: { eventId: String(event._id) }
    });

    assert.equal(statusCode, 200);
    assert.equal(payload.summary.escrow.heldPaise, 50000);
    assert.equal(payload.summary.escrow.releasablePaise, 0);
});

test('both escrow endpoints validate the event id and expose entries', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    await finalizeTicketPayment(ticket.paymentDetails.razorpayOrderId, 'pay_routes', 'sig');

    const own = await call(organizer.getMyEventEscrow, {
        user: { _id: event.organizer },
        params: { eventId: String(event._id) }
    });
    assert.equal(own.statusCode, 200);
    assert.equal(own.payload.escrow.entries.length, 1);

    const admin = await call(eventAdmin.getEventEscrow, {
        params: { eventId: String(event._id) }
    });
    assert.equal(admin.statusCode, 200);
    assert.equal(admin.payload.escrow.entries.length, 1);
    assert.equal(admin.payload.escrow.netPaise, 50000);
});

test('deleteEvent refuses to orphan escrow ledger rows', needsDb, async () => {
    const event = await makeEvent();
    const tier = await makeTier(event._id);
    const ticket = await makeTicket(event._id, { tierId: tier._id });
    await finalizeTicketPayment(ticket.paymentDetails.razorpayOrderId, 'pay_delete', 'sig');
    await FoodFestTicket.deleteMany({ eventId: event._id });
    await FoodFestTier.deleteMany({ eventId: event._id });

    const { statusCode, payload } = await call(eventAdmin.deleteEvent, {
        params: { eventId: String(event._id) }
    });

    assert.equal(statusCode, 409);
    assert.match(payload.message, /escrow ledger/i);
    assert.ok(await FoodFestEvent.findById(event._id), 'the event must still exist');
    assert.equal(await FoodFestEscrowEntry.countDocuments({ eventId: event._id }), 1);
});

test('the escrow routes mount event id validation', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const routeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/routes/foodfest');

    const organizerRoutes = fs.readFileSync(path.join(routeDir, 'organizer.routes.js'), 'utf8');
    assert.match(
        organizerRoutes,
        /router\.get\('\/events\/:eventId\/escrow', eventIdParams, getMyEventEscrow\)/
    );

    const adminRoutes = fs.readFileSync(path.join(routeDir, 'admin.routes.js'), 'utf8');
    assert.match(
        adminRoutes,
        /router\.get\('\/events\/:eventId\/escrow', isAdmin, eventIdParams, getEventEscrow\)/
    );
});
