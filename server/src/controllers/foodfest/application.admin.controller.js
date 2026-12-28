import FoodFestStallApplication from "../../models/FoodFestStallApplication.model.js";
import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import { serverFail } from "../../utils/apiError.js";
import emailService from "../../services/email.service.js";
import { stallPaymentExpiry, STALL_PAYMENT_HOLD_MS } from "../../services/foodfest.stall.service.js";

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
 */
export const decideApplication = async ({ appId, decision, actorId, reason }) => {
    if (!['approved', 'rejected'].includes(decision)) {
        return { status: 400, message: "decision must be 'approved' or 'rejected'" };
    }
    if (decision === 'rejected' && !reason) {
        return { status: 400, message: "Rejection reason is required" };
    }

    const application = await FoodFestStallApplication.findById(appId);
    if (!application) return { status: 404, message: "Application not found" };
    if (application.status !== 'pending') {
        return { status: 409, message: "This application has already been reviewed" };
    }

    // Approvals are refused once the event is over or called off — for free and paid bids alike.
    let event = null;
    if (decision === 'approved') {
        event = await FoodFestEvent.findById(application.eventId).select('status startTime').lean();
        if (!event) return { status: 404, message: "Event not found" };
        if (event.status === 'cancelled' || event.status === 'completed') {
            return { status: 409, message: `Cannot approve applications for a ${event.status} event` };
        }
    }

    // A payable winning bid waits in payment_pending instead of approving outright. 
    const requiresPayment = decision === 'approved'
        && Boolean(application.positionId)
        && Number(application.bidAmount || 0) >= 1;
    let paymentExpiresAt = null;
    if (requiresPayment) {
        const now = new Date();
        const startTime = event?.startTime ? new Date(event.startTime) : null;
        if (startTime && startTime <= now) {
            return { status: 409, message: "Event has already started" };
        }
        paymentExpiresAt = startTime
            ? stallPaymentExpiry(startTime, now)
            : new Date(now.getTime() + STALL_PAYMENT_HOLD_MS);
    }
    const targetStatus = decision === 'rejected'
        ? 'rejected'
        : (requiresPayment ? 'payment_pending' : 'approved');

    // Claim the priced slot before touching the application. If the slot was
    // booked by a competing approval, the bid cannot be accepted.
    let positionClaimed = false;
    if (decision === 'approved' && application.positionId) {
        const claimed = await FoodFestEvent.findOneAndUpdate(
            {
                _id: application.eventId,
                status: { $nin: ['cancelled', 'completed'] },
                stallPositions: {
                    $elemMatch: { _id: application.positionId, status: 'open' }
                }
            },
            { $set: { 'stallPositions.$.status': 'booked' } },
            { new: true }
        );
        if (!claimed) {
            const current = await FoodFestEvent.findById(application.eventId).select('status').lean();
            if (current && ['cancelled', 'completed'].includes(current.status)) {
                return { status: 409, message: `Cannot approve applications for a ${current.status} event` };
            }
            return { status: 409, message: "This stall position is already booked" };
        }
        positionClaimed = true;
    }

    const updated = await FoodFestStallApplication.findOneAndUpdate(
        { _id: appId, status: 'pending' },
        {
            $set: {
                status: targetStatus,
                reviewedAt: new Date(),
                reviewedBy: actorId,
                ...(paymentExpiresAt ? { paymentExpiresAt } : {}),
                ...(decision === 'rejected' ? { rejectionReason: reason } : {})
            }
        },
        { new: true }
    ).populate('foodPartner', 'email companyName');

    if (!updated) {
        // A concurrent reviewer won the race after we claimed the slot.
        if (positionClaimed) {
            await FoodFestEvent.updateOne(
                { _id: application.eventId },
                { $set: { 'stallPositions.$[pos].status': 'open' } },
                { arrayFilters: [{ 'pos._id': application.positionId }] }
            ).catch((err) => console.error('Could not release stall position:', err.message));
        }
        return { status: 409, message: "This application has already been reviewed" };
    }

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
                    reviewedAt: new Date(),
                    reviewedBy: actorId,
                    rejectionReason: 'Another bid was accepted for this stall position.'
                }
            }
        );
    }

    try {
        if (decision === 'approved' && targetStatus === 'payment_pending') {
            await emailService.sendEmail(
                updated.foodPartner.email,
                "Your FoodFest Stall Bid Was Accepted — Payment Pending",
                `Congratulations ${updated.foodPartner.companyName}, your bid of ₹${application.bidAmount} for the stall position "${application.position}" was accepted. Please pay the stall fee by ${paymentExpiresAt.toISOString()} to confirm your stall; if the window passes unpaid, the position is released.`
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
            : (targetStatus === 'payment_pending'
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
