import FoodFestTicket from "../models/FoodFestTicket.model.js";
import mongoose from "mongoose";
import { supportsTransactions } from "./transactionSupport.js";
import { expireTicketAndReleaseSeat, releaseReservedSeat } from "./foodfest.seat.service.js";

let sweeperInterval = null;
let isRunning = false;

export const startTicketSweeper = () => {
    if (sweeperInterval) return;

    // Every 60 seconds. The callback is deliberately not async-wrapped by
    // setInterval: isRunning is checked first so a slow sweep never overlaps
    // itself, which is what let two runs claim the same ticket.
    sweeperInterval = setInterval(() => {
        if (isRunning) return;
        isRunning = true;
        expirePendingTickets()
            .catch((error) => console.error("Ticket sweeper error:", error))
            .finally(() => { isRunning = false; });
    }, 60 * 1000);

    console.log("Ticket sweeper scheduled every 60s");
};

export const stopTicketSweeper = () => {
    if (sweeperInterval) {
        clearInterval(sweeperInterval);
        sweeperInterval = null;
    }
};

/** Test seam: run one sweep directly without waiting on the interval. */
export const sweepOnce = () => expirePendingTickets();

const expirePendingTickets = async () => {
    const expiryThreshold = new Date(Date.now() - 15 * 60 * 1000); // 15 minutes ago

    // Find tickets stuck in pending_payment older than 15 mins. Bounded so a post-outage backlog cannot block the sweeper for minutes.
    const staleTickets = await FoodFestTicket.find({
        status: 'pending_payment',
        createdAt: { $lt: expiryThreshold }
    }).select('_id tierId').limit(100);

    const useTransaction = await supportsTransactions();

    let expired = 0;

    if (staleTickets.length) {
        console.log(`Sweeper: expiring ${staleTickets.length} pending ticket(s)`);
    }

    for (const ticket of staleTickets) {
        const session = useTransaction ? await mongoose.startSession() : null;

        try {
            if (session) session.startTransaction();

            const claimed = await expireTicketAndReleaseSeat(ticket._id, session);
            if (claimed) expired++;

            if (session) {
                if (claimed) await session.commitTransaction();
                else await session.abortTransaction();
            }
        } catch (err) {
            if (session) await session.abortTransaction().catch(() => {});
            console.error(`Failed to expire ticket ${ticket._id}:`, err);
        } finally {
            if (session) session.endSession();
        }
    }

    const repaired = await repairPendingSeatReleases(useTransaction);
    return { expired, repaired };
};

/**
 * Finish seat releases left behind by a crash between expiring the ticket and
 * decrementing the tier. Historical expired tickets never carry the flag, so
 * they are not touched.
 */
const repairPendingSeatReleases = async (useTransaction) => {
    const pending = await FoodFestTicket.find({ seatReleasePending: true })
        .select('_id tierId')
        .limit(100);

    if (pending.length === 0) return 0;

    console.log(`Sweeper: repairing ${pending.length} unreleased seat(s)`);
    let repaired = 0;

    for (const ticket of pending) {
        const session = useTransaction ? await mongoose.startSession() : null;

        try {
            if (session) session.startTransaction();

            await releaseReservedSeat(ticket, session);
            if (session) await session.commitTransaction();
            repaired++;
        } catch (err) {
            if (session) await session.abortTransaction().catch(() => {});
            console.error(`Failed to release seat for ticket ${ticket._id}:`, err);
        } finally {
            if (session) session.endSession();
        }
    }

    return repaired;
};
