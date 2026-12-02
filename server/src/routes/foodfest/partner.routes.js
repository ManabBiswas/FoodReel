import express from 'express';
import {
    getAvailableEvents,
    applyForStall,
    toggleStallOpen,
    getMyApplications
} from '../../controllers/foodfest/stall.partner.controller.js';
import isFoodPartnerLoggedin from '../../middlewares/isFoodPartnerLoggedin.js';
import { validateParams, isObjectId } from '../../utils/validate.js';

const router = express.Router();

const eventIdParams = validateParams({ eventId: { check: isObjectId, message: 'eventId must be a valid id' } });
const stallIdParams = validateParams({ stallId: { check: isObjectId, message: 'stallId must be a valid id' } });

router.get('/available-events', isFoodPartnerLoggedin, getAvailableEvents);
router.post('/events/:eventId/apply', isFoodPartnerLoggedin, eventIdParams, applyForStall);
router.patch('/stalls/:stallId/toggle-open', isFoodPartnerLoggedin, stallIdParams, toggleStallOpen);
router.get('/my-applications', isFoodPartnerLoggedin, getMyApplications);

export default router;
