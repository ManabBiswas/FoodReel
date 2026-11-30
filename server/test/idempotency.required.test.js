/**
 * Regression for audit finding 24: `withIdempotency` passed a request straight
 * through when the `Idempotency-Key` header was missing, so a double-submit
 * could create two orders. The header is now required on every money-bearing
 * POST; these tests never reach the database because the key check comes first.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { withIdempotency } = await import('../src/services/idempotency.js');

const fakeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
};

const run = async (key) => {
    const req = { get: () => key, user: { _id: 'user-1' }, id: 'test-request' };
    const res = fakeRes();
    let nexted = false;

    await withIdempotency('order.create')(req, res, () => { nexted = true; });

    return { res, nexted };
};

test('a missing Idempotency-Key is a 400 and never reaches the handler', async () => {
    const { res, nexted } = await run(undefined);

    assert.equal(nexted, false);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'IDEMPOTENCY_KEY_REQUIRED');
});

test('an unusable Idempotency-Key is rejected too', async () => {
    const { res, nexted } = await run('x'.repeat(200));

    assert.equal(nexted, false);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'IDEMPOTENCY_KEY_REQUIRED');
});
