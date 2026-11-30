import FoodFestTicket from "../models/FoodFestTicket.model.js";
import FoodFestTier from "../models/FoodFestTier.model.js";

// How many released ticket ids the tier remembers for idempotency.

const RELEASE_MEMORY = 200;

/**
 * Return one reserved seat for an expired ticket. The tier update is atomic
 * and idempotent per ticket, so a retry after a crash cannot decrement twice.
 */
export const releaseReservedSeat = async (ticket, session) => {
    const released = await FoodFestTier.updateOne(
        {
            _id: ticket.tierId,
            reserved: { $gte: 1 },
            releasedTicketIds: { $ne: ticket._id }
        },
        {
            $inc: { reserved: -1 },
            $push: {
                releasedTicketIds: { $each: [ticket._id], $slice: -RELEASE_MEMORY }
            }
        },
        { session }
    );

    await FoodFestTicket.updateOne(
        { _id: ticket._id },
        { $unset: { seatReleasePending: 1 } },
        { session }
    );

    return released.modifiedCount > 0;
};

/**
 * Atomically expire a pending ticket and release its seat. The pending flag is written with the status change, so a crash at any point leaves a ticket the sweeper can repair.
 */
export const expireTicketAndReleaseSeat = async (ticketId, session) => {
    const claimed = await FoodFestTicket.findOneAndUpdate(
        { _id: ticketId, status: 'pending_payment' },
        { $set: { status: 'expired', seatReleasePending: true } },
        { session, new: true }
    );

    if (!claimed) return null;

    await releaseReservedSeat(claimed, session);
    return claimed;
};
