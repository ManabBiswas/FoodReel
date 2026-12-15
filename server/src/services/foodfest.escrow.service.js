import mongoose from "mongoose";
import FoodFestEscrowEntry from "../models/FoodFestEscrowEntry.model.js";
import FoodFestEvent from "../models/FoodFestEvent.model.js";
import { toPaise } from "./payment.verification.js";

/**
 * Escrow accrual (Phase 1b).   Escrow means
 * Money captured for FoodFest belongs to the event's organizer until it is released. This module records that debt as an immutable ledger; it never pays anything out. A credit is written when a payment finalises, a debit when a refund actually moves.
 */

// The gateway amount is authoritative (paise). The fallback covers records
// created before razorpayAmount was stored.
const paidPaise = (paymentDetails, fallbackRupees) => {
    const stored = paymentDetails?.razorpayAmount;
    return Number.isInteger(stored) && stored > 0 ? stored : toPaise(fallbackRupees);
};

// `$setOnInsert` + a unique source key makes every replay a no-op instead of a
// double count. Concurrent upserts can still race into E11000; that means the
// other delivery wrote the row, which is success.
const upsertEntry = async (entry) => {
    try {
        await FoodFestEscrowEntry.updateOne(
            { sourceType: entry.sourceType, sourceId: entry.sourceId, kind: entry.kind },
            { $setOnInsert: entry },
            { upsert: true }
        );
    } catch (error) {
        if (error?.code === 11000) return;
        throw error;
    }
};

const organizerFor = async (eventId) =>
    FoodFestEvent.findById(eventId).select('organizer organizerType').lean();

// Let failures propagate so the webhook returns 5xx and Razorpay retries;
// replays are idempotent and heal a missing credit.
const ensureCredit = async (entry) => {
    await upsertEntry(entry);
    return true;
};

/**
 * Record the ticket's captured amount as owed to the organizer. Safe to call on every finalisation and on idempotent replays.
 */
export const ensureTicketCredit = async (ticket) => {
    if (!ticket?._id) return false;
    const event = await organizerFor(ticket.eventId);
    if (!event) return false;

    return ensureCredit({
        eventId: ticket.eventId,
        organizer: event.organizer,
        organizerType: event.organizerType || 'admin',
        kind: 'ticket_sale',
        amountPaise: paidPaise(ticket.paymentDetails, ticket.priceAtPurchase),
        sourceType: 'ticket',
        sourceId: ticket._id,
        paymentId: ticket.paymentDetails?.razorpayPaymentId,
        occurredAt: ticket.paymentDetails?.paidAt || new Date()
    });
};

/**
 * Record the stall fee as owed to the organizer. Safe to call on every finalisation and on idempotent replays.
 */
export const ensureStallCredit = async (application) => {
    if (!application?._id) return false;
    const event = await organizerFor(application.eventId);
    if (!event) return false;

    return ensureCredit({
        eventId: application.eventId,
        organizer: event.organizer,
        organizerType: event.organizerType || 'admin',
        kind: 'stall_fee',
        amountPaise: paidPaise(application.paymentDetails, application.bidAmount),
        sourceType: 'stall',
        sourceId: application._id,
        paymentId: application.paymentDetails?.razorpayPaymentId,
        occurredAt: application.paymentDetails?.paidAt || new Date()
    });
};

/**
 * Reverse a credited sale: Throws on failure so the caller can keep the refund retryable instead of marking money refunded with no ledger row.
 *
 * A ticket/stall whose payment was never credited (late capture, duplicate capture) has no sale row, so nothing is debited and escrow cannot go negative. Every refund today is full, so the debit mirrors the credit.
 */
const ensureReversal = async ({ sourceType, sourceId, kind, creditKind, paymentId, refundId, refundedAt }) => {
    const credit = await FoodFestEscrowEntry.findOne({
        sourceType,
        sourceId,
        kind: creditKind
    }).lean();
    if (!credit) return false;

    await upsertEntry({
        eventId: credit.eventId,
        organizer: credit.organizer,
        organizerType: credit.organizerType,
        kind,
        amountPaise: -credit.amountPaise,
        sourceType,
        sourceId,
        paymentId: paymentId || credit.paymentId,
        refundId,
        occurredAt: refundedAt || new Date()
    });
    return true;
};

export const ensureTicketRefund = (ticket, refundId) =>
    ensureReversal({
        sourceType: 'ticket',
        sourceId: ticket._id,
        kind: 'ticket_refund',
        creditKind: 'ticket_sale',
        paymentId: ticket.paymentDetails?.razorpayPaymentId,
        refundId,
        refundedAt: ticket.refundedAt
    });

export const ensureStallRefund = (application, refundId) =>
    ensureReversal({
        sourceType: 'stall',
        sourceId: application._id,
        kind: 'stall_refund',
        creditKind: 'stall_fee',
        paymentId: application.paymentDetails?.razorpayPaymentId,
        refundId,
        refundedAt: application.refundedAt
    });

/**
 * Read model. `releasablePaise` is only money on a completed event: a running event past its scheduled endTime has not closed its gate yet.
 */
export const getEventEscrow = async (event, { includeEntries = false } = {}) => {
    const eventId = event?._id ?? event;
    const status = event?.status
        || (await FoodFestEvent.findById(eventId).select('status').lean())?.status;

    const [totals, entries] = await Promise.all([
        FoodFestEscrowEntry.aggregate([
            { $match: { eventId: new mongoose.Types.ObjectId(eventId) } },
            {
                $group: {
                    _id: null,
                    collectedPaise: {
                        $sum: { $cond: [{ $gt: ['$amountPaise', 0] }, '$amountPaise', 0] }
                    },
                    refundedPaise: {
                        $sum: { $cond: [{ $lt: ['$amountPaise', 0] }, '$amountPaise', 0] }
                    },
                    netPaise: { $sum: '$amountPaise' }
                }
            }
        ]),
        includeEntries
            ? FoodFestEscrowEntry.find({ eventId })
                .sort({ occurredAt: -1, _id: -1 })
                .limit(100)
                .lean()
            : []
    ]);

    const collectedPaise = totals[0]?.collectedPaise || 0;
    const refundedPaise = Math.abs(totals[0]?.refundedPaise || 0);
    const netPaise = totals[0]?.netPaise || 0;
    const completed = status === 'completed';

    return {
        collectedPaise,
        refundedPaise,
        netPaise,
        heldPaise: completed ? 0 : netPaise,
        releasablePaise: completed ? netPaise : 0,
        entries
    };
};
