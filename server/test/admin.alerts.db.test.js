/**
 * DB-backed regression for the admin alert bell.
 *
 * The bell is the only place an admin sees a queue without opening the
 * sidebar, so the pending-refund and contact-message queues must appear there
 * with a count that clears itself once the queue is handled.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.EMAIL_USER;
delete process.env.EMAIL_PASS;

const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);

let mongoServer;
let connected = false;
let unavailableReason = 'database not started';

try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_admin_alerts_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[admin.alerts.db] skipping: ${unavailableReason}`);
}

const needsDb = { skip: connected ? false : unavailableReason };

const oid = () => new mongoose.Types.ObjectId();

let Order;
let ContactMessage;
let getAdminAlerts;

if (connected) {
    ({ default: Order } = await import('../src/models/order.model.js'));
    ({ default: ContactMessage } = await import('../src/models/contactMessage.model.js'));
    ({ getAdminAlerts } = (await import('../src/controllers/admin.controller.js')).default);
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([Order.deleteMany({}), ContactMessage.deleteMany({})]);
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};

const makeOrder = (over = {}) => Order.create({
    user: oid(),
    items: [{ foodItem: oid(), quantity: 1, priceAtOrder: 250, foodPartner: oid() }],
    pricing: {
        itemPrice: 250, deliveryFee: 0, platformFee: 0,
        taxes: { total: 0 }, discount: 0, totalAmount: 250, grandTotal: 250,
    },
    paymentDetails: { method: 'cod', status: 'pending' },
    deliveryAddress: {
        fullName: 'Test Customer', phone: '9876543210', addressLine1: '1 Test Street',
        city: 'Kolkata', state: 'West Bengal', pincode: '700001',
    },
    orderSource: 'cart',
    ...over,
});

const alertsFor = async () => {
    const res = fakeRes();
    await getAdminAlerts({}, res);
    assert.equal(res.statusCode, 200);
    return res.body;
};

test('pending refunds and new contact messages surface in the bell', needsDb, async () => {
    await makeOrder({
        status: 'cancelled',
        cancellation: {
            isCancelled: true,
            cancelledBy: 'partner',
            cancelledAt: new Date('2026-12-01T00:00:00Z'),
            reason: 'partner closed early',
            refundStatus: 'pending_approval',
            refundAmount: 250,
        },
    });
    await ContactMessage.create([
        { name: 'Riya', email: 'riya@test.local', message: 'First', createdAt: new Date('2026-12-01T00:00:00Z') },
        { name: 'Amit', email: 'amit@test.local', message: 'Newest', createdAt: new Date('2026-12-02T00:00:00Z') },
    ]);

    const body = await alertsFor();
    const refunds = body.alerts.find((alert) => alert.id === 'refunds');
    const contact = body.alerts.find((alert) => alert.id === 'contactMessages');

    assert.equal(refunds.count, 1);
    assert.equal(refunds.priority, 'urgent');
    assert.equal(refunds.tab, 'refunds', 'clicking the alert must open the refund queue');
    assert.match(refunds.subtitle, /₹250/);

    assert.equal(contact.count, 2);
    assert.equal(contact.priority, 'task');
    assert.equal(contact.tab, 'contact', 'clicking the alert must open the contact inbox');
    assert.match(contact.subtitle, /Amit/, 'the newest message names the sender');

    assert.equal(body.tasksCount, 3, 'both queues count as work to do');
});

test('each alert clears once its queue is handled', needsDb, async () => {
    await makeOrder({
        status: 'cancelled',
        cancellation: {
            isCancelled: true,
            cancelledBy: 'partner',
            cancelledAt: new Date('2026-12-01T00:00:00Z'),
            refundStatus: 'processing',
        },
    });
    await ContactMessage.create({ name: 'Riya', email: 'riya@test.local', message: 'Hi', status: 'read' });

    const body = await alertsFor();
    assert.equal(body.alerts.some((alert) => alert.id === 'refunds'), false);
    assert.equal(body.alerts.some((alert) => alert.id === 'contactMessages'), false);
    assert.equal(body.tasksCount, 0);
});
