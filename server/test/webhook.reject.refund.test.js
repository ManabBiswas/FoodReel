/**
 * Regression for webhook rejected-capture refunds.
 *
 *  - order.paid on a cancelled order must refund with the paired payment id,
 *    never the gateway order id.
 *  - other rejected captures (e.g. amount mismatch) must be refunded directly
 *    without marking the order as paid.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const orderModel = (await import('../src/models/order.model.js')).default;
const paymentService = (await import('../src/services/payment.service.js')).default;
const { razorpayWebhook } = await import('../src/controllers/payment.controller.js');

const realVerifyWebhookSignature = paymentService.verifyWebhookSignature;
const realListRefunds = paymentService.listRefunds;
const realRefundPayment = paymentService.refundPayment;
const realOrderFindById = orderModel.findById;
const realOrderFindOneAndUpdate = orderModel.findOneAndUpdate;
const realOrderUpdateOne = orderModel.updateOne;

after(() => {
    paymentService.verifyWebhookSignature = realVerifyWebhookSignature;
    paymentService.listRefunds = realListRefunds;
    paymentService.refundPayment = realRefundPayment;
    orderModel.findById = realOrderFindById;
    orderModel.findOneAndUpdate = realOrderFindOneAndUpdate;
    orderModel.updateOne = realOrderUpdateOne;
});

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};

const callWebhook = async (payload) => {
    const res = fakeRes();
    const req = {
        id: 'test-webhook',
        headers: { 'x-razorpay-signature': 'test-sig' },
        body: Buffer.from(JSON.stringify(payload)),
        get: () => null,
    };
    await razorpayWebhook(req, res);
    return res;
};

test('cancelled order.paid refunds the paired payment id, not the gateway order id', async () => {
    paymentService.verifyWebhookSignature = () => true;

    const order = {
        _id: 'o1',
        status: 'cancelled',
        cancellation: { isCancelled: true, refundStatus: 'not_applicable' },
        pricing: { totalAmount: 100 },
        paymentDetails: { method: 'razorpay', status: 'pending', razorpayOrderId: 'order_X', razorpayAmount: 10000 },
    };
    let markedWith = null;
    orderModel.findById = async () => order;
    orderModel.findOneAndUpdate = async (filter, update) => {
        if (filter['paymentDetails.status']?.$nin) {
            markedWith = update.$set;
            return { ...order, paymentDetails: { ...order.paymentDetails, ...update.$set } };
        }
        return {
            _id: 'o1',
            paymentDetails: { razorpayPaymentId: 'pay_REAL', status: 'completed' },
            pricing: { totalAmount: 100 },
        };
    };
    orderModel.updateOne = async () => ({ modifiedCount: 1 });

    const refunds = [];
    paymentService.listRefunds = async () => ({ items: [] });
    paymentService.refundPayment = async (paymentId, amount) => {
        refunds.push({ paymentId, amount });
        return { success: true, refund: { id: 'rfnd_1' } };
    };

    const res = await callWebhook({
        event: 'order.paid',
        payload: {
            order: { entity: { id: 'order_X', amount: 10000, amount_paid: 10000, notes: { orderId: 'o1' } } },
            payment: { entity: { id: 'pay_REAL', order_id: 'order_X', amount: 10000 } },
        },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(markedWith['paymentDetails.razorpayPaymentId'], 'pay_REAL');
    assert.equal(refunds.length, 1);
    assert.deepEqual(refunds[0], { paymentId: 'pay_REAL', amount: 100 });
});

test('an amount-mismatch capture is refunded directly and the order stays unpaid', async () => {
    paymentService.verifyWebhookSignature = () => true;

    const order = {
        _id: 'o2',
        status: 'pending',
        cancellation: { isCancelled: false, refundStatus: 'not_applicable' },
        pricing: { totalAmount: 100 },
        paymentDetails: { method: 'razorpay', status: 'pending', razorpayOrderId: 'order_X', razorpayAmount: 10000 },
    };
    orderModel.findById = async () => order;
    let orderWrites = 0;
    orderModel.findOneAndUpdate = async () => { orderWrites += 1; return null; };
    const updates = [];
    orderModel.updateOne = async (filter, update) => { updates.push(update); return { modifiedCount: 1 }; };

    const refunds = [];
    paymentService.listRefunds = async () => ({ items: [] });
    paymentService.refundPayment = async (paymentId, amount) => {
        refunds.push({ paymentId, amount });
        return { success: true, refund: { id: 'rfnd_2' } };
    };

    const res = await callWebhook({
        event: 'payment.captured',
        payload: {
            payment: {
                entity: {
                    id: 'pay_LOW', order_id: 'order_X', amount: 5000,
                    currency: 'INR', status: 'captured', notes: { orderId: 'o2' },
                },
            },
        },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(orderWrites, 0, 'a rejected capture must not rewrite the order payment state');
    assert.equal(refunds.length, 1);
    assert.deepEqual(refunds[0], { paymentId: 'pay_LOW', amount: 50 });
    assert.match(updates[0].$push.orderNotes.note, /pay_LOW/);
});
