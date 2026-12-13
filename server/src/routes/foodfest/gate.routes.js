import express from 'express';
import { scanTicket, checkoutTicket } from '../../controllers/foodfest/scan.gate.controller.js';
import isAdmin from '../../middlewares/isAdmin.js';
import { adminRateLimiter } from '../../middlewares/rateLimiter.js';

const router = express.Router();

router.post('/scan', isAdmin, adminRateLimiter, scanTicket);
router.post('/checkout', isAdmin, adminRateLimiter, checkoutTicket);

export default router;