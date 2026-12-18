/**
 * DB-backed regression for the admin pending-refund decision.
 *
 * Covers: missing/unknown decision never defaults to approve, and rejecting a
 * refund cannot overwrite a concurrent approval that already moved it on.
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
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_admin_refund_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[adminRefund.db] skipping: ${unavailableReason}`);
}

const needsDb = { skip: connected ? false : unavailableReason };
const oid = () => new mongoose.Types.ObjectId();

let Order;
let decidePendingRefund;

if (connected) {
    ({ default: Order } = await import('../src/models/order.model.js'));
    ({ decidePendingRefund } = await import('../src/controllers/adminRefund.controller.js'));
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

beforeEach(async () => {
    if (connected) await Order.deleteMany({});
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};

const makePendingRefund = () => Order.create({
    user: oid(),
    items: [{ foodItem: oid(), quantity: 1, priceAtOrder: 250, foodPartner: oid() }],
    pricing: {
        itemPrice: 250, deliveryFee: 0, platformFee: 0,
        taxes: { total: 0 }, discount: 0, totalAmount: 250, grandTotal: 250,
    },
    paymentDetails: {
        method: 'razorpay',
        status: 'completed',
        razorpayPaymentId: 'pay_test_123',
    },
    deliveryAddress: {
        fullName: 'Test Customer', phone: '9876543210', addressLine1: '1 Test Street',
        city: 'Kolkata', state: 'West Bengal', pincode: '700001',
    },
    orderSource: 'cart',
    status: 'cancelled',
    cancellation: {
        isCancelled: true,
        cancelledBy: 'partner',
        cancelledAt: new Date(),
        reason: 'partner closed early',
        refundStatus: 'pending_approval',
        refundAmount: 250,
    },
});

test('missing or invalid decision is rejected with 400 and leaves the refund pending', needsDb, async () => {
    const order = await makePendingRefund();

    for (const body of [{}, { decision: 'rejct' }, { decision: '' }, { decision: true }]) {
        const res = fakeRes();
        await decidePendingRefund({ params: { orderId: String(order._id) }, body }, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 'INVALID_DECISION');
    }

    const after = await Order.findById(order._id);
    assert.equal(after.cancellation.refundStatus, 'pending_approval');
});

test('rejecting a pending refund sets rejected and adds one note', needsDb, async () => {
    const order = await makePendingRefund();
    const res = fakeRes();

    await decidePendingRefund({ params: { orderId: String(order._id) }, body: { decision: 'reject', note: 'no' } }, res);

    assert.equal(res.statusCode, 200);
    const after = await Order.findById(order._id);
    assert.equal(after.cancellation.refundStatus, 'rejected');
    assert.equal(after.cancellation.refundInitiatedBy, 'admin');
    assert.match(after.orderNotes.at(-1).note, /Refund declined by admin: no/);
});

test('reject uses a conditional write and cannot clobber a concurrent approval', needsDb, async () => {
    const order = await makePendingRefund();
    // Simulate the approval winning after findById but before the reject write.
    await Order.updateOne({ _id: order._id }, { $set: { 'cancellation.refundStatus': 'processing' } });
    const stale = await order.toObject();
    stale.cancellation.refundStatus = 'pending_approval';

    const originalFindById = Order.findById;
    Order.findById = async () => stale;
    try {
        const res = fakeRes();
        await decidePendingRefund({ params: { orderId: String(order._id) }, body: { decision: 'reject' } }, res);
        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'REFUND_STATE_CHANGED');
    } finally {
        Order.findById = originalFindById;
    }

    const after = await Order.findById(order._id);
    assert.equal(after.cancellation.refundStatus, 'processing');
});
