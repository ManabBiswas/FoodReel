/**
 * DB-backed regressions for cancel-vs-payment races.
 *
 * All three cancel paths (customer, partner, admin) decide refundStatus from a
 * snapshot, then claim the cancellation. If payment settles in between, the
 * claim must lose instead of marking a paid order cancelled with no refund.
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
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_cancel_race_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[cancel.payment.race.db] skipping: ${unavailableReason}`);
}

const needsDb = { skip: connected ? false : unavailableReason };
const oid = () => new mongoose.Types.ObjectId();

let Order;
let orderController;
let adminController;

if (connected) {
    ({ default: Order } = await import('../src/models/order.model.js'));
    ({ default: orderController } = await import('../src/controllers/order.controller.js'));
    ({ default: adminController } = await import('../src/controllers/admin.controller.js'));
}

const realFindById = Order.findById;
const realFindOne = Order.findOne;
after(async () => {
    Order.findById = realFindById;
    Order.findOne = realFindOne;
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

const USER = oid();
const PARTNER = oid();

beforeEach(async () => {
    if (!connected) return;
    Order.findById = realFindById;
    Order.findOne = realFindOne;
    await Order.deleteMany({});
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};

const makeOrder = () => Order.create({
    user: USER,
    items: [{ foodItem: oid(), quantity: 1, priceAtOrder: 250, foodPartner: PARTNER }],
    pricing: {
        itemPrice: 250, deliveryFee: 0, platformFee: 0,
        taxes: { total: 0 }, discount: 0, totalAmount: 250, grandTotal: 250,
    },
    paymentDetails: { method: 'razorpay', status: 'pending', razorpayOrderId: 'order_X', razorpayAmount: 25000 },
    deliveryAddress: {
        fullName: 'Test Customer', phone: '9876543210', addressLine1: '1 Test Street',
        city: 'Kolkata', state: 'West Bengal', pincode: '700001',
    },
    orderSource: 'cart',
    status: 'pending',
});

// Simulate payment settling after the cancel handler's read: the DB is paid
// and confirmed, while the handler still holds the pre-payment snapshot.
const settleInDb = (id) => Order.updateOne(
    { _id: id },
    {
        $set: {
            status: 'confirmed',
            'paymentDetails.status': 'completed',
            'paymentDetails.razorpayPaymentId': 'pay_real',
        },
    }
);

const staleSnapshot = (order, { populatedUser = false } = {}) => ({
    _id: order._id,
    user: populatedUser
        ? { _id: USER, firstName: 'Test', lastName: 'User', email: 'test@example.com' }
        : USER,
    status: 'pending',
    cancellation: { isCancelled: false, refundStatus: 'not_applicable' },
    items: order.items.map((i) => ({ ...i.toObject(), foodPartner: PARTNER, foodItem: i.foodItem })),
    pricing: { totalAmount: 250, grandTotal: 250 },
    paymentDetails: { method: 'razorpay', status: 'pending', razorpayOrderId: 'order_X', razorpayAmount: 25000 },
    coupon: undefined,
    cancelRequest: undefined,
    orderNotes: [],
});

// Thenable chain stub for controller queries ending in .populate(...).
const chainable = (value) => ({
    populate() { return this; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
});

test('customer cancel loses when payment settles after the read', needsDb, async () => {
    const order = await makeOrder();
    await settleInDb(order._id);
    Order.findById = () => chainable(staleSnapshot(order, { populatedUser: true }));

    const res = fakeRes();
    await orderController.cancelOrder(
        { params: { orderId: String(order._id) }, body: {}, user: { _id: USER } },
        res
    );
    Order.findById = realFindById;

    assert.equal(res.statusCode, 409);
    const stored = await Order.findById(order._id);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.paymentDetails.status, 'completed');
    assert.equal(stored.cancellation?.isCancelled, false);
});

test('partner cancel loses when payment settles after the read', needsDb, async () => {
    const order = await makeOrder();
    await settleInDb(order._id);
    Order.findOne = () => chainable(staleSnapshot(order, { populatedUser: true }));

    const res = fakeRes();
    await orderController.partnerCancelOrder(
        { params: { orderId: String(order._id) }, body: {}, foodPartner: { _id: PARTNER } },
        res
    );
    Order.findOne = realFindOne;
    Order.findById = realFindById;

    assert.equal(res.statusCode, 409);
    const stored = await Order.findById(order._id);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.paymentDetails.status, 'completed');
    assert.equal(stored.cancellation?.isCancelled, false);
});

test('admin cancel loses when payment settles after the read', needsDb, async () => {
    const order = await makeOrder();
    await settleInDb(order._id);
    const stale = staleSnapshot(order, { populatedUser: true });
    Order.findById = () => chainable(stale);

    const res = fakeRes();
    await adminController.cancelOrder(
        { params: { orderId: String(order._id) }, body: {} },
        res
    );
    Order.findById = realFindById;

    assert.equal(res.statusCode, 409);
    const stored = await Order.findById(order._id);
    assert.equal(stored.status, 'confirmed');
    assert.equal(stored.paymentDetails.status, 'completed');
    assert.equal(stored.cancellation?.isCancelled, false);
});
