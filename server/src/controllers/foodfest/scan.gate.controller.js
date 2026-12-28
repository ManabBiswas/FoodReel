import FoodFestTicket from "../../models/FoodFestTicket.model.js";
import { serverFail } from "../../utils/apiError.js";
import FoodFestZone from "../../models/FoodFestZone.model.js";
import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import FoodFestCheckIn from "../../models/FoodFestCheckIn.model.js";
import qrService from "../../services/foodfest.qr.service.js";
import { emitZoneUpdate, emitZoneAlert } from "../../services/foodfest.socket.service.js";
import { runWithTransaction } from "../../services/transactionSupport.js";
import { findGateEvent } from "./organizer.controller.js";

// Business exits need the transaction aborted (a claimed ticket, a decremented
// zone), so they travel as a thrown error and are answered after the abort.
const halt = (status, payload, rejectReason) => Object.assign(
    new Error(rejectReason || 'transaction-halt'),
    { halt: { status, payload, rejectReason } }
);

const rejectLog = ({ ticketId, zoneId, eventId, staffId, staffModel, reason }) => ({
    ticketId, zoneId, eventId,
    gateStaffId: staffId, gateStaffModel: staffModel,
    action: 'reject', rejectReason: reason, timestamp: new Date()
});

// Admins scan via /foodfest/gate; organizers scan via /foodfest/organizer.
const resolveActor = (req) => {
    if (req.admin) return { id: req.admin._id, model: 'Admin' };
    if (req.user) return { id: req.user._id, model: 'User' };
    return null;
};

export const scanTicket = async (req, res) => {
    try {
        const { qrToken, zoneId } = req.body;
        const actor = resolveActor(req);
        if (!actor) {
            return res.status(401).json({ success: false, message: "Please login first" });
        }
        const staffId = actor.id;

        if (!qrToken || !zoneId) {
            return res.status(400).json({ success: false, message: "qrToken and zoneId are required" });
        }

        // 1. Verify QR Token (Signature & Expiry)
        const payload = qrService.verifyQRToken(qrToken);
        if (!payload) {
            return res.status(400).json({ 
                success: false, admitted: false, reason: 'invalid_token', 
                message: "Invalid or expired QR code" 
            });
        }

        const { ticketId, eventId } = payload;

        // 2. Validate Event Status (user actors may only scan events they work the gate for)
        let event;
        if (actor.model === 'User') {
            const access = await findGateEvent(actor.id, eventId);
            if (access.status) {
                return res.status(access.status).json({ success: false, admitted: false, message: access.message });
            }
            event = access.event;
        } else {
            event = await FoodFestEvent.findById(eventId);
        }
        if (!event || event.status !== 'live') {
            await FoodFestCheckIn.create({
                ticketId, zoneId, eventId,
                gateStaffId: staffId, gateStaffModel: actor.model,
                action: 'reject', rejectReason: 'event_not_live', timestamp: new Date()
            });
            return res.status(409).json({ 
                success: false, admitted: false, reason: 'event_not_live', 
                message: "Event is not currently live" 
            });
        }

        // 3. Check Zone Belongs to Event
        const zone = await FoodFestZone.findOne({ _id: zoneId, eventId });
        if (!zone) {
            await FoodFestCheckIn.create({
                ticketId, zoneId, eventId,
                gateStaffId: staffId, gateStaffModel: actor.model,
                action: 'reject', rejectReason: 'wrong_event_zone', timestamp: new Date()
            });
            return res.status(409).json({ 
                success: false, admitted: false, reason: 'wrong_event_zone', 
                message: "This gate does not belong to the ticket's event" 
            });
        }

        // 4. Atomic Admission
        //    `runWithTransaction` retries write conflicts, which is exactly the
        //    event-day case: several gates incrementing one zone document.
        let outcome;
        try {
            outcome = await runWithTransaction(async (session) => {
                // Check Ticket: valid, unused, and actually issued for this event.
                const ticket = await FoodFestTicket.findOneAndUpdate(
                    { _id: ticketId, eventId, status: 'valid' },
                    {
                        status: 'used',
                        checkedInAt: new Date(),
                        checkedInZoneId: zoneId,
                        checkedInBy: staffId,
                        checkedInByModel: actor.model
                    },
                    { session, new: true }
                );

                if (!ticket) {
                    // Fetch to determine specific reason
                    const existingTicket = await FoodFestTicket.findById(ticketId).session(session);
                    let reason = 'invalid_token';
                    if (existingTicket) {
                        if (existingTicket.status === 'used') reason = 'already_used';
                        else if (existingTicket.status === 'pending_payment') reason = 'payment_pending';
                        else if (existingTicket.status === 'expired' || existingTicket.status === 'cancelled' || existingTicket.status === 'refunded') reason = 'invalid_token';
                    }

                    throw halt(409, {
                        success: false, admitted: false, reason,
                        message: reason === 'already_used' ? "Ticket already used" : "Ticket is not valid for entry"
                    }, reason);
                }

                // Check Zone Capacity
                const updatedZone = await FoodFestZone.findOneAndUpdate(
                    {
                        _id: zoneId,
                        eventId,
                        $expr: { $lt: ['$currentCount', '$capacity'] }
                    },
                    { $inc: { currentCount: 1, totalAdmitted: 1 } },
                    { session, new: true }
                );

                if (!updatedZone) {
                    if (!session) {
                        // No transaction: the status write stands, so undo it — but only while it is still the `used` row this request wrote.
                        await FoodFestTicket.findOneAndUpdate(
                            { _id: ticketId, status: 'used', checkedInZoneId: zoneId },
                            { status: 'valid', $unset: { checkedInAt: "", checkedInZoneId: "", checkedInBy: "", checkedInByModel: "" } }
                        );
                    }
                    // With a session the abort above restored the ticket; writing
                    // it again could undo a second gate that admitted it meanwhile.

                    throw halt(409, {
                        success: false, admitted: false, reason: 'zone_full',
                        message: "Zone is at full capacity",
                        zone: { currentCount: zone.currentCount, capacity: zone.capacity }
                    }, 'zone_full');
                }

                // Log successful admission
                await FoodFestCheckIn.create([{
                    ticketId, zoneId, eventId,
                    gateStaffId: staffId, gateStaffModel: actor.model,
                    action: 'admit', timestamp: new Date()
                }], { session });

                return { ticket, updatedZone };
            });
        } catch (error) {
            if (!error?.halt) throw error;
            await FoodFestCheckIn.create(rejectLog({
                ticketId, zoneId, eventId, staffId, staffModel: actor.model, reason: error.halt.rejectReason
            }));
            return res.status(error.halt.status).json(error.halt.payload);
        }

        // Emit Real-time Updates (Non-blocking)
        const { ticket, updatedZone } = outcome;
        const newCount = updatedZone.currentCount;
        const capacity = updatedZone.capacity;

        emitZoneUpdate(eventId, { zoneId, currentCount: newCount, totalAdmitted: updatedZone.totalAdmitted });

        // Check Thresholds
        const warningThreshold = Math.ceil(capacity * (zone.warningThreshold / 100));
        const criticalThreshold = Math.ceil(capacity * (zone.criticalThreshold / 100));

        if (newCount >= criticalThreshold && newCount - 1 < criticalThreshold) {
            emitZoneAlert(eventId, { zoneId, level: 'critical', currentCount: newCount, capacity });
        } else if (newCount >= warningThreshold && newCount - 1 < warningThreshold) {
            emitZoneAlert(eventId, { zoneId, level: 'warning', currentCount: newCount, capacity });
        }

        res.status(200).json({
            success: true,
            admitted: true,
            ticket: {
                _id: ticket._id,
                tierId: ticket.tierId,
                user: ticket.user
            },
            zone: {
                currentCount: newCount,
                capacity: updatedZone.capacity
            }
        });

    } catch (error) {
        console.error("Scan ticket error:", error);
        serverFail(res, error);
    }
};

export const checkoutTicket = async (req, res) => {
    try {
        const { qrToken, zoneId } = req.body;
        const actor = resolveActor(req);
        if (!actor) {
            return res.status(401).json({ success: false, message: "Please login first" });
        }
        const staffId = actor.id;

        if (!qrToken || !zoneId) {
            return res.status(400).json({ success: false, message: "qrToken and zoneId are required" });
        }

        const payload = qrService.verifyQRToken(qrToken);
        if (!payload) {
            return res.status(400).json({ success: false, message: "Invalid or expired QR code" });
        }

        const { ticketId, eventId } = payload;

        if (actor.model === 'User') {
            const access = await findGateEvent(actor.id, eventId);
            if (access.status) {
                return res.status(access.status).json({ success: false, message: access.message });
            }
        }

        let updatedZone;
        try {
            updatedZone = await runWithTransaction(async (session) => {
                const zone = await FoodFestZone.findOne({ _id: zoneId, eventId }).session(session);
                if (!zone || !zone.tracksExit) {
                    throw halt(400, { success: false, message: "Zone does not support checkout" });
                }

                // Release the seat first, with a floor so a double checkout cannot
                // drive currentCount negative. Inside the transaction a failed ticket
                // release rolls this back; without one we compensate below.
                const zoneUpdate = await FoodFestZone.findOneAndUpdate(
                    { _id: zoneId, eventId, currentCount: { $gt: 0 } },
                    { $inc: { currentCount: -1 } },
                    { session, new: true }
                );

                if (!zoneUpdate) {
                    throw halt(409, { success: false, message: "Zone count is already zero" });
                }

                // Atomic Release
                const ticket = await FoodFestTicket.findOneAndUpdate(
                    { _id: ticketId, eventId, status: 'used', checkedInZoneId: zoneId },
                    {
                        $unset: { checkedInZoneId: "" }, // Keep status 'used' but clear zone
                        $set: { checkedOutAt: new Date(), checkedOutZoneId: zoneId }
                    },
                    { session, new: true }
                );

                if (!ticket) {
                    if (!session) {
                        // No transactions available: undo the decrement ourselves.
                        await FoodFestZone.updateOne({ _id: zoneId }, { $inc: { currentCount: 1 } });
                    }
                    throw halt(409, { success: false, message: "Ticket not found or not checked into this zone" });
                }

                // Log checkout
                await FoodFestCheckIn.create([{
                    ticketId, zoneId, eventId,
                    gateStaffId: staffId, gateStaffModel: actor.model,
                    action: 'release', timestamp: new Date()
                }], { session });

                return zoneUpdate;
            });
        } catch (error) {
            if (!error?.halt) throw error;
            return res.status(error.halt.status).json(error.halt.payload);
        }

        // Emit Update
        emitZoneUpdate(eventId, { zoneId, currentCount: updatedZone.currentCount, totalAdmitted: updatedZone.totalAdmitted });

        res.status(200).json({
            success: true,
            message: "Checkout successful",
            zone: { currentCount: updatedZone.currentCount, capacity: updatedZone.capacity }
        });

    } catch (error) {
        console.error("Checkout ticket error:", error);
        serverFail(res, error);
    }
};