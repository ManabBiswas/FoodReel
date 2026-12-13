import mongoose from 'mongoose';

let transactionsSupported = null;

// Returns true if the database supports transactions for MongoDB
export const supportsTransactions = async () => {
    if (transactionsSupported !== null) return transactionsSupported;
    try {
        // https://docs.mongodb.com/manual/reference/command/hello/
        const hello = await mongoose.connection.db.admin().command({ hello: 1 });
        transactionsSupported = Boolean(hello.setName);
    } catch {
        // Do NOT cache the failure: a probe that runs before the DB connection
        // is ready (cold start) would otherwise disable transactions for the
        // whole process lifetime. Report false for this call, retry next time.
        return false;
    }
    return transactionsSupported;
};

export const runWithTransaction = async (work) => {
    if (!(await supportsTransactions())) return work(null);

    const session = await mongoose.startSession();
    try {
        return await session.withTransaction(() => work(session));
    } finally {
        await session.endSession();
    }
};

/** Test seam: forget the cached probe result. */
export const resetTransactionProbe = () => {
    transactionsSupported = null;
};
