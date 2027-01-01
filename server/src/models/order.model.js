import mongoose from "mongoose";

const orderSchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    items: [{
        foodItem: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "food",
            required: true
        },
        quantity: {
            type: Number,
            required: true,
            min: 1
        },
        priceAtOrder: {
            type: Number,
            required: true
        },
        foodPartner: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "FoodPartner",
            required: true
        },
    }],
    currency: {
        type: String,
        enum: ['INR'],
        default: 'INR'
    },
    status: {
        type: String,
        enum: ['pending', 'confirmed', 'preparing', 'ready', 'delivered', 'cancelled', 'cancel_requested'],
        default: 'pending'
    },
    statusTimestamps: {
        confirmedAt: Date,
        preparingAt: Date,
        readyAt: Date,
        deliveredAt: Date,
        cancelledAt: Date,
        cancelRequestedAt: Date
    },
    orderSource: {
        type: String,
        enum: ['reel', 'home', 'menu', 'search', 'cart', 'other', 'foodfest'],
        default: 'reel',
        required: true
    },
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestEvent',
        sparse: true
    },
    stallId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestStallApplication',
        sparse: true
    },
    // CONSOLIDATED PAYMENT INFORMATION (removed duplicates)
    paymentDetails: {
        method: {
            type: String,
            enum: ['razorpay', 'cod'],
            required: true
        },
        razorpayOrderId: String,
        razorpayPaymentId: String,
        // One-time claim when a webhook reports a second capture: set to the extra payment id so a retry cannot refund it twice.
        duplicateRefundPaymentId: String,
        razorpaySignature: String,
        razorpayAmount: Number,
        razorpayOrderCreatedAt: Date,
        transactionId: String,
        paidAt: Date,
        status: {
            type: String,
            enum: ['pending', 'processing', 'completed', 'failed', 'refunded'],
            default: 'pending'
        }
    },
    deliveryAddress: {
        fullName: {
            type: String,
            required: true
        },
        phone: {
            type: String,
            match: /^(0?[6-9]\d{9})$/,
            required: true
        },
        addressLine1: {
            type: String,
            required: true
        },
        addressLine2: String,
        landmark: String,
        city: {
            type: String,
            required: true
        },
        state: {
            type: String,
            required: true
        },
        pincode: {
            type: String,
            match: /^\d{6}$/,
            required: true
        },
        coordinates: {
            latitude: Number,
            longitude: Number
        }
    },
    // Immutable snapshot of the promo code used. Never read live coupon data
    // for an order: the code may later be edited, exhausted or deleted.
    coupon: {
        couponId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Coupon"
        },
        code: String,
        discountType: {
            type: String,
            enum: ["percentage", "fixed"]
        },
        discountAmount: {
            type: Number,
            default: 0
        },
        // For scoped coupons: the eligible portion the discount came from.
        eligibleTotal: Number,
        eligibleQuantity: Number,
        // Set when the redemption is counted against the coupon's usageLimit.
        consumedAt: Date,
        // Set only after usedCount has been incremented; releaseCoupon uses
        // this to avoid decrementing for a consumption that never counted.
        countedAt: Date,
        // Set when a cancellation returns the redemption to the pool.
        releasedAt: Date
    },
    // CONSOLIDATED PRICING (this is the single source of truth)
    pricing: {
        itemPrice: {
            type: Number,
            required: true,
            min: 0
        },
        deliveryFee: {
            type: Number,
            default: 0,
            min: 0
        },
        platformFee: {
            type: Number,
            default: 0,
            min: 0
        },
        taxes: {
            gst: {
                type: Number,
                default: 0
            },
            total: {
                type: Number,
                default: 0
            }
        },
        discount: {
            type: Number,
            default: 0,
            min: 0
        },
        totalAmount: {
            type: Number,
            required: true,
            min: 0
        }
    },
    specialInstructions: {
        type: String
    },
    estimatedDeliveryTime: {
        type: Date
    },
    orderNotes: [{
        note: {
            type: String,
            required: true
        },
        timestamp: {
            type: Date,
            default: Date.now
        },
        addedBy: {
            type: String,
            enum: ['user', 'partner', 'system'],
            default: 'system'
        }
    }],
    cancellation: {
        isCancelled: {
            type: Boolean,
            default: false
        },
        cancelledBy: {
            type: String,
            enum: ['user', 'partner', 'admin'],
        },
        cancelledAt: Date,
        reason: String,
        refundStatus: {
            type: String,
            // pending_approval: a partner cancelled, so the refund waits for a human
            // rejected: an admin declined the refund (the customer must be told)
            enum: ['not_applicable', 'pending', 'pending_approval', 'processing', 'completed', 'failed', 'rejected'],
            default: 'not_applicable'
        },
        refundAmount: Number,
        // Set when a refund is claimed, so a stuck claim can be found and retried
        refundInitiatedAt: Date,
        refundInitiatedBy: {
            type: String,
            enum: ['user', 'partner', 'admin', 'system'],
        },
        refundId: String,
        refundAttempts: {
            type: Number,
            default: 0,
        },
        refundLastAttemptAt: Date,
        refundNextAttemptAt: Date,
    },
    cancelRequest: {
        requestedBy: {
            type: String,
            enum: ['partner']
        },
        reason: {
            type: String,
            trim: true,
            maxlength: 200
        },
        details: {
            type: String,
            trim: true,
            maxlength: 1000
        },
        requestedAt: Date,
        previousStatus: {
            type: String,
            enum: ['preparing', 'ready']
        },
        status: {
            type: String,
            enum: ['pending', 'approved', 'rejected']
        },
        decidedAt: Date,
        decidedBy: {
            type: String,
            enum: ['admin', 'system']
        },
        decisionNote: {
            type: String,
            trim: true,
            maxlength: 500
        }
    }
}, {
    timestamps: true
});

// Add indexes for better query performance
orderSchema.index({ user: 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 }); // dashboard time-series range scans
orderSchema.index({ 'items.foodPartner': 1, createdAt: -1 });
orderSchema.index({ status: 1 });
orderSchema.index({ 'cancelRequest.status': 1, 'cancelRequest.requestedAt': 1 }); // admin review queue
orderSchema.index({ 'paymentDetails.status': 1 });
orderSchema.index({ 'paymentDetails.razorpayOrderId': 1 }, { unique: true, sparse: true });
// Coupon redemption counts (per-user limit + partner stats) scan by coupon.
orderSchema.index({ 'coupon.couponId': 1, user: 1, status: 1 });

// Calculate pricing before saving
orderSchema.pre('save', function (next) {
    if (this.pricing && this.isModified('pricing')) {
        const { itemPrice, deliveryFee, platformFee, taxes, discount } = this.pricing;

        // Auto-calculate total amount. Round to paise: the unrounded sum can
        // produce values like 101.74000000000001, which then leak into receipts
        // and the payment gateway.
        const rawTotal = itemPrice + deliveryFee + platformFee + (taxes?.total || 0) - (discount || 0);
        this.pricing.totalAmount = Math.max(0, Math.round(rawTotal * 100) / 100);
    }
    next();
});

// Virtual fields - only keep necessary ones
orderSchema.set('toJSON', { virtuals: true, getters: true });
orderSchema.set('toObject', { virtuals: true, getters: true });

const orderModel = mongoose.model("Order", orderSchema);

export const ORDER_STATUSES = [
    'pending',
    'confirmed',
    'preparing',
    'ready',
    'delivered',
    'cancelled',
    'cancel_requested'
];

export default orderModel;