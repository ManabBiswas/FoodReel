import express from 'express';
import {
    getAvailableEvents,
    applyForStall,
    toggleStallOpen,
    getMyApplications,
    createStallPayment,
    verifyStallPayment
} from '../../controllers/foodfest/stall.partner.controller.js';
import isFoodPartnerLoggedin from '../../middlewares/isFoodPartnerLoggedin.js';
import { rateLimiter } from '../../middlewares/rateLimiter.js';
import { validateParams, isObjectId } from '../../utils/validate.js';

const router = express.Router();

const eventIdParams = validateParams({ eventId: { check: isObjectId, message: 'eventId must be a valid id' } });
const stallIdParams = validateParams({ stallId: { check: isObjectId, message: 'stallId must be a valid id' } });

router.get('/available-events', isFoodPartnerLoggedin, getAvailableEvents);
router.post('/events/:eventId/apply', isFoodPartnerLoggedin, eventIdParams, applyForStall);
router.patch('/stalls/:stallId/toggle-open', isFoodPartnerLoggedin, stallIdParams, toggleStallOpen);
router.post('/stalls/:stallId/payments', isFoodPartnerLoggedin, stallIdParams, rateLimiter, createStallPayment);
router.post('/stalls/:stallId/payments/verify', isFoodPartnerLoggedin, stallIdParams, rateLimiter, verifyStallPayment);
router.get('/my-applications', isFoodPartnerLoggedin, getMyApplications);

export default router;
