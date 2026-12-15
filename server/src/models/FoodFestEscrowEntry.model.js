import mongoose from "mongoose";

/**
 * Append-only record of money the platform holds for an event's organizer.
 * Amounts are signed paise: a sale credits the organizer, a refund debits.
 * There is no mutable balance anywhere — every figure is aggregated from these rows, so `collected - refunded === net` cannot drift.
 */
const foodFestEscrowEntrySchema = new mongoose.Schema({
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestEvent',
        required: true
    },
    organizer: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'organizerType',
        required: true
    },
    organizerType: {
        type: String,
        enum: ['admin', 'user'],
        required: true
    },
    kind: {
        type: String,
        enum: ['ticket_sale', 'stall_fee', 'ticket_refund', 'stall_refund'],    // For now
        required: true
    },
    amountPaise: {
        type: Number,
        required: true
    },
    currency: {
        type: String,
        enum: ['INR'],
        default: 'INR'
    },
    sourceType: {
        type: String,
        enum: ['ticket', 'stall'],
        required: true
    },
    sourceId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    paymentId: String,
    refundId: String,
    occurredAt: {
        type: Date,
        required: true
    }
}, {
    timestamps: true
});

// One credit and one debit per source. This is the idempotency key every
// webhook/verify replay relies on.
foodFestEscrowEntrySchema.index(
    { sourceType: 1, sourceId: 1, kind: 1 },
    { unique: true }
);
foodFestEscrowEntrySchema.index({ eventId: 1, occurredAt: -1 });
foodFestEscrowEntrySchema.index({ eventId: 1, kind: 1 });

export default mongoose.model('FoodFestEscrowEntry', foodFestEscrowEntrySchema);
