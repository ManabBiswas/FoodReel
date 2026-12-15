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

// Event CRUD
router.post('/events', isAdmin, createEvent);
router.get('/events', isAdmin, listEvents);
router.get('/events/:eventId', isAdmin, eventIdParams, getEvent);
router.get('/events/:eventId/escrow', isAdmin, eventIdParams, getEventEscrow);
router.put('/events/:eventId', isAdmin, eventIdParams, updateEvent);
router.delete('/events/:eventId', isAdmin, eventIdParams, deleteEvent);

// Zones
router.post('/events/:eventId/zones', isAdmin, eventIdParams, createZone);
router.get('/events/:eventId/zones', isAdmin, eventIdParams, listZones);
router.put('/zones/:zoneId', isAdmin, zoneIdParams, updateZone);
router.delete('/zones/:zoneId', isAdmin, zoneIdParams, deleteZone);

// Tiers
router.post('/events/:eventId/tiers', isAdmin, eventIdParams, createTier);
router.get('/events/:eventId/tiers', isAdmin, eventIdParams, listTiers);
router.put('/tiers/:tierId', isAdmin, tierIdParams, updateTier);
router.delete('/tiers/:tierId', isAdmin, tierIdParams, deleteTier);

// Applications
router.get('/events/:eventId/applications', isAdmin, eventIdParams, getApplicationsByEvent);
router.post('/applications/:appId/approve', isAdmin, appIdParams, approveApplication);
router.post('/applications/:appId/reject', isAdmin, appIdParams, rejectApplication);

// Event proposals from regular users
router.get('/proposals', isAdmin, getPendingProposals);
router.patch('/proposals/:proposalId/approve', isAdmin, proposalIdParams, approveProposal);
router.patch('/proposals/:proposalId/reject', isAdmin, proposalIdParams, rejectProposal);

// Lifecycle & Guardrails
router.get('/events/:eventId/capacity-check', isAdmin, eventIdParams, checkCapacity);
router.patch('/events/:eventId/publish', isAdmin, eventIdParams, publishEvent);
router.patch('/events/:eventId/go-live', isAdmin, eventIdParams, goLiveEvent);
router.patch('/events/:eventId/complete', isAdmin, eventIdParams, completeEvent);
router.patch('/events/:eventId/cancel', isAdmin, eventIdParams, cancelEvent);

// Organizer powers for user-hosted events
router.patch('/events/:eventId/organizer-access', isAdmin, eventIdParams, setOrganizerAccess);

export default router;
