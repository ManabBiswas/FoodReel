/**
 * Verified-purchase badge must be tied to the reviewed item/partner, not just
 * any delivered order belonging to the user.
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
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_verified_purchase_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[verifiedPurchase.db] skipping: ${unavailableReason}`);
}

const needsDb = { skip: connected ? false : unavailableReason };
const oid = () => new mongoose.Types.ObjectId();

let User, FoodPartner, Food, Order, Review, createReview;

if (connected) {
    ({ default: User } = await import('../src/models/user.Model.js'));
    ({ default: FoodPartner } = await import('../src/models/foodPartner.Model.js'));
    ({ default: Food } = await import('../src/models/food.model.js'));
    ({ default: Order } = await import('../src/models/order.model.js'));
    ({ default: Review } = await import('../src/models/review.model.js'));
    ({ createReview } = await import('../src/controllers/review.controller.js'));
}

after(async () => {
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

let user, partnerA, partnerB, foodA, foodB, orderA;

beforeEach(async () => {
    if (!connected) return;
    await Promise.all([
        User.deleteMany({}), FoodPartner.deleteMany({}), Food.deleteMany({}),
        Order.deleteMany({}), Review.deleteMany({}),
    ]);
    user = await User.create({
        firstName: 'Test', lastName: 'User',
        email: 'reviewer@example.com', password: 'hashed',
    });
    partnerA = await FoodPartner.create({
        companyName: 'Restaurant A', email: 'a@example.com',
        password: 'hashed', mobile: '9876543210', address: 'A',
    });
    partnerB = await FoodPartner.create({
        companyName: 'Restaurant B', email: 'b@example.com',
        password: 'hashed', mobile: '9876543211', address: 'B',
    });
    foodA = await Food.create({
        name: 'Dish A', type: 'image', postType: 'food', price: 100, foodPartner: partnerA._id,
    });
    foodB = await Food.create({
        name: 'Dish B', type: 'image', postType: 'food', price: 100, foodPartner: partnerB._id,
    });
    orderA = await Order.create({
        user: user._id,
        items: [{ foodItem: foodA._id, quantity: 1, priceAtOrder: 100, foodPartner: partnerA._id }],
        pricing: { itemPrice: 100, deliveryFee: 0, platformFee: 0, taxes: { total: 0 }, discount: 0, totalAmount: 100, grandTotal: 100 },
        deliveryAddress: {
            fullName: 'Test User', phone: '9876543210', addressLine1: '1 St',
            city: 'Kolkata', state: 'WB', pincode: '700001',
        },
        paymentDetails: { method: 'cod', status: 'pending' },
        status: 'delivered',
    });
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};

const submit = async (body) => {
    const res = fakeRes();
    await createReview({ user: { _id: user._id }, body }, res);
    return res;
};

test('a delivered order from Restaurant A cannot verify a Restaurant B item review', needsDb, async () => {
    const res = await submit({
        foodPartnerId: String(partnerB._id),
        foodItemId: String(foodB._id),
        orderId: String(orderA._id),
        rating: 5,
        comment: 'Tried it elsewhere',
    });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.data.isVerifiedPurchase, false);
});

test('a delivered order from Restaurant A cannot verify a Restaurant B general review', needsDb, async () => {
    const res = await submit({
        foodPartnerId: String(partnerB._id),
        orderId: String(orderA._id),
        rating: 5,
        comment: 'Never ordered here',
    });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.data.isVerifiedPurchase, false);
});

test('a delivered order verifies a review of the matching partner/item', needsDb, async () => {
    const item = await submit({
        foodPartnerId: String(partnerA._id),
        foodItemId: String(foodA._id),
        orderId: String(orderA._id),
        rating: 5,
        comment: 'Great dish',
    });
    assert.equal(item.statusCode, 201);
    assert.equal(item.body.data.isVerifiedPurchase, true);

    const general = await submit({
        foodPartnerId: String(partnerA._id),
        orderId: String(orderA._id),
        rating: 4,
        comment: 'Good restaurant',
    });
    assert.equal(general.statusCode, 201);
    assert.equal(general.body.data.isVerifiedPurchase, true);
});
