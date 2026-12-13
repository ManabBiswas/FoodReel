import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { buildStore } from './rateLimitStore.js';

// Bucket by account when the route has already authenticated, so a whole venue
// behind one NAT does not share a single payment or gate bucket. The IP
// fallback goes through the helper so IPv6 clients cannot rotate within a /56.
const accountKey = (req) => {
  const id = req.user?._id || req.foodPartner?._id || req.admin?._id;
  return id ? `acct:${id}` : ipKeyGenerator(req.ip);
};

// Rate limiting is skipped ONLY when the environment explicitly says it is a
// throwaway dev/test context. The previous check (`!== 'production'`) failed
// OPEN: with NODE_ENV unset — the default, and what the Render service was
// actually running — every limiter in the app was disabled. Set
// NODE_ENV=development in .env to get the old local-dev behaviour.
const RATE_LIMIT_EXEMPT_ENVS = new Set(['development', 'test']);
const skipInDev = () => RATE_LIMIT_EXEMPT_ENVS.has(process.env.NODE_ENV);

export const rateLimiter = rateLimit({
  store: buildStore({ windowMs: 15 * 60 * 1000, prefix: 'pay' }),
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 30, // Shared across payment create/verify — 10 let a couple of
           // failed checkouts lock a user out of paying entirely.
  keyGenerator: accountKey, // Mounted after auth: bucket per user/partner.
  message: 'Too many payment requests, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInDev,
});

export const globalRateLimiter = rateLimit({
  store: buildStore({ windowMs: 15 * 60 * 1000, prefix: 'global' }),
  windowMs: 15 * 60 * 1000, //15 minute
  limit: 700, // Per-IP (trust proxy is set)
  message: 'Too many requests, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInDev,
});

export const authRateLimiter = rateLimit({
  store: buildStore({ windowMs: 10 * 60 * 1000, prefix: 'auth' }),
  windowMs: 10 * 60 * 1000,
  limit: 10, // 10 login attempts per 10 minutes
  message: 'Too many login attempts, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInDev,
});

export const contactRateLimiter = rateLimit({
  store: buildStore({ windowMs: 60 * 60 * 1000, prefix: 'contact' }),
  windowMs: 60 * 60 * 1000, // 1 hour
    limit: 5, // 5 contact-form submissions per hour
    message: 'Too many messages sent, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInDev,
});

// Dashboard polling is chatty by design, but a live view must not become an amplification vector. 120 reads/min is far above any human refresh rate.
export const adminRateLimiter = rateLimit({
  store: buildStore({ windowMs: 60 * 1000, prefix: 'admin' }),
  windowMs: 60 * 1000,
    limit: 120,
    keyGenerator: accountKey, // Per admin when mounted after isAdmin (gate scans).
    message: 'Too many admin requests, please slow down',
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInDev,
});

// Promo-code entry is an enumeration target: a tight bucket keeps a script from guessing codes while still allowing a customer to correct a typo.
export const couponRateLimiter = rateLimit({
  store: buildStore({ windowMs: 10 * 60 * 1000, prefix: 'coupon' }),
  windowMs: 10 * 60 * 1000,
  limit: 20,
  message: 'Too many promo code attempts, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInDev,
});
