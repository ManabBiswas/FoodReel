import express from 'express';
import {
    listMyEvents,
    getMyEvent,
    updateMyEvent,
    listMyTiers,
    createMyTier,
    updateMyTier,
    deleteMyTier,
    listMyZones,
    createMyZone,
    updateMyZone,
    deleteMyZone,
    listMyEventTickets,
    getMyEventSummary,
    getMyEventEscrow,
    publishMyEvent,
    goLiveMyEvent,
    completeMyEvent,
    cancelMyEvent,
    listMyStalls,
    decideMyStall,
    listMyStallPositions,
    createMyStallPosition,
    updateMyStallPosition,
    deleteMyStallPosition
} from '../../controllers/foodfest/organizer.controller.js';
import isLoggedin from '../../middlewares/isLoggedin.js';
import { validateParams, isObjectId } from '../../utils/validate.js';

const router = express.Router();

// Malformed ids would otherwise reach Mongoose and surface as a 500 CastError.
const eventIdParams = validateParams({ eventId: { check: isObjectId, message: 'eventId must be a valid id' } });

// Every organizer route requires a logged-in user. Ownership and the
// admin-granted organizerAccess flag are enforced in the controller.
router.use(isLoggedin);

// Events
router.get('/events', listMyEvents);
router.get('/events/:eventId', getMyEvent);
router.put('/events/:eventId', updateMyEvent);
router.get('/events/:eventId/summary', getMyEventSummary);
router.get('/events/:eventId/escrow', eventIdParams, getMyEventEscrow);

// Ticket tiers (ticket issuance)
router.get('/events/:eventId/tiers', listMyTiers);
router.post('/events/:eventId/tiers', createMyTier);
router.put('/tiers/:tierId', updateMyTier);
router.delete('/tiers/:tierId', deleteMyTier);

// Venue zones
router.get('/events/:eventId/zones', listMyZones);
router.post('/events/:eventId/zones', createMyZone);
router.put('/zones/:zoneId', updateMyZone);
router.delete('/zones/:zoneId', deleteMyZone);

// Ticket sales / attendees
router.get('/events/:eventId/tickets', listMyEventTickets);

// Stall applications for this event
router.get('/events/:eventId/stalls', listMyStalls);
router.post('/events/:eventId/stalls/:appId/decision', decideMyStall);

// Priced stall positions (organizer sets the price; partners bid)
router.get('/events/:eventId/stall-positions', listMyStallPositions);
router.post('/events/:eventId/stall-positions', createMyStallPosition);
router.put('/events/:eventId/stall-positions/:positionId', updateMyStallPosition);
router.delete('/events/:eventId/stall-positions/:positionId', deleteMyStallPosition);

// Lifecycle
router.patch('/events/:eventId/publish', publishMyEvent);
router.patch('/events/:eventId/go-live', goLiveMyEvent);
router.patch('/events/:eventId/complete', completeMyEvent);
router.patch('/events/:eventId/cancel', cancelMyEvent);

export default router;
