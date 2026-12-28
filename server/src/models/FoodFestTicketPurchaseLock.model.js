import mongoose from "mongoose";

// Serializes pending-ticket cap checks per (user, event) inside a transaction
const foodFestTicketPurchaseLockSchema = new mongoose.Schema({
    _id: { type: String }, // `${userId}:${eventId}`
    seq: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true }
}, {
    versionKey: false
});

foodFestTicketPurchaseLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('FoodFestTicketPurchaseLock', foodFestTicketPurchaseLockSchema);
