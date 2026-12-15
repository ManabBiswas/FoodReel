import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import { serverFail } from "../../utils/apiError.js";
import FoodFestZone from "../../models/FoodFestZone.model.js";
import FoodFestTier from "../../models/FoodFestTier.model.js";
import FoodFestTicket from "../../models/FoodFestTicket.model.js";
import FoodFestCheckIn from "../../models/FoodFestCheckIn.model.js";
import FoodFestStallApplication from "../../models/FoodFestStallApplication.model.js";
import FoodFestStallReview from "../../models/FoodFestStallReview.model.js";
import EventProposal from "../../models/EventProposal.model.js";
import FoodFestEscrowEntry from "../../models/FoodFestEscrowEntry.model.js";
import { validateEventWindow } from "../../utils/eventDates.js";
import { cancelEventAndQueueRefunds, expireEventPaymentHolds } from "../../services/foodfest.cancellation.service.js";
import { getEventEscrow as readEventEscrow } from "../../services/foodfest.escrow.service.js";
import mongoose from "mongoose";

const EVENT_UPDATABLE = ['name', 'description', 'venue', 'startTime', 'endTime', 'salesStart', 'salesEnd', 'bannerImage'];
const ZONE_UPDATABLE = ['name', 'capacity', 'warningThreshold', 'criticalThreshold', 'tracksExit'];
const TIER_UPDATABLE = ['name', 'price', 'currency', 'quantity', 'active', 'salesStart', 'salesEnd'];

const pickFields = (body, allowed) => { //pick fields means only the ones that are allowed
    const out = {}; //out means 
    for (const key of allowed) {
        if (body[key] !== undefined) out[key] = body[key];
    }
    return out;
};

// Ticket states that represent real buyers
const LIVE_TICKET_STATUSES = ['pending_payment', 'valid', 'used', 'refund_pending'];

export const createEvent = async (req, res) => {
    try {
        const { name, description, venue, startTime, endTime, salesStart, salesEnd, bannerImage } = req.body;

        if (!name || !venue?.address || !venue?.city || !startTime || !endTime || !salesStart || !salesEnd) {
            return res.status(400).json({
                success: false,
                message: "Missing required fields: name, venue(address, city), startTime, endTime, salesStart, salesEnd"
            });
        }

        const dateError = validateEventWindow({ startTime, endTime, salesStart, salesEnd });
        if (dateError) {
            return res.status(400).json({ success: false, message: dateError });
        }

        const event = await FoodFestEvent.create({
            name,
            description,
            venue,
            startTime,
            endTime,
            salesStart,
            salesEnd,
            bannerImage,
            organizer: req.admin._id,
            organizerType: 'admin',
            status: 'draft'
        });

        res.status(201).json({
            success: true,
            message: "FoodFest event created successfully in draft status",
            event
        });
    } catch (error) {
        console.error("Create event error:", error);
        serverFail(res, error);
    }
};

export const getEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        const event = await FoodFestEvent.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
        res.status(200).json({ success: true, event });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/admin/events/:eventId/escrow
export const getEventEscrow = async (req, res) => {
    try {
        const event = await FoodFestEvent.findById(req.params.eventId);
        if (!event) return res.status(404).json({ success: false, message: "Event not found" });

        const escrow = await readEventEscrow(event, { includeEntries: true });
        res.status(200).json({ success: true, escrow });
    } catch (error) {
        serverFail(res, error);
    }
};

// Admin lists include drafts, unlike the public browse endpoint.
export const listEvents = async (req, res) => {
    try {
        const events = await FoodFestEvent.find().sort({ startTime: -1, createdAt: -1 });
        res.status(200).json({ success: true, events });
    } catch (error) {
        serverFail(res, error);
    }
};

export const listZones = async (req, res) => {
    try {
        const { eventId } = req.params;
        if (!mongoose.isValidObjectId(eventId)) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
        const event = await FoodFestEvent.exists({ _id: eventId });
        if (!event) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
        const zones = await FoodFestZone.find({ eventId }).sort({ name: 1 });
        res.status(200).json({ success: true, zones });
    } catch (error) {
        serverFail(res, error);
    }
};

export const listTiers = async (req, res) => {
    try {
        const { eventId } = req.params;
        if (!mongoose.isValidObjectId(eventId)) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
        const event = await FoodFestEvent.exists({ _id: eventId });
        if (!event) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
        const tiers = await FoodFestTier.find({ eventId }).sort({ price: 1 });
        res.status(200).json({ success: true, tiers });
    } catch (error) {
        serverFail(res, error);
    }
};

export const updateEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        const updates = pickFields(req.body, EVENT_UPDATABLE);

        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ success: false, message: "No updatable fields provided" });
        }

        const event = await FoodFestEvent.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }

        const dateError = validateEventWindow({
            startTime: updates.startTime ?? event.startTime,
            endTime: updates.endTime ?? event.endTime,
            salesStart: updates.salesStart ?? event.salesStart,
            salesEnd: updates.salesEnd ?? event.salesEnd
        });
        if (dateError) {
            return res.status(400).json({ success: false, message: dateError });
        }

        event.set(updates);
        await event.save();

        res.status(200).json({ success: true, message: "Event updated successfully", event });
    } catch (error) {
        serverFail(res, error);
    }
};

export const deleteEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        const liveTickets = await FoodFestTicket.countDocuments({
            eventId,
            status: { $in: LIVE_TICKET_STATUSES }
        });
        if (liveTickets > 0) {
            return res.status(409).json({   //409 for conflict
                success: false,
                message: `Cannot delete: ${liveTickets} ticket(s) are outstanding. Cancel and refund them first.`
            });
        }

        // Paid stall fees are money owed back to partners; deleting the rows would erase the only record of it. Cancel (which queues refunds) instead.
        const paidStalls = await FoodFestStallApplication.countDocuments({
            eventId,
            status: { $in: ['approved', 'refund_pending'] },
            'paymentDetails.razorpayPaymentId': { $exists: true, $ne: null }
        });
        if (paidStalls > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete: ${paidStalls} paid stall(s) are outstanding. Cancel the event to refund them first.`
            });
        }

        // Ledger rows are the financial audit trail: deleting the event would
        // orphan every credit/refund recorded against it.
        if (await FoodFestEscrowEntry.exists({ eventId })) {
            return res.status(409).json({
                success: false,
                message: "Cannot delete: this event has escrow ledger entries. Cancel the event instead so the financial audit trail is kept."
            });
        }

        // Check-ins are the gate audit trail. Deleting the event would make
        // them unreadable, so refuse like deleteZone does; use cancelled status.
        const checkIns = await FoodFestCheckIn.countDocuments({ eventId });
        if (checkIns > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete: ${checkIns} check-in(s) are part of the gate audit trail. Mark the event cancelled instead.`
            });
        }

        const event = await FoodFestEvent.findByIdAndDelete(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
        // Cascade delete zones, tiers, stalls and their reviews. Stall rows are
        // only reachable through the event, so leaving them behind helps nobody.
        await FoodFestZone.deleteMany({ eventId });
        await FoodFestTier.deleteMany({ eventId });
        const stalls = await FoodFestStallApplication.find({ eventId }).select('_id').lean();
        if (stalls.length > 0) {
            await FoodFestStallReview.deleteMany({ stall: { $in: stalls.map((s) => s._id) } });
        }
        await FoodFestStallApplication.deleteMany({ eventId });
        // A proposal is user history; keep it, but drop the dead event link.
        await EventProposal.updateMany({ eventId }, { $unset: { eventId: 1 } });

        res.status(200).json({ success: true, message: "Event and associated data deleted successfully" });
    } catch (error) {
        serverFail(res, error);
    }
};

export const createZone = async (req, res) => {
    try {
        const { eventId } = req.params;
        // Never create a zone that no event can ever reference.
        if (!mongoose.isValidObjectId(eventId) || !(await FoodFestEvent.exists({ _id: eventId }))) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
        const { name, capacity, warningThreshold, criticalThreshold, tracksExit } = req.body;

        const zone = await FoodFestZone.create({
            eventId,
            name,
            capacity,
            warningThreshold,
            criticalThreshold,
            tracksExit
        });

        res.status(201).json({ success: true, zone });
    } catch (error) {
        serverFail(res, error);
    }
};

export const updateZone = async (req, res) => {
    try {
        const { zoneId } = req.params;
        const updates = pickFields(req.body, ZONE_UPDATABLE);
        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ success: false, message: "No updatable fields provided" });
        }
        const zone = await FoodFestZone.findByIdAndUpdate(zoneId, { $set: updates }, { new: true, runValidators: true });
        if (!zone) return res.status(404).json({ success: false, message: "Zone not found" });
        res.status(200).json({ success: true, zone });
    } catch (error) {
        serverFail(res, error);
    }
};

export const deleteZone = async (req, res) => {
    try {
        const { zoneId } = req.params;
 // Guard: check-ins reference the zone; deleting it orphans the entry audit trail for people physically inside the venue.
        const checkIns = await FoodFestCheckIn.countDocuments({ zoneId });
        if (checkIns > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete: ${checkIns} check-in(s) reference this zone.`
            });
        }

        const zone = await FoodFestZone.findByIdAndDelete(zoneId);
        if (!zone) return res.status(404).json({ success: false, message: "Zone not found" });
        res.status(200).json({ success: true, message: "Zone deleted successfully" });
    } catch (error) {
        serverFail(res, error);
    }
};

export const createTier = async (req, res) => {
    try {
        const { eventId } = req.params;
        // Never create a tier that no event can ever reference.
        if (!mongoose.isValidObjectId(eventId) || !(await FoodFestEvent.exists({ _id: eventId }))) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }
//  Whitelist (no spread of req.body): sold/reserved start at their schema defaults and can only be moved by the ticket flows.
        const tier = await FoodFestTier.create({
            eventId,
            ...pickFields(req.body, TIER_UPDATABLE)
        });
        res.status(201).json({ success: true, tier });
    } catch (error) {
        serverFail(res, error);
    }
};

export const updateTier = async (req, res) => {
    try {
        const { tierId } = req.params;
        const updates = pickFields(req.body, TIER_UPDATABLE);
        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ success: false, message: "No updatable fields provided" });
        }

        // A tier can never shrink below tickets already sold or reserved.
        const capacityGuard = updates.quantity !== undefined
            ? { $expr: { $gte: [Number(updates.quantity), { $add: ['$sold', '$reserved'] }] } }
            : {};

        const tier = await FoodFestTier.findOneAndUpdate(
            { _id: tierId, ...capacityGuard },
            { $set: updates },
            { new: true, runValidators: true }
        );
        if (!tier) {
            const exists = await FoodFestTier.exists({ _id: tierId });
            if (!exists) return res.status(404).json({ success: false, message: "Tier not found" });
            return res.status(409).json({
                success: false,
                message: "quantity cannot be lower than sold + reserved"
            });
        }
        res.status(200).json({ success: true, tier });
    } catch (error) {
        serverFail(res, error);
    }
};

export const deleteTier = async (req, res) => {
    try {
        const { tierId } = req.params;
// Guard: deleting a tier with sales strands its buyers (and would silently zero the availability check for tickets already held).
        const liveTickets = await FoodFestTicket.countDocuments({
            tierId,
            status: { $in: LIVE_TICKET_STATUSES }
        });
        if (liveTickets > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete: ${liveTickets} ticket(s) were sold on this tier.`
            });
        }

        const tier = await FoodFestTier.findByIdAndDelete(tierId);
        if (!tier) return res.status(404).json({ success: false, message: "Tier not found" });
        res.status(200).json({ success: true, message: "Tier deleted successfully" });
    } catch (error) {
        serverFail(res, error);
    }
};

export const checkCapacity = async (req, res) => {
    try {
        const { eventId } = req.params;
        
        const zones = await FoodFestZone.find({ eventId });
        const tiers = await FoodFestTier.find({ eventId });

        const totalZoneCapacity = zones.reduce((sum, z) => sum + z.capacity, 0);
        const totalTicketQuantity = tiers.reduce((sum, t) => sum + t.quantity, 0);

        const overshootBy = totalTicketQuantity - totalZoneCapacity;
        
        res.status(200).json({
            success: true,
            oversold: overshootBy > 0,
            totalZoneCapacity,
            totalTicketQuantity,
            overshootBy: Math.max(0, overshootBy)
        });
    } catch (error) {
        serverFail(res, error);
    }
};

export const publishEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        const event = await FoodFestEvent.findById(eventId);
        if (!event) return res.status(404).json({ success: false, message: "Event not found" });

        if (event.status !== 'draft') {
            return res.status(400).json({ success: false, message: "Only draft events can be published" });
        }

        event.status = 'published';
        await event.save();

        // Run capacity check as a guardrail
        const zones = await FoodFestZone.find({ eventId });
        const tiers = await FoodFestTier.find({ eventId });
        const totalZoneCapacity = zones.reduce((sum, z) => sum + z.capacity, 0);
        const totalTicketQuantity = tiers.reduce((sum, t) => sum + t.quantity, 0);
        
        const warnings = [];
        if (totalTicketQuantity > totalZoneCapacity) {
            warnings.push(`Warning: Total ticket quantity (${totalTicketQuantity}) exceeds venue capacity (${totalZoneCapacity})`);
        }

        res.status(200).json({ 
            success: true, 
            message: "Event published successfully", 
            event,
            warnings 
        });
    } catch (error) {
        serverFail(res, error);
    }
};

export const goLiveEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        const event = await FoodFestEvent.findById(eventId);
        if (!event) return res.status(404).json({ success: false, message: "Event not found" });

        if (event.status !== 'published') {
            return res.status(400).json({ success: false, message: "Event must be published before going live" });
        }

        const now = new Date();
        if (now < event.startTime || now > event.endTime) {
            return res.status(400).json({ success: false, message: "Cannot go live outside event date range" });
        }

        event.status = 'live';
        await event.save();

        res.status(200).json({ success: true, message: "Event is now LIVE", event });
    } catch (error) {
        serverFail(res, error);
    }
};

export const completeEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        const event = await FoodFestEvent.findById(eventId);
        if (!event) return res.status(404).json({ success: false, message: "Event not found" });

        // Mirrors completeMyEvent
        if (!['published', 'live'].includes(event.status)) {
            return res.status(400).json({
                success: false,
                message: "Only published or live events can be completed"
            });
        }

        event.status = 'completed';
        await event.save();

        // Unpaid holds die with the event; a late capture refunds instead of finalising against a completed event.
        await expireEventPaymentHolds(eventId);

        res.status(200).json({ success: true, message: "Event marked as completed", event });
    } catch (error) {
        serverFail(res, error);
    }
};

/**
 * PATCH /api/foodfest/admin/events/:eventId/cancel
 * Stop the event and queue every paid, unused ticket for a full refund
 */
export const cancelEvent = async (req, res) => {
    try {
        const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
        if (reason.length < 5 || reason.length > 300) {
            return res.status(400).json({
                success: false,
                message: "A reason of 5-300 characters is required to cancel an event"
            });
        }

        const result = await cancelEventAndQueueRefunds({
            eventId: req.params.eventId,
            by: 'admin',
            reason
        });
        if (!result.ok) {
            return res.status(result.status).json({ success: false, message: result.message });
        }

        res.status(200).json({
            success: true,
            message: `Event cancelled. ${result.refunding} ticket(s) queued for refund.`,
            event: result.event,
            refunding: result.refunding
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// PATCH /api/foodfest/admin/events/:eventId/organizer-access - Grant or revoke a user-hosted event's organizer powers.
export const setOrganizerAccess = async (req, res) => {
    try {
        const { eventId } = req.params;
        const { granted, reason } = req.body;

        if (typeof granted !== 'boolean') {
            return res.status(400).json({
                success: false,
                message: "granted must be true or false"
            });
        }
        if (!mongoose.isValidObjectId(eventId)) {
            return res.status(404).json({ success: false, message: "Event not found" });
        }

        const event = await FoodFestEvent.findById(eventId);
        if (!event) return res.status(404).json({ success: false, message: "Event not found" });
        if (event.organizerType !== 'user') {
            return res.status(400).json({
                success: false,
                message: "Only user-hosted events can have organizer access"
            });
        }

        let update;
        if (granted) {
            update = {
                $set: {
                    organizerAccess: true,
                    organizerAccessGrantedAt: new Date(),
                    organizerAccessGrantedBy: req.admin._id
                },
                // A restored organizer starts clean; the old reason is history
                // the admin already saw when it was revoked.
                $unset: {
                    organizerAccessRevokedAt: "",
                    organizerAccessRevokedBy: "",
                    organizerAccessRevokedReason: ""
                }
            };
        } else {
            const revokeReason = typeof reason === 'string' ? reason.trim() : "";
            if (revokeReason.length < 5 || revokeReason.length > 300) {
                return res.status(400).json({
                    success: false,
                    message: "A reason of 5-300 characters is required to revoke organizer access"
                });
            }
            update = {
                $set: {
                    organizerAccess: false,
                    organizerAccessRevokedAt: new Date(),
                    organizerAccessRevokedBy: req.admin._id,
                    organizerAccessRevokedReason: revokeReason
                }
            };
        }

        const updated = await FoodFestEvent.findByIdAndUpdate(eventId, update, { new: true });

        res.status(200).json({
            success: true,
            message: granted ? "Organizer access granted" : "Organizer access revoked",
            event: updated
        });
    } catch (error) {
        serverFail(res, error);
    }
};
