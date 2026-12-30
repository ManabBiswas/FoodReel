import express from 'express';
import adminController from '../controllers/admin.controller.js';
import {
    listContactMessages,
    updateContactMessageStatus,
    replyToContactMessage
} from '../controllers/contact.controller.js';
import { getPendingRefunds, decidePendingRefund } from '../controllers/adminRefund.controller.js';
import { getPendingCancelRequests, decideCancelRequest } from '../controllers/adminCancelRequest.controller.js';
import isAdmin from '../middlewares/isAdmin.js';
import { adminRateLimiter } from '../middlewares/rateLimiter.js';
import { adminAction } from '../middlewares/adminAudit.js';
import { validateParams, isObjectId } from '../utils/validate.js';

const router = express.Router();

const adminIdParams = validateParams({
    adminId: { check: isObjectId, message: 'adminId must be a valid id' }
});

const messageIdParams = validateParams({
    messageId: { check: isObjectId, message: 'messageId must be a valid id' }
});

const orderIdParams = validateParams({
    orderId: { check: isObjectId, message: 'orderId must be a valid id' }
});

const userIdParams = validateParams({
    userId: { check: isObjectId, message: 'userId must be a valid id' }
});

const partnerIdParams = validateParams({
    partnerId: { check: isObjectId, message: 'partnerId must be a valid id' }
});

const foodIdParams = validateParams({
    foodId: { check: isObjectId, message: 'foodId must be a valid id' }
});

const adIdParams = validateParams({
    adId: { check: isObjectId, message: 'adId must be a valid id' }
});

const reviewIdParams = validateParams({
    reviewId: { check: isObjectId, message: 'reviewId must be a valid id' }
});

const ticketIdParams = validateParams({
    ticketId: { check: isObjectId, message: 'ticketId must be a valid id' }
});

// ============ AUTH ROUTES ============
// Admin login lives ONLY at POST /api/auth/admin/login 
// POST /api/admin/logout - Admin logout
router.post('/logout', isAdmin, adminController.logout);

// GET /api/admin/verify - Verify admin session
router.get('/verify', isAdmin, adminController.verifyAdmin);

// GET /api/admin/profile - Get admin profile
router.get('/profile', isAdmin, adminController.getAdminProfile);

// ============ DASHBOARD ROUTES ============
// GET /api/admin/dashboard - Get dashboard statistics
router.get('/dashboard', isAdmin, adminRateLimiter, adminController.getDashboardStats);

// Instant-alerts feed for the header bell (tasks + recent activity)
router.get('/alerts', isAdmin, adminRateLimiter, adminController.getAdminAlerts);

// Live poll target: metadata counters + newest order only (no aggregation)
router.get('/dashboard/live', isAdmin, adminRateLimiter, adminController.getDashboardLive);

// Daily revenue/order buckets for the trend chart (range=7d|30d|90d)
router.get('/dashboard/timeseries', isAdmin, adminRateLimiter, adminController.getDashboardTimeseries);

// ============ CONTACT MESSAGE INBOX ============
router.get('/contact-messages', isAdmin, listContactMessages);

router.patch('/contact-messages/:messageId/status', isAdmin, messageIdParams, adminAction({ action: 'contact_message.status_update', targetType: 'ContactMessage', targetParam: 'messageId' }), updateContactMessageStatus);

router.post('/contact-messages/:messageId/reply', isAdmin, messageIdParams, adminAction({ action: 'contact_message.reply', targetType: 'ContactMessage', targetParam: 'messageId' }), replyToContactMessage);

// ============ ADMIN MANAGEMENT ROUTES ============
router.put('/admins/:adminId/active', isAdmin, adminIdParams, adminAction({ action: 'admin.active_toggle', targetType: 'Admin', targetParam: 'adminId' }), adminController.toggleAdminActive);

// ============ USER MANAGEMENT ROUTES ============
// GET /api/admin/users - Get all users
router.get('/users', isAdmin, adminController.getAllUsers);

// GET /api/admin/users/:userId - Get user details
router.get('/users/:userId', isAdmin, userIdParams, adminController.getUserDetails);

// PUT /api/admin/users/:userId/block - Block/Unblock user
router.put('/users/:userId/block', isAdmin, userIdParams, adminAction({ action: 'user.block_toggle', targetType: 'User', targetParam: 'userId' }), adminController.toggleUserBlock);

// DELETE /api/admin/users/:userId - Delete user account
router.delete('/users/:userId', isAdmin, userIdParams, adminAction({ action: 'user.delete', targetType: 'User', targetParam: 'userId' }), adminController.deleteUser);

// ============ PARTNER MANAGEMENT ROUTES ============
// GET /api/admin/partners - Get all food partners
router.get('/partners', isAdmin, adminController.getAllPartners);

// GET /api/admin/partners/:partnerId - Get partner details
router.get('/partners/:partnerId', isAdmin, partnerIdParams, adminController.getPartnerDetails);

// PUT /api/admin/partners/:partnerId/verify - Verify/Unverify partner
router.put('/partners/:partnerId/verify', isAdmin, partnerIdParams, adminAction({ action: 'partner.verify_toggle', targetType: 'FoodPartner', targetParam: 'partnerId' }), adminController.togglePartnerVerification);

// PUT /api/admin/partners/:partnerId/block - Block/Unblock partner
router.put('/partners/:partnerId/block', isAdmin, partnerIdParams, adminAction({ action: 'partner.block_toggle', targetType: 'FoodPartner', targetParam: 'partnerId' }), adminController.togglePartnerBlock);

// DELETE /api/admin/partners/:partnerId - Delete partner account
router.delete('/partners/:partnerId', isAdmin, partnerIdParams, adminAction({ action: 'partner.delete', targetType: 'FoodPartner', targetParam: 'partnerId' }), adminController.deletePartner);

// ============ CONTENT MODERATION ROUTES ============
// GET /api/admin/food-items - Get all food items (for moderation)
router.get('/food-items', isAdmin, adminController.getAllFoodItems);

// GET /api/admin/food-items/:foodId - Get food item details
router.get('/food-items/:foodId', isAdmin, foodIdParams, adminController.getFoodItemDetails);

// PUT /api/admin/food-items/:foodId/approve - Approve/Reject food item
router.put('/food-items/:foodId/approve', isAdmin, foodIdParams, adminAction({ action: 'food.approve', targetType: 'Food', targetParam: 'foodId' }), adminController.approveFoodItem);

// DELETE /api/admin/food-items/:foodId - Delete food item
router.delete('/food-items/:foodId', isAdmin, foodIdParams, adminAction({ action: 'food.delete', targetType: 'Food', targetParam: 'foodId' }), adminController.deleteFoodItem);

// GET /api/admin/advertisements - Get all advertisements (for moderation)
router.get('/advertisements', isAdmin, adminController.getAllAdvertisements);

// PUT /api/admin/advertisements/:adId/approve - Approve/Reject advertisement
router.put('/advertisements/:adId/approve', isAdmin, adIdParams, adminAction({ action: 'advertisement.approve', targetType: 'Advertisement', targetParam: 'adId' }), adminController.approveAdvertisement);

// DELETE /api/admin/advertisements/:adId - Delete advertisement
router.delete('/advertisements/:adId', isAdmin, adIdParams, adminAction({ action: 'advertisement.delete', targetType: 'Advertisement', targetParam: 'adId' }), adminController.deleteAdvertisement);

// ============ REVIEW & REPORT MANAGEMENT ============
// GET /api/admin/reviews - Get all reviews
router.get('/reviews', isAdmin, adminController.getAllReviews);

// DELETE /api/admin/reviews/:reviewId - Delete review
router.delete('/reviews/:reviewId', isAdmin, reviewIdParams, adminAction({ action: 'review.delete', targetType: 'Review', targetParam: 'reviewId' }), adminController.deleteReview);

// PATCH /api/admin/reviews/:reviewId/status - Moderate review (pending/approved/rejected/flagged)
router.patch('/reviews/:reviewId/status', isAdmin, reviewIdParams, adminAction({ action: 'review.status_update', targetType: 'Review', targetParam: 'reviewId' }), adminController.updateReviewStatus);

// ============ ORDERS MANAGEMENT ============
// GET /api/admin/orders - Get all orders
router.get('/orders', isAdmin, adminController.getAllOrders);

// GET /api/admin/orders/:orderId - Get order details
router.get('/orders/:orderId', isAdmin, orderIdParams, adminController.getOrderDetails);

// POST /api/admin/orders/:orderId/cancel - Admin cancels a live order
// (stranded orders from blocked partners). Paid orders auto-refund.
router.post('/orders/:orderId/cancel', isAdmin, adminRateLimiter, orderIdParams, adminAction({ action: 'order.cancel', targetType: 'Order', targetParam: 'orderId' }), adminController.cancelOrder);

// ============ ANALYTICS & REPORTS ============
// GET /api/admin/analytics/revenue - Get revenue analytics
router.get('/analytics/revenue', isAdmin, adminController.getRevenueAnalytics);

// GET /api/admin/analytics/users - Get user analytics
router.get('/analytics/users', isAdmin, adminController.getUserAnalytics);

// GET /api/admin/analytics/partners - Get partner analytics
router.get('/analytics/partners', isAdmin, adminController.getPartnerAnalytics);

// ============ SUPPORT & MESSAGING ============
// GET /api/admin/support-tickets - Get support tickets
router.get('/support-tickets', isAdmin, adminController.getSupportTickets);

// PUT /api/admin/support-tickets/:ticketId - Update support ticket status
router.put('/support-tickets/:ticketId', isAdmin, ticketIdParams, adminAction({ action: 'support_ticket.update', targetType: 'SupportTicket', targetParam: 'ticketId' }), adminController.updateSupportTicket);

// ============ REFUND APPROVAL ROUTES ============
// A partner cancellation parks the refund in pending_approval. These are the only ways out, so they must exist or the customer's money is stranded.

// GET /api/admin/refunds/pending - Refunds awaiting a decision (oldest first)
router.get('/refunds/pending', isAdmin, adminRateLimiter, getPendingRefunds);

// POST /api/admin/orders/:orderId/refund/decision - Approve or reject a refund
// body: { decision: 'approve' | 'reject', note?: string }
router.post('/orders/:orderId/refund/decision', isAdmin, adminRateLimiter, orderIdParams, adminAction({ action: 'refund.decision', targetType: 'Order', targetParam: 'orderId' }), decidePendingRefund);

// ============ PARTNER CANCELLATION REQUESTS ============
// A partner whose food is already being prepared cannot cancel unilaterally.
// These requests wait here for a human to approve or reject them.

// GET /api/admin/cancel-requests - Cancellation requests awaiting a decision (oldest first)
router.get('/cancel-requests', isAdmin, adminRateLimiter, getPendingCancelRequests);

// POST /api/admin/orders/:orderId/cancel-request/decision - Approve or reject a request
// body: { decision: 'approve' | 'reject', note?: string }
router.post('/orders/:orderId/cancel-request/decision', isAdmin, adminRateLimiter, orderIdParams, adminAction({ action: 'cancel_request.decision', targetType: 'Order', targetParam: 'orderId' }), decideCancelRequest);

export default router;
