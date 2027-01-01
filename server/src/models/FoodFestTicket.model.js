import mongoose from "mongoose";

const foodFestTicketSchema = new mongoose.Schema({
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestEvent',
        required: true
    },
    tierId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestTier',
        required: true
    },
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    status: {
        type: String,
        enum: ['pending_payment', 'valid', 'used', 'refund_pending', 'refunded', 'cancelled', 'expired'],
        default: 'pending_payment',
        required: true
    },
    // Set when a ticket is expired but its tier seat may not have been returned yet. The sweeper repairs any ticket still carrying this flag.
    seatReleasePending: {
        type: Boolean,
        default: false
    },
    qrToken: {
        type: String,
        unique: true,
        sparse: true
    },
    qrImageUrl: {
        type: String
    },
    paymentDetails: {
        razorpayOrderId: String,
        razorpayPaymentId: String,
        razorpayAmount: Number,
        paidAt: Date
    },
    priceAtPurchase: {
        type: Number,
        required: true
    },
    currency: {
        type: String,
        enum: ['INR'],
        default: 'INR'
    },
    checkedInAt: Date,
    checkedInZoneId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestZone'
    },
    checkedInBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'checkedInByModel'
    },
    checkedInByModel: {
        type: String,
        enum: ['Admin', 'User', 'FoodPartner']  //User will be volunteer 
    },
    checkedOutAt: Date,
    checkedOutZoneId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestZone'
    },
    refundClaimedAt: { type: Date },
    refundId: { type: String },
    refundedAt: { type: Date },
    refundAttempts: { type: Number, default: 0 },
    refundLastAttemptAt: { type: Date },
    refundNextAttemptAt: { type: Date },
    duplicateRefundPaymentId: { type: String },
    duplicateRefundId: { type: String },
    duplicateRefundedAt: { type: Date },
    cancelledAt: { type: Date }
}, {
    timestamps: true
});

  foodFestTicketSchema.index({ eventId: 1, status: 1 });
  foodFestTicketSchema.index({ user: 1, eventId: 1 });
  foodFestTicketSchema.index(
      { 'paymentDetails.razorpayOrderId': 1 },
      { unique: true, sparse: true }
  );
  foodFestTicketSchema.index({ status: 1, createdAt: 1 });
  // Only crashed releases carry the flag, so index just those.
  foodFestTicketSchema.index(
      { seatReleasePending: 1 },
      { partialFilterExpression: { seatReleasePending: true } }
  );

export default mongoose.model('FoodFestTicket', foodFestTicketSchema);
