import FoodFestStallApplication from "../../models/FoodFestStallApplication.model.js";
import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import { serverFail } from "../../utils/apiError.js";
import emailService from "../../services/email.service.js";

/**
 * Shared approve/reject used by the admin and organizer endpoints.
 *
 * Approving a bid on a priced stall position claims that slot atomically, so
 * two reviewers cannot both accept competing bids. Every other pending bid for
 * the same slot is rejected with a reason.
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

    // Claim the priced slot before touching the application. If the slot was
    // booked by a competing approval, the bid cannot be accepted.
    let positionClaimed = false;
    if (decision === 'approved' && application.positionId) {
        const claimed = await FoodFestEvent.findOneAndUpdate(
            {
                _id: application.eventId,
                stallPositions: {
                    $elemMatch: { _id: application.positionId, status: 'open' }
                }
            },
            { $set: { 'stallPositions.$.status': 'booked' } },
            { new: true }
        );
        if (!claimed) {
            return { status: 409, message: "This stall position is already booked" };
        }
        positionClaimed = true;
    }

    const updated = await FoodFestStallApplication.findOneAndUpdate(
        { _id: appId, status: 'pending' },
        {
            $set: {
                status: decision,
                reviewedAt: new Date(),
                reviewedBy: actorId,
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

    // The slot is filled; close the other bids for it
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
        if (decision === 'approved') {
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
        message: decision === 'approved' ? "Application approved successfully" : "Application rejected successfully",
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
