import FoodFestEvent from "../models/FoodFestEvent.model.js";
import FoodFestTicket from "../models/FoodFestTicket.model.js";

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

    const [paid, unpaid] = await Promise.all([
        FoodFestTicket.updateMany(
            { eventId: event._id, status: 'valid' },
            { $set: { status: 'refund_pending', cancelledAt: new Date() } }
        ),
        // A payment confirmed after this point must hit the existing late-capture refund branch in finalizeTicketPayment, not become a valid ticket for a cancelled event.
        FoodFestTicket.updateMany(
            { eventId: event._id, status: 'pending_payment' },
            { $set: { status: 'cancelled', cancelledAt: new Date() } }
        )
    ]);

    // These pending tickets do not release their reserved seats
    // The event is terminal, so the inventory counter is dead with it
    // Release the seat here if cancellation ever becomes reversible
    return {
        ok: true,
        event,
        refunding: paid.modifiedCount,
        cancelledPending: unpaid.modifiedCount
    };
};
