import FoodFestTicket from "../models/FoodFestTicket.model.js";
import FoodFestEvent from "../models/FoodFestEvent.model.js";
import FoodFestStallApplication from "../models/FoodFestStallApplication.model.js";
import mongoose from "mongoose";
import orderModel from "../models/order.model.js";
import { supportsTransactions } from "./transactionSupport.js";
import { expireTicketAndReleaseSeat, releaseReservedSeat } from "./foodfest.seat.service.js";
import { refundUnfinalisedTicket } from "./foodfest.ticket.service.js";
import { expireStallPaymentHold, refundUnfinalisedStall } from "./foodfest.stall.service.js";
import { initiateClaimedRefund } from "./refund.service.js";
import { runBounded } from "../utils/concurrency.js";

const REFUND_BATCH_SIZE = 20;
const REFUND_CONCURRENCY = 5;
const CANCELLED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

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
    const queued = await queueMissedCancelledTickets();
    const refunds = await drainCancelledEventRefunds();
    const stalls = await expireStallPaymentHolds();
    const stallRefunds = await drainCancelledStallRefunds();
    const orderRefunds = await retryFailedOrderRefunds();
    return { expired, repaired, queued, refunds, stalls, stallRefunds, orderRefunds };
};

/**
 * Stall bids that won their slot but never paid inside the 24h window:
 * expire the application and reopen the position for a new bid. The claim
 * inside expireStallPaymentHold is conditional, so a payment finalising in
 * the same instant wins exactly once and the slot stays booked.
 */
const expireStallPaymentHolds = async () => {
    const stale = await FoodFestStallApplication.find({
        status: 'payment_pending',
        paymentExpiresAt: { $lt: new Date() }
    }).select('_id eventId positionId').limit(100);

    let expired = 0;
    for (const application of stale) {
        try {
            if (await expireStallPaymentHold(application)) expired++;
        } catch (err) {
            console.error(`Failed to expire stall payment hold ${application._id}:`, err.message);
        }
    }
    if (expired) console.log(`Sweeper: expired ${expired} unpaid stall payment hold(s)`);
    return expired;
};

/** Drain paid-stall refunds queued by event cancellation, same batching
 *  and claim discipline as ticket refunds. On success the application
 *  becomes `refunded` (see recordStallRefund). */
const drainCancelledStallRefunds = async () => {
    const stalls = await FoodFestStallApplication.find({
        status: 'refund_pending',
        'paymentDetails.razorpayPaymentId': { $exists: true, $ne: null }
    }).limit(REFUND_BATCH_SIZE);

    let refunded = 0;
    if (stalls.length) {
        console.log(`Sweeper: refunding ${stalls.length} cancelled-event stall(s)`);
    }
    await runBounded(stalls, REFUND_CONCURRENCY, async (stall) => {
        try {
            const result = await refundUnfinalisedStall(
                stall,
                stall.paymentDetails.razorpayPaymentId,
                'Event cancelled'
            );
            if (result.refunded) refunded++;
        } catch (error) {
            console.error(`Failed to refund cancelled-event stall ${stall._id}:`, error.message);
        }
    });
    return { attempted: stalls.length, refunded };
};

/**
 * Retry order refunds that failed transiently at the gateway. Without this,
 * one Razorpay blip during a cancellation strands the customer's money
 * forever (nothing else ever re-reads `failed`). Stuck `processing` claims
 * older than 15 minutes are released to `failed` first so the claim in
 * initiateClaimedRefund can win again — the gateway list-first check there
 * makes the retry safe against double-paying.
 */
const retryFailedOrderRefunds = async () => {
    const staleBefore = new Date(Date.now() - 15 * 60 * 1000);
    const orders = await orderModel.find({
        'paymentDetails.status': 'completed',
        'paymentDetails.razorpayPaymentId': { $exists: true, $ne: null },
        $or: [
            { 'cancellation.refundStatus': 'failed' },
            { 'cancellation.refundStatus': 'processing', 'cancellation.refundInitiatedAt': { $lt: staleBefore } }
        ]
    }).select('_id cancellation pricing paymentDetails').limit(REFUND_BATCH_SIZE);

    let retried = 0;
    await runBounded(orders, REFUND_CONCURRENCY, async (order) => {
        try {
            if (order.cancellation?.refundStatus === 'processing') {
                await orderModel.updateOne(
                    { _id: order._id, 'cancellation.refundStatus': 'processing' },
                    { $set: { 'cancellation.refundStatus': 'failed' } }
                );
            }
            const amount = order.cancellation?.refundAmount || order.pricing?.totalAmount;
            const result = await initiateClaimedRefund({
                orderId: order._id,
                amount,
                initiatedBy: 'system',
                reason: 'Retrying failed order refund'
            });
            if (result.ok) retried++;
        } catch (error) {
            console.error(`Failed to retry order refund ${order._id}:`, error.message);
        }
    });
    if (retried) console.log(`Sweeper: retried ${retried} failed order refund(s)`);
    return retried;
};

/**
 * A payment verification already in flight when an event is cancelled can
 * commit a valid ticket after the cancel update ran. Re-queue those. The
 * lookback is finite because cancellation is terminal; a week covers any
 * request that slow.
 */
const queueMissedCancelledTickets = async () => {
    const events = await FoodFestEvent.find({
        status: 'cancelled',
        cancelledAt: { $gte: new Date(Date.now() - CANCELLED_LOOKBACK_MS) }
    }).select('_id').lean();

    if (events.length === 0) return 0;

    const result = await FoodFestTicket.updateMany(
        { eventId: { $in: events.map((event) => event._id) }, status: 'valid' },
        { $set: { status: 'refund_pending', cancelledAt: new Date() } }
    );
    return result.modifiedCount;
};

/** Drain the refund queue in small batches so one slow gateway call never
 *  blocks the rest of the sweep. Failures keep `refund_pending`, so the next
 *  sweep retries them. */
const drainCancelledEventRefunds = async () => {
    const tickets = await FoodFestTicket.find({
        status: 'refund_pending',
        'paymentDetails.razorpayPaymentId': { $exists: true, $ne: null }
    }).limit(REFUND_BATCH_SIZE);

    let refunded = 0;

    if (tickets.length) {
        console.log(`Sweeper: refunding ${tickets.length} cancelled-event ticket(s)`);
    }

    await runBounded(tickets, REFUND_CONCURRENCY, async (ticket) => {
        try {
            const result = await refundUnfinalisedTicket(
                ticket,
                ticket.paymentDetails.razorpayPaymentId,
                'Event cancelled'
            );
            if (result.refunded) refunded++;
        } catch (error) {
            console.error(`Failed to refund cancelled-event ticket ${ticket._id}:`, error.message);
        }
    });

    return { attempted: tickets.length, refunded };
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
