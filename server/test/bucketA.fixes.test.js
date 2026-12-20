/**
 * Regression tests for Bucket A fixes:
 *  - profile picture upload stores/returns the ImageKit URL
 *  - password change keeps the current session valid
 *  - mixed-case emails normalize and legacy addresses still resolve
 *  - public food/ad endpoints do not leak partner emails
 *  - public FoodFest endpoints do not leak GPS or released ticket ids
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'bucket-a-test-secret';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

const mongoose = (await import('mongoose')).default;
mongoose.set('strictQuery', true);

let mongoServer;
let connected = false;
let unavailableReason = 'database not started';

try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { dbName: 'foodreel_bucket_a_test' });
    connected = true;
} catch (error) {
    unavailableReason = `database unavailable (${error.message})`;
    console.error(`[bucketA.fixes] skipping: ${unavailableReason}`);
}

const needsDb = { skip: connected ? false : unavailableReason };
const oid = () => new mongoose.Types.ObjectId();

const User = (await import('../src/models/user.Model.js')).default;
const FoodPartner = (await import('../src/models/foodPartner.Model.js')).default;
const foodModel = (await import('../src/models/food.model.js')).default;
const Advertisement = (await import('../src/models/advertisement.model.js')).default;
const FoodFestEvent = (await import('../src/models/FoodFestEvent.model.js')).default;
const FoodFestTier = (await import('../src/models/FoodFestTier.model.js')).default;

const authController = (await import('../src/controllers/auth.controller.js')).default;
const partnerController = (await import('../src/controllers/foodPartner.controller.js')).default;
const userController = (await import('../src/controllers/user.controller.js')).default;
const foodController = (await import('../src/controllers/food.controller.js')).default;
const advertisementController = await import('../src/controllers/advertisement.controller.js');
const ticketController = await import('../src/controllers/foodfest/ticket.user.controller.js');
const isLoggedin = (await import('../src/middlewares/isLoggedin.js')).default;
const storageService = (await import('../src/services/storage.service.js')).default;
const emailService = (await import('../src/services/email.service.js')).default;

const realUploadFile = storageService.uploadFile;
const realWelcome = emailService.sendWelcomeEmail;
const realReset = emailService.sendPasswordResetEmail;

after(async () => {
    storageService.uploadFile = realUploadFile;
    emailService.sendWelcomeEmail = realWelcome;
    emailService.sendPasswordResetEmail = realReset;
    if (connected) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
    if (mongoServer) await mongoServer.stop().catch(() => {});
});

beforeEach(async () => {
    if (!connected) return;
    storageService.uploadFile = realUploadFile;
    emailService.sendWelcomeEmail = async () => {};
    emailService.sendPasswordResetEmail = async () => {};
    await Promise.all([
        User.deleteMany({}),
        FoodPartner.deleteMany({}),
        foodModel.deleteMany({}),
        Advertisement.deleteMany({}),
        FoodFestEvent.deleteMany({}),
        FoodFestTier.deleteMany({}),
    ]);
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null, cookies: {} };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    res.cookie = (name, value) => { res.cookies[name] = value; return res; };
    res.clearCookie = () => res;
    return res;
};

const call = async (handler, req = {}) => {
    const res = fakeRes();
    await handler({ query: {}, params: {}, body: {}, ...req }, res);
    return res;
};

const makeHash = (password = 'oldpass') => bcrypt.hash(password, 12);
let legacyHash;

test('profile picture upload stores and returns the ImageKit URL', needsDb, async () => {
    const user = await User.create({
        firstName: 'Pic', lastName: 'User',
        email: 'pic@example.com', password: await makeHash('pass123'),
    });
    let received = null;
    storageService.uploadFile = async (buffer, fileName, mimeType) => {
        received = { buffer, fileName, mimeType };
        return { url: 'https://ik.imagekit.io/test/profile.png' };
    };

    const res = await call(userController.uploadProfilePicture, {
        user: { _id: user._id },
        file: { buffer: Buffer.from([1, 2, 3]), mimetype: 'image/png', originalname: 'me.png' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.profileImage, 'https://ik.imagekit.io/test/profile.png');
    assert.equal(received.mimeType, 'image/png');
    assert.deepEqual(received.buffer, Buffer.from([1, 2, 3]));
    const stored = await User.findById(user._id);
    assert.equal(stored.profileImage, 'https://ik.imagekit.io/test/profile.png');
});

test('changing password reissues the session cookie with the new tokenVersion', needsDb, async () => {
    const user = await User.create({
        firstName: 'Pass', lastName: 'User',
        email: 'pass@example.com', password: await makeHash('oldpass'),
    });

    const res = await call(authController.changePassword, {
        user: { _id: user._id },
        body: { currentPassword: 'oldpass', newPassword: 'newpass123' },
    });

    assert.equal(res.statusCode, 200);
    assert.ok(res.cookies.userToken, 'a fresh session cookie must be set');
    const decoded = jwt.verify(res.cookies.userToken, process.env.JWT_SECRET);
    assert.equal(String(decoded.id), String(user._id));
    assert.equal(decoded.tv, 1);

    const stored = await User.findById(user._id);
    assert.equal(stored.tokenVersion, 1);

    let reached = false;
    const authRes = fakeRes();
    await isLoggedin({ cookies: { userToken: res.cookies.userToken } }, authRes, () => { reached = true; });
    assert.equal(reached, true, 'the reissued cookie must authenticate the next request');
});

test('mixed-case legacy emails can log in, reset, and block duplicate registration', needsDb, async () => {
    legacyHash = await makeHash('oldpass');
    const inserted = await User.collection.insertOne({
        firstName: 'Manab', lastName: 'Biswas',
        email: 'Manab@Example.com', password: legacyHash, tokenVersion: 0,
    });

    const login = await call(authController.login, {
        body: { email: 'manab@example.com', password: 'oldpass' },
    });
    assert.equal(login.statusCode, 200);
    assert.ok(login.cookies.userToken);

    let resetSent = null;
    emailService.sendPasswordResetEmail = async (email, name, link) => {
        resetSent = { email, name, link };
    };
    const forgot = await call(authController.forgotPassword, {
        body: { email: 'MANAB@EXAMPLE.COM' },
    });
    assert.equal(forgot.statusCode, 200);
    assert.equal(resetSent?.email, 'Manab@Example.com');

    const dup = await call(authController.register, {
        body: { firstName: 'Other', lastName: 'User', email: 'manab@example.com', password: 'password1' },
    });
    assert.equal(dup.statusCode, 409);

    // Remove the legacy record so the new registration uses a fresh address.
    await User.collection.deleteOne({ _id: inserted.insertedId });
    const created = await call(authController.register, {
        body: { firstName: 'New', lastName: 'User', email: 'NewUser@Example.com', password: 'password1' },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.user.email, 'newuser@example.com');
    assert.ok(await User.findOne({ email: 'newuser@example.com' }));
});

test('legacy mixed-case partner email resolves for reset and login', needsDb, async () => {
    const hash = await makeHash('oldpass');
    await FoodPartner.collection.insertOne({
        companyName: 'Masala Kitchen', email: 'Partner@Example.com',
        password: hash, mobile: '9876543210', address: '1 Test Street',
        tokenVersion: 0,
    });

    let resetSent = null;
    emailService.sendPasswordResetEmail = async (email, name, link) => {
        resetSent = { email, name, link };
    };
    await call(authController.forgotPassword, { body: { email: 'partner@example.com' } });
    assert.equal(resetSent?.email, 'Partner@Example.com');

    const login = await call(partnerController.login, {
        body: { email: 'PARTNER@EXAMPLE.COM', password: 'oldpass' },
    });
    assert.equal(login.statusCode, 200);
    assert.ok(login.cookies.partnerToken);
});

test('public food and advertisement reads omit partner emails', needsDb, async () => {
    const partner = await FoodPartner.create({
        companyName: 'Dosa Corner',
        email: 'dosa@example.com',
        password: 'hashed-password',
        mobile: '9876543210',
        address: '2 Test Street',
    });
    const food = await foodModel.create({
        name: 'Masala Dosa', type: 'image', postType: 'food', price: 120,
        foodPartner: partner._id, isActive: true, isAvailable: true,
    });
    await foodModel.create({
        name: 'Dosa Ad', type: 'image', postType: 'advertisement',
        foodPartner: partner._id, isActive: true, isAvailable: true,
    });
    const ad = await Advertisement.create({
        name: 'Dosa Ad', description: 'Fresh', type: 'image',
        promotionType: 'discount', partnerId: partner._id, isActive: true,
    });

    const list = await call(foodController.getAllFoods);
    assert.equal(list.body.data.find((p) => p.name === 'Masala Dosa').foodPartner.email, undefined);

    const trending = await call(foodController.getTrendingFoods);
    assert.equal(trending.body.foods[0].foodPartner.email, undefined);

    const menu = await call(foodController.getFoodItemsWithPricing);
    assert.equal(menu.body.foodItems[0].foodPartner.email, undefined);

    const activeAds = await call(foodController.getActiveAdvertisements);
    assert.equal(activeAds.body.advertisements[0].foodPartner.email, undefined);

    const single = await call(foodController.getFoodById, { params: { id: String(food._id) } });
    assert.equal(single.body.data.foodPartner.email, undefined);

    const publicAds = await call(advertisementController.getAdvertisementsAll);
    assert.equal(publicAds.body.data[0].partnerId.email, undefined);
    assert.equal(publicAds.body.data[0].partnerId.companyName, 'Dosa Corner');

    const singleAd = await call(advertisementController.getAdvertisementById, { params: { id: String(ad._id) } });
    assert.equal(singleAd.body.data.partnerId.email, undefined);
});

test('public FoodFest reads hide GPS and released ticket ids', needsDb, async () => {
    const organizer = oid();
    const now = Date.now();
    const event = await FoodFestEvent.create({
        name: 'Public Fest',
        venue: { address: '1 Main St', city: 'Pune', gpsLoc: '18.52,73.86', maxCapacity: 500 },
        startTime: new Date(now + 3600000),
        endTime: new Date(now + 7200000),
        salesStart: new Date(now - 3600000),
        salesEnd: new Date(now + 1800000),
        organizer,
        organizerType: 'user',
        status: 'published',
    });
    await FoodFestTier.create({
        eventId: event._id, name: 'GA', price: 100, quantity: 50,
        sold: 2, reserved: 1, active: true,
        releasedTicketIds: [oid(), oid()],
    });

    const details = await call(ticketController.getEventDetails, { params: { eventId: String(event._id) } });
    assert.equal(details.body.event.venue.gpsLoc, undefined);
    assert.equal(details.body.event.venue.maxCapacity, undefined);
    assert.equal(details.body.tiers[0].releasedTicketIds, undefined);
    assert.equal(details.body.tiers[0].name, 'GA');
    assert.equal(details.body.tiers[0].sold, 2);

    const browsed = await call(ticketController.browseEvents);
    const listed = browsed.body.events.find((e) => e.name === 'Public Fest');
    assert.equal(listed.venue.gpsLoc, undefined);
    assert.equal(listed.venue.address, '1 Main St');
});
