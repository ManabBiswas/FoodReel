import mongoose from "mongoose";

const foodFestStallApplicationSchema = new mongoose.Schema({
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestEvent',
        required: true
    },
    foodPartner: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodPartner',
        required: true
    },
    proposedItems: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'food'
    }],
    positionId: {
        type: mongoose.Schema.Types.ObjectId
    },
    bidAmount: {
        type: Number,
        min: 0
    },
    status: {
        type: String,
        enum: ['pending', 'payment_pending', 'approved', 'rejected', 'expired', 'refund_pending', 'refunded'],
        default: 'pending',
        required: true
    },
    // Set only while a priced bid sits in payment_pending: the 24h pay window
    // (capped at the event start). Cleared once the application leaves it.
    paymentExpiresAt: Date,
    paymentDetails: {
        razorpayOrderId: String,
        razorpayPaymentId: String,
        razorpayAmount: Number, // paise, as returned by the gateway at order creation
        razorpaySignature: String,
        paidAt: Date
    },
    // Late-capture refund audit (payment confirmed after paymentExpiresAt).
    // Status stays 'expired' after a successful refund; refundId is the proof.
    refundClaimedAt: Date,
    refundId: { type: String },
    refundedAt: Date,
    duplicateRefundPaymentId: { type: String },
    duplicateRefundId: { type: String },
    duplicateRefundedAt: Date,
    appliedAt: {
        type: Date,
        default: Date.now
    },
    reviewedAt: Date,
    reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Admin'
    },
    rejectionReason: String,
    isOpen: {
        type: Boolean,
        default: false
    },
    // Public display details the partner fills in when applying. All optional:
    // the stall still renders from proposedItems (image, price chart) without them.
    position: {
        type: String,
        maxlength: 120
    },
    timings: {
        type: String,
        maxlength: 120
    },
    conditions: {
        type: String,
        maxlength: 300
    },
    // Front-view photo of the stall setup (ImageKit URL, set with the rest
    // of the display fields on apply).
    image: {
        type: String,
        maxlength: 500
    },
    // Aggregates maintained by the review/upvote endpoints, never by clients.
    rating: {
        type: Number,
        default: 0,
        min: 0,
        max: 5
    },
    ratingCount: {
        type: Number,
        default: 0,
        min: 0
    },
    refundAttempts: {
        type: Number,
        default: 0
    },
    refundLastAttemptAt: {
        type: Date
    },
    refundNextAttemptAt: {
        type: Date
    },
    upvotes: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }]
}, {
    timestamps: true
});

// One LIVE application per partner per event. Rejected/expired applications
// stay as history and no longer block the partner from bidding again.
foodFestStallApplicationSchema.index(
    { eventId: 1, foodPartner: 1 },
    {
        unique: true,
        partialFilterExpression: { status: { $in: ['pending', 'payment_pending', 'approved'] } }
    }
);
foodFestStallApplicationSchema.index({ eventId: 1, status: 1 });
foodFestStallApplicationSchema.index(
    { 'paymentDetails.razorpayOrderId': 1 },
    { unique: true, sparse: true }
);
foodFestStallApplicationSchema.index({ status: 1, paymentExpiresAt: 1 });

export default mongoose.model('FoodFestStallApplication', foodFestStallApplicationSchema);
