import FoodFestStallApplication from "../../models/FoodFestStallApplication.model.js";
import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import { serverFail } from "../../utils/apiError.js";
import emailService from "../../services/email.service.js";
import { stallPaymentExpiry, STALL_PAYMENT_HOLD_MS } from "../../services/foodfest.stall.service.js";
import { runWithTransaction } from "../../services/transactionSupport.js";

const haltDecision = (status, message) => Object.assign(new Error(message), {
    halt: { status, message }
});

const withSession = (query, session) => (session ? query.session(session) : query);

/**
 * Shared approve/reject used by the admin and organizer endpoints.
 *
 * Approving a bid on a priced stall position claims that slot atomically, so
 * two reviewers cannot both accept competing bids. Every other pending bid for
 * the same slot is rejected with a reason.
 *
 * A winning bid of ₹1 or more (Razorpay's minimum order is 100 paise) does not
 * become `approved` yet: it lands in `payment_pending` with the slot locked
 * for a 24h pay window (capped at the event start). Free bids and legacy
 * free-text applications skip payment and approve directly.
 *
 * The event check, slot claim and application update share one transaction,
 * and every approval writes the event document (free/legacy bids bump
 * updatedAt), so a cancel/complete racing this approval conflicts and retries
 * against the dead-event guard.
 */
export const decideApplication = async ({ appId, decision, actorId, reason }) => {
    if (!['approved', 'rejected'].includes(decision)) {
        return { status: 400, message: "decision must be 'approved' or 'rejected'" };
    }
    if (decision === 'rejected' && !reason) {
        return { status: 400, message: "Rejection reason is required" };
    }

    let pendingClaim = null;
    let updated;
    try {
        updated = await runWithTransaction(async (session) => {
            pendingClaim = null;
            const application = await withSession(FoodFestStallApplication.findById(appId), session);
            if (!application) throw haltDecision(404, "Application not found");
            if (application.status !== 'pending') {
                throw haltDecision(409, "This application has already been reviewed");
            }

            // Approvals are refused once the event is over or called off — for free and paid bids alike.
            let event = null;
            if (decision === 'approved') {
                event = await withSession(
                    FoodFestEvent.findById(application.eventId).select('status startTime').lean(),
                    session
                );
                if (!event) throw haltDecision(404, "Event not found");
                if (event.status === 'cancelled' || event.status === 'completed') {
                    throw haltDecision(409, `Cannot approve applications for a ${event.status} event`);
                }
            }

            const now = new Date();
            // A payable winning bid waits in payment_pending instead of approving outright.
            const requiresPayment = decision === 'approved'
                && Boolean(application.positionId)
                && Number(application.bidAmount || 0) >= 1;
            let paymentExpiresAt = null;
            if (requiresPayment) {
                const startTime = event?.startTime ? new Date(event.startTime) : null;
                if (startTime && startTime <= now) {
                    throw haltDecision(409, "Event has already started");
                }
                paymentExpiresAt = startTime
                    ? stallPaymentExpiry(startTime, now)
                    : new Date(now.getTime() + STALL_PAYMENT_HOLD_MS);
            }
            const targetStatus = decision === 'rejected'
                ? 'rejected'
                : (requiresPayment ? 'payment_pending' : 'approved');

            if (decision === 'approved') {
                const eventFilter = {
                    _id: application.eventId,
                    status: { $nin: ['cancelled', 'completed'] }
                };
                let eventUpdate;
                if (application.positionId) {
                    eventFilter.stallPositions = {
                        $elemMatch: { _id: application.positionId, status: 'open' }
                    };
                    eventUpdate = { $set: { 'stallPositions.$.status': 'booked' } };
                } else {
                    eventUpdate = { $set: { updatedAt: now } };
                }

                const claimed = await FoodFestEvent.findOneAndUpdate(
                    eventFilter,
                    eventUpdate,
                    { new: true, session }
                );
                if (!claimed) {
                    const current = await withSession(
                        FoodFestEvent.findById(application.eventId).select('status').lean(),
                        session
                    );
                    if (current && ['cancelled', 'completed'].includes(current.status)) {
                        throw haltDecision(409, `Cannot approve applications for a ${current.status} event`);
                    }
                    if (application.positionId) {
                        throw haltDecision(409, "This stall position is already booked");
                    }
                    throw haltDecision(409, "Event is no longer available for approvals");
                }
                // Standalone servers can't run transactions; undo a no-session claim on failure.
                if (!session && application.positionId) {
                    pendingClaim = { eventId: application.eventId, positionId: application.positionId };
                }
            }

            const updatedApp = await FoodFestStallApplication.findOneAndUpdate(
                { _id: appId, status: 'pending' },
                {
                    $set: {
                        status: targetStatus,
                        reviewedAt: now,
                        reviewedBy: actorId,
                        ...(paymentExpiresAt ? { paymentExpiresAt } : {}),
                        ...(decision === 'rejected' ? { rejectionReason: reason } : {})
                    }
                },
                { new: true, session }
            ).populate('foodPartner', 'email companyName');

            if (!updatedApp) {
                // A concurrent reviewer won the race after we claimed the slot.
                throw haltDecision(409, "This application has already been reviewed");
            }
            pendingClaim = null;

            // The slot is filled (approved, or locked while the winner pays); close
            // the other bids for it. They can re-bid another slot right away — the
            // partial unique index only counts live applications.
            if (decision === 'approved' && application.positionId) {
                await FoodFestStallApplication.updateMany(
                    {
                        eventId: application.eventId,
                        positionId: application.positionId,
                        _id: { $ne: application._id },
                        status: 'pending'
                    },
                    {
                        $set: {
                            status: 'rejected',
                            reviewedAt: now,
                            reviewedBy: actorId,
                            rejectionReason: 'Another bid was accepted for this stall position.'
                        }
                    },
                    { session }
                );
            }

            return updatedApp;
        });
    } catch (error) {
        if (pendingClaim) {
            await FoodFestEvent.updateOne(
                { _id: pendingClaim.eventId },
                { $set: { 'stallPositions.$[pos].status': 'open' } },
                { arrayFilters: [{ 'pos._id': pendingClaim.positionId }] }
            ).catch((err) => console.error('Could not release stall position:', err.message));
        }
        if (error?.halt) {
            return { status: error.halt.status, message: error.halt.message };
        }
        throw error;
    }

    try {
        if (decision === 'approved' && updated.status === 'payment_pending') {
            await emailService.sendEmail(
                updated.foodPartner.email,
                "Your FoodFest Stall Bid Was Accepted — Payment Pending",
                `Congratulations ${updated.foodPartner.companyName}, your bid of ₹${updated.bidAmount} for the stall position "${updated.position}" was accepted. Please pay the stall fee by ${updated.paymentExpiresAt.toISOString()} to confirm your stall; if the window passes unpaid, the position is released.`
            );
        } else if (decision === 'approved') {
            await emailService.sendEmail(
                updated.foodPartner.email,
                "Your FoodFest Stall Application was Approved!",
                `Congratulations ${updated.foodPartner.companyName}, your application for the food festival has been approved. You can now toggle your stall to 'open' once you are set up on the event day.`
            );
        } else {
            await emailService.sendEmail(
                updated.foodPartner.email,
                "Update on your FoodFest Stall Application",
                `Hello ${updated.foodPartner.companyName}, unfortunately, your application was not approved at this time. Reason: ${reason}`
            );
        }
    } catch (emailErr) {
        console.error("Notification email failed:", emailErr);
    }

    return {
        status: 200,
        message: decision === 'rejected'
            ? "Application rejected successfully"
            : (updated.status === 'payment_pending'
                ? "Application approved, awaiting stall payment"
                : "Application approved successfully"),
        application: updated
    };
};

export const getApplicationsByEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        const applications = await FoodFestStallApplication.find({ eventId })
            .populate('foodPartner', 'companyName email mobile');

        res.status(200).json({ success: true, applications });
    } catch (error) {
        serverFail(res, error);
    }
};

export const approveApplication = async (req, res) => {
    try {
        const result = await decideApplication({
            appId: req.params.appId,
            decision: 'approved',
            actorId: req.admin._id
        });
        if (result.status !== 200) {
            return res.status(result.status).json({ success: false, message: result.message });
        }
        res.status(200).json({ success: true, message: result.message, application: result.application });
    } catch (error) {
        serverFail(res, error);
    }
};

export const rejectApplication = async (req, res) => {
    try {
        const result = await decideApplication({
            appId: req.params.appId,
            decision: 'rejected',
            actorId: req.admin._id,
            reason: req.body?.reason
        });
        if (result.status !== 200) {
            return res.status(result.status).json({ success: false, message: result.message });
        }
        res.status(200).json({ success: true, message: result.message, application: result.application });
    } catch (error) {
        serverFail(res, error);
    }
};
