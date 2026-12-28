import mongoose from "mongoose";
import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import FoodFestTier from "../../models/FoodFestTier.model.js";
import FoodFestZone from "../../models/FoodFestZone.model.js";
import FoodFestTicket from "../../models/FoodFestTicket.model.js";
import FoodFestCheckIn from "../../models/FoodFestCheckIn.model.js";
import FoodFestStallApplication from "../../models/FoodFestStallApplication.model.js";
import { decideApplication } from "./application.admin.controller.js";
import userModel from "../../models/user.Model.js";
import { serverFail } from "../../utils/apiError.js";
import { validateEventWindow } from "../../utils/eventDates.js";
import { cancelEventAndQueueRefunds, expireEventPaymentHolds } from "../../services/foodfest.cancellation.service.js";
import { getEventEscrow } from "../../services/foodfest.escrow.service.js";

const EVENT_UPDATABLE = [
    'name',
    'description',
    'venue',
    'startTime',
    'endTime',
    'salesStart',
    'salesEnd',
    'bannerImage'
];
const ZONE_UPDATABLE = ['name', 'capacity', 'warningThreshold', 'criticalThreshold', 'tracksExit'];
const TIER_UPDATABLE = ['name', 'price', 'currency', 'quantity', 'active', 'salesStart', 'salesEnd'];

// Ticket states that represent real buyers.
const LIVE_TICKET_STATUSES = ['pending_payment', 'valid', 'used'];
const LOCKED_EVENT_STATUSES = ['completed', 'cancelled'];

const pickFields = (body, allowed) => {
    const out = {};
    for (const key of allowed) {
        if (body[key] !== undefined) out[key] = body[key];
    }
    return out;
};

const fail = (status, message) => ({ status, message });

/**
 * Resolve an event that belongs to this user and has been granted organizer
 * access by an admin. A missing/foreign event is reported as 404 so the API
 * does not reveal other organizers' events.
 */
export const findOwnedEvent = async (userId, eventId) => {
    if (!mongoose.isValidObjectId(eventId)) return fail(404, "Event not found");

    const event = await FoodFestEvent.findOne({
        _id: eventId,
        organizerType: 'user',
        $or: [{ organizer: userId }, { coOrganizers: userId }]
    });
    if (!event) return fail(404, "Event not found");
    if (!event.organizerAccess) {
        return fail(403, "Organizer access has not been granted for this event");
    }
    return { event };
};

/**
 * Resolve an event this user may work the gate for: its creator,
 * co-organizers, or assigned gate staff. Management endpoints keep using
 * findOwnedEvent so gate staff cannot edit the event.
 */
export const findGateEvent = async (userId, eventId) => {
    if (!mongoose.isValidObjectId(eventId)) return fail(404, "Event not found");

    const event = await FoodFestEvent.findOne({
        _id: eventId,
        organizerType: 'user',
        $or: [{ organizer: userId }, { coOrganizers: userId }, { gateStaff: userId }]
    });
    if (!event) return fail(404, "Event not found");
    if (!event.organizerAccess) {
        return fail(403, "Organizer access has not been granted for this event");
    }
    return { event };
};

const findOwnedTier = async (userId, tierId) => {
    if (!mongoose.isValidObjectId(tierId)) return fail(404, "Ticket tier not found");

    const tier = await FoodFestTier.findById(tierId);
    if (!tier) return fail(404, "Ticket tier not found");

    const access = await findOwnedEvent(userId, tier.eventId);
    if (access.status) return access;
    return { tier, event: access.event };
};

const findOwnedZone = async (userId, zoneId) => {
    if (!mongoose.isValidObjectId(zoneId)) return fail(404, "Zone not found");

    const zone = await FoodFestZone.findById(zoneId);
    if (!zone) return fail(404, "Zone not found");

    const access = await findOwnedEvent(userId, zone.eventId);
    if (access.status) return access;
    return { zone, event: access.event };
};

const isEventOrganizer = (event, userId) => String(event.organizer) === String(userId);

const TICKET_FINANCIAL_FIELDS = [
    'priceAtPurchase', 'paymentDetails',
    'refundClaimedAt', 'refundId', 'refundedAt',
    'duplicateRefundPaymentId', 'duplicateRefundId', 'duplicateRefundedAt'
];
const STALL_FINANCIAL_FIELDS = [
    'paymentDetails',
    'refundClaimedAt', 'refundId', 'refundedAt',
    'duplicateRefundPaymentId', 'duplicateRefundId', 'duplicateRefundedAt'
];

const redactEventFinancials = (event, isCreator) => {
    if (isCreator) return event;
    const plain = typeof event?.toObject === 'function' ? event.toObject() : event;
    if (plain?.stats) delete plain.stats.totalRevenue;
    return plain;
};

const summarizeEvent = async (event, { includeFinancials = true } = {}) => {
    const eventId = event._id || event;
    const [rows, tiers, escrow] = await Promise.all([
        FoodFestTicket.aggregate([
            { $match: { eventId: new mongoose.Types.ObjectId(eventId) } },
            {
                $group: {
                    _id: '$status',
                    count: { $sum: 1 },
                    revenue: { $sum: '$priceAtPurchase' }
                }
            }
        ]),
        FoodFestTier.find({ eventId }).select('quantity sold reserved'),
        includeFinancials ? getEventEscrow(event) : null
    ]);

    const byStatus = {};
    let totalTickets = 0;
    let revenue = 0;

    for (const row of rows) {
        byStatus[row._id] = row.count;
        totalTickets += row.count;
        // Only paid tickets count as revenue; pending/refunded/cancelled do not.
        if (row._id === 'valid' || row._id === 'used') revenue += row.revenue || 0;
    }

    return {
        totalTickets,
        byStatus,
        checkedIn: byStatus.used || 0,
        capacity: tiers.reduce((sum, tier) => sum + tier.quantity, 0),
        sold: tiers.reduce((sum, tier) => sum + tier.sold, 0),
        reserved: tiers.reduce((sum, tier) => sum + tier.reserved, 0),
        ...(includeFinancials ? { revenue, escrow } : {})
    };
};

const capacityWarnings = (zones, tiers, venueCapacity) => {
    const zoneCapacity = zones.reduce((sum, zone) => sum + zone.capacity, 0);
    const tierCapacity = tiers.reduce((sum, tier) => sum + tier.quantity, 0);
    // Zones are the live capacity source. Before any zone exists, fall back to
    // the venue's declared max capacity so publishing a small event does not
    // warn against a meaningless zero.
    const effectiveCapacity = zones.length > 0
        ? zoneCapacity
        : Number(venueCapacity) || 0;
    const warnings = [];

    if (effectiveCapacity > 0 && tierCapacity > effectiveCapacity) {
        warnings.push(
            `Total ticket quantity (${tierCapacity}) exceeds venue capacity (${effectiveCapacity})`
        );
    }
    return warnings;
};

// GET /api/foodfest/organizer/events
export const listMyEvents = async (req, res) => {
    try {
        const events = await FoodFestEvent.find({
            organizerType: 'user',
            $or: [{ organizer: req.user._id }, { coOrganizers: req.user._id }]
        }).sort({ startTime: 1, createdAt: -1 }).lean();

        res.status(200).json({
            success: true,
            events: events.map((event) => redactEventFinancials(event, isEventOrganizer(event, req.user._id)))
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/organizer/events/:eventId
export const getMyEvent = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const { event } = access;
        const isCreator = isEventOrganizer(event, req.user._id);
        await event.populate('coOrganizers', 'email');
        await event.populate('gateStaff', 'firstName lastName email');
        const [tiers, zones, summary] = await Promise.all([
            FoodFestTier.find({ eventId: event._id }).sort({ price: 1 }),
            FoodFestZone.find({ eventId: event._id }).sort({ name: 1 }),
            summarizeEvent(event, { includeFinancials: isCreator })
        ]);

        res.status(200).json({
            success: true,
            event: redactEventFinancials(event, isCreator),
            tiers,
            zones,
            summary
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/organizer/gate/events  - Events the logged-in user may scan for, with the zones the scanner needs.
export const listMyGateEvents = async (req, res) => {
    try {
        const events = await FoodFestEvent.find({
            organizerType: 'user',
            organizerAccess: true,
            $or: [
                { organizer: req.user._id },
                { coOrganizers: req.user._id },
                { gateStaff: req.user._id }
            ]
        })
            .select('name status startTime endTime venue')
            .sort({ startTime: 1 })
            .lean();

        if (events.length === 0) {
            return res.status(200).json({ success: true, events: [] });
        }

        const zones = await FoodFestZone.find({
            eventId: { $in: events.map((event) => event._id) }
        }).sort({ name: 1 }).lean();

        const zonesByEvent = new Map();
        for (const zone of zones) {
            const key = String(zone.eventId);
            if (!zonesByEvent.has(key)) zonesByEvent.set(key, []);
            zonesByEvent.get(key).push(zone);
        }

        res.status(200).json({
            success: true,
            events: events.map((event) => ({
                ...event,
                zones: zonesByEvent.get(String(event._id)) || []
            }))
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// PUT /api/foodfest/organizer/events/:eventId
export const updateMyEvent = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const { event } = access;
        if (LOCKED_EVENT_STATUSES.includes(event.status) || event.status === 'live') {
            return res.status(409).json({
                success: false,
                message: "Event details can only be changed before the event goes live"
            });
        }

        const updates = pickFields(req.body, EVENT_UPDATABLE);
        const hasCoOrganizers = req.body.coOrganizers !== undefined;
        if (Object.keys(updates).length === 0 && !hasCoOrganizers) {
            return res.status(400).json({ success: false, message: "No updatable fields provided" });
        }

        // shortcut: co-organizers share the pre-live event-edit window; split
        // this into its own endpoint if they must change during a live event.
        if (hasCoOrganizers) {
            if (String(event.organizer) !== String(req.user._id)) {
                return res.status(403).json({
                    success: false,
                    message: "Only the event creator can change co-organizers"
                });
            }

            const emails = Array.isArray(req.body.coOrganizers)
                ? [...new Set(req.body.coOrganizers.map((email) => String(email).trim().toLowerCase()).filter(Boolean))]
                : null;
            if (!emails || emails.length > 10) {
                return res.status(400).json({
                    success: false,
                    message: "coOrganizers must be an array of up to 10 email addresses"
                });
            }

            if (emails.length === 0) {
                event.coOrganizers = [];
            } else {
                const escaped = emails.map((email) => email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                const users = await userModel.find({
                    $or: escaped.map((email) => ({ email: { $regex: `^${email}$`, $options: 'i' } }))
                }).select('_id email');

                const found = new Set(users.map((user) => user.email.toLowerCase()));
                const missing = emails.filter((email) => !found.has(email));
                if (missing.length > 0) {
                    return res.status(400).json({
                        success: false,
                        message: `No registered user found for: ${missing.join(', ')}`
                    });
                }
                if (users.some((user) => String(user._id) === String(event.organizer))) {
                    return res.status(400).json({
                        success: false,
                        message: "The event creator is already an organizer"
                    });
                }
                event.coOrganizers = users.map((user) => user._id);
            }
        }

        if (updates.venue) {
            const currentVenue = event.venue?.toObject ? event.venue.toObject() : { ...event.venue };
            updates.venue = { ...currentVenue, ...updates.venue };
            if (!updates.venue.address || !updates.venue.city) {
                return res.status(400).json({
                    success: false,
                    message: "Venue address and city are required"
                });
            }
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

        res.status(200).json({
            success: true,
            message: "Event updated successfully",
            event: redactEventFinancials(event, isEventOrganizer(event, req.user._id))
        });
    } catch (error) {
        serverFail(res, error);
    }
};

const GATE_STAFF_LIMIT = 25;

// PUT /api/foodfest/organizer/events/:eventId/gate-staff  - Organizers assign normal user accounts as gate volunteers for their event.
export const updateMyGateStaff = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }
        if (LOCKED_EVENT_STATUSES.includes(access.event.status)) {
            return res.status(409).json({
                success: false,
                message: "Cannot change gate staff on a completed or cancelled event"
            });
        }

        const emails = Array.isArray(req.body.gateStaff)
            ? [...new Set(req.body.gateStaff.map((email) => String(email).trim().toLowerCase()).filter(Boolean))]
            : null;
        if (!emails || emails.length > GATE_STAFF_LIMIT) {
            return res.status(400).json({
                success: false,
                message: `gateStaff must be an array of up to ${GATE_STAFF_LIMIT} email addresses`
            });
        }

        if (emails.length === 0) {
            access.event.gateStaff = [];
        } else {
            const escaped = emails.map((email) => email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
            const users = await userModel.find({
                $or: escaped.map((email) => ({ email: { $regex: `^${email}$`, $options: 'i' } }))
            }).select('_id email');

            const found = new Set(users.map((user) => user.email.toLowerCase()));
            const missing = emails.filter((email) => !found.has(email));
            if (missing.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: `No registered user found for: ${missing.join(', ')}`
                });
            }
            access.event.gateStaff = users.map((user) => user._id);
        }

        await access.event.save();
        await access.event.populate('gateStaff', 'firstName lastName email');

        res.status(200).json({
            success: true,
            message: "Gate staff updated",
            gateStaff: access.event.gateStaff
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/organizer/events/:eventId/tiers
export const listMyTiers = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const tiers = await FoodFestTier.find({ eventId: access.event._id }).sort({ price: 1 });
        res.status(200).json({ success: true, tiers });
    } catch (error) {
        serverFail(res, error);
    }
};

// POST /api/foodfest/organizer/events/:eventId/tiers
export const createMyTier = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        if (LOCKED_EVENT_STATUSES.includes(access.event.status)) {
            return res.status(409).json({
                success: false,
                message: "Cannot add ticket tiers to a completed or cancelled event"
            });
        }

        const fields = pickFields(req.body, TIER_UPDATABLE);
        if (!fields.name || fields.price === undefined || fields.quantity === undefined) {
            return res.status(400).json({
                success: false,
                message: "name, price and quantity are required"
            });
        }

        const tier = await FoodFestTier.create({
            eventId: access.event._id,
            ...fields
        });

        res.status(201).json({ success: true, tier });
    } catch (error) {
        serverFail(res, error);
    }
};

// PUT /api/foodfest/organizer/tiers/:tierId
export const updateMyTier = async (req, res) => {
    try {
        const access = await findOwnedTier(req.user._id, req.params.tierId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        if (LOCKED_EVENT_STATUSES.includes(access.event.status)) {
            return res.status(409).json({
                success: false,
                message: "Cannot edit ticket tiers on a completed or cancelled event"
            });
        }

        const updates = pickFields(req.body, TIER_UPDATABLE);
        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ success: false, message: "No updatable fields provided" });
        }

        // A tier can never shrink below tickets already sold or reserved.
        const capacityGuard = updates.quantity !== undefined
            ? { $expr: { $gte: [Number(updates.quantity), { $add: ['$sold', '$reserved'] }] } }
            : {};

        const tier = await FoodFestTier.findOneAndUpdate(
            { _id: access.tier._id, ...capacityGuard },
            { $set: updates },
            { new: true, runValidators: true }
        );

        if (!tier) {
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

// DELETE /api/foodfest/organizer/tiers/:tierId
export const deleteMyTier = async (req, res) => {
    try {
        const access = await findOwnedTier(req.user._id, req.params.tierId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const liveTickets = await FoodFestTicket.countDocuments({
            tierId: access.tier._id,
            status: { $in: LIVE_TICKET_STATUSES }
        });
        if (liveTickets > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete: ${liveTickets} ticket(s) were sold on this tier.`
            });
        }

        await FoodFestTier.findByIdAndDelete(access.tier._id);
        res.status(200).json({ success: true, message: "Ticket tier deleted successfully" });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/organizer/events/:eventId/zones
export const listMyZones = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const zones = await FoodFestZone.find({ eventId: access.event._id }).sort({ name: 1 });
        res.status(200).json({ success: true, zones });
    } catch (error) {
        serverFail(res, error);
    }
};

// POST /api/foodfest/organizer/events/:eventId/zones
export const createMyZone = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        if (LOCKED_EVENT_STATUSES.includes(access.event.status)) {
            return res.status(409).json({
                success: false,
                message: "Cannot add zones to a completed or cancelled event"
            });
        }

        const fields = pickFields(req.body, ZONE_UPDATABLE);
        if (!fields.name || fields.capacity === undefined) {
            return res.status(400).json({
                success: false,
                message: "name and capacity are required"
            });
        }

        const zone = await FoodFestZone.create({
            eventId: access.event._id,
            ...fields
        });

        res.status(201).json({ success: true, zone });
    } catch (error) {
        serverFail(res, error);
    }
};

// PUT /api/foodfest/organizer/zones/:zoneId
export const updateMyZone = async (req, res) => {
    try {
        const access = await findOwnedZone(req.user._id, req.params.zoneId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        if (LOCKED_EVENT_STATUSES.includes(access.event.status)) {
            return res.status(409).json({
                success: false,
                message: "Cannot edit zones on a completed or cancelled event"
            });
        }

        const updates = pickFields(req.body, ZONE_UPDATABLE);
        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ success: false, message: "No updatable fields provided" });
        }

        const zone = await FoodFestZone.findByIdAndUpdate(
            access.zone._id,
            { $set: updates },
            { new: true, runValidators: true }
        );

        res.status(200).json({ success: true, zone });
    } catch (error) {
        serverFail(res, error);
    }
};

// DELETE /api/foodfest/organizer/zones/:zoneId
export const deleteMyZone = async (req, res) => {
    try {
        const access = await findOwnedZone(req.user._id, req.params.zoneId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        // Check-ins reference the zone; deleting it would orphan the audit trail.
        const checkIns = await FoodFestCheckIn.countDocuments({ zoneId: access.zone._id });
        if (checkIns > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete: ${checkIns} check-in(s) reference this zone.`
            });
        }

        await FoodFestZone.findByIdAndDelete(access.zone._id);
        res.status(200).json({ success: true, message: "Zone deleted successfully" });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/organizer/events/:eventId/tickets
export const listMyEventTickets = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const filter = { eventId: access.event._id };
        if (req.query.status) filter.status = req.query.status;
        if (req.query.tierId && mongoose.isValidObjectId(req.query.tierId)) {
            filter.tierId = req.query.tierId;
        }

        const isCreator = isEventOrganizer(access.event, req.user._id);
        const query = FoodFestTicket.find(filter)
            .populate('user', isCreator ? 'firstName lastName email' : 'firstName lastName')
            .populate('tierId', 'name')
            .sort({ createdAt: -1 })
            .limit(200);
        if (!isCreator) {
            query.select(TICKET_FINANCIAL_FIELDS.map((field) => `-${field}`).join(' ')).lean();
        }
        const tickets = await query;

        res.status(200).json({ success: true, tickets });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/organizer/events/:eventId/summary
export const getMyEventSummary = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const summary = await summarizeEvent(access.event, {
            includeFinancials: isEventOrganizer(access.event, req.user._id)
        });
        res.status(200).json({ success: true, summary });
    } catch (error) {
        serverFail(res, error);
    }
};

// GET /api/foodfest/organizer/events/:eventId/escrow
export const getMyEventEscrow = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }
        if (!isEventOrganizer(access.event, req.user._id)) {
            return res.status(403).json({ success: false, message: "Only the event organizer can view escrow" });
        }

        const escrow = await getEventEscrow(access.event, { includeEntries: true });
        res.status(200).json({ success: true, escrow });
    } catch (error) {
        serverFail(res, error);
    }
};

// PATCH /api/foodfest/organizer/events/:eventId/publish
export const publishMyEvent = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const { event } = access;
        if (event.status !== 'draft') {
            return res.status(400).json({ success: false, message: "Only draft events can be published" });
        }

        const tiers = await FoodFestTier.find({ eventId: event._id });
        if (tiers.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Add at least one ticket tier before publishing"
            });
        }

        event.status = 'published';
        await event.save();

        const zones = await FoodFestZone.find({ eventId: event._id });
        res.status(200).json({
            success: true,
            message: "Event published successfully",
            event: redactEventFinancials(event, isEventOrganizer(event, req.user._id)),
            warnings: capacityWarnings(zones, tiers, event.venue?.maxCapacity)
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// PATCH /api/foodfest/organizer/events/:eventId/go-live
export const goLiveMyEvent = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const { event } = access;
        if (event.status !== 'published') {
            return res.status(400).json({
                success: false,
                message: "Event must be published before going live"
            });
        }

        const now = new Date();
        if (now < event.startTime || now > event.endTime) {
            return res.status(400).json({
                success: false,
                message: "Cannot go live outside event date range"
            });
        }

        event.status = 'live';
        await event.save();

        res.status(200).json({
            success: true,
            message: "Event is now LIVE",
            event: redactEventFinancials(event, isEventOrganizer(event, req.user._id))
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// PATCH /api/foodfest/organizer/events/:eventId/complete
export const completeMyEvent = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const { event } = access;
        if (!isEventOrganizer(event, req.user._id)) {
            return res.status(403).json({
                success: false,
                message: "Only the event creator can complete an event"
            });
        }
        if (!['published', 'live'].includes(event.status)) {
            return res.status(400).json({
                success: false,
                message: "Only published or live events can be completed"
            });
        }

        event.status = 'completed';
        await event.save();

        // Unpaid holds die with the event (see admin completeEvent).
        await expireEventPaymentHolds(event._id);

        res.status(200).json({ success: true, message: "Event marked as completed", event });
    } catch (error) {
        serverFail(res, error);
    }
};

// PATCH /api/foodfest/organizer/events/:eventId/cancel
export const cancelMyEvent = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }
        if (!isEventOrganizer(access.event, req.user._id)) {
            return res.status(403).json({
                success: false,
                message: "Only the event creator can cancel an event"
            });
        }

        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (reason.length < 5 || reason.length > 300) {
            return res.status(400).json({
                success: false,
                message: "A reason of 5-300 characters is required to cancel an event"
            });
        }

        const result = await cancelEventAndQueueRefunds({
            eventId: access.event._id,
            by: 'organizer',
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

// GET /api/foodfest/organizer/events/:eventId/stalls — applications for this organizer's event, with the aggregates the review screen shows.
export const listMyStalls = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const isCreator = isEventOrganizer(access.event, req.user._id);
        const partnerFields = isCreator
            ? 'companyName email mobile profileImage'
            : 'companyName profileImage';
        const query = FoodFestStallApplication.find({ eventId: access.event._id })
            .populate('foodPartner', partnerFields)
            .sort({ appliedAt: -1 });
        if (!isCreator) {
            query.select(STALL_FINANCIAL_FIELDS.map((field) => `-${field}`).join(' ')).lean();
        }
        const stalls = await query;

        res.status(200).json({ success: true, stalls });
    } catch (error) {
        serverFail(res, error);
    }
};

// POST /api/foodfest/organizer/events/:eventId/stalls/:appId/decision
// body: { decision: 'approved' | 'rejected', reason? } — same shared helper the admin endpoints use, so both paths behave identically.
export const decideMyStall = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const { appId } = req.params;
        if (!mongoose.isValidObjectId(appId)) {
            return res.status(404).json({ success: false, message: "Application not found" });
        }
        // Scope the application to this event so an organizer can't decide
        // another event's application by guessing its id.
        const exists = await FoodFestStallApplication.exists({ _id: appId, eventId: access.event._id });
        if (!exists) {
            return res.status(404).json({ success: false, message: "Application not found" });
        }

        const decision = req.body?.decision;
        if (!['approved', 'rejected'].includes(decision)) {
            return res.status(400).json({ success: false, message: "decision must be 'approved' or 'rejected'" });
        }

        const result = await decideApplication({
            appId,
            decision,
            actorId: req.user._id,
            reason: req.body?.reason
        });
        if (result.status !== 200) {
            return res.status(result.status).json({ success: false, message: result.message });
        }

        let application = result.application;
        if (!isEventOrganizer(access.event, req.user._id)) {
            application = application.toObject();
            for (const field of STALL_FINANCIAL_FIELDS) delete application[field];
            if (application.foodPartner) {
                delete application.foodPartner.email;
                delete application.foodPartner.mobile;
            }
        }

        res.status(200).json({ success: true, message: result.message, application });
    } catch (error) {
        serverFail(res, error);
    }
};

// ─── Stall positions (Phase 1 marketplace) ────────────────────────────────
const STALL_POSITION_LIMIT = 50;
const STALL_PRICE_MAX = 10000000;

const readStallPosition = (body, existing = {}) => {
    const name = body.name != null ? String(body.name).trim() : existing.name;
    const price = body.price != null ? Number(body.price) : existing.price;
    const description = body.description != null
        ? String(body.description).trim()
        : (existing.description || '');

    if (!name || name.length > 80) {
        return { error: 'name is required and must be 80 characters or fewer' };
    }
    if (!Number.isFinite(price) || price < 0 || price > STALL_PRICE_MAX) {
        return { error: `price must be between 0 and ${STALL_PRICE_MAX}` };
    }
    if (description.length > 300) {
        return { error: 'description must be 300 characters or fewer' };
    }
    return { fields: { name, price, description } };
};

// GET /api/foodfest/organizer/events/:eventId/stall-positions
export const listMyStallPositions = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        res.status(200).json({
            success: true,
            positions: access.event.stallPositions || []
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// POST /api/foodfest/organizer/events/:eventId/stall-positions
export const createMyStallPosition = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }
        if (LOCKED_EVENT_STATUSES.includes(access.event.status)) {
            return res.status(409).json({
                success: false,
                message: "Cannot add stall positions to a completed or cancelled event"
            });
        }
        if ((access.event.stallPositions?.length || 0) >= STALL_POSITION_LIMIT) {
            return res.status(409).json({
                success: false,
                message: `An event can have at most ${STALL_POSITION_LIMIT} stall positions`
            });
        }

        const { fields, error } = readStallPosition(req.body);
        if (error) return res.status(400).json({ success: false, message: error });

        access.event.stallPositions.push(fields);
        await access.event.save();

        res.status(201).json({
            success: true,
            position: access.event.stallPositions[access.event.stallPositions.length - 1]
        });
    } catch (error) {
        serverFail(res, error);
    }
};

// PUT /api/foodfest/organizer/events/:eventId/stall-positions/:positionId
export const updateMyStallPosition = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const position = access.event.stallPositions.id(req.params.positionId);
        if (!position) {
            return res.status(404).json({ success: false, message: "Stall position not found" });
        }

        // Changing the price after bids exist would move the goalposts.
        const activeBids = await FoodFestStallApplication.exists({
            eventId: access.event._id,
            positionId: position._id,
            status: { $in: ['pending', 'payment_pending', 'approved'] }
        });
        if (activeBids) {
            return res.status(409).json({
                success: false,
                message: "This stall position has active bids and cannot be changed"
            });
        }

        const { fields, error } = readStallPosition(req.body, position);
        if (error) return res.status(400).json({ success: false, message: error });

        position.set(fields);
        await access.event.save();

        res.status(200).json({ success: true, position });
    } catch (error) {
        serverFail(res, error);
    }
};

// DELETE /api/foodfest/organizer/events/:eventId/stall-positions/:positionId
export const deleteMyStallPosition = async (req, res) => {
    try {
        const access = await findOwnedEvent(req.user._id, req.params.eventId);
        if (access.status) {
            return res.status(access.status).json({ success: false, message: access.message });
        }

        const position = access.event.stallPositions.id(req.params.positionId);
        if (!position) {
            return res.status(404).json({ success: false, message: "Stall position not found" });
        }

        const activeBids = await FoodFestStallApplication.exists({
            eventId: access.event._id,
            positionId: position._id,
            status: { $in: ['pending', 'payment_pending', 'approved'] }
        });
        if (activeBids) {
            return res.status(409).json({
                success: false,
                message: "This stall position has active bids and cannot be deleted"
            });
        }

        position.deleteOne();
        await access.event.save();

        res.status(200).json({ success: true, message: "Stall position deleted" });
    } catch (error) {
        serverFail(res, error);
    }
};
