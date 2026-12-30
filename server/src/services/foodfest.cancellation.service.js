import FoodFestEvent from "../models/FoodFestEvent.model.js";
import FoodFestTicket from "../models/FoodFestTicket.model.js";
import FoodFestStallApplication from "../models/FoodFestStallApplication.model.js";

/**
 * Cancel an event and queue its paid, unused tickets for refund.
 *
 * The event write is conditional on its live state, so two cancels (or a cancel racing a completion) cannot both succeed. Refunds are not issued here: a popular event can hold hundreds of tickets, and the HTTP request must not wait on that many gateway calls. `foodfest.sweeper.js` drains the queue in small batches with the existing claim/lock helper.

 * Used tickets are deliberately left alone: the holder attended. That is the mid-event shutdown rule — valid tickets refund, scanned tickets do not.
 */
export const cancelEventAndQueueRefunds = async ({ eventId, by, reason }) => {
    const event = await FoodFestEvent.findOneAndUpdate(
        { _id: eventId, status: { $in: ['published', 'live'] } },
        {
            $set: {
                status: 'cancelled',
                cancelledAt: new Date(),
                cancelledBy: by,
                cancellationReason: reason
            }
        },
        { new: true }
    );

    if (!event) {
        const current = await FoodFestEvent.findById(eventId).select('status').lean();
        if (!current) {
            return { ok: false, status: 404, message: 'Event not found' };
        }
        return {
            ok: false,
            status: 409,
            message: `Only published or live events can be cancelled (this one is ${current.status})`
        };
    }

    const [paid, unpaid, paidStalls, expiredStalls, pendingStalls] = await Promise.all([
        FoodFestTicket.updateMany(
            { eventId: event._id, status: 'valid' },
            { $set: { status: 'refund_pending', cancelledAt: new Date() } }
        ),
        // A payment confirmed after this point must hit the existing late-capture refund branch in finalizeTicketPayment, not become a valid ticket for a cancelled event.
        FoodFestTicket.updateMany(
            { eventId: event._id, status: 'pending_payment' },
            { $set: { status: 'cancelled', cancelledAt: new Date() } }
        ),
        // Paid approved stalls are owed their fee back
        FoodFestStallApplication.updateMany(
            {
                eventId: event._id,
                status: 'approved',
                'paymentDetails.razorpayPaymentId': { $exists: true, $ne: null }
            },
            { $set: { status: 'refund_pending' } }
        ),
        FoodFestStallApplication.updateMany(
            { eventId: event._id, status: 'payment_pending' },
            { $set: { status: 'expired' } }
        ),
        FoodFestStallApplication.updateMany(
            { eventId: event._id, status: 'pending' },
            {
                $set: {
                    status: 'rejected',
                    rejectionReason: reason
                        ? `Event was cancelled: ${reason}`
                        : 'Event was cancelled'
                }
            }
        )
    ]);

    // These pending tickets do not release their reserved seats
    // The event is terminal, so the inventory counter is dead with it
    // Release the seat here if cancellation ever becomes reversible
    return {
        ok: true,
        event,
        refunding: paid.modifiedCount,
        cancelledPending: unpaid.modifiedCount,
        refundingStalls: paidStalls.modifiedCount,
        expiredStalls: expiredStalls.modifiedCount,
        rejectedStalls: pendingStalls.modifiedCount
    };
};

/**
 * When an event completes, its unpaid holds die with it: pending tickets are
 * cancelled (a late capture auto-refunds through the finaliser instead of
 * becoming a valid-but-unusable ticket) and stall payment holds expire.
 * Paid stalls on a completed event are NOT refunded — the stall was delivered.
 */
export const expireEventPaymentHolds = async (eventId) => {
    const [tickets, stalls, pendingStalls] = await Promise.all([
        FoodFestTicket.updateMany(
            { eventId, status: 'pending_payment' },
            { $set: { status: 'cancelled', cancelledAt: new Date() } }
        ),
        FoodFestStallApplication.updateMany(
            { eventId, status: 'payment_pending' },
            { $set: { status: 'expired' } }
        ),
        FoodFestStallApplication.updateMany(
            { eventId, status: 'pending' },
            { $set: { status: 'rejected', rejectionReason: 'Event has already completed' } }
        )
    ]);
    return {
        cancelledTickets: tickets.modifiedCount,
        expiredStalls: stalls.modifiedCount,
        rejectedStalls: pendingStalls.modifiedCount
    };
};
