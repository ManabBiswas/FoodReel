import adminModel from "../models/admin.model.js";
import userModel from "../models/user.Model.js";
import foodPartnerModel from "../models/foodPartner.Model.js";
import foodModel from "../models/food.model.js";
import orderModel from "../models/order.model.js";
import reviewModel from "../models/review.model.js";
import advertisementModel from "../models/advertisement.model.js";
import eventProposalModel from "../models/EventProposal.model.js";
import contactMessageModel from "../models/contactMessage.model.js";
import bcrypt from "bcrypt";
import emailService from "../services/email.service.js";
import { authCookieOptions } from "../utils/cookies.js";
import { createCache } from "../utils/cache.js";
import { updateFoodPartnerRatings } from "./review.controller.js";
import couponService from "../services/coupon.service.js";
import { decideRefundOnCancellation, OUTCOME } from "../services/refund.policy.js";
import { initiateClaimedRefund } from "../services/refund.service.js";

// AUTH CONTROLLERS

// Escape user-supplied search text before it is embedded in a RegExp.
// Without this, input like "(a+)+$" throws SyntaxError or (worse) backtracks
// catastrophically (ReDoS) while building the admin list query.
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function logout(req, res) {
    try {
        // Revoke the token server-side, not just the cookie.
        try {
            await adminModel.updateOne({ _id: req.admin._id }, { $inc: { tokenVersion: 1 } });
        } catch {
            // Revocation is best-effort; clearing the cookie still proceeds.
        }
        res.clearCookie('adminToken', authCookieOptions(0));
        res.status(200).json({ message: "Logout successful" });
    } catch (error) {
        console.error('Admin logout error:', error);
        res.status(500).json({ error: "Internal server error" });
    }
}

async function verifyAdmin(req, res) {
    try {
        const admin = await adminModel.findById(req.admin._id).select('-code');
        if (!admin) {
            return res.status(404).json({ error: "Admin not found" });
        }
        res.status(200).json({
            isAuthenticated: true,
            admin: {
                id: admin._id,
                email: admin.email,
                name: [admin.firstName, admin.lastName].filter(Boolean).join(' ')
            }
        });
    } catch (error) {
        console.error('Verify admin error:', error);
        res.status(500).json({ error: "Internal server error" });
    }
}

async function getAdminProfile(req, res) {
    try {
        const admin = await adminModel.findById(req.admin._id).select('-code');
        if (!admin) {
            return res.status(404).json({ error: "Admin not found" });
        }
        res.status(200).json({
            admin: {
                id: admin._id,
                email: admin.email,
                name: [admin.firstName, admin.lastName].filter(Boolean).join(' '),
                createdAt: admin.createdAt
            }
        });
    } catch (error) {
        console.error('Get admin profile error:', error);
        res.status(500).json({ error: "Internal server error" });
    }
}

// DASHBOARD CONTROLLERS
const DAY_MS = 24 * 60 * 60 * 1000

// Different TTLs per endpoint: the live counter can change constantly and stays
// cheap, the lifetime aggregates scan a lot of documents and change slowly.
const liveCache = createCache(3000)
const overviewCache = createCache(15000)
// One cache per range — a single shared cache would serve 7d data for 30d.
const seriesCaches = new Map()

const getSeriesCache = (rangeKey) => {
    if (!seriesCaches.has(rangeKey)) seriesCaches.set(rangeKey, createCache(60000))
    return seriesCaches.get(rangeKey)
}

const SERIES_RANGES = { '7d': 7, '30d': 30, '90d': 90 }

const invalidateDashboardCaches = () => {
    liveCache.invalidate()
    overviewCache.invalidate()
    for (const cache of seriesCaches.values()) cache.invalidate()
}

const startOfDay = (d) => {
    const copy = new Date(d)
    copy.setHours(0, 0, 0, 0)
    return copy
}

/**
 * One pass over the orders collection returns every dashboard aggregate.
 * Previously this was 5 countDocuments plus a separate full-collection
 * $group, so the cost grew with traffic instead of staying flat.
 */
const buildOverview = async () => {
    const now = Date.now()
    const since24h = new Date(now - DAY_MS)
    const since7d = new Date(now - 7 * DAY_MS)

    const [users, partners, foodItems, ads, orderAgg] = await Promise.all([
        // estimatedDocumentCount reads collection metadata — no collection scan
        userModel.estimatedDocumentCount(),
        foodPartnerModel.estimatedDocumentCount(),
        foodModel.estimatedDocumentCount({ postType: 'food' }),
        foodModel.estimatedDocumentCount({ postType: 'advertisement' }),
        orderModel.aggregate([
            {
                $facet: {
                    byStatus: [
                        { $group: { _id: '$status', count: { $sum: 1 }, revenue: { $sum: '$pricing.totalAmount' } } },
                    ],
                    lifetime: [
                        {
                            $group: {
                                _id: null,
                                totalOrders: { $sum: 1 },
                                totalRevenue: { $sum: '$pricing.totalAmount' },
                                paidRevenue: {
                                    $sum: {
                                        $cond: [{ $eq: ['$paymentDetails.status', 'completed'] }, '$pricing.totalAmount', 0]
                                    }
                                }
                            }
                        },
                    ],
                    last24h: [
                        { $match: { createdAt: { $gte: since24h } } },
                        {
                            $group: {
                                _id: null,
                                orders: { $sum: 1 },
                                revenue: { $sum: '$pricing.totalAmount' }
                            }
                        },
                    ],
                    last7d: [
                        { $match: { createdAt: { $gte: since7d } } },
                        {
                            $group: {
                                _id: null,
                                orders: { $sum: 1 },
                                revenue: { $sum: '$pricing.totalAmount' }
                            }
                        },
                    ],
                },
            },
        ]),
    ])

    const facet = orderAgg[0] || {}
    const lifetime = facet.lifetime?.[0] || {}
    const last24h = facet.last24h?.[0] || {}
    const last7d = facet.last7d?.[0] || {}

    const byStatus = {}
    for (const row of facet.byStatus || []) {
        byStatus[row._id] = { count: row.count, revenue: row.revenue || 0 }
    }

    return {
        totalUsers: users,
        totalPartners: partners,
        totalFoodItems: foodItems,
        totalAds: ads,
        totalOrders: lifetime.totalOrders || 0,
        totalRevenue: lifetime.totalRevenue || 0,
        paidRevenue: lifetime.paidRevenue || 0,
        orders24h: last24h.orders || 0,
        revenue24h: last24h.revenue || 0,
        orders7d: last7d.orders || 0,
        revenue7d: last7d.revenue || 0,
        byStatus,
        serverTime: new Date().toISOString(),
    }
}

async function getDashboardStats(req, res) {
    try {
        const stats = await overviewCache.resolve(buildOverview)
        res.status(200).json({ stats })
    } catch (error) {
        console.error('Dashboard stats error:', error);
        res.status(500).json({ error: "Failed to fetch dashboard stats" });
    }
}

/**
 * Cheap poll target for the live indicator: metadata counters plus the newest
 * order. No aggregation, so a 5s poll from many admins stays flat-cost.
 */
async function getDashboardLive(req, res) {
    try {
        const live = await liveCache.resolve(async () => {
            const [users, partners, orders, foodItems, latest] = await Promise.all([
                userModel.estimatedDocumentCount(),
                foodPartnerModel.estimatedDocumentCount(),
                orderModel.estimatedDocumentCount(),
                foodModel.estimatedDocumentCount({ postType: 'food' }),
                orderModel.findOne().sort({ createdAt: -1 }).select('_id status createdAt pricing.totalAmount').lean(),
            ])

            return {
                counts: { users, partners, orders, foodItems },
                latestOrder: latest
                    ? {
                        id: latest._id,
                        status: latest.status,
                        createdAt: latest.createdAt,
                        totalAmount: latest.pricing?.totalAmount || 0,
                    }
                    : null,
                serverTime: new Date().toISOString(),
            }
        })

        res.status(200).json({ live })
    } catch (error) {
        console.error('Dashboard live error:', error);
        res.status(500).json({ error: "Failed to fetch live counters" });
    }
}

/**
 * Daily buckets for the trend chart. Range-limited and matched on an indexed
 * `createdAt`, so cost scales with the window, not with table size.
 */
async function getDashboardTimeseries(req, res) {
    try {
        const rangeKey = SERIES_RANGES[req.query.range] ? req.query.range : '7d'
        const days = SERIES_RANGES[rangeKey]

        const series = await getSeriesCache(rangeKey).resolve(async () => {
            const from = startOfDay(new Date(Date.now() - (days - 1) * DAY_MS))

            const rows = await orderModel.aggregate([
                { $match: { createdAt: { $gte: from } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
                        orders: { $sum: 1 },
                        revenue: { $sum: '$pricing.totalAmount' },
                    },
                },
                { $sort: { _id: 1 } },
            ])

            const byDate = new Map(rows.map((r) => [r._id, r]))
            const series = []
            for (let i = days - 1; i >= 0; i--) {
                const d = new Date(Date.now() - i * DAY_MS)
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
                const row = byDate.get(key)
                series.push({
                    date: key,
                    label: d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }),
                    orders: row?.orders || 0,
                    revenue: row?.revenue || 0,
                })
            }
            return series
        })

        res.status(200).json({ range: rangeKey, series })
    } catch (error) {
        console.error('Dashboard timeseries error:', error);
        res.status(500).json({ error: "Failed to fetch trend data" });
    }
}

// USER MANAGEMENT CONTROLLERS
async function getAllUsers(req, res) {
    try {
        const { page = 1, limit = 10, search = '' } = req.query;
        const skip = (page - 1) * limit;
        
        const query = search ? {
            $or: [
                { email: new RegExp(escapeRegex(search), 'i') },
                { firstName: new RegExp(escapeRegex(search), 'i') },
                { lastName: new RegExp(escapeRegex(search), 'i') },
                { username: new RegExp(escapeRegex(search), 'i') }
            ]
        } : {};
        
        const users = await userModel.find(query)
            .select('-password')
            .limit(limit)
            .skip(skip)
            .sort({ createdAt: -1 });
        
        const total = await userModel.countDocuments(query);
        
        res.status(200).json({
            users,
            pagination: {
                total,
                page: parseInt(page),
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Get all users error:', error);
        res.status(500).json({ error: "Failed to fetch users" });
    }
}

async function getUserDetails(req, res) {
    try {
        const user = await userModel.findById(req.params.userId).select('-password');
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }
        res.status(200).json({ user });
    } catch (error) {
        console.error('Get user details error:', error);
        res.status(500).json({ error: "Failed to fetch user details" });
    }
}

async function toggleUserBlock(req, res) {
    try {
        const { userId } = req.params;
        const user = await userModel.findById(userId);
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }
        
        user.isBlocked = !user.isBlocked;
        // Bump tokenVersion both ways: blocking already kills live sessions
        // via isBlocked, but without this an unblock would resurrect every
        // token minted before the block.
        user.tokenVersion = (user.tokenVersion ?? 0) + 1;
        await user.save();
        invalidateDashboardCaches();
        
        res.status(200).json({
            message: `User ${user.isBlocked ? 'blocked' : 'unblocked'} successfully`,
            user: {
                id: user._id,
                email: user.email,
                isBlocked: user.isBlocked
            }
        });
    } catch (error) {
        console.error('Toggle user block error:', error);
        res.status(500).json({ error: "Failed to update user status" });
    }
}

async function deleteUser(req, res) {
    try {
        const { userId } = req.params;

        // Orders point at the user. Deleting the row would orphan the financial
        // history, so refuse and let the admin block the account instead.
        const orderCount = await orderModel.countDocuments({ user: userId });
        if (orderCount > 0) {
            return res.status(409).json({
                error: "Cannot delete a user with orders. Block the account instead so order history stays intact."
            });
        }

        const user = await userModel.findByIdAndDelete(userId);
        invalidateDashboardCaches();
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }
        
        res.status(200).json({
            message: "User deleted successfully",
            deletedUser: user._id
        });
    } catch (error) {
        console.error('Delete user error:', error);
        res.status(500).json({ error: "Failed to delete user" });
    }
}

// ============ ADMIN MANAGEMENT ============
// Deactivate/reactivate an admin account
async function toggleAdminActive(req, res) {
    try {
        const { adminId } = req.params;

        const admin = await adminModel.findById(adminId);
        if (!admin) {
            return res.status(404).json({ error: 'Admin not found' });
        }

        // Determine the next active state
        const currentlyActive = admin.isActive !== false;
        const nextActive = !currentlyActive;

        // Guard against locking every admin out of the panel (there must be at least one active admin).
        // Flip first and re-count; if two admins raced and brought the count to 0, roll back safely.
        let updatedAdmin;
        if (!nextActive) {
            const activeAdmins = await adminModel.countDocuments({
                isActive: { $ne: false }
            });
            if (activeAdmins <= 1) {
                return res.status(400).json({
                    error: 'Cannot deactivate the last active admin account'
                });
            }
            updatedAdmin = await adminModel.findOneAndUpdate(
                { _id: adminId, isActive: { $ne: false } },
                { $set: { isActive: false }, $inc: { tokenVersion: 1 } },
                { new: true }
            );
            if (!updatedAdmin) {
                return res.status(409).json({
                    error: 'Admin status changed concurrently. Please refresh and try again.'
                });
            }
            const remainingActive = await adminModel.countDocuments({
                isActive: { $ne: false }
            });
            if (remainingActive === 0) {
                await adminModel.updateOne(
                    { _id: adminId },
                    { $set: { isActive: true }, $inc: { tokenVersion: 1 } }
                );
                return res.status(400).json({
                    error: 'Cannot deactivate the last active admin account'
                });
            }
        } else {
            updatedAdmin = await adminModel.findOneAndUpdate(
                { _id: adminId, isActive: false },
                { $set: { isActive: true }, $inc: { tokenVersion: 1 } },
                { new: true }
            );
            if (!updatedAdmin) {
                return res.status(409).json({
                    error: 'Admin status changed concurrently. Please refresh and try again.'
                });
            }
        }

        // The route's adminAction middleware records this mutation in AdminAuditLog.
        res.status(200).json({
            message: `Admin ${nextActive ? 'activated' : 'deactivated'} successfully`,
            admin: {
                id: updatedAdmin._id,
                email: updatedAdmin.email,
                isActive: updatedAdmin.isActive
            }
        });
    } catch (error) {
        console.error('Toggle admin active error:', error);
        res.status(500).json({ error: 'Failed to update admin status' });
    }
}

// PARTNER MANAGEMENT CONTROLLERS
async function getAllPartners(req, res) {
    try {
        const { page = 1, limit = 10, search = '' } = req.query;
        const skip = (page - 1) * limit;
        
        const query = search ? { companyName: new RegExp(escapeRegex(search), 'i') } : {};
        
        const partners = await foodPartnerModel.find(query)
            .select('-password')
            .limit(limit)
            .skip(skip)
            .sort({ createdAt: -1 });
        
        const total = await foodPartnerModel.countDocuments(query);
        
        res.status(200).json({
            partners,
            pagination: {
                total,
                page: parseInt(page),
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Get all partners error:', error);
        res.status(500).json({ error: "Failed to fetch partners" });
    }
}

async function getPartnerDetails(req, res) {
    try {
        const partner = await foodPartnerModel.findById(req.params.partnerId).select('-password');
        if (!partner) {
            return res.status(404).json({ error: "Partner not found" });
        }
        
        const foodCount = await foodModel.countDocuments({ foodPartner: partner._id });
        
        res.status(200).json({
            partner: {
                ...partner.toObject(),
                foodItemsCount: foodCount
            }
        });
    } catch (error) {
        console.error('Get partner details error:', error);
        res.status(500).json({ error: "Failed to fetch partner details" });
    }
}

async function togglePartnerVerification(req, res) {
    try {
        const { partnerId } = req.params;
        const partner = await foodPartnerModel.findById(partnerId);
        if (!partner) {
            return res.status(404).json({ error: "Partner not found" });
        }
        
        partner.verified = !partner.verified;
        await partner.save();
        invalidateDashboardCaches();
        
        res.status(200).json({
            message: `Partner ${partner.verified ? 'verified' : 'unverified'} successfully`,
            partner: {
                id: partner._id,
                companyName: partner.companyName,
                verified: partner.verified
            }
        });

        // Send partner approved/rejected email (fire-and-forget)
        if (partner.verified) {
            emailService.sendPartnerApprovedEmail(
                partner.email,
                partner.companyName,
                partner.companyName
            ).catch(err => console.error('Failed to send partner approved email:', err.message));
        } else {
            emailService.sendPartnerRejectedEmail(
                partner.email,
                partner.companyName,
                partner.companyName,
                'Your verification has been revoked by admin'
            ).catch(err => console.error('Failed to send partner rejected email:', err.message));
        }
    } catch (error) {
        console.error('Toggle partner verification error:', error);
        res.status(500).json({ error: "Failed to update partner verification" });
    }
}

async function togglePartnerBlock(req, res) {
    try {
        const { partnerId } = req.params;
        const partner = await foodPartnerModel.findById(partnerId);
        if (!partner) {
            return res.status(404).json({ error: "Partner not found" });
        }
        
        partner.isBlocked = !partner.isBlocked;
        partner.tokenVersion = (partner.tokenVersion ?? 0) + 1;
        await partner.save();
        invalidateDashboardCaches();
        
        res.status(200).json({
            message: `Partner ${partner.isBlocked ? 'blocked' : 'unblocked'} successfully`,
            partner: {
                id: partner._id,
                companyName: partner.companyName,
                isBlocked: partner.isBlocked
            }
        });
    } catch (error) {
        console.error('Toggle partner block error:', error);
        res.status(500).json({ error: "Failed to update partner status" });
    }
}

async function deletePartner(req, res) {
    try {
        const { partnerId } = req.params;

        // Orders and menu items point at the partner. Deleting the row would
        // orphan both, so refuse and let the admin block the account instead.
        const [orderCount, menuCount] = await Promise.all([
            orderModel.countDocuments({ 'items.foodPartner': partnerId }),
            foodModel.countDocuments({ foodPartner: partnerId }),
        ]);
        if (orderCount > 0 || menuCount > 0) {
            return res.status(409).json({
                error: "Cannot delete a partner with menu items or orders. Block the account instead so order history stays intact."
            });
        }

        const partner = await foodPartnerModel.findByIdAndDelete(partnerId);
        invalidateDashboardCaches();
        if (!partner) {
            return res.status(404).json({ error: "Partner not found" });
        }
        
        res.status(200).json({
            message: "Partner deleted successfully",
            deletedPartner: partner._id
        });
    } catch (error) {
        console.error('Delete partner error:', error);
        res.status(500).json({ error: "Failed to delete partner" });
    }
}

// CONTENT MODERATION CONTROLLERS
async function getAllFoodItems(req, res) {
    try {
        const { page = 1, limit = 10, status = 'all' } = req.query;
        const skip = (page - 1) * limit;
        
        const query = { postType: 'food' };
        if (status !== 'all') {
            query.isActive = status === 'active';
        }
        
        const foodItems = await foodModel.find(query)
            .populate('foodPartner', 'companyName email')
            .limit(limit)
            .skip(skip)
            .sort({ createdAt: -1 });
        
        const total = await foodModel.countDocuments(query);
        
        res.status(200).json({
            foodItems,
            pagination: {
                total,
                page: parseInt(page),
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Get all food items error:', error);
        res.status(500).json({ error: "Failed to fetch food items" });
    }
}

async function getFoodItemDetails(req, res) {
    try {
        const foodItem = await foodModel.findById(req.params.foodId)
            .populate('foodPartner', 'companyName email');
        
        if (!foodItem) {
            return res.status(404).json({ error: "Food item not found" });
        }
        
        res.status(200).json({ foodItem });
    } catch (error) {
        console.error('Get food item details error:', error);
        res.status(500).json({ error: "Failed to fetch food item details" });
    }
}

async function approveFoodItem(req, res) {
    try {
        const { foodId } = req.params;
        const { approve } = req.body;
        
        const foodItem = await foodModel.findById(foodId);
        if (!foodItem) {
            return res.status(404).json({ error: "Food item not found" });
        }
        
        foodItem.isActive = approve;
        await foodItem.save();
        invalidateDashboardCaches();
        
        res.status(200).json({
            message: `Food item ${approve ? 'approved' : 'rejected'} successfully`,
            foodItem: {
                id: foodItem._id,
                name: foodItem.name,
                isActive: foodItem.isActive
            }
        });
    } catch (error) {
        console.error('Approve food item error:', error);
        res.status(500).json({ error: "Failed to update food item status" });
    }
}

async function deleteFoodItem(req, res) {
    try {
        const foodItem = await foodModel.findByIdAndDelete(req.params.foodId);
        invalidateDashboardCaches();
        if (!foodItem) {
            return res.status(404).json({ error: "Food item not found" });
        }
        
        res.status(200).json({
            message: "Food item deleted successfully",
            deletedItem: foodItem._id
        });
    } catch (error) {
        console.error('Delete food item error:', error);
        res.status(500).json({ error: "Failed to delete food item" });
    }
}

async function getAllAdvertisements(req, res) {
    try {
        const { page = 1, limit = 10, status = 'all' } = req.query;
        const skip = (page - 1) * limit;
        
        const query = {};
        if (status !== 'all') {
            query.isActive = status === 'active';
        }
        
        const advertisements = await advertisementModel.find(query)
            .populate('partnerId', 'companyName email')
            .limit(limit)
            .skip(skip)
            .sort({ createdAt: -1 });
        
        const total = await advertisementModel.countDocuments(query);
        
        res.status(200).json({
            advertisements,
            pagination: {
                total,
                page: parseInt(page),
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Get all advertisements error:', error);
        res.status(500).json({ error: "Failed to fetch advertisements" });
    }
}

async function approveAdvertisement(req, res) {
    try {
        const { adId } = req.params;
        const { approve } = req.body;
        
        const ad = await advertisementModel.findById(adId);
        if (!ad) {
            return res.status(404).json({ error: "Advertisement not found" });
        }

        // Deactivate the coupon before hiding the ad so a cleanup failure
        // leaves the ad/coupon pair active and consistent instead of leaking a
        // redeemable coupon on an inactive ad.
        if (!approve && ad.couponId) {
            await couponService.syncCouponForPromotion({
                existingCouponId: ad.couponId,
                code: '',
                partnerId: ad.partnerId
            });
        }

        ad.isActive = approve;
        await ad.save();

        // Keep the linked coupon in sync with admin approval/deactivation.
        if (approve && ad.couponId && ad.promoCode) {
            const synced = await couponService.syncCouponForPromotion({
                existingCouponId: ad.couponId,
                code: ad.promoCode,
                partnerId: ad.partnerId,
                prices: ad.prices,
                validUntil: ad.validUntil,
                description: `${ad.name} offer`,
                createdBy: 'partner'
            });
            if (!synced.ok) {
                console.warn(`Advertisement ${ad._id}: coupon not reactivated (${synced.code || synced.message})`);
            }
        }
        invalidateDashboardCaches();
        
        res.status(200).json({
            message: `Advertisement ${approve ? 'approved' : 'rejected'} successfully`,
            ad: {
                id: ad._id,
                name: ad.name,
                isActive: ad.isActive
            }
        });
    } catch (error) {
        console.error('Approve advertisement error:', error);
        res.status(500).json({ error: "Failed to update advertisement status" });
    }
}

async function deleteAdvertisement(req, res) {
    try {
        const ad = await advertisementModel.findById(req.params.adId);
        if (!ad) {
            return res.status(404).json({ error: "Advertisement not found" });
        }

        // Deactivate the linked coupon BEFORE deleting the ad so a coupon
        // cleanup failure never leaves an orphan active coupon behind.
        if (ad.couponId) {
            await couponService.syncCouponForPromotion({
                existingCouponId: ad.couponId,
                code: '',
                partnerId: ad.partnerId
            });
        }

        await advertisementModel.findByIdAndDelete(ad._id);
        invalidateDashboardCaches();
        
        res.status(200).json({
            message: "Advertisement deleted successfully",
            deletedAd: ad._id
        });
    } catch (error) {
        console.error('Delete advertisement error:', error);
        res.status(500).json({ error: "Failed to delete advertisement" });
    }
}

// REVIEW & REPORT MANAGEMENT CONTROLLERS
async function getAllReviews(req, res) {
    try {
        const { page = 1, limit = 10 } = req.query;
        const skip = (page - 1) * limit;
        
        const reviews = await reviewModel.find()
            .populate('user', 'firstName lastName email')
            .limit(limit)
            .skip(skip)
            .sort({ createdAt: -1 });
        
        const total = await reviewModel.countDocuments();
        
        res.status(200).json({
            reviews,
            pagination: {
                total,
                page: parseInt(page),
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Get all reviews error:', error);
        res.status(500).json({ error: "Failed to fetch reviews" });
    }
}

async function deleteReview(req, res) {
    try {
        const review = await reviewModel.findByIdAndDelete(req.params.reviewId);
        invalidateDashboardCaches();
        if (!review) {
            return res.status(404).json({ error: "Review not found" });
        }
        
        // Keep the partner aggregate and the author's counters in step with
        // the hard delete
        try {
            await updateFoodPartnerRatings(review.foodPartner);
        } catch (ratingError) {
            console.error('Failed to recalculate partner ratings after review delete:', ratingError);
        }
        if (review.isActive) {
            await userModel.findByIdAndUpdate(review.user, {
                $inc: { reviewsCount: -1 },
                $pull: { reviewsGiven: review._id }
            }).catch((err) => console.error('Failed to update user review counters:', err.message));
        }

        res.status(200).json({
            message: "Review deleted successfully",
            deletedReview: review._id
        });
    } catch (error) {
        console.error('Delete review error:', error);
        res.status(500).json({ error: "Failed to delete review" });
    }
}

const REVIEW_STATUSES = ['pending', 'approved', 'rejected', 'flagged'];

// PATCH /api/admin/reviews/:reviewId/status - Moderation. 
async function updateReviewStatus(req, res) {
    try {
        const { status } = req.body;
        if (!REVIEW_STATUSES.includes(status)) {
            return res.status(400).json({
                error: `Status must be one of: ${REVIEW_STATUSES.join(', ')}`
            });
        }

        const review = await reviewModel.findById(req.params.reviewId);
        if (!review) {
            return res.status(404).json({ error: "Review not found" });
        }

        const statusChanged = review.status !== status;
        review.status = status;
        await review.save();

        if (statusChanged) {
            // Ratings only count approved reviews - recalculating keeps the
            // partner's average consistent with what the public sees.
            try {
                await updateFoodPartnerRatings(review.foodPartner);
            } catch (ratingError) {
                console.error('Failed to recalculate partner ratings after status change:', ratingError);
            }
        }

        res.status(200).json({
            message: "Review status updated",
            reviewId: review._id,
            status: review.status
        });
    } catch (error) {
        console.error('Update review status error:', error);
        res.status(500).json({ error: "Failed to update review status" });
    }
}

// ORDERS MANAGEMENT CONTROLLERS
async function getAllOrders(req, res) {
    try {
        const { page = 1, limit = 10, status = 'all' } = req.query;
        const skip = (page - 1) * limit;
        
        const query = {};
        if (status !== 'all') {
            query.status = status;
        }
        
        const orders = await orderModel.find(query)
            .populate('user', 'firstName lastName email')
            .populate('items.foodPartner', 'companyName')
            .limit(parseInt(limit))
            .skip(skip)
            .sort({ createdAt: -1 });
        
        const total = await orderModel.countDocuments(query);
        
        res.status(200).json({
            orders,
            pagination: {
                total,
                page: parseInt(page),
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Get all orders error:', error);
        res.status(500).json({ error: "Failed to fetch orders" });
    }
}

async function getOrderDetails(req, res) {
    try {
        const order = await orderModel.findById(req.params.orderId)
            .populate('user', 'firstName lastName email phone')
            .populate('items.foodPartner', 'companyName email');
        
        if (!order) {
            return res.status(404).json({ error: "Order not found" });
        }
        
        res.status(200).json({ order });
    } catch (error) {
        console.error('Get order details error:', error);
        res.status(500).json({ error: "Failed to fetch order details" });
    }
}

/**
 * POST /api/admin/orders/:orderId/cancel — admin cancels a live order.
 *
 * This is the escape hatch for orders that can never move on their own, the
 * classic case being a blocked partner: the middleware locks them out
 * (403 on every request), so their `pending` orders would otherwise hang
 * forever while the customer waits for food that is never coming.
 * An admin cancellation auto-refunds a settled online payment (refund
 * policy: "admin cancels → refund automatically"), releases the coupon
 * redemption, and emails the customer.
 *
 * Orders parked in `cancel_requested` are excluded on purpose: those are
 * decided in the Cancel Requests tab, and cancelling here as well would
 * give two paths out of the same state.
 */
async function cancelOrder(req, res) {
    try {
        const { orderId } = req.params;
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';

        const order = await orderModel.findById(orderId)
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name price')
            .populate('items.foodPartner', 'companyName email');

        if (!order) {
            return res.status(404).json({ error: "Order not found" });
        }

        if (order.cancellation?.isCancelled || order.status === 'cancelled') {
            return res.status(400).json({ error: "Order is already cancelled" });
        }

        if (!['pending', 'confirmed', 'preparing'].includes(order.status)) {
            return res.status(400).json({
                error: order.status === 'cancel_requested'
                    ? 'This order is awaiting a cancellation decision — decide it in the Cancel Requests tab'
                    : `Cannot cancel an order in ${order.status} status`,
                message: 'Orders can only be cancelled while pending, confirmed, or preparing.',
            });
        }

        const refundDecision = decideRefundOnCancellation({ order, actor: 'admin' });

        // Persist atomically: a customer cancellation (with its refund claim)
        const cancellation = {
            isCancelled: true,
            cancelledBy: 'admin',
            cancelledAt: new Date(),
            reason: reason || 'Cancelled by admin (partner unavailable)',
            refundStatus: refundDecision.refundStatus,
            refundAmount: refundDecision.amount,
        };
        const claimedOrder = await orderModel.findOneAndUpdate(
            {
                _id: orderId,
                status: { $in: ['pending', 'confirmed', 'preparing'] },
                'cancellation.isCancelled': { $ne: true },
                // Pin to the payment state the refund decision was based on.
                'paymentDetails.status': order.paymentDetails?.status ?? null,
            },
            {
                $set: {
                    cancellation,
                    status: 'cancelled',
                    'statusTimestamps.cancelledAt': cancellation.cancelledAt,
                },
                // addedBy has no 'admin' value; the note text records the actor.
                $push: {
                    orderNotes: {
                        note: `Order cancelled by admin${reason ? `: ${reason}` : ''}`,
                        addedBy: 'system',
                    },
                },
            },
            { new: true }
        );
        if (!claimedOrder) {
            return res.status(409).json({ error: "Order was just changed by someone else — refresh and retry" });
        }

        // Mirror onto the populated in-memory document for coupon/email/response.
        order.cancellation = cancellation;
        order.status = 'cancelled';
        order.statusTimestamps = order.statusTimestamps || {};
        order.statusTimestamps.cancelledAt = cancellation.cancelledAt;
        order.orderNotes.push({
            note: `Order cancelled by admin${reason ? `: ${reason}` : ''}`,
            addedBy: 'system',
        });

        if (order.coupon?.couponId) {
            await couponService.releaseCoupon(order);
        }

        let refundResult = null;
        if (refundDecision.outcome === OUTCOME.AUTO_REFUND) {
            const initiated = await initiateClaimedRefund({
                orderId: order._id,
                amount: refundDecision.amount,
                initiatedBy: 'admin',
                reason: order.cancellation.reason,
            });
            if (initiated.ok) {
                refundResult = initiated.refund;
            } else {
                console.error(`[admin] Auto-refund failed for order ${order._id}: ${initiated.code} ${initiated.message}`);
            }
        }

        invalidateDashboardCaches();

        if (order.user?.email) {
            const orderDetails = {
                orderId: order._id,
                items: order.items.map((i) => ({
                    name: i.foodItem?.name || 'Food Item',
                    quantity: i.quantity,
                    price: i.priceAtOrder,
                })),
                totalAmount: order.pricing?.totalAmount,
                reason: order.cancellation.reason,
                cancelledBy: order.cancellation.cancelledBy,
                cancelledAt: order.cancellation.cancelledAt,
                refundStatus: order.cancellation.refundStatus,
                refundAmount: order.cancellation.refundAmount,
            };
            emailService.sendOrderCancelledEmail(
                order.user.email,
                order.user.firstName,
                orderDetails,
            ).catch((err) => console.error('Failed to send order cancelled email:', err.message));
        }

        res.status(200).json({
            success: true,
            message: refundResult ? 'Order cancelled and refund initiated' : 'Order cancelled successfully',
            order,
            refundInfo: order.cancellation.refundStatus !== 'not_applicable'
                ? {
                    status: order.cancellation.refundStatus,
                    amount: order.cancellation.refundAmount,
                    ...(refundResult ? { refundId: refundResult.refundId } : {}),
                }
                : null,
        });
    } catch (error) {
        console.error('Admin cancel order error:', error);
        res.status(500).json({ error: "Failed to cancel order" });
    }
}

// ANALYTICS CONTROLLERS
async function getRevenueAnalytics(req, res) {
    try {
        // Defensive pipeline: legacy / imported orders can have a missing or
        // non-Date `createdAt`. `$dateToString` throws on non-Date input, so
        // filter those documents out first and use IST buckets, matching the
        // dashboard timeseries. A bad row must never take the tab down.
        const revenueByMonth = await orderModel.aggregate([
            {
                $match: {
                    $expr: {
                        $eq: [{ $type: '$createdAt' }, 'date'],
                    },
                },
            },
            {
                $group: {
                    _id: {
                        $dateToString: {
                            format: '%Y-%m',
                            date: '$createdAt',
                            timezone: 'Asia/Kolkata',
                        },
                    },
                    revenue: { $sum: '$pricing.totalAmount' },
                    orders: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]);

        res.status(200).json({
            revenueByMonth
        });
    } catch (error) {
        console.error('Revenue analytics error:', error);
        res.status(500).json({ error: "Failed to fetch revenue analytics" });
    }
}

async function getUserAnalytics(req, res) {
    try {
        const totalUsers = await userModel.countDocuments();
        const newUsersThisMonth = await userModel.countDocuments({
            createdAt: { $gte: new Date(new Date().setDate(1)) }
        });
        
        const blockedUsers = await userModel.countDocuments({ isBlocked: true });
        
        res.status(200).json({
            analytics: {
                totalUsers,
                newUsersThisMonth,
                blockedUsers,
                activeUsers: totalUsers - blockedUsers
            }
        });
    } catch (error) {
        console.error('User analytics error:', error);
        res.status(500).json({ error: "Failed to fetch user analytics" });
    }
}

async function getPartnerAnalytics(req, res) {
    try {
        const totalPartners = await foodPartnerModel.countDocuments();
        const verifiedPartners = await foodPartnerModel.countDocuments({ verified: true });
        const blockedPartners = await foodPartnerModel.countDocuments({ isBlocked: true });
        
        res.status(200).json({
            analytics: {
                totalPartners,
                verifiedPartners,
                blockedPartners,
                unverifiedPartners: totalPartners - verifiedPartners
            }
        });
    } catch (error) {
        console.error('Partner analytics error:', error);
        res.status(500).json({ error: "Failed to fetch partner analytics" });
    }
}

/**
 * Instant-alerts feed for the admin bell.
 *
 * One round trip of small indexed counts + bounded latest-row lookups, so the
 * header can poll it without loading full queues. Every alert maps to an
 * existing admin tab (`tab`), so acting on an alert is a single click.
 * Priority is `urgent` (money/decision blocked), `task` (needs review), or
 * `info` (recent activity that needs no action).
 */
async function getAdminAlerts(req, res) {
    try {
        const since24h = new Date(Date.now() - DAY_MS);
        const cancelFilter = { status: 'cancel_requested', 'cancelRequest.status': 'pending' };
        const reviewFilter = { status: { $in: ['pending', 'flagged'] } };
        const proposalFilter = { status: 'pending' };
        const partnerFilter = { verified: { $ne: true }, isActive: { $ne: false }, isBlocked: { $ne: true } };
        const refundFilter = { 'cancellation.refundStatus': 'pending_approval' };
        const contactFilter = { status: 'new' };

        const [
            cancelCount, cancelOldest,
            reviewCount, reviewLatest,
            proposalCount, proposalLatest,
            partnerCount, partnerLatest,
            refundCount, refundOldest,
            contactCount, contactLatest,
            latestOrder, orders24h, newUsers24h,
        ] = await Promise.all([
            orderModel.countDocuments(cancelFilter),
            orderModel.findOne(cancelFilter).sort({ 'cancelRequest.requestedAt': 1 }).select('cancelRequest.requestedAt pricing.totalAmount').lean(),
            reviewModel.countDocuments(reviewFilter),
            reviewModel.findOne(reviewFilter).sort({ createdAt: -1 }).select('createdAt').lean(),
            eventProposalModel.countDocuments(proposalFilter),
            eventProposalModel.findOne(proposalFilter).sort({ createdAt: -1 }).select('name createdAt').lean(),
            foodPartnerModel.countDocuments(partnerFilter),
            foodPartnerModel.findOne(partnerFilter).sort({ createdAt: -1 }).select('companyName createdAt').lean(),
            orderModel.countDocuments(refundFilter),
            orderModel.findOne(refundFilter).sort({ 'cancellation.cancelledAt': 1 }).select('cancellation.cancelledAt cancellation.refundAmount').lean(),
            contactMessageModel.countDocuments(contactFilter),
            contactMessageModel.findOne(contactFilter).sort({ createdAt: -1 }).select('name createdAt').lean(),
            orderModel.findOne().sort({ createdAt: -1 }).select('_id status createdAt pricing.totalAmount').lean(),
            orderModel.countDocuments({ createdAt: { $gte: since24h } }),
            userModel.countDocuments({ createdAt: { $gte: since24h } }),
        ]);

        const alerts = [];

        if (cancelCount > 0) {
            alerts.push({
                id: 'cancelRequests',
                priority: 'urgent',
                count: cancelCount,
                title: 'Cancellation requests',
                subtitle: 'A partner wants to cancel a prepared order',
                tab: 'cancels',
                at: cancelOldest?.cancelRequest?.requestedAt || null,
            });
        }
        if (refundCount > 0) {
            alerts.push({
                id: 'refunds',
                priority: 'urgent',
                count: refundCount,
                title: 'Refunds awaiting approval',
                subtitle: refundOldest?.cancellation?.refundAmount
                    ? `₹${refundOldest.cancellation.refundAmount} waiting since the partner cancellation`
                    : 'Partner cancellations need a refund decision',
                tab: 'refunds',
                at: refundOldest?.cancellation?.cancelledAt || null,
            });
        }
        if (reviewCount > 0) {
            alerts.push({
                id: 'reviews',
                priority: 'task',
                count: reviewCount,
                title: 'Reviews to moderate',
                subtitle: 'Pending or flagged reviews',
                tab: 'reviews',
                at: reviewLatest?.createdAt || null,
            });
        }
        if (proposalCount > 0) {
            alerts.push({
                id: 'proposals',
                priority: 'task',
                count: proposalCount,
                title: 'Event proposals',
                subtitle: proposalLatest?.name ? `“${proposalLatest.name}” awaiting a decision` : 'Proposals awaiting a decision',
                tab: 'event-proposals',
                at: proposalLatest?.createdAt || null,
            });
        }
        if (partnerCount > 0) {
            alerts.push({
                id: 'partners',
                priority: 'task',
                count: partnerCount,
                title: 'Partners awaiting verification',
                subtitle: partnerLatest?.companyName ? `“${partnerLatest.companyName}” joined recently` : 'New partners to verify',
                tab: 'partners',
                at: partnerLatest?.createdAt || null,
            });
        }

        if (contactCount > 0) {
            alerts.push({
                id: 'contactMessages',
                priority: 'task',
                count: contactCount,
                title: 'Contact messages',
                subtitle: contactLatest?.name ? `“${contactLatest.name}” wrote in` : 'New messages from the contact form',
                tab: 'contact',
                at: contactLatest?.createdAt || null,
            });
        }

        if (latestOrder) {
            alerts.push({
                id: 'latestOrder',
                priority: 'info',
                count: 0,
                title: 'Latest order',
                subtitle: `${latestOrder.status} · ₹${latestOrder.pricing?.totalAmount || 0}`,
                tab: 'orders',
                at: latestOrder.createdAt || null,
            });
        }
        if (orders24h > 0) {
            alerts.push({
                id: 'orders24h',
                priority: 'info',
                count: 0,
                title: 'Orders in the last 24h',
                subtitle: `${orders24h} order${orders24h === 1 ? '' : 's'} placed`,
                tab: 'orders',
                at: null,
            });
        }
        if (newUsers24h > 0) {
            alerts.push({
                id: 'newUsers24h',
                priority: 'info',
                count: 0,
                title: 'New users in the last 24h',
                subtitle: `${newUsers24h} sign-up${newUsers24h === 1 ? '' : 's'}`,
                tab: 'users',
                at: null,
            });
        }

        const tasksCount = alerts
            .filter((alert) => alert.priority !== 'info')
            .reduce((sum, alert) => sum + alert.count, 0);

        res.status(200).json({
            alerts,
            tasksCount,
            generatedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.error('Admin alerts error:', error);
        res.status(500).json({ error: "Failed to fetch alerts" });
    }
}

// SUPPORT CONTROLLERS
async function getSupportTickets(req, res) {
    try {
        res.status(200).json({
            tickets: [],
            message: "Support tickets feature coming soon"
        });
    } catch (error) {
        console.error('Get support tickets error:', error);
        res.status(500).json({ error: "Failed to fetch support tickets" });
    }
}

async function updateSupportTicket(req, res) {
    try {
        res.status(200).json({
            message: "Support ticket update feature coming soon"
        });
    } catch (error) {
        console.error('Update support ticket error:', error);
        res.status(500).json({ error: "Failed to update support ticket" });
    }
}

export default {
    // Auth 
    // login lives only in auth.controller
    logout,
    verifyAdmin,
    getAdminProfile,
    toggleAdminActive,
    // Dashboard
    getDashboardStats,
    getAdminAlerts,
    // Users
    getAllUsers,
    getUserDetails,
    toggleUserBlock,
    deleteUser,
    // Partners
    getAllPartners,
    getPartnerDetails,
    togglePartnerVerification,
    togglePartnerBlock,
    deletePartner,
    // Content
    getAllFoodItems,
    getFoodItemDetails,
    approveFoodItem,
    deleteFoodItem,
    getAllAdvertisements,
    approveAdvertisement,
    deleteAdvertisement,
    // Reviews
    getAllReviews,
    deleteReview,
    updateReviewStatus,
    // Orders
    getAllOrders,
    getOrderDetails,
    cancelOrder,
    // Analytics
    getRevenueAnalytics,
    getUserAnalytics,
    getPartnerAnalytics,
    // Support
    getSupportTickets,
    updateSupportTicket,
    // Live dashboard
    getDashboardLive,
    getDashboardTimeseries
};
