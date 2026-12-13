/**
 * Run `fn` over `items` with at most `limit` calls in flight. Callers keep
 * their own per-item error handling so one failure cannot reject the batch.
 */
export const runBounded = async (items, limit, fn) => {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const item = items[next++];
            await fn(item);
        }
    });
    await Promise.all(workers);
};
