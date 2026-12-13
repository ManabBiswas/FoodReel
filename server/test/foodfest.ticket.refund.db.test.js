/**
 * DB-backed regression: a ticket that expired before its payment was confirmed
 * must be refunded, not reported as successfully finalised.
 *
 * The 15-minute sweeper can expire a pending_payment ticket while the customer
 * is still in Razorpay checkout. When payment.captured then arrives (verify
 * endpoint or webhook), the claim misses because the ticket is no longer
 * pending_payment. Previously the finaliser treated "a ticket exists" as
 * success, so the buyer got a 200 "already verified" with an expired ticket
 * and the captured money stayed with the gateway.
 *
 * The first test also runs verifyTicketPaymentBinding, because the verify
 * controller calls it BEFORE the finaliser — a binding that rejects terminal
 * statuses would make the refund path unreachable in production even though
 * this service works when called directly.
 *
 * Uses MongoMemoryReplSet like db.integration.test.js. If the binary cannot
 * start the file skips cleanly, so an offline CI run stays green.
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
    const { MongoMemoryReplSet } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[foodfest.ticket.refund.db] skipping: ${unavailableReason}`);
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
const { finalizeTicketPayment } = await import('../src/services/foodfest.ticket.service.js');
const { verifyTicketPaymentBinding } = await import('../src/services/payment.verification.js');
const FoodFestTicket = (await import('../src/models/FoodFestTicket.model.js')).default;
const FoodFestEvent = (await import('../src/models/FoodFestEvent.model.js')).default;
const FoodFestTier = (await import('../src/models/FoodFestTier.model.js')).default;

// Transactions use mongod's 5ms lock timeout. On a fresh database, the model's
// async index builds hold a catalog lock and every transactional claim fails
// with LockTimeout/WriteConflict. Wait for them once before any test runs.
if (connected) {
    await FoodFestTicket.init();
}

const originalRefund = paymentService.refundPayment;
const originalListRefunds = paymentService.listRefunds;
let refundCalls = [];
let refundImpl = async (paymentId, amount) => ({
    success: true,
    refund: { id: `rfnd_${paymentId}`, amount }
});
let listRefundsImpl = async () => ({ success: true, items: [] });

beforeEach(async () => {
    if (!connected) return;
    await FoodFestTicket.deleteMany({});
    refundCalls = [];
    refundImpl = async (paymentId, amount) => ({
        success: true,
        refund: { id: `rfnd_${paymentId}`, amount }
    });
    listRefundsImpl = async () => ({ success: true, items: [] });
    paymentService.refundPayment = async (...args) => {
        refundCalls.push(args);
        return refundImpl(...args);
    };
    paymentService.listRefunds = async (...args) => listRefundsImpl(...args);
});

after(() => {
    paymentService.refundPayment = originalRefund;
    paymentService.listRefunds = originalListRefunds;
});

const makeTicket = (over = {}) => FoodFestTicket.create({
    eventId: new mongoose.Types.ObjectId(),
    tierId: new mongoose.Types.ObjectId(),
    user: new mongoose.Types.ObjectId(),
    status: 'expired',
    priceAtPurchase: 500,
    currency: 'INR',
    // An expired ticket never had its payment id recorded: that only happened
    // on a successful finalisation, which is exactly what never ran.
    paymentDetails: {
        razorpayOrderId: `order_${new mongoose.Types.ObjectId()}`,
        razorpayAmount: 50000
    },
    ...over
});

const orderIdOf = (ticket) => ticket.paymentDetails.razorpayOrderId;
const paymentIdFor = (ticket) => `pay_${ticket._id}`;

test('expired ticket: binding passes, finalisation refunds exactly once, payment id is kept', needsDb, async () => {
    const ticket = await makeTicket();
    const orderId = orderIdOf(ticket);
    const paymentId = paymentIdFor(ticket);

    // The verify controller runs this before the finaliser. Terminal states
    // must not be rejected here or the refund path is unreachable.
    const binding = verifyTicketPaymentBinding({
        ticket,
        razorpayOrderId: orderId,
        gatewayPayment: {
            id: paymentId,
            order_id: orderId,
            amount: 50000,
            currency: 'INR',
            status: 'captured'
        }
    });
    assert.equal(binding.ok, true, binding.message);

    const first = await finalizeTicketPayment(orderId, paymentId, 'sig');

    assert.equal(first.success, false, 'a paid-but-expired ticket is not a success');
    assert.equal(first.code, 'TICKET_EXPIRED');
    assert.equal(first.refunded, true);
    assert.equal(first.refundId, `rfnd_${paymentId}`);
    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0][0], paymentId);
    assert.equal(refundCalls[0][1], 500, 'the captured amount is refunded in rupees');

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'refunded');
    assert.equal(stored.refundId, `rfnd_${paymentId}`);
    assert.ok(stored.refundedAt instanceof Date);
    assert.equal(
        stored.paymentDetails.razorpayPaymentId,
        paymentId,
        'the payment id must survive for retries and support'
    );
    assert.equal(stored.refundClaimedAt, undefined, 'the claim lock is released');

    const second = await finalizeTicketPayment(orderId, paymentId, 'sig');
    assert.equal(second.success, false);
    assert.equal(second.code, 'TICKET_REFUNDED');
    assert.equal(second.refunded, true);
    assert.equal(second.refundId, `rfnd_${paymentId}`);
    assert.equal(refundCalls.length, 1, 'a retry must never refund twice');
});

test('expired ticket: a gateway failure stays retryable and keeps the payment id', needsDb, async () => {
    const ticket = await makeTicket();
    const orderId = orderIdOf(ticket);
    const paymentId = paymentIdFor(ticket);

    refundImpl = async () => { throw new Error('gateway down'); };
    const failed = await finalizeTicketPayment(orderId, paymentId, 'sig');

    assert.equal(failed.success, false);
    assert.equal(failed.code, 'TICKET_EXPIRED');
    assert.equal(failed.refunded, false);
    assert.equal(failed.retryable, true, 'the webhook must retry a failed auto-refund');

    const afterFailure = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(afterFailure.status, 'expired', 'a failed refund must stay retryable');
    assert.equal(afterFailure.refundedAt, undefined);
    assert.equal(afterFailure.refundClaimedAt, undefined, 'the lock is released for a retry');
    assert.equal(
        afterFailure.paymentDetails.razorpayPaymentId,
        paymentId,
        'the payment id is needed to retry the refund'
    );

    refundImpl = async (pid, amount) => ({ success: true, refund: { id: `rfnd_retry_${pid}`, amount } });
    const retried = await finalizeTicketPayment(orderId, paymentId, 'sig');

    assert.equal(retried.refunded, true);
    assert.equal(refundCalls.length, 2);
    assert.equal((await FoodFestTicket.findById(ticket._id).lean()).status, 'refunded');
});

test('expired ticket: a stale claim from a crashed process can be taken over', needsDb, async () => {
    const ticket = await makeTicket({
        refundClaimedAt: new Date(Date.now() - 11 * 60 * 1000)
    });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentIdFor(ticket), 'sig');

    assert.equal(result.refunded, true, 'a claim older than the TTL must not block the refund');
    assert.equal(refundCalls.length, 1);
    assert.equal((await FoodFestTicket.findById(ticket._id).lean()).status, 'refunded');
});

test('expired ticket: a stale takeover adopts a refund the gateway already processed', needsDb, async () => {
    const paymentId = 'pay_already_refunded';
    const ticket = await makeTicket({
        refundClaimedAt: new Date(Date.now() - 11 * 60 * 1000),
        paymentDetails: {
            razorpayOrderId: `order_${new mongoose.Types.ObjectId()}`,
            razorpayPaymentId: paymentId,
            razorpayAmount: 50000
        }
    });

    listRefundsImpl = async () => ({
        success: true,
        items: [{ id: 'rfnd_already_done', status: 'processed', notes: { ticketId: String(ticket._id) } }]
    });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentId, 'sig');

    assert.equal(result.refunded, true);
    assert.equal(result.refundId, 'rfnd_already_done');
    assert.equal(refundCalls.length, 0, 'a refund that already moved must not be issued again');

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'refunded');
    assert.equal(stored.refundId, 'rfnd_already_done');
    assert.equal(stored.refundClaimedAt, undefined);
});

test('expired ticket: a pending gateway refund is not duplicated', needsDb, async () => {
    const paymentId = 'pay_pending_refund';
    const ticket = await makeTicket({
        refundClaimedAt: new Date(Date.now() - 11 * 60 * 1000),
        paymentDetails: {
            razorpayOrderId: `order_${new mongoose.Types.ObjectId()}`,
            razorpayPaymentId: paymentId,
            razorpayAmount: 50000
        }
    });

    listRefundsImpl = async () => ({
        success: true,
        items: [{ id: 'rfnd_pending', status: 'pending' }]
    });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentId, 'sig');

    assert.equal(result.refunded, false);
    assert.equal(result.retryable, true);
    assert.equal(refundCalls.length, 0, 'a refund already in flight must not be issued again');

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'expired', 'a pending refund is not settled yet');
    assert.ok(stored.refundClaimedAt instanceof Date, 'the claim is held while the gateway processes');
});

test('expired ticket: a failed gateway refund is retried', needsDb, async () => {
    const paymentId = 'pay_failed_refund';
    const ticket = await makeTicket({
        refundClaimedAt: new Date(Date.now() - 11 * 60 * 1000),
        paymentDetails: {
            razorpayOrderId: `order_${new mongoose.Types.ObjectId()}`,
            razorpayPaymentId: paymentId,
            razorpayAmount: 50000
        }
    });

    listRefundsImpl = async () => ({
        success: true,
        items: [{ id: 'rfnd_failed', status: 'failed' }]
    });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentId, 'sig');

    assert.equal(result.refunded, true);
    assert.equal(refundCalls.length, 1, 'a failed refund moved no money, so it is safe to retry');
    assert.equal((await FoodFestTicket.findById(ticket._id).lean()).status, 'refunded');
});

test('expired ticket: a refund-listing failure fails closed', needsDb, async () => {
    const paymentId = 'pay_list_down';
    const ticket = await makeTicket({
        refundClaimedAt: new Date(Date.now() - 11 * 60 * 1000),
        paymentDetails: {
            razorpayOrderId: `order_${new mongoose.Types.ObjectId()}`,
            razorpayPaymentId: paymentId,
            razorpayAmount: 50000
        }
    });

    listRefundsImpl = async () => { throw new Error('gateway list down'); };

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentId, 'sig');

    assert.equal(result.refunded, false);
    assert.equal(result.retryable, true);
    assert.equal(refundCalls.length, 0, 'without a listing we cannot prove no refund exists');

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'expired');
    assert.equal(stored.refundClaimedAt, undefined, 'the lock is released for a later retry');
});

test('already valid ticket: idempotent success, no refund call', needsDb, async () => {
    const ticket = await makeTicket({ status: 'valid' });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentIdFor(ticket), 'sig');

    assert.equal(result.success, true);
    assert.equal(result.alreadyFinalised, true);
    assert.equal(result.retryable, undefined, 'settled money needs no webhook retry');
    assert.equal(refundCalls.length, 0, 'money already settled must not be refunded');
});

test('webhook amount mismatch refunds the captured amount and never validates', needsDb, async () => {
    const ticket = await makeTicket({ status: 'pending_payment' });
    const paymentId = paymentIdFor(ticket);

    const result = await finalizeTicketPayment(
        orderIdOf(ticket), paymentId, null, null,
        { amount: 100, currency: 'INR' } // ₹1 captured against a ₹500 ticket
    );

    assert.equal(result.success, false);
    assert.equal(result.code, 'AMOUNT_MISMATCH');
    assert.equal(result.refunded, true);
    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0][1], 1, 'the captured ₹1 is what gets refunded');
    assert.equal((await FoodFestTicket.findById(ticket._id).lean()).status, 'refunded');
});

test('a second capture on a valid ticket is refunded without touching the ticket', needsDb, async () => {
    const ticket = await makeTicket({
        status: 'valid',
        paymentDetails: {
            razorpayOrderId: `order_${new mongoose.Types.ObjectId()}`,
            razorpayPaymentId: 'pay_settled_first',
            razorpayAmount: 50000
        }
    });

    const result = await finalizeTicketPayment(
        orderIdOf(ticket), 'pay_second_capture', null, null,
        { amount: 50000, currency: 'INR' }
    );

    assert.equal(result.success, true);
    assert.equal(result.alreadyFinalised, true);
    assert.equal(result.duplicateRefunded, true);
    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0][0], 'pay_second_capture');

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'valid', 'the settled ticket is untouched');
    assert.equal(stored.paymentDetails.razorpayPaymentId, 'pay_settled_first');
    assert.equal(stored.duplicateRefundId, 'rfnd_pay_second_capture');

    // Redelivery of the same second capture must not refund twice.
    const again = await finalizeTicketPayment(
        orderIdOf(ticket), 'pay_second_capture', null, null,
        { amount: 50000, currency: 'INR' }
    );
    assert.equal(again.duplicateRefunded, true);
    assert.equal(refundCalls.length, 1);
});

test('a payment finalising after completion refunds instead of validating', needsDb, async () => {
    const now = Date.now();
    const event = await FoodFestEvent.create({
        name: 'Done Fest',
        venue: { address: '1 Main Street', city: 'Pune' },
        startTime: new Date(now - 3600_000),
        endTime: new Date(now - 1800_000),
        salesStart: new Date(now - 86400_000),
        salesEnd: new Date(now - 3600_000),
        status: 'completed',
        organizerType: 'user',
        organizer: new mongoose.Types.ObjectId(),
        organizerAccess: true
    });
    const tier = await FoodFestTier.create({
        eventId: event._id, name: 'GA', price: 500, quantity: 10, reserved: 1
    });
    const ticket = await makeTicket({
        status: 'pending_payment', eventId: event._id, tierId: tier._id
    });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentIdFor(ticket), 'sig');

    assert.equal(result.success, false);
    assert.equal(result.refunded, true);
    assert.equal(refundCalls.length, 1);

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'refunded', 'never becomes valid for a completed event');
    const storedTier = await FoodFestTier.findById(tier._id).lean();
    assert.equal(storedTier.reserved, 0, 'the held seat is released');
    assert.equal(storedTier.sold, 0);
});

test('already used ticket: idempotent success, no refund call', needsDb, async () => {
    const ticket = await makeTicket({ status: 'used' });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentIdFor(ticket), 'sig');

    assert.equal(result.success, true);
    assert.equal(result.alreadyFinalised, true);
    assert.equal(refundCalls.length, 0, 'an admitted ticket must not be refunded');
});

test('cancelled ticket: captured payment is refunded', needsDb, async () => {
    const ticket = await makeTicket({ status: 'cancelled' });

    const result = await finalizeTicketPayment(orderIdOf(ticket), paymentIdFor(ticket), 'sig');

    assert.equal(result.code, 'TICKET_EXPIRED');
    assert.equal(result.refunded, true);
    assert.equal(result.retryable, false);
    assert.equal(refundCalls.length, 1);

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'refunded');
    assert.ok(stored.refundId);
    assert.equal(stored.refundClaimedAt, undefined);
});

test('concurrent verify + webhook reaches the gateway exactly once', needsDb, async () => {
    const ticket = await makeTicket();
    const orderId = orderIdOf(ticket);
    const paymentId = paymentIdFor(ticket);

    refundImpl = async (pid, amount) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { success: true, refund: { id: `rfnd_${pid}`, amount } };
    };

    const [a, b] = await Promise.all([
        finalizeTicketPayment(orderId, paymentId, 'sig'),
        finalizeTicketPayment(orderId, paymentId, 'sig')
    ]);

    assert.equal(a.success, false);
    assert.equal(b.success, false);
    assert.equal(refundCalls.length, 1, 'the refund claim must serialise both callers');

    const stored = await FoodFestTicket.findById(ticket._id).lean();
    assert.equal(stored.status, 'refunded');
    assert.equal(stored.refundId, `rfnd_${paymentId}`);
});
