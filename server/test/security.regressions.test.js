/**
 * Regression cover for the security holes found after the first audit pass.
 *
 * Each of these existed in shipping code and let a control be bypassed:
 *  - three admin entry points, only one of which honoured the kill switch
 *  - register() minted a token with no tokenVersion, exempt from revocation
 *  - clearCookie omitted the attributes the cookie was set with, so logout
 *    silently failed in production
 *  - POST /api/orders accepted items from multiple vendors
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-regress';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const adminModel = (await import('../src/models/admin.model.js')).default;
const authController = (await import('../src/controllers/auth.controller.js')).default;
const adminController = (await import('../src/controllers/admin.controller.js')).default;
const userModel = (await import('../src/models/user.Model.js')).default;
const foodPartnerModel = (await import('../src/models/foodPartner.Model.js')).default;
const orderModel = (await import('../src/models/order.model.js')).default;
const emailService = (await import('../src/services/email.service.js')).default;
const isLoggedin = (await import('../src/middlewares/isLoggedin.js')).default;
const isUserOrPartner = (await import('../src/middlewares/isUserOrPartner.js')).default;
const isAdmin = (await import('../src/middlewares/isAdmin.js')).default;
const isFoodPartnerLoggedin = (await import('../src/middlewares/isFoodPartnerLoggedin.js')).default;
const foodPartnerController = (await import('../src/controllers/foodPartner.controller.js')).default;
const { handlePaymentFailure, createPaymentOrder } = await import('../src/controllers/payment.controller.js');
const paymentService = (await import('../src/services/payment.service.js')).default;
const { initiateClaimedRefund } = await import('../src/services/refund.service.js');

const realFindOne = adminModel.findOne.bind(adminModel);
const realFindById = adminModel.findById.bind(adminModel);
const realUserFindById = userModel.findById.bind(userModel);
const realUserUpdateOne = userModel.updateOne.bind(userModel);
const realAdminUpdateOne = adminModel.updateOne.bind(adminModel);
const realPartnerUpdateOne = foodPartnerModel.updateOne.bind(foodPartnerModel);
const realPartnerFindById = foodPartnerModel.findById.bind(foodPartnerModel);
const realOrderFindOne = orderModel.findOne.bind(orderModel);
const realOrderFindOneAndUpdate = orderModel.findOneAndUpdate.bind(orderModel);
const realOrderUpdateOne = orderModel.updateOne.bind(orderModel);
const realRefundPayment = paymentService.refundPayment;
const realListRefunds = paymentService.listRefunds;
const realSendPasswordResetEmail = emailService.sendPasswordResetEmail;

after(() => {
    adminModel.findOne = realFindOne;
    adminModel.findById = realFindById;
    adminModel.updateOne = realAdminUpdateOne;
    userModel.findById = realUserFindById;
    userModel.updateOne = realUserUpdateOne;
    foodPartnerModel.findById = realPartnerFindById;
    foodPartnerModel.updateOne = realPartnerUpdateOne;
    orderModel.findOne = realOrderFindOne;
    orderModel.findOneAndUpdate = realOrderFindOneAndUpdate;
    orderModel.updateOne = realOrderUpdateOne;
    paymentService.refundPayment = realRefundPayment;
    paymentService.listRefunds = realListRefunds;
    emailService.sendPasswordResetEmail = realSendPasswordResetEmail;
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null, cookieSet: false };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    res.cookie = () => { res.cookieSet = true; return res; };
    res.clearCookie = () => res;
    return res;
};

// ---------- admin kill switch across ALL entry points ----------

// ---------- the loose duplicate admin login door stays closed ----------

test('there is no POST /api/admin/login behind the loose dashboard limiter', () => {
    const routes = read('src/routes/admin.route.js');
    assert.equal(routes.includes("router.post('/login'"), false, 'admin login must exist only at /api/auth/admin/login');
});

test('auth.controller adminLogin refuses a deactivated admin', async () => {
    adminModel.findOne = async () => ({ _id: 'a2', email: 'x@y.z', code: '1234', isActive: false });
    const res = fakeRes();
    await authController.adminLogin({ body: { email: 'x@y.z', code: '1234' } }, res);
    assert.equal(res.cookieSet, false);
    assert.equal(res.statusCode, 400);
});

// ---------- Batch 1: reset tokens are not sessions ----------

const resetTokenFor = (id, kind = 'user') =>
    jwt.sign({ id, kind, purpose: 'reset', tv: 0 }, process.env.JWT_SECRET, { expiresIn: '10m' });

test('a reset-purpose token is rejected by isLoggedin before any DB lookup', async () => {
    let reached = false;
    const res = fakeRes();
    await isLoggedin({ cookies: { userToken: resetTokenFor('u1') } }, res, () => { reached = true; });
    assert.equal(reached, false);
    assert.equal(res.statusCode, 401);
});

test('a reset-purpose token is rejected by isFoodPartnerLoggedin and isUserOrPartner', async () => {
    let reached = false;
    const res1 = fakeRes();
    await isFoodPartnerLoggedin(
        { cookies: { partnerToken: resetTokenFor('p1', 'partner') } }, res1, () => { reached = true; });
    assert.equal(reached, false);
    assert.equal(res1.statusCode, 401);

    const res2 = fakeRes();
    await isUserOrPartner({ cookies: { userToken: resetTokenFor('u1') } }, res2, () => { reached = true; });
    assert.equal(reached, false);
    assert.equal(res2.statusCode, 401);
});

// ---------- Batch 1: logout and block revoke tokens ----------

test('user logout bumps tokenVersion so a copied cookie dies', async () => {
    const calls = [];
    userModel.updateOne = async (...args) => { calls.push(args); return { modifiedCount: 1 }; };
    const token = jwt.sign({ id: 'u1', tv: 0 }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const res = fakeRes();
    await authController.logout({ cookies: { userToken: token } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].$inc.tokenVersion, 1);
});

test('partner logout bumps tokenVersion so a copied cookie dies', async () => {
    const calls = [];
    foodPartnerModel.updateOne = async (...args) => { calls.push(args); return { modifiedCount: 1 }; };
    const token = jwt.sign({ id: 'p1', tv: 0 }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const res = fakeRes();
    await foodPartnerController.logout({ cookies: { partnerToken: token } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].$inc.tokenVersion, 1);
});

test('blocking/unblocking a user bumps tokenVersion so old sessions cannot resurrect', async () => {
    const fakeUser = {
        _id: 'u9', email: 'u9@test.local', isBlocked: false, tokenVersion: 3,
        save: async () => {}
    };
    userModel.findById = async () => fakeUser;
    const res = fakeRes();
    await adminController.toggleUserBlock({ params: { userId: 'u9' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(fakeUser.isBlocked, true);
    assert.equal(fakeUser.tokenVersion, 4);
});

// ---------- Batch 1: admin codes upgrade to bcrypt on login ----------

test('a plaintext admin code logs in once, then is stored only as a hash', async () => {
    const admin = {
        _id: 'a9', email: 'x@y.z', code: '1234', isActive: true, tokenVersion: 0,
        firstName: 'Root', lastName: 'Admin', saveCount: 0,
        async save() { this.saveCount += 1; }
    };
    adminModel.findOne = async () => admin;

    const first = fakeRes();
    await authController.adminLogin({ body: { email: 'x@y.z', code: '1234' } }, first);
    assert.equal(first.statusCode, 200);
    assert.equal(first.cookieSet, true);
    assert.equal(admin.saveCount, 1, 'plaintext code upgraded on login');
    assert.match(admin.code, /^\$2[aby]?\$12\$/, 'stored code is now a bcrypt hash');
    assert.notEqual(admin.code, '1234');

    const wrong = fakeRes();
    await authController.adminLogin({ body: { email: 'x@y.z', code: '9999' } }, wrong);
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.cookieSet, false);

    const second = fakeRes();
    await authController.adminLogin({ body: { email: 'x@y.z', code: '1234' } }, second);
    assert.equal(second.statusCode, 200, 'hashed code still logs in');
    assert.equal(admin.saveCount, 1, 'no second upgrade write');
});

// ---------- Batch 1: boot order ----------

test('server.js connects to the DB before it starts listening', () => {
    const src = read('server.js');
    const connectAt = src.indexOf('await connectDB()');
    assert.ok(connectAt > -1, 'connect is awaited at boot');
    assert.ok(connectAt < src.indexOf('httpServer.listen('), 'connect happens before listen');
});

test('production startup exits when RAZORPAY_WEBHOOK_SECRET is missing', () => {
    const env = {
        ...process.env,
        NODE_ENV: 'production',
        DOTENV_CONFIG_PATH: path.join(ROOT, '.env.__missing__'),
        DOTENV_CONFIG_QUIET: 'true',
        MONGODB_URL: 'mongodb://127.0.0.1:1/unused',
        JWT_SECRET: 'test-secret',
        FRONTEND_URL: 'https://foodreel.test',
        EMAIL_SERVICE: 'gmail',
        EMAIL_USER: 'test@example.com',
        EMAIL_PASS: 'x',
        RAZORPAY_KEY_ID: 'rzp_test',
        RAZORPAY_KEY_SECRET: 'x',
        IMAGEKIT_PUBLIC_KEY: 'x',
        IMAGEKIT_PRIVATE_KEY: 'x',
        IMAGEKIT_URL_ENDPOINT: 'https://ik.test',
    };
    delete env.RAZORPAY_WEBHOOK_SECRET;

    const result = spawnSync(process.execPath, ['server.js'], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        timeout: 15000,
    });

    assert.equal(result.status, 1, `expected clean exit, got ${result.status}: ${result.stderr}`);
    assert.match(result.stderr, /RAZORPAY_WEBHOOK_SECRET/);
    assert.match(result.stderr, /Missing required environment variables/);
});

// ---------- Batch 2: cancelled orders are not payable ----------

test('createPaymentOrder refuses to reuse a gateway order for a cancelled order', async () => {
    orderModel.findOne = async () => ({
        _id: 'o1', currency: 'INR', pricing: { totalAmount: 500 },
        paymentDetails: { method: 'razorpay', status: 'processing' }
    });
    orderModel.findOneAndUpdate = async () => null; // claim misses: cancelled
    orderModel.findById = () => ({
        select: () => ({
            lean: async () => ({
                status: 'cancelled',
                pricing: { totalAmount: 500 },
                paymentDetails: { razorpayOrderId: 'order_existing', razorpayAmount: 50000 }
            })
        })
    });

    const res = fakeRes();
    await createPaymentOrder(
        { user: { _id: 'u1' }, body: { orderId: 'o1' } },
        res
    );
    assert.equal(res.statusCode, 409, 'a cancelled order must not hand back a payable gateway order');
});

// ---------- Batch 2: refunds list the gateway first ----------

test('initiateClaimedRefund adopts an existing gateway refund instead of paying twice', async () => {
    orderModel.findOneAndUpdate = async () => ({
        _id: 'o1', paymentDetails: { razorpayPaymentId: 'pay_1', status: 'completed' }
    });
    let applied = null;
    orderModel.updateOne = async (filter, update) => { applied = update; return { modifiedCount: 1 }; };
    let refundCalls = 0;
    paymentService.refundPayment = async () => { refundCalls += 1; return { success: true, refund: { id: 'rfnd_new' } }; };
    paymentService.listRefunds = async () => ({
        items: [{ id: 'rfnd_existing', status: 'processed' }]
    });

    const result = await initiateClaimedRefund({ orderId: 'o1', amount: 500, initiatedBy: 'system' });
    assert.equal(result.ok, true);
    assert.equal(result.refund.refundId, 'rfnd_existing');
    assert.equal(result.refund.recovered, true);
    assert.equal(refundCalls, 0, 'the gateway must not be asked to refund twice');
    assert.equal(applied.$set['cancellation.refundStatus'], 'completed', 'recovered refund must not stay processing');
    assert.equal(applied.$set['cancellation.refundAmount'], 500);
});

test('adminProfile refuses a deactivated admin even with a valid token', async () => {
    adminModel.findById = () => {
        // `await adminModel.findById(id).select('-code')` - .select() must return
        // something awaitable that resolves to the document.
        const query = {
            select: () => Promise.resolve({ _id: 'a3', email: 'x@y.z', isActive: false })
        };
        return query;
    };
    const token = jwt.sign({ id: 'a3' }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const res = fakeRes();
    await authController.adminProfile({ cookies: { token } }, res);
    assert.equal(res.statusCode, 401);
});

test('adminProfile refuses a stale tokenVersion', async () => {
    adminModel.findById = () => ({
        select: () => Promise.resolve({ _id: 'a4', email: 'x@y.z', isActive: true, tokenVersion: 2 })
    });
    const token = jwt.sign({ id: 'a4', tv: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const res = fakeRes();
    await authController.adminProfile({ cookies: { token } }, res);
    assert.equal(res.statusCode, 401);
});

test('the single admin login entry point checks isActive', () => {
    assert.match(
        read('src/controllers/auth.controller.js'),
        /isActive === false/,
        'auth.controller adminLogin must enforce the kill switch'
    );
    // The duplicate login in admin.controller is gone: it must mint nothing.
    assert.equal(
        read('src/controllers/admin.controller.js').includes('jwt.sign('),
        false,
        'admin.controller must not mint tokens — login lives only in auth.controller'
    );
});

test('the socket handshake refuses a deactivated admin', () => {
    const src = read('src/services/foodfest.socket.service.js');
    assert.match(
        src,
        /isActive/,
        'socket handshake must check the admin kill switch, not just existence'
    );
});

// ---------- tokenVersion ----------

test('register() issues a token carrying tokenVersion', () => {
    const src = read('src/controllers/auth.controller.js');
    // Every user token mint must embed tv, or that token can never be revoked.
    const userMints = [...src.matchAll(/jwt\.sign\(\{\s*id: user\._id[^}]*\}\s*,\s*process\.env\.JWT_SECRET/g)]
        .map((m) => m[0]);
    assert.ok(userMints.length >= 2, 'expected register and login mints');
    for (const mint of userMints) {
        assert.match(mint, /tv:/, `user token must embed tokenVersion: ${mint}`);
    }
});

test('isLoggedin rejects a mismatched version and treats a missing tv as 0', async () => {
    const doc = { _id: 'u1', tokenVersion: 2 };
    userModel.findById = async () => doc;

    const run = async (payload) => {
        const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '5m' });
        const res = fakeRes();
        let nexted = false;
        await isLoggedin({ cookies: { userToken: token } }, res, () => { nexted = true; });
        return nexted;
    };

    assert.equal(await run({ id: 'u1', tv: 2 }), true, 'matching version passes');
    assert.equal(await run({ id: 'u1', tv: 1 }), false, 'stale version is rejected');
    assert.equal(await run({ id: 'u1', tv: 3 }), false, 'a newer version is rejected too');
    assert.equal(await run({ id: 'u1' }), false, 'a token with no tv must NOT outlive a version bump');
});

// ---------- cookie clearing ----------

test('every clearCookie repeats the cookie attributes', () => {
    for (const rel of [
        'src/controllers/auth.controller.js',
        'src/controllers/admin.controller.js',
        'src/controllers/foodPartner.controller.js'
    ]) {
        const src = read(rel);
        const clears = [...src.matchAll(/res\.clearCookie\([^)]*\)/g)].map((m) => m[0]);
        assert.ok(clears.length > 0, `${rel} should have at least one clearCookie`);
        for (const call of clears) {
            assert.match(
                call,
                /authCookieOptions\(/,
                `${rel}: ${call} must match the sameSite/secure attributes used to set the cookie, ` +
                'or browsers keep it in production'
            );
        }
    }
});

// ---------- single-restaurant orders ----------

test('POST /api/orders rejects items from more than one restaurant', () => {
    const src = read('src/controllers/order.controller.js');
    assert.match(
        src,
        /must belong to the same restaurant/,
        'createOrder must enforce the single-vendor rule'
    );
    assert.match(
        src,
        /new Set\(orderItems\.map/,
        'the guard must derive the vendor set from the resolved items'
    );
});

// ---------- sanitization must not rewrite secrets ----------

test('password fields bypass xss escaping but not key stripping', () => {
    const src = read('src/middlewares/sanitization.js');
    assert.match(src, /RAW_STRING_KEYS/, 'secrets must be exempted from HTML escaping');
    for (const key of ['password', 'currentPassword', 'newPassword']) {
        assert.ok(src.includes(`'${key}'`), `${key} must be listed`);
    }
    assert.match(src, /DANGEROUS_KEYS/, 'prototype-pollution stripping must still apply');
});

test('a password containing angle brackets is stored unchanged', async () => {
    const { sanitizeInput } = await import('../src/middlewares/sanitization.js');
    const xss = (await import('xss')).default;

    const req = {
        body: { password: 'P<123>&x', name: '<script>alert(1)</script>' },
        params: {},
        query: { q: 'a&b' }
    };
    sanitizeInput(req, res => {}, () => {});

    assert.equal(req.body.password, 'P<123>&x', 'password must survive untouched');
    assert.notEqual(req.body.name, '<script>alert(1)</script>', 'other fields are still escaped');
});

// ---------- admin / partner tokenVersion ----------

test('admin and partner tokens embed tokenVersion', () => {
    // admin.controller mints no tokens anymore (single login in auth.controller).
    for (const rel of [
        'src/controllers/auth.controller.js',
        'src/controllers/foodPartner.controller.js'
    ]) {
        const src = read(rel);
        const mints = [...src.matchAll(/jwt\.sign\(\{[^}]*id:\s*(?:admin|foodPartner)\._id[^}]*\}/g)]
            .map((m) => m[0]);
        assert.ok(mints.length > 0, `${rel} should mint an admin/partner token`);
        for (const mint of mints) {
            assert.match(mint, /tv:/, `${rel}: ${mint} must embed tokenVersion`);
        }
    }
});

test('isAdmin rejects a stale tokenVersion', async () => {
    adminModel.findById = async () => ({ _id: 'a1', email: 'x@y.z', isActive: true, tokenVersion: 2 });

    const run = async (payload) => {
        const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '5m' });
        const res = fakeRes();
        let nexted = false;
        await isAdmin({ cookies: { adminToken: token } }, res, () => { nexted = true; });
        return nexted;
    };

    assert.equal(await run({ id: 'a1', tv: 2 }), true, 'matching version passes');
    assert.equal(await run({ id: 'a1', tv: 1 }), false, 'stale version is rejected');
    assert.equal(await run({ id: 'a1' }), false, 'a token with no tv must not outlive a version bump');
});

test('partner auth rejects a stale tokenVersion', async () => {
    foodPartnerModel.findById = async () => ({ _id: 'p1', isBlocked: false, tokenVersion: 2 });

    const run = async (payload) => {
        const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '5m' });
        const res = fakeRes();
        let nexted = false;
        await isFoodPartnerLoggedin({ cookies: { partnerToken: token } }, res, () => { nexted = true; });
        return nexted;
    };

    assert.equal(await run({ id: 'p1', tv: 2 }), true, 'matching version passes');
    assert.equal(await run({ id: 'p1', tv: 1 }), false, 'stale version is rejected');
    assert.equal(await run({ id: 'p1' }), false, 'a token with no tv must not outlive a version bump');
});

test('blocking a partner and deactivating an admin bump tokenVersion', () => {
    const src = read('src/controllers/admin.controller.js');
    for (const fn of ['async function toggleAdminActive', 'async function togglePartnerBlock']) {
        const start = src.indexOf(fn);
        assert.ok(start > -1, `${fn} must exist`);
        const block = src.slice(start, start + 1200);
        assert.match(block, /tokenVersion/, `${fn} must revoke existing sessions`);
    }
});

// ---------- password reset must not wait for the mail server ----------

test('forgotPassword responds before the email promise settles', async () => {
    const account = {
        _id: 'u1',
        email: 'reset@example.com',
        firstName: 'Test',
        tokenVersion: 0,
    };
    userModel.findOne = async () => account;
    let sendStarted = false;
    emailService.sendPasswordResetEmail = () => {
        sendStarted = true;
        return new Promise(() => {}); // never settles: an SMTP hang
    };

    const res = fakeRes();
    await authController.forgotPassword({ body: { email: account.email } }, res);

    assert.equal(sendStarted, true, 'the mail is still fired');
    assert.equal(res.statusCode, 200, 'the response does not wait for it');
    assert.equal(res.body.success, true);
});

// ---------- payment failure cannot rewrite a captured payment ----------

const ORDER_ID = '507f1f77bcf86cd799439011';

test('handlePaymentFailure refuses to overwrite a completed payment', async () => {
    orderModel.findOneAndUpdate = async () => null;
    orderModel.findOne = () => ({
        select: () => ({
            lean: async () => ({ paymentDetails: { status: 'completed' } })
        })
    });

    const res = fakeRes();
    await handlePaymentFailure(
        { user: { _id: 'u1' }, body: { orderId: ORDER_ID } },
        res
    );

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'PAYMENT_NOT_FAILABLE');
});

test('handlePaymentFailure only downgrades a live Razorpay checkout', async () => {
    let filter = null;
    orderModel.findOneAndUpdate = async (f) => {
        filter = f;
        return { _id: ORDER_ID };
    };

    const res = fakeRes();
    await handlePaymentFailure(
        { user: { _id: 'u1' }, body: { orderId: ORDER_ID, error: { description: 'card declined' } } },
        res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(filter['paymentDetails.method'], 'razorpay');
    assert.deepEqual(filter['paymentDetails.status'], { $in: ['pending', 'processing'] });
});

// ---------- cookie hardening ----------

test('auth cookies are Secure in production even without a cross-site URL', () => {
    const src = read('src/utils/cookies.js');
    assert.match(src, /secure:\s*crossSite\s*\|\|\s*process\.env\.NODE_ENV === 'production'/);
});

test('POST /api/foodfest/tickets/verify validates ticketId before Mongoose', () => {
    const src = read('src/routes/foodfest/user.routes.js');
    const start = src.indexOf("router.post('/tickets/verify'");
    assert.ok(start > -1, 'verify route must exist');
    const route = src.slice(start, src.indexOf('verifyTicketPayment', start));
    assert.match(route, /validateBody\(\{/);
    assert.match(route, /ticketId:\s*\{\s*check:\s*isObjectId/);
});