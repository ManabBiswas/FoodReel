import mongoose from "mongoose";

const foodFestCheckInSchema = new mongoose.Schema({
    ticketId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestTicket',
        required: true
    },
    zoneId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestZone',
        required: true
    },
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodFestEvent',
        required: true
    },
    gateStaffId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    gateStaffModel: {
        type: String,
        enum: ['Admin', 'User', 'FoodPartner'], // User as volunteer 
        required: true
    },
    action: {
        type: String,
        enum: ['admit', 'release', 'reject'],
        required: true
    },
    rejectReason: {
        type: String,
        enum: ['invalid_token', 'already_used', 'zone_full', 'event_not_live', 'wrong_event_zone']
    },
    timestamp: {
        type: Date,
        default: Date.now
    }
}, {
    timestamps: true
});

foodFestCheckInSchema.index({ eventId: 1, timestamp: -1 });
foodFestCheckInSchema.index({ ticketId: 1 });
foodFestCheckInSchema.index({ zoneId: 1 });
// Rejected scans are audit noise; admissions and releases stay forever. A partial TTL keeps the rejection log bounded without touching entry records.
foodFestCheckInSchema.index(
    { timestamp: 1 },
    { expireAfterSeconds: 60 * 60 * 24 * 30, partialFilterExpression: { action: 'reject' } }
);

export default mongoose.model('FoodFestCheckIn', foodFestCheckInSchema);
