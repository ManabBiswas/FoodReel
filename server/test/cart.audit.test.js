/**
 * Regression for audit finding 23: POST /api/cart/checkout audited only
 * `isAvailable`, so a listing converted to an advertisement or deactivated
 * after it was added could still be ordered. The cart audit now applies the
 * same `postType`/`isActive` rule as POST /api/orders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { auditCartIssues } = await import('../src/controllers/cart.controller.js');

const line = (foodItem) => ({ _id: 'line-1', priceAtAdd: 100, foodItem });

test('a live food item has no issues', () => {
    const issues = auditCartIssues({
        items: [line({ name: 'Dosa', postType: 'food', isActive: true, isAvailable: true, price: 100 })]
    });
    assert.deepEqual(issues, []);
});

test('an item converted to an advertisement is not orderable', () => {
    const issues = auditCartIssues({
        items: [line({ name: 'Dosa', postType: 'ad', isActive: true, isAvailable: true, price: 100 })]
    });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].type, 'UNAVAILABLE');
});

test('a deactivated food item is not orderable', () => {
    const issues = auditCartIssues({
        items: [line({ name: 'Dosa', postType: 'food', isActive: false, isAvailable: true, price: 100 })]
    });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].type, 'UNAVAILABLE');
});
