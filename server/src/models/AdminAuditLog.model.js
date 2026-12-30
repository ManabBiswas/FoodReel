import mongoose from "mongoose";

// Append-only record of every successful admin mutation and the note the
// admin wrote before taking it.
const adminAuditLogSchema = new mongoose.Schema({
    admin: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Admin'
    },
    adminEmail: {
        type: String,
        trim: true
    },
    action: {
        type: String,
        required: true,
        trim: true
    },
    targetType: {
        type: String,
        required: true,
        trim: true
    },
    targetId: {
        type: String,
        trim: true,
        default: null
    },
    note: {
        type: String,
        required: true,
        trim: true,
        minlength: 3,
        maxlength: 300
    },
    metadata: {
        type: mongoose.Schema.Types.Mixed
    }
}, {
    timestamps: true
});

adminAuditLogSchema.index({ createdAt: -1 });
adminAuditLogSchema.index({ admin: 1, createdAt: -1 });

export default mongoose.model('AdminAuditLog', adminAuditLogSchema);
