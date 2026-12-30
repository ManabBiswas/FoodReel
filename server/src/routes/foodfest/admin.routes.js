import express from 'express';
import {
    createEvent,
    getEvent,
    getEventEscrow,
    listEvents,
    listZones,
    listTiers,
    updateEvent,
    deleteEvent,
    createZone,
    updateZone,
    deleteZone,
    createTier,
    updateTier,
    deleteTier,
    checkCapacity,
    publishEvent,
    goLiveEvent,
    completeEvent,
    cancelEvent,
    setOrganizerAccess
} from '../../controllers/foodfest/event.admin.controller.js';
import {
    getApplicationsByEvent,
    approveApplication,
    rejectApplication
} from '../../controllers/foodfest/application.admin.controller.js';
import {
    getPendingProposals,
    approveProposal,
    rejectProposal
} from '../../controllers/foodfest/proposal.controller.js';
import isAdmin from '../../middlewares/isAdmin.js';
import { adminRateLimiter } from '../../middlewares/rateLimiter.js';
import { adminAction } from '../../middlewares/adminAudit.js';
import { validateParams, isObjectId } from '../../utils/validate.js';

const router = express.Router();

// Malformed ids would otherwise reach Mongoose and surface as a 500 CastError.
const eventIdParams = validateParams({ eventId: { check: isObjectId, message: 'eventId must be a valid id' } });
const zoneIdParams = validateParams({ zoneId: { check: isObjectId, message: 'zoneId must be a valid id' } });
const tierIdParams = validateParams({ tierId: { check: isObjectId, message: 'tierId must be a valid id' } });
const appIdParams = validateParams({ appId: { check: isObjectId, message: 'appId must be a valid id' } });
const proposalIdParams = validateParams({ proposalId: { check: isObjectId, message: 'proposalId must be a valid id' } });

// Admin dashboard reads are chatty
router.use(adminRateLimiter);

const ffAction = (action, targetType, targetParam) => adminAction({
    action, targetType, targetParam, style: 'foodfest'
});

// Event CRUD
router.post('/events', isAdmin, ffAction('foodfest.event.create', 'FoodFestEvent'), createEvent);
router.get('/events', isAdmin, listEvents);
router.get('/events/:eventId', isAdmin, eventIdParams, getEvent);
router.get('/events/:eventId/escrow', isAdmin, eventIdParams, getEventEscrow);
router.put('/events/:eventId', isAdmin, eventIdParams, ffAction('foodfest.event.update', 'FoodFestEvent', 'eventId'), updateEvent);
router.delete('/events/:eventId', isAdmin, eventIdParams, ffAction('foodfest.event.delete', 'FoodFestEvent', 'eventId'), deleteEvent);

// Zones
router.post('/events/:eventId/zones', isAdmin, eventIdParams, ffAction('foodfest.zone.create', 'FoodFestZone'), createZone);
router.get('/events/:eventId/zones', isAdmin, eventIdParams, listZones);
router.put('/zones/:zoneId', isAdmin, zoneIdParams, ffAction('foodfest.zone.update', 'FoodFestZone', 'zoneId'), updateZone);
router.delete('/zones/:zoneId', isAdmin, zoneIdParams, ffAction('foodfest.zone.delete', 'FoodFestZone', 'zoneId'), deleteZone);

// Tiers
router.post('/events/:eventId/tiers', isAdmin, eventIdParams, ffAction('foodfest.tier.create', 'FoodFestTier'), createTier);
router.get('/events/:eventId/tiers', isAdmin, eventIdParams, listTiers);
router.put('/tiers/:tierId', isAdmin, tierIdParams, ffAction('foodfest.tier.update', 'FoodFestTier', 'tierId'), updateTier);
router.delete('/tiers/:tierId', isAdmin, tierIdParams, ffAction('foodfest.tier.delete', 'FoodFestTier', 'tierId'), deleteTier);

// Applications
router.get('/events/:eventId/applications', isAdmin, eventIdParams, getApplicationsByEvent);
router.post('/applications/:appId/approve', isAdmin, appIdParams, ffAction('foodfest.application.approve', 'FoodFestStallApplication', 'appId'), approveApplication);
router.post('/applications/:appId/reject', isAdmin, appIdParams, ffAction('foodfest.application.reject', 'FoodFestStallApplication', 'appId'), rejectApplication);

// Event proposals from regular users
router.get('/proposals', isAdmin, getPendingProposals);
router.patch('/proposals/:proposalId/approve', isAdmin, proposalIdParams, ffAction('foodfest.proposal.approve', 'EventProposal', 'proposalId'), approveProposal);
router.patch('/proposals/:proposalId/reject', isAdmin, proposalIdParams, ffAction('foodfest.proposal.reject', 'EventProposal', 'proposalId'), rejectProposal);

// Lifecycle & Guardrails
router.get('/events/:eventId/capacity-check', isAdmin, eventIdParams, checkCapacity);
router.patch('/events/:eventId/publish', isAdmin, eventIdParams, ffAction('foodfest.event.publish', 'FoodFestEvent', 'eventId'), publishEvent);
router.patch('/events/:eventId/go-live', isAdmin, eventIdParams, ffAction('foodfest.event.go_live', 'FoodFestEvent', 'eventId'), goLiveEvent);
router.patch('/events/:eventId/complete', isAdmin, eventIdParams, ffAction('foodfest.event.complete', 'FoodFestEvent', 'eventId'), completeEvent);
router.patch('/events/:eventId/cancel', isAdmin, eventIdParams, ffAction('foodfest.event.cancel', 'FoodFestEvent', 'eventId'), cancelEvent);

// Organizer powers for user-hosted events
router.patch('/events/:eventId/organizer-access', isAdmin, eventIdParams, ffAction('foodfest.event.organizer_access', 'FoodFestEvent', 'eventId'), setOrganizerAccess);

export default router;
