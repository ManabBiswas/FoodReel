/**
 * Regression: the admin refund/contact queues and their server routes must stay
 * in step. A renamed route or an unmounted tab fails silently — the panel just
 * looks empty — which is how these two server endpoints shipped with no UI.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const client = (rel) => fs.readFileSync(path.join(ROOT, '..', 'Client', 'src', rel), 'utf8');

test('refund and contact endpoints exist on both sides of the wire', () => {
    const api = client('config/Api.jsx');
    for (const entry of [
        'pendingRefunds: `${BASE_URL}/admin/refunds/pending`',
        'decideRefund: (orderId) => `${BASE_URL}/admin/orders/${orderId}/refund/decision`',
        'contactMessages: `${BASE_URL}/admin/contact-messages`',
        'updateContactMessageStatus: (messageId) => `${BASE_URL}/admin/contact-messages/${messageId}/status`',
        'replyContactMessage: (messageId) => `${BASE_URL}/admin/contact-messages/${messageId}/reply`',
    ]) {
        assert.ok(api.includes(entry), `Api.jsx is missing ${entry}`);
    }

    const routes = read('src/routes/admin.route.js');
    for (const route of [
        "router.get('/refunds/pending'",
        "router.post('/orders/:orderId/refund/decision'",
        "router.get('/contact-messages'",
        "router.patch('/contact-messages/:messageId/status'",
        "router.post('/contact-messages/:messageId/reply'",
    ]) {
        assert.ok(routes.includes(route), `admin.route.js is missing ${route}`);
    }
});

test('every admin id-bearing route validates its path param', () => {
    const middlewareFor = {
        userId: 'userIdParams',
        partnerId: 'partnerIdParams',
        foodId: 'foodIdParams',
        adId: 'adIdParams',
        reviewId: 'reviewIdParams',
        ticketId: 'ticketIdParams',
        orderId: 'orderIdParams',
        messageId: 'messageIdParams',
        adminId: 'adminIdParams',
    };
    const lines = read('src/routes/admin.route.js').split(/\r?\n/);

    for (const line of lines) {
        if (!line.trim().startsWith('router.')) continue;
        for (const [param, middleware] of Object.entries(middlewareFor)) {
            if (line.includes(`:${param}`)) {
                assert.ok(line.includes(middleware), `unvalidated :${param} in ${line.trim()}`);
            }
        }
    }
});

test('both queues are mounted and reachable from the sidebar', () => {
    const dashboard = client('pages/Admin/AdminDashboard.jsx');
    const constants = client('Components/admin/adminConstants.jsx');

    assert.ok(
        dashboard.includes("activeTab === 'refunds' && <PendingRefundsTab"),
        'the refunds tab is never rendered'
    );
    assert.ok(
        dashboard.includes("activeTab === 'contact' && <ContactInboxTab"),
        'the contact tab is never rendered'
    );
    assert.ok(constants.includes("id: 'refunds'"), 'refunds is missing from the sidebar');
    assert.ok(constants.includes("id: 'contact'"), 'contact is missing from the sidebar');

    // The reply endpoint takes `message`; the tab sends `message`. Renaming one
    // side would turn every reply into a 400.
    assert.ok(
        client('Components/admin/tabs/ContactInboxTab.jsx').includes('{ message: text }'),
        'the reply tab must post the body key the controller reads'
    );
    assert.match(
        read('src/controllers/contact.controller.js'),
        /const \{ message \} = req\.body/,
        'the reply controller must read body.message'
    );
});
