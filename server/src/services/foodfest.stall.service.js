import FoodFestStallApplication from "../models/FoodFestStallApplication.model.js";
import FoodFestEvent from "../models/FoodFestEvent.model.js";
import paymentService from "./payment.service.js";
import { toPaise } from "./payment.verification.js";
import { ensureStallCredit, ensureStallRefund } from "./foodfest.escrow.service.js";

/**
 * Paid stall bids (Phase 1a).
 *
 * An accepted bid above ₹0 on a priced position lands in `payment_pending`
 * with its slot already claimed (`booked`) and a 24h window to pay. The
 * claim/finalise shapes mirror foodfest.ticket.service.js: one conditional
 * update wins, every other delivery is an idempotent replay or a refund.
 */

export const STALL_PAYMENT_HOLD_MS = 24 * 60 * 60 * 1000;

// The pay window ends 24h after approval, or at the event start, whichever
// comes first — never after the event has begun.
export const stallPaymentExpiry = (eventStartTime, now = new Date()) =>
    new Date(Math.min(now.getTime() + STALL_PAYMENT_HOLD_MS, new Date(eventStartTime).getTime()));

// Reopen a claimed position after its winning bid expired unpaid. Guarded on
// the position still being booked so a stale expiry can never free a slot
// that has since been claimed by someone else.
const reopenStallPosition = async (application) => {
    if (!application.positionId) return;
    await FoodFestEvent.updateOne(
        { _id: application.eventId },
        { $set: { 'stallPositions.$[pos].status': 'open' } },
        { arrayFilters: [{ 'pos._id': application.positionId, 'pos.status': 'booked' }] }
    ).catch((err) => console.error('Could not reopen stall position:', err.message));
};

/**
 * Expire one payment_pending application whose window has closed: claim the
 * status flip atomically, then free the slot. Returns true for the one
 * caller that won the claim. Used by the sweeper and by finalisation when a
 * payment lands just past the deadline.
 */
export const expireStallPaymentHold = async (application) => {
    const expired = await FoodFestStallApplication.findOneAndUpdate(
        { _id: application._id, status: 'payment_pending' },
        { $set: { status: 'expired' } },
        { new: true }
    );
    if (!expired) return false;
    await reopenStallPosition(expired);
    return true;
};

/**
 * Turn a paid stall bid into an approved application.
 * `signature` is null on the webhook path (the event is already authenticated).
 */
export const finalizeStallPayment = async (razorpayOrderId, paymentId, signature = null, expectedCapture = null) => {
    const now = new Date();
    const capturedAmount = Number.isInteger(expectedCapture?.amount) && expectedCapture.amount > 0
        ? expectedCapture.amount
        : null;

    // Pre-reads for the cases the atomic claim below cannot decide itself
    const before = await FoodFestStallApplication.findOne({
        'paymentDetails.razorpayOrderId': razorpayOrderId
    }).lean();
    if (before) {
        const expectedPaise = Number.isInteger(before.paymentDetails?.razorpayAmount) && before.paymentDetails.razorpayAmount > 0
            ? before.paymentDetails.razorpayAmount
            : toPaise(before.bidAmount);
        const currencyBad = Boolean(expectedCapture?.currency) && expectedCapture.currency !== 'INR';

        if ((capturedAmount !== null && capturedAmount !== expectedPaise) || currencyBad) {
            if (before.status === 'payment_pending') {
                const refund = await refundUnfinalisedStall(
                    before, paymentId,
                    'Stall payment amount does not match the accepted bid',
                    capturedAmount !== null ? capturedAmount / 100 : null
                );
                return {
                    success: false,
                    code: "AMOUNT_MISMATCH",
                    refunded: !!refund.refunded,
                    refundId: refund.refundId,
                    retryable: !refund.refunded,
                    message: refund.refunded
                        ? "The stall payment amount did not match the accepted bid. A refund was initiated automatically."
                        : refund.inFlight
                            ? "The stall payment amount did not match the accepted bid. A refund is already being processed."
                            : "The stall payment amount did not match the accepted bid and the automatic refund could not be started. Please contact support."
                };
            }
            // Approved/refund_pending/refunded: a wrong-amount second capture
            // is handled by the duplicate-capture branch below.
        }

        const event = await FoodFestEvent.findById(before.eventId).select('status').lean();
        if ((event?.status === 'cancelled' || event?.status === 'completed') && before.status === 'payment_pending') {
            await expireStallPaymentHold(before);
            before.status = 'expired';
            const refund = await refundUnfinalisedStall(
                before, paymentId,
                'Event is no longer available',
                capturedAmount !== null ? capturedAmount / 100 : null
            );
            return {
                success: false,
                code: "STALL_PAYMENT_EXPIRED",
                refunded: !!refund.refunded,
                refundId: refund.refundId,
                retryable: !refund.refunded,
                message: refund.refunded
                    ? "This event is no longer available. A refund was initiated automatically."
                    : refund.inFlight
                        ? "This event is no longer available. A refund is already being processed."
                        : "This event is no longer available and the automatic refund could not be started. Please contact support."
            };
        }
    }

    const claimed = await FoodFestStallApplication.findOneAndUpdate(
        {
            'paymentDetails.razorpayOrderId': razorpayOrderId,
            status: 'payment_pending',
            paymentExpiresAt: { $gt: now }
        },
        {
            $set: {
                status: 'approved',
                'paymentDetails.razorpayPaymentId': paymentId,
                'paymentDetails.razorpaySignature': signature,
                'paymentDetails.paidAt': now
            }
        },
        { new: true }
    );
    if (claimed) {
        await ensureStallCredit(claimed);
        return { success: true, application: claimed };
    }

    const existing = await FoodFestStallApplication.findOne({
        'paymentDetails.razorpayOrderId': razorpayOrderId
    }).lean();
    if (!existing) {
        console.error(`No stall application found for razorpayOrderId: ${razorpayOrderId}`);
        return { success: false, code: "STALL_APPLICATION_NOT_FOUND", message: "Stall application not found for this payment" };
    }

    // Already settled (approved, queued for cancellation refund, or already
    // refunded). A DIFFERENT payment id is a second capture on the same
    // gateway order: refund that extra money, keep the settled state.
    if (existing.status === 'approved' || existing.status === 'refund_pending' || existing.status === 'refunded') {
        // Heal a credit missed by a crash between approval and the ledger
        // write; idempotent on every replay.
        await ensureStallCredit(existing);
        const settledId = existing.paymentDetails?.razorpayPaymentId;
        if (paymentId && settledId && paymentId !== settledId) {
            const dup = await refundDuplicateStallCapture(existing, paymentId, capturedAmount);
            return {
                success: true,
                alreadyFinalised: true,
                application: existing,
                duplicateRefunded: !!dup.refunded,
                refunded: !!dup.refunded,
                refundId: dup.refundId,
                retryable: !!dup.retryable
            };
        }
        return { success: true, alreadyFinalised: true, application: existing };
    }

    // The window closed before (or while) this payment was confirmed. Expire
    // the hold if the sweeper has not yet, then refund the captured money —
    // the slot may already belong to another partner by now.
    if (existing.status === 'payment_pending') {
        await expireStallPaymentHold(existing);
        existing.status = 'expired';
    }

    if (existing.status === 'expired') {
        if (existing.refundedAt) {
            return { success: false, code: "STALL_PAYMENT_EXPIRED", refunded: true, refundId: existing.refundId, message: "This stall payment was refunded because the payment window had expired." };
        }
        const refund = await refundUnfinalisedStall(
            existing, paymentId,
            undefined,
            capturedAmount !== null ? capturedAmount / 100 : null
        );
        return {
            success: false,
            code: "STALL_PAYMENT_EXPIRED",
            refunded: !!refund.refunded,
            refundId: refund.refundId,
            retryable: !refund.refunded,
            message: refund.refunded
                ? "The stall payment window had expired. A refund was initiated automatically."
                : refund.inFlight
                    ? "The stall payment window had expired. A refund is already being processed."
                    : "The stall payment window had expired and the automatic refund could not be started. Please contact support."
        };
    }

    // A concurrent finaliser may still hold the claim.
    return { success: false, code: "STALL_NOT_FINALISED", retryable: true, message: "The payment is still being confirmed. Please retry in a moment." };
};

const REFUND_CLAIM_TTL_MS = 10 * 60 * 1000;

const releaseRefundClaim = (application) =>
    FoodFestStallApplication.updateOne(
        { _id: application._id, status: application.status },
        { $unset: { refundClaimedAt: "" } }
    );

const recordStallRefund = async (application, refundId) => {
    try {
        // Financial audit first; a failure leaves the refund queued so the
        // next sweep retries this idempotent debit.
        await ensureStallRefund(application, refundId);
        await FoodFestStallApplication.updateOne(
            { _id: application._id, status: application.status },
            {
                $set: {
                    refundId,
                    refundedAt: new Date(),
                    // A queued cancellation refund is final once the money
                    // moved; an expired hold simply stays expired.
                    ...(application.status === 'refund_pending' ? { status: 'refunded' } : {})
                },
                $unset: { refundClaimedAt: "" }
            }
        );
    } catch (persistError) {
        // The money did move; the claim lock expires and support can see the
        // refund in the gateway dashboard. Never invite an immediate retry.
        console.error(`Stall application ${application._id}: refund ${refundId} succeeded but could not be recorded:`, persistError.message);
    }
};

/**
 * Refund a stall payment captured after the hold expired. Mirrors
 * refundUnfinalisedTicket: short-lived claim lock, list the gateway's
 * refunds before issuing a new one so a retry can never pay twice.
 * The application stays `expired`; refundId/refundedAt carry the audit.
 */
export const refundUnfinalisedStall = async (
    application,
    paymentId,
    reason = "Stall payment confirmed after the payment window expired",
    amountOverride = null
) => {
    const staleBefore = new Date(Date.now() - REFUND_CLAIM_TTL_MS);

    const claimed = await FoodFestStallApplication.findOneAndUpdate(
        {
            _id: application._id,
            status: application.status,
            $or: [
                { refundClaimedAt: { $exists: false } },
                { refundClaimedAt: { $lt: staleBefore } }
            ]
        },
        {
            $set: {
                refundClaimedAt: new Date(),
                'paymentDetails.razorpayPaymentId': paymentId
            }
        },
        { new: true }
    ).lean();
    if (!claimed) return { refunded: false, inFlight: true };

    let existingRefunds;
    try {
        const listed = await paymentService.listRefunds(paymentId);
        existingRefunds = listed.items;
    } catch (error) {
        console.error(`Stall application ${claimed._id}: could not check existing refunds:`, error.message);
        await releaseRefundClaim(claimed);
        return { refunded: false, failed: true, error: error.message };
    }

    const liveRefund = existingRefunds.find((refund) => refund?.status !== "failed");
    if (liveRefund) {
        if (liveRefund.status === "processed") {
            await recordStallRefund(claimed, liveRefund.id);
            return { refunded: true, refundId: liveRefund.id, recovered: true };
        }
        return { refunded: false, inFlight: true };
    }

    const amount = amountOverride ?? (claimed.paymentDetails?.razorpayAmount
        ? claimed.paymentDetails.razorpayAmount / 100
        : claimed.bidAmount);

    let result;
    try {
        result = await paymentService.refundPayment(paymentId, amount, {
            kind: "foodfest_stall",
            applicationId: String(claimed._id),
            reason
        });
        if (!result?.refund?.id) throw new Error("gateway returned no refund id");
    } catch (error) {
        console.error(`Stall application ${claimed._id}: automatic refund failed:`, error.message);
        await releaseRefundClaim(claimed);
        return { refunded: false, failed: true, error: error.message };
    }

    await recordStallRefund(claimed, result.refund.id);
    return { refunded: true, refundId: result.refund.id };
};

/**
 * Refund a SECOND capture against an already-approved application. The
 * settled payment stays approved; only the extra money goes back. The
 * duplicateRefundPaymentId field is the one-time claim (mirrors orders).
 */
export const refundDuplicateStallCapture = async (application, paymentId, amountPaise = null) => {
    if (application.duplicateRefundedAt) {
        return { refunded: true, refundId: application.duplicateRefundId, already: true };
    }
    if (application.duplicateRefundPaymentId && application.duplicateRefundPaymentId !== paymentId) {
        return { refunded: false, inFlight: true, retryable: true };
    }

    if (application.duplicateRefundPaymentId !== paymentId) {
        const claimed = await FoodFestStallApplication.findOneAndUpdate(
            { _id: application._id, duplicateRefundPaymentId: { $exists: false } },
            { $set: { duplicateRefundPaymentId: paymentId } },
            { new: true }
        ).lean();
        if (!claimed) return { refunded: false, inFlight: true, retryable: true };
        application = claimed;
    }

    const unclaim = () => FoodFestStallApplication.updateOne(
        { _id: application._id, duplicateRefundPaymentId: paymentId },
        { $unset: { duplicateRefundPaymentId: "" } }
    ).catch(() => {});
    const record = (refundId) => FoodFestStallApplication.updateOne(
        { _id: application._id },
        { $set: { duplicateRefundId: refundId, duplicateRefundedAt: new Date() } }
    ).catch((e) => console.error(`Stall application ${application._id}: duplicate refund ${refundId} could not be recorded:`, e.message));

    let existingRefunds;
    try {
        existingRefunds = (await paymentService.listRefunds(paymentId)).items;
    } catch (error) {
        await unclaim();
        return { refunded: false, failed: true, retryable: true, error: error.message };
    }
    const liveRefund = existingRefunds.find((refund) => refund?.status !== "failed");
    if (liveRefund) {
        if (liveRefund.status === "processed") {
            await record(liveRefund.id);
            return { refunded: true, refundId: liveRefund.id, recovered: true };
        }
        return { refunded: false, inFlight: true, retryable: true };
    }

    const amount = Number.isInteger(amountPaise) && amountPaise > 0
        ? amountPaise / 100
        : (application.paymentDetails?.razorpayAmount
            ? application.paymentDetails.razorpayAmount / 100
            : application.bidAmount);

    let result;
    try {
        result = await paymentService.refundPayment(paymentId, amount, {
            kind: "foodfest_stall",
            applicationId: String(application._id),
            reason: "Duplicate payment for already-approved stall"
        });
        if (!result?.refund?.id) throw new Error("gateway returned no refund id");
    } catch (error) {
        await unclaim();
        return { refunded: false, failed: true, retryable: true, error: error.message };
    }

    await record(result.refund.id);
    return { refunded: true, refundId: result.refund.id };
};
