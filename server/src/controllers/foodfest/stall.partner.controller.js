import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import { serverFail } from "../../utils/apiError.js";
import FoodFestStallApplication from "../../models/FoodFestStallApplication.model.js";
import foodModel from "../../models/food.model.js";
import emailService from "../../services/email.service.js";
import paymentService from "../../services/payment.service.js";
import { verifyStallPaymentBinding } from "../../services/payment.verification.js";
import { finalizeStallPayment } from "../../services/foodfest.stall.service.js";
import mongoose from "mongoose";

export const getAvailableEvents = async (req, res) => {
    try {
        const partnerId = req.foodPartner._id;
        
        // Find events that are published and not applied to by this partner.
        // Only LIVE applications hide an event: a rejected or expired bid
        // leaves the partner free to bid again (matching the partial index).
        const appliedEventIds = await FoodFestStallApplication.find({
            foodPartner: partnerId,
            status: { $in: ['pending', 'payment_pending', 'approved'] }
        }).distinct('eventId');
        
        const events = await FoodFestEvent.find({ 
            status: 'published',
            _id: { $nin: appliedEventIds }
        }).select('name description venue startTime endTime stallPositions');

        // An event whose priced slots are all booked has nothing left to bid
        const available = events.filter(
            (event) => !event.stallPositions?.length ||
                event.stallPositions.some((position) => position.status === 'open')
        );

        res.status(200).json({ success: true, events: available });
    } catch (error) {
        serverFail(res, error);
    }
};

export const applyForStall = async (req, res) => {
    try {

        const { eventId } = req.params;
        // Display fields are optional — the stall still renders from
        // proposedItems (name, price, image) without them.
        const { proposedItems, position, positionId, bidAmount, timings, conditions, image } = req.body;
        const partnerId = req.foodPartner._id;

        if (!eventId || !proposedItems || !Array.isArray(proposedItems)) {
            return res.status(400).json({ success: false, message: "proposedItems (array) is required" });
        }

        // Applications are only valid against a real, published event
        const event = await FoodFestEvent.findOne({ _id: eventId, status: 'published' });
        if (!event) {
            return res.status(404).json({ success: false, message: "Event not found or not open for applications" });
        }

        // When the organizer has priced slots, a bid for one of them is
        // mandatory. Events without slots keep the legacy free-text position.
        const hasPositions = Array.isArray(event.stallPositions) && event.stallPositions.length > 0;
        let chosen = null;
        let bid = null;

        if (hasPositions) {
            if (!mongoose.isValidObjectId(positionId)) {
                return res.status(400).json({ success: false, message: "Choose a stall position" });
            }

            chosen = event.stallPositions.id(positionId);
            if (!chosen) {
                return res.status(400).json({ success: false, message: "That stall position is not available" });
            }
            if (chosen.status !== 'open') {
                return res.status(409).json({ success: false, message: "That stall position is already booked" });
            }

            bid = Number(bidAmount);
            if (!Number.isFinite(bid) || bid < chosen.price) {
                return res.status(400).json({
                    success: false,
                    message: `Bid must be at least ₹${chosen.price} for this position`
                });
            }
            if (bid > 10000000) {
                return res.status(400).json({
                    success: false,
                    message: "Bid must be ₹1,00,00,000 or less"
                });
            }
        }

        const trim = (v) => (typeof v === 'string' ? v.trim() : undefined);
        const display = {
            // The chosen slot's name is the source of truth; free text only
            // applies to events that have no priced positions.
            position: chosen ? chosen.name : trim(position),
            timings: trim(timings),
            conditions: trim(conditions),
            image: trim(image)
        };

        // Length caps enforced here so an oversized value is a 400, not a
        // Mongoose ValidationError escaping as a 500 (house rule).
        const LIMITS = { position: 120, timings: 120, conditions: 300, image: 500 };
        for (const [key, max] of Object.entries(LIMITS)) {
            if (display[key] && display[key].length > max) {
                return res.status(400).json({
                    success: false,
                    message: `${key} must be ${max} characters or fewer`
                });
            }
        }

        // Validate that all proposed items belong to the partner and are actual food items
        const items = await foodModel.find({ _id: { $in: proposedItems } });
        if (items.length !== proposedItems.length) {
            return res.status(400).json({ success: false, message: "Some proposed food items were not found" });
        }

        const invalidItems = items.filter(item => item.foodPartner.toString() !== partnerId.toString() || item.postType !== 'food');
        if (invalidItems.length > 0) {
            return res.status(400).json({ success: false, message: "You can only apply with your own food posts" });
        }

        const application = await FoodFestStallApplication.create({
            eventId,
            foodPartner: partnerId,
            proposedItems,
            status: 'pending',
            ...(chosen ? { positionId: chosen._id, bidAmount: bid } : {}),
            // undefined keys are ignored by Mongoose, so omitted fields stay unset
            ...display
        });

        res.status(201).json({ success: true, message: "Application submitted successfully", application });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "You have already applied for a stall at this event" });
        }
        serverFail(res, error);
    }
};

export const toggleStallOpen = async (req, res) => {
    try {
        const { stallId } = req.params;
        const partnerId = req.foodPartner._id;

        const application = await FoodFestStallApplication.findOne({ _id: stallId, foodPartner: partnerId });
        if (!application) return res.status(404).json({ success: false, message: "Stall application not found" });
        if (application.status !== 'approved') {
            return res.status(400).json({ success: false, message: "Only approved stalls can be toggled open" });
        }

        application.isOpen = !application.isOpen;
        await application.save();

        res.status(200).json({ success: true, isOpen: application.isOpen });
    } catch (error) {
        serverFail(res, error);
    }
};

export const getMyApplications = async (req, res) => {
    try {
        const partnerId = req.foodPartner._id;
        const applications = await FoodFestStallApplication.find({ foodPartner: partnerId })
            .populate('eventId', 'name startTime endTime status');
        
        res.status(200).json({ success: true, applications });
    } catch (error) {
        serverFail(res, error);
    }
};

// POST /api/foodfest/partner/stalls/:stallId/payments
// Start (or resume) payment for an accepted stall bid sitting in
// payment_pending. Idempotent: a retry returns the Razorpay order already
// created for this application instead of minting a second one.
export const createStallPayment = async (req, res) => {
    try {
        const partnerId = req.foodPartner._id;
        const { stallId } = req.params;

        const application = await FoodFestStallApplication.findOne({ _id: stallId, foodPartner: partnerId });
        if (!application) return res.status(404).json({ success: false, message: "Stall application not found" });
        if (application.status !== 'payment_pending') {
            return res.status(409).json({
                success: false,
                message: application.status === 'approved'
                    ? "This stall fee has already been paid"
                    : "This stall application is not awaiting payment"
            });
        }
        if (application.paymentExpiresAt && new Date(application.paymentExpiresAt) <= new Date()) {
            return res.status(409).json({ success: false, message: "The payment window for this stall has expired" });
        }

        // Never take stall money for a dead event. (Cancellation also expires the hold, so this is belt-and-braces for completions/races.)
        const eventStatus = await FoodFestEvent.findById(application.eventId).select('status').lean(); 
        if (eventStatus?.status === 'cancelled' || eventStatus?.status === 'completed') {
            return res.status(409).json({ success: false, message: "This event is no longer available for stall payments" });
        }

        const existingOrderId = application.paymentDetails?.razorpayOrderId;
        if (existingOrderId) {
            return res.status(200).json({
                success: true,
                razorpayOrderId: existingOrderId,
                amount: application.paymentDetails.razorpayAmount / 100,
                currency: 'INR',
                stallId: application._id,
                paymentExpiresAt: application.paymentExpiresAt,
                keyId: paymentService.getKeyId()
            });
        }

        const razorpayOrder = await paymentService.createOrder(
            application.bidAmount,
            'INR',
            `stall_${application._id}`,
            {
                applicationId: application._id.toString(),
                foodPartnerId: partnerId.toString(),
                eventId: application.eventId.toString(),
                kind: 'foodfest_stall'
            }
        );
        if (!razorpayOrder.success) {
            return res.status(502).json({ success: false, message: "Could not start the stall payment. Please retry." });
        }

        // First writer wins: a concurrent retry may have stored its own order
        // id; return whichever id is on the application so the client always
        // pays the order the webhook/verify path will recognise.
        await FoodFestStallApplication.findOneAndUpdate(
            {
                _id: application._id,
                status: 'payment_pending',
                'paymentDetails.razorpayOrderId': { $exists: false }
            },
            {
                $set: {
                    'paymentDetails.razorpayOrderId': razorpayOrder.order_id,
                    'paymentDetails.razorpayAmount': razorpayOrder.amount
                }
            }
        );
        const stored = await FoodFestStallApplication.findById(application._id).select('paymentDetails').lean();

        res.status(201).json({
            success: true,
            razorpayOrderId: stored.paymentDetails.razorpayOrderId,
            amount: stored.paymentDetails.razorpayAmount / 100,
            currency: 'INR',
            stallId: application._id,
            paymentExpiresAt: application.paymentExpiresAt,
            keyId: paymentService.getKeyId()
        });
    } catch (error) {
        serverFail(res, error, "Could not start the stall payment");
    }
};

// POST /api/foodfest/partner/stalls/:stallId/payments/verify
// Mirrors ticket verification: signature, gateway fetch, binding check, then
// the shared finaliser the webhook also calls.
export const verifyStallPayment = async (req, res) => {
    try {
        const partnerId = req.foodPartner._id;
        const { stallId } = req.params;
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ success: false, message: "Missing required payment parameters" });
        }

        if (!paymentService.verifyPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
            return res.status(400).json({ success: false, message: "Invalid payment signature" });
        }

        const application = await FoodFestStallApplication.findOne({ _id: stallId, foodPartner: partnerId }).lean();
        if (!application) return res.status(404).json({ success: false, message: "Stall application not found" });

        let gatewayPayment = null;
        try {
            const fetched = await paymentService.getPaymentDetails(razorpay_payment_id);
            gatewayPayment = fetched?.payment ?? null;
        } catch (err) {
            console.error("Razorpay stall payment fetch failed for", razorpay_payment_id, ":", err.message);
            return res.status(502).json({
                success: false,
                message: "Could not confirm the payment with the payment gateway. Please retry."
            });
        }

        const binding = verifyStallPaymentBinding({ application, razorpayOrderId: razorpay_order_id, gatewayPayment });
        if (!binding.ok) {
            console.error(`Stall payment binding rejected for application ${application._id}: ${binding.code}`);
            return res.status(binding.status).json({ success: false, message: binding.message, code: binding.code });
        }

        const result = await finalizeStallPayment(razorpay_order_id, razorpay_payment_id, razorpay_signature);
        if (!result.success) {
            const conflictCodes = new Set(["STALL_PAYMENT_EXPIRED", "STALL_NOT_FINALISED"]);
            return res.status(conflictCodes.has(result.code) ? 409 : 400).json({
                success: false,
                message: result.message || "Could not finalise this stall payment",
                code: result.code,
                refunded: !!result.refunded,
                refundId: result.refundId
            });
        }

        res.status(200).json({
            success: true,
            message: result.alreadyFinalised ? "Stall payment was already verified" : "Stall payment verified successfully",
            alreadyFinalised: !!result.alreadyFinalised,
            stall: { id: result.application._id, status: result.application.status }
        });
    } catch (error) {
        serverFail(res, error, "Stall payment verification failed");
    }
};
