import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBounded } from '../src/utils/concurrency.js';

test('runBounded runs every item and never exceeds the limit', async () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    const seen = [];
    let inFlight = 0;
    let peak = 0;

    await runBounded(items, 3, async (item) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(item);
        inFlight -= 1;
    });

    assert.deepEqual([...seen].sort((a, b) => a - b), items);
    assert.ok(peak > 1, 'work must actually run in parallel');
    assert.ok(peak <= 3, `peak ${peak} exceeded the limit`);
});

test('runBounded handles an empty list', async () => {
    let called = 0;
    await runBounded([], 5, async () => { called += 1; });
    assert.equal(called, 0);
});
