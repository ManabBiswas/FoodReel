import mongoose from "mongoose";
import reviewModel from "../models/review.model.js";
import userModel from "../models/user.Model.js";
import foodPartnerModel from "../models/foodPartner.Model.js";
import foodModel from "../models/food.model.js";
import orderModel from "../models/order.model.js";

// Create a review
export const createReview = async (req, res) => {
    let userId, foodItemId, rating, comment, sanitizedRatings, resolvedFoodPartnerId, images, isVerifiedPurchase;

    try {
        userId = req.user._id;
        const body = req.body || {};
        const {
            foodPartnerId,
            orderId,
            ratings // Detailed ratings object
        } = body;
        images = body.images;
        foodItemId = body.foodItemId;
        rating = body.rating;
        comment = body.comment;

        // Validate required fields
        if (!foodPartnerId || !rating || !comment) {
            return res.status(400).json({
                success: false,
                message: "Food partner ID, rating, and comment are required"
            });
        }

        // Validate rating range
        if (rating < 1 || rating > 5) {
            return res.status(400).json({
                success: false,
                message: "Rating must be between 1 and 5"
            });
        }


        let resolvedFoodPartnerIdLocal = foodPartnerId;
        if (!resolvedFoodPartnerIdLocal && foodItemId) {
            const foodItem = await foodModel.findById(foodItemId).select('foodPartner');
            resolvedFoodPartnerIdLocal = foodItem?.foodPartner;
        }
        resolvedFoodPartnerId = resolvedFoodPartnerIdLocal;

        if (!resolvedFoodPartnerId) {
            return res.status(400).json({
                success: false,
                message: "Food partner ID is required to submit a review"
            });
        }

        // Sanitize detailed ratings: schema requires 1..5, so sending 0 for an

        let sanitizedRatingsLocal = {};
        if (ratings && typeof ratings === 'object') {
            for (const key of ['food', 'service', 'ambiance', 'value']) {
                const v = Number(ratings[key]);
                if (Number.isFinite(v) && v >= 1 && v <= 5) sanitizedRatingsLocal[key] = v;
            }
        }
        sanitizedRatings = sanitizedRatingsLocal;

        // Check if verified purchase (if order ID provided). Needed by both the
        // create path and the duplicate-key merge in the catch, so it is resolved
        // into the hoisted variable before either runs.
        isVerifiedPurchase = false;
        if (orderId) {
            const orderFilter = {
                _id: orderId,
                user: userId,
                status: 'delivered',
            };
            if (foodItemId) {
                 orderFilter.items = {
                    $elemMatch: { foodItem: foodItemId, foodPartner: resolvedFoodPartnerId }
                };
            } else {
                orderFilter['items.foodPartner'] = resolvedFoodPartnerId;
            }
            const order = await orderModel.findOne(orderFilter);
            isVerifiedPurchase = !!order;
        }

        // Find a review the user already left in this scope.
        let existingReview = null;
        if (foodItemId) {
            existingReview = await reviewModel.findOne({
                user: userId,
                isActive: true,
                foodItem: foodItemId
            });
            if (!existingReview) {
                existingReview = await reviewModel.findOne({
                    user: userId,
                    isActive: true,
                    foodItem: null,
                    foodPartner: resolvedFoodPartnerId
                });
                // Only promote when nothing already claims this item, so the save
                // cannot collide with uniq_active_user_fooditem.
                if (existingReview) existingReview.foodItem = foodItemId;
            }
        } else {
            // Restaurant-level: match ONLY a restaurant-level review. Without the
            // foodItem: null filter this also matched item reviews, so a user who
            // had reviewed any dish could never file a general review — it was
            // written into their item review instead.
            existingReview = await reviewModel.findOne({
                user: userId,
                isActive: true,
                foodItem: null,
                foodPartner: resolvedFoodPartnerId
            });
        }

        // Already reviewed this scope -> update that review instead
        if (existingReview) {
            existingReview.rating = rating;
            existingReview.comment = comment;
            existingReview.ratings = sanitizedRatings;
            if (images !== undefined) existingReview.images = images || [];
            // A later verified order can upgrade a review submitted earlier.
            if (isVerifiedPurchase) existingReview.isVerifiedPurchase = true;
            // An edited rejected/flagged review gets a fresh moderation pass.
            if (existingReview.status === 'rejected' || existingReview.status === 'flagged') {
                existingReview.status = 'pending';
            }
            await existingReview.save();

            // The rating may have moved, so the partner's aggregate must follow.
            await updateFoodPartnerRatings(existingReview.foodPartner);

            const updatedReview = await reviewModel
                .findById(existingReview._id)
                .populate('user', 'firstName lastName profileImage')
                .populate('foodItem', 'name image');

            return res.status(200).json({
                success: true,
                updated: true,
                message: "Review updated successfully",
                data: updatedReview
            });
        }

        // Create review
        const review = await reviewModel.create({
            user: userId,
            foodPartner: resolvedFoodPartnerId,
            foodItem: foodItemId || null,
            order: orderId || null,
            rating,
            comment,
            images: images || [],
            ratings: sanitizedRatings,
            isVerifiedPurchase,
            status: 'approved'
        });

        // Update user's reviews count
        await userModel.findByIdAndUpdate(userId, {
            $inc: { reviewsCount: 1 },
            $addToSet: { reviewsGiven: review._id }
        });

        // Update food partner's ratings
        await updateFoodPartnerRatings(resolvedFoodPartnerId);

        // Populate review before sending
        const populatedReview = await reviewModel
            .findById(review._id)
            .populate('user', 'firstName lastName profileImage')
            .populate('foodItem', 'name image');

        res.status(201).json({
            success: true,
            updated: false,
            message: "Review created successfully",
            data: populatedReview
        });

    } catch (error) {
        // Two submits raced past the lookup; the unique index let exactly one
        // through. Fold this one into the winning review rather than surfacing a
        // duplicate-key error the user can't act on.
        if (error?.code === 11000) {
            try {
                // Deliberately NOT the same two-step lookup as the main path, which falls back
                // to a restaurant-level row
                let winner = null;
                if (foodItemId) {
                    winner = await reviewModel.findOne({
                        user: userId, isActive: true, foodItem: foodItemId
                    });
                } else {
                    winner = await reviewModel.findOne({
                        user: userId, isActive: true,
                        foodItem: null, foodPartner: resolvedFoodPartnerId
                    });
                }

                if (winner) {
                    winner.rating = rating;
                    winner.comment = comment;
                    winner.ratings = sanitizedRatings;
                    // Match the main update path: carry images and the verified
                    // upgrade, which the merge path previously dropped.
                    if (images !== undefined) winner.images = images || [];
                    if (isVerifiedPurchase) winner.isVerifiedPurchase = true;
                    if (winner.status === 'rejected' || winner.status === 'flagged') {
                        winner.status = 'pending';
                    }
                    await winner.save();
                    await updateFoodPartnerRatings(winner.foodPartner);

                    const merged = await reviewModel
                        .findById(winner._id)
                        .populate('user', 'firstName lastName profileImage')
                        .populate('foodItem', 'name image');

                    return res.status(200).json({
                        success: true,
                        updated: true,
                        message: "Review updated successfully",
                        data: merged
                    });
                }
            } catch (mergeErr) {
                console.error("Error merging raced review:", mergeErr);
            }
        }
        console.error("Error in createReview:", error);
        res.status(500).json({
            success: false,
            message: "Failed to create review",

        });
    }
};

// Get reviews for a food partner
export const getReviewsByFoodPartner = async (req, res) => {
    try {
        const { foodPartnerId } = req.params;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const skip = (page - 1) * limit;
        const sortBy = req.query.sortBy || 'createdAt'; // createdAt, rating, helpful
        const order = req.query.order === 'asc' ? 1 : -1;
        const ratingFilter = req.query.rating ? parseInt(req.query.rating) : null;

        const query = {
            foodPartner: foodPartnerId,
            isActive: true,
            status: 'approved'
        };

        if (ratingFilter) {
            query.rating = ratingFilter;
        }

        const sortOptions = {};
        if (sortBy === 'helpful') {
            sortOptions.helpfulCount = order;
        } else if (sortBy === 'rating') {
            sortOptions.rating = order;
        } else {
            sortOptions.createdAt = order;
        }

        const reviews = await reviewModel
            .find(query)
            .populate('user', 'firstName lastName profileImage')
            .populate('foodItem', 'name image price')
            .skip(skip)
            .limit(limit)
            .sort(sortOptions);

        const total = await reviewModel.countDocuments(query);

        // Get rating distribution
        const ratingDistribution = await reviewModel.aggregate([
            { $match: { foodPartner: new mongoose.Types.ObjectId(foodPartnerId), isActive: true, status: 'approved' } },
            { $group: { _id: '$rating', count: { $sum: 1 } } },
            { $sort: { _id: -1 } }
        ]);

        res.status(200).json({
            success: true,
            data: reviews,
            ratingDistribution,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error("Error in getReviewsByFoodPartner:", error);
        res.status(500).json({
            success: false,
            message: "Failed to get reviews",

        });
    }
};

// Get reviews for a specific food item
export const getReviewsByFoodItem = async (req, res) => {
    try {
        const { foodItemId } = req.params;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const skip = (page - 1) * limit;

        const reviews = await reviewModel
            .find({
                foodItem: foodItemId,
                isActive: true,
                status: 'approved'
            })
            .populate('user', 'firstName lastName profileImage')
            .skip(skip)
            .limit(limit)
            .sort({ createdAt: -1 });

        const total = await reviewModel.countDocuments({
            foodItem: foodItemId,
            isActive: true,
            status: 'approved'
        });

        // Calculate average rating
        const avgRating = await reviewModel.aggregate([
            { $match: { foodItem: new mongoose.Types.ObjectId(foodItemId), isActive: true, status: 'approved' } },
            { $group: { _id: null, avgRating: { $avg: '$rating' } } }
        ]);

        res.status(200).json({
            success: true,
            data: reviews,
            averageRating: avgRating[0]?.avgRating || 0,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error("Error in getReviewsByFoodItem:", error);
        res.status(500).json({
            success: false,
            message: "Failed to get reviews",

        });
    }
};

// Get user's reviews
export const getUserReviews = async (req, res) => {
    try {
        const userId = req.params.userId || req.user._id;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const skip = (page - 1) * limit;

        const query = { user: userId, isActive: true };
        // Someone else's profile must not expose reviews that are awaiting or
        // failed moderation; the owner can still see their own.
        if (String(userId) !== String(req.user._id)) query.status = 'approved';

        const reviews = await reviewModel
            .find(query)
            .populate('foodPartner', 'companyName username profileImage')
            .populate('foodItem', 'name image price')
            .skip(skip)
            .limit(limit)
            .sort({ createdAt: -1 });

        const total = await reviewModel.countDocuments(query);

        res.status(200).json({
            success: true,
            data: reviews,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        console.error("Error in getUserReviews:", error);
        res.status(500).json({
            success: false,
            message: "Failed to get user reviews",

        });
    }
};

// Update a review
export const updateReview = async (req, res) => {
    try {
        const { reviewId } = req.params;
        const userId = req.user._id;
        const { rating, comment, images, ratings } = req.body;

        const review = await reviewModel.findOne({
            _id: reviewId,
            user: userId,
            isActive: true
        });

        if (!review) {
            return res.status(404).json({
                success: false,
                message: "Review not found"
            });
        }

        // Update fields
        if (rating !== undefined) {
            const n = Number(rating);
            if (!Number.isInteger(n) || n < 1 || n > 5) {
                return res.status(400).json({
                    success: false,
                    message: "Rating must be an integer between 1 and 5"
                });
            }
            review.rating = n;
        }
        if (comment) review.comment = comment;
        if (images) review.images = images;
        if (ratings) review.ratings = { ...review.ratings, ...ratings };
        if (review.status === 'rejected' || review.status === 'flagged') {
            review.status = 'pending';
        }

        await review.save();

        // Update food partner ratings
        await updateFoodPartnerRatings(review.foodPartner);

        const updatedReview = await reviewModel
            .findById(reviewId)
            .populate('user', 'firstName lastName profileImage')
            .populate('foodItem', 'name image');

        res.status(200).json({
            success: true,
            message: "Review updated successfully",
            data: updatedReview
        });

    } catch (error) {
        console.error("Error in updateReview:", error);
        res.status(500).json({
            success: false,
            message: "Failed to update review",

        });
    }
};

// Delete a review
export const deleteReview = async (req, res) => {
    try {
        const { reviewId } = req.params;
        const userId = req.user._id;

        const review = await reviewModel.findOne({
            _id: reviewId,
            user: userId,
            isActive: true
        });

        if (!review) {
            return res.status(404).json({
                success: false,
                message: "Review not found"
            });
        }

        review.isActive = false;
        await review.save();

        // Update user's reviews count
        await userModel.findByIdAndUpdate(userId, {
            $inc: { reviewsCount: -1 },
            $pull: { reviewsGiven: reviewId }
        });

        // Update food partner ratings
        await updateFoodPartnerRatings(review.foodPartner);

        res.status(200).json({
            success: true,
            message: "Review deleted successfully"
        });

    } catch (error) {
        console.error("Error in deleteReview:", error);
        res.status(500).json({
            success: false,
            message: "Failed to delete review",

        });
    }
};

// Mark review as helpful/not helpful
export const markReviewHelpful = async (req, res) => {
    try {
        const { reviewId } = req.params;
        const { helpful } = req.body; // true for helpful, false for not helpful
        const userId = req.user._id;

        const review = await reviewModel.findOne({
            _id: reviewId,
            isActive: true,
            status: 'approved'
        });

        if (!review) {
            return res.status(404).json({
                success: false,
                message: "Review not found"
            });
        }

        const inHelpful = review.helpful.some(id => id.toString() === userId.toString());
        const inNotHelpful = review.notHelpful.some(id => id.toString() === userId.toString());

        if (helpful) {
            if (inNotHelpful) {
                review.notHelpful = review.notHelpful.filter(id => id.toString() !== userId.toString());
            }
            if (inHelpful) {
                review.helpful = review.helpful.filter(id => id.toString() !== userId.toString());
            } else {
                review.helpful.push(userId);
            }
        } else {
            if (inHelpful) {
                review.helpful = review.helpful.filter(id => id.toString() !== userId.toString());
            }
            if (inNotHelpful) {
                review.notHelpful = review.notHelpful.filter(id => id.toString() !== userId.toString());
            } else {
                review.notHelpful.push(userId);
            }
        }

        // Derive counters from the arrays themselves so they can never drift
        // again. The old logic never decremented notHelpfulCount when a vote
        // was switched to helpful, and wrongly decremented helpfulCount when
        // an un-helpful vote was retracted.
        review.helpfulCount = review.helpful.length;
        review.notHelpfulCount = review.notHelpful.length;

        await review.save();

        res.status(200).json({
            success: true,
            message: "Review feedback updated",
            data: {
                helpfulCount: review.helpfulCount,
                notHelpfulCount: review.notHelpfulCount
            }
        });

    } catch (error) {
        console.error("Error in markReviewHelpful:", error);
        res.status(500).json({
            success: false,
            message: "Failed to update review feedback",

        });
    }
};

// Add reply to review
export const addReviewReply = async (req, res) => {
    try {
        const { reviewId } = req.params;
        const { text } = req.body;
        const userId = req.user._id;

        if (!text || text.trim().length === 0) {
            return res.status(400).json({
                success: false,
                message: "Reply text is required"
            });
        }

        const review = await reviewModel.findOne({
            _id: reviewId,
            isActive: true,
            status: 'approved'
        });

        if (!review) {
            return res.status(404).json({
                success: false,
                message: "Review not found"
            });
        }

        review.replies.push({
            user: userId,
            text: text.trim(),
            createdAt: new Date()
        });
        review.repliesCount += 1;

        await review.save();

        const updatedReview = await reviewModel
            .findById(reviewId)
            .populate('replies.user', 'firstName lastName profileImage');

        res.status(200).json({
            success: true,
            message: "Reply added successfully",
            data: updatedReview
        });

    } catch (error) {
        console.error("Error in addReviewReply:", error);
        res.status(500).json({
            success: false,
            message: "Failed to add reply",

        });
    }
};

// Food partner response to review
export const respondToReview = async (req, res) => {
    try {
        const { reviewId } = req.params;
        const { text, response } = req.body;
        const responseText = typeof text === 'string' ? text : response;
        const foodPartnerId = req.foodPartner._id;

        if (!responseText || responseText.trim().length === 0) {
            return res.status(400).json({
                success: false,
                message: "Response text is required"
            });
        }

        const review = await reviewModel.findOne({
            _id: reviewId,
            foodPartner: foodPartnerId,
            isActive: true,
            status: 'approved'
        });

        if (!review) {
            return res.status(404).json({
                success: false,
                message: "Review not found or unauthorized"
            });
        }

        review.response = {
            text: responseText.trim(),
            respondedAt: new Date(),
            respondedBy: foodPartnerId
        };

        await review.save();

        const updatedReview = await reviewModel
            .findById(reviewId)
            .populate('user', 'firstName lastName profileImage')
            .populate('response.respondedBy', 'companyName username profileImage');

        res.status(200).json({
            success: true,
            message: "Response added successfully",
            data: updatedReview
        });

    } catch (error) {
        console.error("Error in respondToReview:", error);
        res.status(500).json({
            success: false,
            message: "Failed to add response",

        });
    }
};

// Average each dimension over the reviews that actually scored it.
export const computeRatingBreakdown = (reviews) => {
    const breakdown = {
        food: 0,
        service: 0,
        ambiance: 0,
        value: 0
    };
    const counts = { food: 0, service: 0, ambiance: 0, value: 0 };

    reviews.forEach(review => {
        for (const key of Object.keys(breakdown)) {
            const value = review.ratings?.[key];
            if (typeof value === 'number' && value >= 1) {
                breakdown[key] += value;
                counts[key] += 1;
            }
        }
    });

    for (const key of Object.keys(breakdown)) {
        breakdown[key] = counts[key] ? breakdown[key] / counts[key] : 0;
    }
    return breakdown;
};

// Helper function to update food partner ratings
export async function updateFoodPartnerRatings(foodPartnerId) {
    try {
        const reviews = await reviewModel.find({
            foodPartner: foodPartnerId,
            isActive: true,
            status: 'approved'
        });

        if (reviews.length === 0) {
            await foodPartnerModel.findByIdAndUpdate(foodPartnerId, {
                averageRating: 0,
                totalReviews: 0,
                ratingBreakdown: {
                    food: 0,
                    service: 0,
                    ambiance: 0,
                    value: 0
                }
            });
            return;
        }

        const totalRating = reviews.reduce((sum, review) => sum + review.rating, 0);
        const averageRating = totalRating / reviews.length;
        const breakdown = computeRatingBreakdown(reviews);

        await foodPartnerModel.findByIdAndUpdate(foodPartnerId, {
            averageRating: Math.round(averageRating * 10) / 10,
            totalReviews: reviews.length,
            ratingBreakdown: breakdown
        });

    } catch (error) {
        console.error("Error updating food partner ratings:", error);
        // Callers must know the aggregate is stale; silently returning left
        // the partner's public rating wrong with no way to detect it.
        throw error;
    }
}

export default {
    createReview,
    getReviewsByFoodPartner,
    getReviewsByFoodItem,
    getUserReviews,
    updateReview,
    deleteReview,
    markReviewHelpful,
    addReviewReply,
    respondToReview
};
