import AdminAuditLog from '../models/AdminAuditLog.model.js';

const NOTE_MIN = 3;
const NOTE_MAX = 300;

// Existing routes already collect a reason (or, for contact replies, the reply
// text). Reuse that text as the audit note instead of forcing a second field.
const pickNote = (body) => {
    for (const key of ['note', 'reason', 'message']) {
        const value = body?.[key];
        if (typeof value === 'string' && value.trim()) {
            return value.trim().slice(0, NOTE_MAX);
        }
    }
    return '';
};

const pickTargetId = (req, body, targetParam) => {
    if (req.auditTargetId) return String(req.auditTargetId);
    if (targetParam && req.params?.[targetParam]) return String(req.params[targetParam]);
    const candidates = [
        body?.event?._id,
        body?.zone?._id,
        body?.tier?._id,
        body?.application?._id,
        body?.proposal?._id,
        body?.id
    ];
    const found = candidates.find(Boolean);
    return found ? String(found) : null;
};

export const recordAdminAudit = async ({ req, action, targetType, targetId, note, metadata }) => {
    // Direct handler tests bypass the route middleware and carry no note; the
    // route boundary is what enforces the note, so nothing to record there.
    if (!note) return null;
    try {
        return await AdminAuditLog.create({
            admin: req.admin?._id,
            adminEmail: req.admin?.email,
            action,
            targetType,
            targetId: targetId != null ? String(targetId) : null,
            note,
            metadata: metadata || {
                method: req.method,
                path: req.originalUrl || req.url || req.path
            }
        });
    } catch (error) {
        console.error(`[admin-audit] failed to record ${action}:`, error.message);
        throw error;
    }
};

/**
 * Route guard for admin writes: requires a short note before the handler runs
 * and records the successful mutation to AdminAuditLog before the response is
 * sent. Failed/validation responses are not audited. If the audit write fails after the mutation, the response is a 500 telling the admin to check state.
 */
export const adminAction = ({ action, targetType, targetParam, style = 'error' }) => (req, res, next) => {
    const note = pickNote(req.body);
    if (note.length < NOTE_MIN) {
        const message = `A note of at least ${NOTE_MIN} characters is required`;
        return style === 'foodfest'
            ? res.status(400).json({ success: false, message })
            : res.status(400).json({ error: message });
    }
    req.adminNote = note;

    const originalJson = res.json.bind(res);
    let responded = false;
    res.json = (body) => {
        if (responded) return originalJson(body);
        responded = true;
        const status = res.statusCode || 200;
        if (status >= 200 && status < 300 && !req.auditHandled) {
            const targetId = pickTargetId(req, body, targetParam);
            recordAdminAudit({ req, action, targetType, targetId, note }).then(
                () => originalJson(body),
                () => {
                    const message = 'The change may have been applied, but the audit log could not record it. Check the current state before retrying.';
                    res.statusCode = 500;
                    originalJson(style === 'foodfest'
                        ? { success: false, message }
                        : { error: message });
                }
            );
            return res;
        }
        return originalJson(body);
    };
    next();
};
