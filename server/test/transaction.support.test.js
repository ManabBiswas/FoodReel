/**
 * The transaction-support probe must not cache a failure.
 *
 * Regression: a probe that ran before the DB connection was ready (cold
 * start) cached `false` forever, silently disabling transactions — and every
 * compensation path that depends on them — for the life of the process.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const mongoose = (await import('mongoose')).default;
const { supportsTransactions, resetTransactionProbe } =
    await import('../src/services/transactionSupport.js');

const originalDb = mongoose.connection.db;

after(() => {
    resetTransactionProbe();
    mongoose.connection.db = originalDb;
});

test('a failed probe reports false for that call but is retried next time', async () => {
    resetTransactionProbe();
    mongoose.connection.db = undefined;
    assert.equal(await supportsTransactions(), false, 'no DB yet: false for this call');

    mongoose.connection.db = {
        admin: () => ({ command: async () => ({ setName: 'rs0' }) })
    };
    assert.equal(
        await supportsTransactions(),
        true,
        'second call re-probes instead of serving the cached failure'
    );
});
