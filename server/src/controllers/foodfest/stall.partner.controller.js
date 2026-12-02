import FoodFestEvent from "../../models/FoodFestEvent.model.js";
import { serverFail } from "../../utils/apiError.js";
import FoodFestStallApplication from "../../models/FoodFestStallApplication.model.js";
import foodModel from "../../models/food.model.js";
import emailService from "../../services/email.service.js";
import mongoose from "mongoose";

export const getAvailableEvents = async (req, res) => {
    try {
        const partnerId = req.foodPartner._id;
        
        // Find events that are published and not applied to by this partner
        const appliedEventIds = await FoodFestStallApplication.find({ foodPartner: partnerId }).distinct('eventId');
        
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
