export const normalizeEmail = (value) => String(value ?? '').trim().toLowerCase();

// Case-insensitive match for legacy accounts saved before emails were normalized.
export const emailMatch = (value) => {
    const escaped = normalizeEmail(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { email: new RegExp(`^${escaped}$`, 'i') };
};
