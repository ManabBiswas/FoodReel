import mongoose from "mongoose";

const foodPartnerSchema = new mongoose.Schema({
    companyName: {
        type: String,
        required: true
    },
    username: {
        type: String,
        unique: true,
        sparse: true // Allow null/undefined but ensure uniqueness when set
    },
    email: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
        trim: true
    },
    password: {
        type: String,
        required: true
    },
    bio: {
        type: String,
        maxLength: 300,
        default: ""
    },
    profileImage: {
        type: Buffer,
    },
    mobile: {
        type: String,
        required: true,
        match: [/^\d{10}$/, 'Mobile number must be exactly 10 digits']
    },
    address: {
        type: String,
        required: true
    },
    isBlocked: {
        type: Boolean,
        default: false
    },
    tokenVersion: {
        type: Number,
        default: 0
    },
    latitude: {
        type: Number
    },
    longitude: {
        type: Number
    },
    followers: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }],
    following: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'FoodPartner'
    }],
    followersCount: {
        type: Number,
        default: 0
    },
    followingCount: {
        type: Number,
        default: 0
    },
    foodItemsCount: {
        type: Number,
        default: 0
    },
    // Ratings and reviews
    averageRating: {
        type: Number,
        default: 0,
        min: 0,
        max: 5
    },
    totalReviews: {
        type: Number,
        default: 0
    },
    ratingBreakdown: {
        food: { type: Number, default: 0 },
        service: { type: Number, default: 0 },
        ambiance: { type: Number, default: 0 },
        value: { type: Number, default: 0 }
    },
    verified: {
        type: Boolean,
        default: false
    },
    isActive: {
        type: Boolean,
        default: true
    }
}, {
    timestamps: true
})

export default mongoose.model('FoodPartner', foodPartnerSchema)