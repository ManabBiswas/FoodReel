import mongoose from "mongoose";

const foodFestVenueSchema = new mongoose.Schema({
    address: { type: String, required: true },
    city: { type: String, required: true },
    latitude: Number,
    longitude: Number,
    maxCapacity: Number,    // per day
    gpsLoc: String
}, { _id: false });


const foodFestStallPositionSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
        maxlength: 80
    },
    description: {
        type: String,
        trim: true,
        maxlength: 300
    },
    price: {
        type: Number,
        required: true,
        min: 0
    },
    status: {
        type: String,
        enum: ['open', 'booked'],
        default: 'open'
    }
});

const foodFestEventSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    description: {
        type: String,
        trim: true
    },
    venue: {
        type: foodFestVenueSchema,
        required: true
    },
    bannerImage: {
        type: String, // ImageKit URL
    },
    stallPositions: [foodFestStallPositionSchema],
    startTime: {
        type: Date,
        required: true
    },
    endTime: {
        type: Date,
        required: true
    },
    salesStart: {
        type: Date,
        required: true
    },
    salesEnd: {
        type: Date,
        required: true
    },
    status: {
        type: String,
        enum: ['draft', 'published', 'live', 'completed', 'cancelled'],
        default: 'draft',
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
        default: 'admin'
    },
    organizerNotes: {
        type: String,
        trim: true
    },
    // Extra users who can manage the event alongside its creator. They share
    // management powers, except creator-only actions (co-organizer list, gate
    // staff, completing/cancelling, escrow) and organizer financial details.
    coOrganizers: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }],
    // Users (volunteer) assigned to scan/checkout tickets at the gate for this event.
    gateStaff: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }],
    // A user-hosted event only becomes manageable by its organizer after an
    // admin grants access. Approval grants it automatically; an admin can
    // revoke or restore it later from the Events tab.
    organizerAccess: {
        type: Boolean,
        default: false
    },
    organizerAccessGrantedAt: {
        type: Date
    },
    organizerAccessGrantedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Admin'
    },
    // Audit trail for the harsh admin action. The reason is required by the
    // controller and shown back to the admin so a revocation is never silent.
    organizerAccessRevokedAt: {
        type: Date
    },
    organizerAccessRevokedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Admin'
    },
    organizerAccessRevokedReason: {
        type: String,
        trim: true,
        maxlength: 300
    },
    cancelledAt: {
        type: Date
    },
    cancelledBy: {
        type: String,
        enum: ['admin', 'organizer']
    },
    cancellationReason: {
        type: String,
        trim: true,
        maxlength: 300
    },
    stats: {
        ticketsSold: { type: Number, default: 0 },
        totalRevenue: { type: Number, default: 0 },
        checkIns: { type: Number, default: 0 },
        currentInside: { type: Number, default: 0 }
    }
}, {
    timestamps: true
});

// Index for public discovery
foodFestEventSchema.index({ status: 1, startTime: 1 });
foodFestEventSchema.index({ "venue.city": 1 });

export default mongoose.model('FoodFestEvent', foodFestEventSchema);
