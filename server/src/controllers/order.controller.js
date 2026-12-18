import orderModel, { ORDER_STATUSES } from "../models/order.model.js";
import { serverError } from "../utils/apiError.js";
import foodModel from "../models/food.model.js";
import userModel from "../models/user.Model.js";
import paymentService from "../services/payment.service.js";
import couponService from "../services/coupon.service.js";
import emailService from "../services/email.service.js";
import { decideRefundOnCancellation, decideFulfilmentAllowed, OUTCOME } from "../services/refund.policy.js";
import { initiateClaimedRefund } from "../services/refund.service.js";
import { decideCancelRequest } from "../services/cancelRequest.policy.js";

const createOrder = async (req, res) => {
  try {
    const {
      items = [], // array of { foodItemId, quantity }
      deliveryAddress,
      specialInstructions,
      orderNotes,
      orderSource = 'cart',
      paymentMethod = 'cod',
      couponCode
    } = req.body;

    if (!req.user) {
      return res.status(401).json({
        error: 'Unauthorized'
      });
    }

    const userId = req.user._id;

    // Validate required fields
    if (!items.length || !deliveryAddress) {
      return res.status(400).json({
        error: "At least one food item and delivery address are required"
      });
    }

    // Validate delivery address
    const { fullName, phone, addressLine1, city, state, pincode } = deliveryAddress;
    if (!fullName || !phone || !addressLine1 || !city || !state || !pincode) {
      return res.status(400).json({
        error: "Complete delivery address is required (fullName, phone, addressLine1, city, state, pincode)"
      });
    }
    // Order schema enforces /^(0?[6-9]\d{9})$/ — validate here so a bad phone
    // is a 400, not a Mongoose ValidationError → 500.
    if (!/^0?[6-9]\d{9}$/.test(String(phone).trim())) {
      return res.status(400).json({
        error: "Phone must be a valid 10-digit Indian mobile number"
      });
    }
    // paymentDetails.method enum in order.model.js is ['razorpay', 'cod'] —
    // validate here so an unknown value is a 400, not a ValidationError → 500.
    if (!['razorpay', 'cod'].includes(paymentMethod)) {
      return res.status(400).json({ error: `Invalid payment method: ${paymentMethod}` });
    }

    // Build items array with validation. Batch-load every referenced item in a single $in query to avoid N+1 queries. 
    const requestedIds = items
      .map(({ foodItemId }) => foodItemId)
      .filter(Boolean)
      .map(String);
    const uniqueIds = [...new Set(requestedIds)];

    const foodItems = uniqueIds.length
      ? await foodModel.find({ _id: { $in: uniqueIds } }).populate('foodPartner')
      : [];
    const foodItemById = new Map(foodItems.map((doc) => [doc._id.toString(), doc]));

    const orderItems = [];
    let itemPriceTotal = 0;
    const prepTimes = [];

    for (const { foodItemId, quantity = 1 } of items) {
      const foodItem = foodItemById.get(String(foodItemId));
      if (!foodItem) {
        return res.status(404).json({ error: `Food item ${foodItemId} not found` });
      }
if (foodItem.postType !== 'food') {
            return res.status(400).json({ error: `${foodItem.name} is not orderable` });
        }

        if (foodItem.isActive === false || foodItem.isAvailable === false) {
            return res.status(400).json({ error: `${foodItem.name} is currently unavailable` });
        }
      if (!foodItem.price || foodItem.price <= 0) {
        return res.status(400).json({ error: `${foodItem.name} has no valid price` });
      }
      // Schema requires items.foodPartner — a food item without a partner used
      // to throw `foodItem.foodPartner._id` (TypeError → 500).
      if (!foodItem.foodPartner) {
        return res.status(400).json({ error: `${foodItem.name} has no restaurant assigned` });
      }

      const qty = parseInt(quantity);
      if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
        return res.status(400).json({ error: `Invalid quantity for ${foodItem.name}` });
      }
      const subtotal = foodItem.price * qty;
      itemPriceTotal += subtotal;

      prepTimes.push(foodItem.preparationTime || 20);

      orderItems.push({
        foodItem: foodItem._id,
        quantity: qty,
        priceAtOrder: foodItem.price,
        foodPartner: foodItem.foodPartner._id
      });
    }

    // Single-restaurant rule.
 // leter  i will upgrade it.
    const distinctPartners = new Set(orderItems.map((i) => String(i.foodPartner)));
    if (distinctPartners.size > 1) {
        return res.status(400).json({
            error: 'All items in an order must belong to the same restaurant'
        });
    }

    // Calculate pricing (subtotal + fees + taxes - discounts)
    let couponSnapshot = null;
    let discount = 0;

    if (couponCode) {
      const validation = await couponService.validateCoupon({
        code: couponCode,
        userId,
        partnerId: orderItems[0]?.foodPartner,
        items: orderItems.map((item) => ({
          foodItemId: item.foodItem,
          quantity: item.quantity,
          price: item.priceAtOrder
        }))
      });

      if (!validation.ok) {
        return res.status(400).json({
          success: false,
          code: validation.code,
          error: validation.message,
          ...(validation.minOrderAmount !== undefined
            ? { minOrderAmount: validation.minOrderAmount }
            : {}),
          ...(validation.minQuantity !== undefined
            ? { minQuantity: validation.minQuantity }
            : {})
        });
      }

      discount = validation.discountAmount;
      couponSnapshot = {
        couponId: validation.coupon._id,
        code: validation.coupon.code,
        discountType: validation.coupon.discountType,
        discountAmount: validation.discountAmount,
        eligibleTotal: validation.eligibleTotal,
        eligibleQuantity: validation.eligibleQuantity
      };
    }

    const pricing = paymentService.calculatePricing(itemPriceTotal, 1, 0, discount);

    // Estimated delivery time (max prep time among items + delivery buffer).
    // Uses prepTimes collected above — no N+1 refetch per item.
    const deliveryTime = 30;
    const estimatedDeliveryTime = new Date(Date.now() + (Math.max(...prepTimes) + deliveryTime) * 60 * 1000);

    // Create order
    const orderData = {
      user: userId,
      items: orderItems,
      currency: 'INR',
      deliveryAddress,
      specialInstructions: specialInstructions || orderNotes || '',
      estimatedDeliveryTime,
      orderSource,
      pricing,
      status: 'pending',
      paymentDetails: {
        method: paymentMethod,
        status: 'pending'
      },
      orderNotes: [{
        note: `Order placed with ${orderItems.length} items`,
        addedBy: 'system'
      }]
    };

    if (couponSnapshot) {
      orderData.coupon = couponSnapshot;
    }

    const newOrder = await orderModel.create(orderData);

    // COD has no payment event to hook, so the redemption is counted now.
    // Razorpay orders are counted on successful verification instead.
    if (paymentMethod === 'cod' && newOrder.coupon?.couponId) {
      const consumed = await couponService.consumeCoupon(newOrder);
      if (!consumed.ok) {
        console.error(`[req:${req.id}] Coupon consume failed for order ${newOrder._id}: ${consumed.code}`);
      }
    }

    // Populate related data
    await newOrder.populate([
      { path: 'user', select: 'firstName lastName email mobile' },
      { path: 'items.foodItem', select: 'name description image video price currency preparationTime postType' },
      { path: 'items.foodPartner', select: 'companyName email mobile address' }
    ]);

    // Update user order history
    await userModel.findByIdAndUpdate(
      userId,
      { $push: { orderHistory: newOrder._id } }
    );

    res.status(201).json({
      success: true,
      message: "Order created successfully",
      order: newOrder,
      orderId: newOrder._id
    });

    // Send order confirmation email (fire-and-forget)
    if (newOrder.user?.email) {
      const p = newOrder.pricing || {};
      const addr = newOrder.deliveryAddress || {};
      const orderDetails = {
        orderId: newOrder._id,
        items: newOrder.items.map(item => ({
          name: item.foodItem?.name || 'Food Item',
          quantity: item.quantity,
          price: item.priceAtOrder
        })),
        itemTotal: p.itemPrice || 0,
        deliveryFee: p.deliveryFee || 0,
        platformFee: p.platformFee || 0,
        gst: p.taxes?.gst || 0,
        grandTotal: p.totalAmount || 0,
        deliveryAddress: `${addr.addressLine1 || ''}, ${addr.city || ''}, ${addr.state || ''} - ${addr.pincode || ''}`,
        estimatedTime: newOrder.estimatedDeliveryTime
          ? new Date(newOrder.estimatedDeliveryTime).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
          : '30 - 45 minutes'
      };
      emailService.sendOrderConfirmationEmail(
        newOrder.user.email,
        newOrder.user.firstName,
        orderDetails
      ).catch(err => console.error('Failed to send order confirmation email:', err.message));
    }

} catch (error) {
        console.error("Error creating order:", error);                          
        serverError(res, error, 'Failed to create order');
    }
};

/**
 * Preview a promo code for the reel quick-order flow.
 *
 * Quick order creates an order directly (no cart), so it cannot use the
 * cart-scoped apply endpoint. This validates the code against the same
 * item/food rules and returns the discount without creating anything.
 */
const validateOrderCoupon = async (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const { items = [], code } = req.body;
        if (!items.length) {
            return res.status(400).json({ error: 'At least one food item is required' });
        }

        const requestedIds = items
            .map(({ foodItemId }) => foodItemId)
            .filter(Boolean)
            .map(String);
        const uniqueIds = [...new Set(requestedIds)];
        const foodItems = uniqueIds.length
            ? await foodModel.find({ _id: { $in: uniqueIds } }).populate('foodPartner')
            : [];
        const foodItemById = new Map(foodItems.map((doc) => [doc._id.toString(), doc]));

        const orderItems = [];
        let itemPriceTotal = 0;

        for (const { foodItemId, quantity = 1 } of items) {
            const foodItem = foodItemById.get(String(foodItemId));
            if (!foodItem) {
                return res.status(404).json({ error: `Food item ${foodItemId} not found` });
            }
            if (foodItem.postType !== 'food') {
                return res.status(400).json({ error: `${foodItem.name} is not orderable` });
            }
            if (foodItem.isActive === false || foodItem.isAvailable === false) {
                return res.status(400).json({ error: `${foodItem.name} is currently unavailable` });
            }
            if (!foodItem.price || foodItem.price <= 0) {
                return res.status(400).json({ error: `${foodItem.name} has no valid price` });
            }
            if (!foodItem.foodPartner) {
                return res.status(400).json({ error: `${foodItem.name} has no restaurant assigned` });
            }

            const qty = parseInt(quantity);
            if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
                return res.status(400).json({ error: `Invalid quantity for ${foodItem.name}` });
            }

            itemPriceTotal += foodItem.price * qty;
            orderItems.push({
                foodItemId: foodItem._id,
                quantity: qty,
                price: foodItem.price,
                foodPartner: foodItem.foodPartner._id
            });
        }

        const distinctPartners = new Set(orderItems.map((item) => String(item.foodPartner)));
        if (distinctPartners.size > 1) {
            return res.status(400).json({
                error: 'All items in an order must belong to the same restaurant'
            });
        }

        const validation = await couponService.validateCoupon({
            code,
            userId: req.user._id,
            partnerId: orderItems[0]?.foodPartner,
            items: orderItems
        });

        if (!validation.ok) {
            return res.status(400).json({
                success: false,
                code: validation.code,
                error: validation.message,
                ...(validation.minOrderAmount !== undefined
                    ? { minOrderAmount: validation.minOrderAmount }
                    : {}),
                ...(validation.minQuantity !== undefined
                    ? { minQuantity: validation.minQuantity }
                    : {})
            });
        }

        const pricing = paymentService.calculatePricing(
            itemPriceTotal,
            1,
            0,
            validation.discountAmount
        );

        return res.json({
            success: true,
            code: validation.coupon.code,
            discount: validation.discountAmount,
            eligibleTotal: validation.eligibleTotal,
            eligibleQuantity: validation.eligibleQuantity,
            pricing
        });
    } catch (error) {
        console.error('Error validating order coupon:', error);
        serverError(res, error, 'Failed to validate promo code');
    }
};

const getUserOrders = async (req, res) => {
    try {
        const { status, limit = 10, page = 1 } = req.query;

        // Build filter
        const filter = { user: req.user._id };
        if (status && ORDER_STATUSES.includes(status)) {
            filter.status = status;
        }

        // Calculate pagination
        const validLimit = Math.min(parseInt(limit), 50);
        const skip = (parseInt(page) - 1) * validLimit;

        const orders = await orderModel
            .find(filter)
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name description image video price currency preparationTime postType')
            .populate('items.foodPartner', 'companyName email mobile address')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(validLimit);

        const totalCount = await orderModel.countDocuments(filter);

        res.status(200).json({
            message: "Orders retrieved successfully",
            orders,
            pagination: {
                currentPage: parseInt(page),
                totalPages: Math.ceil(totalCount / validLimit),
                totalCount,
                hasNextPage: skip + validLimit < totalCount
            }
        });

    } catch (error) {
        console.error("Error getting user orders:", error);
        serverError(res, error);
    }
};

const getPartnerOrders = async (req, res) => {
    try {
        const { status, limit = 20, page = 1 } = req.query;

        // Build filter
        const filter = { 'items.foodPartner': req.foodPartner._id };
        if (status && ORDER_STATUSES.includes(status)) {
            filter.status = status;
        }

        // Calculate pagination
        const validLimit = Math.min(parseInt(limit), 100);
        const skip = (parseInt(page) - 1) * validLimit;

        const orders = await orderModel
            .find(filter)
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name description image video price currency preparationTime')
            .populate('items.foodPartner', 'companyName email mobile address')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(validLimit);

        const totalCount = await orderModel.countDocuments(filter);

        res.status(200).json({
            message: "Partner orders retrieved successfully",
            orders,
            pagination: {
                currentPage: parseInt(page),
                totalPages: Math.ceil(totalCount / validLimit),
                totalCount,
                hasNextPage: skip + validLimit < totalCount
            }
        });

    } catch (error) {
        console.error("Error getting partner orders:", error);
        serverError(res, error);
    }
};

const updateOrderStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { status, note } = req.body;

        if (!status || !ORDER_STATUSES.includes(status)) {
            return res.status(400).json({ error: "Valid status is required" });
        }

        // Find order that contains items from this food partner.
        // `let` because the atomic claim below reassigns it to the claimed doc.
        let order = await orderModel.findOne({
            _id: orderId,
            'items.foodPartner': req.foodPartner._id
        });

        if (!order) {
            return res.status(404).json({ error: "Order not found or you don't have permission to update it" });
        }

        // Check if order is cancelled - prevent any status changes
        if (order.cancellation?.isCancelled || order.status === 'cancelled') {
            return res.status(400).json({ 
                error: "Cannot update status of a cancelled order",
                message: "This order has been cancelled and cannot be modified"
            });
        }

        // Payment gate: an order paid online must not advance past pending until
        // the money is actually captured. The data sweep found 5 orders already in
        // this state, so this is not theoretical. COD is exempt — there is no
        // payment to complete, the money is collected on delivery.
        const gate = decideFulfilmentAllowed({ order, nextStatus: status });
        if (!gate.allowed) {
            return res.status(409).json({
                error: gate.message,
                code: gate.code
            });
        }

        // Prevent invalid status transitions
        const validTransitions = {
            'pending': ['confirmed', 'cancelled'],
            'confirmed': ['preparing', 'cancelled'],
            'preparing': ['ready'],
            'ready': ['delivered'],
            'delivered': [],
            'cancelled': [],
            // Locked while an admin reviews a cancellation request. Only the
            // admin decision endpoint may move it out of this state.
            'cancel_requested': []
        };

        if (!validTransitions[order.status]?.includes(status)) {
            return res.status(400).json({
                error: order.status === 'cancel_requested'
                    ? 'This order is awaiting a cancellation decision and cannot be updated'
                    : `Cannot change status from ${order.status} to ${status}`,
                validTransitions: validTransitions[order.status]
            });
        }

        // Atomic status transition: claim the order only if it is still in a
        // state that allows this move. Last-write-wins save() previously let a
        // concurrent cancel resurrect a cancelled order.
        const allowedFrom = validTransitions[order.status] ?? [];
        const claimed = await orderModel.findOneAndUpdate(
            {
                _id: orderId,
                'items.foodPartner': req.foodPartner._id,
                status: order.status, // precondition: must match what we read
            },
            {
                $set: { status },
                $push: {
                    orderNotes: {
                        note: note || `Order status updated to ${status}`,
                        addedBy: 'partner',
                    },
                },
                ...(status === 'confirmed'
                    ? { 'statusTimestamps.confirmedAt': new Date() }
                    : status === 'delivered'
                        ? { 'statusTimestamps.deliveredAt': new Date() }
                        : {}),
            },
            { new: true }
        );

        if (!claimed) {
            return res.status(409).json({
                error: 'Order status changed by another request. Please refresh and retry.',
            });
        }

        await claimed.populate([
            { path: 'user', select: 'firstName lastName email mobile' },
            { path: 'items.foodItem', select: 'name description image video price currency' },
            { path: 'items.foodPartner', select: 'companyName email mobile' }
        ]);
        order = claimed;

        // Send email notification when order is ready (fire-and-forget)
        if (status === 'ready' && order.user?.email) {
          const partnerName = order.items[0]?.foodPartner?.companyName || 'FoodReel Partner';
          const orderDetails = {
            orderId: order._id,
            partnerName,
            estimatedDelivery: order.estimatedDeliveryTime
              ? new Date(order.estimatedDeliveryTime).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
              : 'Soon',
            trackingUrl: `${process.env.FRONTEND_URL}/order/tracking/${order._id}`
          };
          emailService.sendOrderShippedEmail(
            order.user.email,
            order.user.firstName,
            orderDetails
          ).catch(err => console.error('Failed to send order ready email:', err.message));
        }

        res.status(200).json({
            message: "Order status updated successfully",
            order
        });

    } catch (error) {
        console.error("Error updating order status:", error);
        serverError(res, error);
    }
};
const getOrderStatistics = async (req, res) => {
    try {
        const partnerId = req.foodPartner._id;

        // Get statistics for orders with this partner's items
        const stats = await orderModel.aggregate([
            {
                // Match orders that have items from this partner
                $match: { 'items.foodPartner': partnerId }
            },
            {
                $group: {
                    _id: "$status",
                    count: { $sum: 1 },
                    totalRevenue: { $sum: "$pricing.totalAmount" }
                }
            }
        ]);

        // Get today's orders
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const todayStats = await orderModel.aggregate([
            {
                $match: {
                    'items.foodPartner': partnerId,
                    createdAt: { $gte: today }
                }
            },
            {
                $group: {
                    _id: null,
                    todayOrders: { $sum: 1 },
                    todayRevenue: { $sum: "$pricing.totalAmount" }
                }
            }
        ]);

        // Delivered revenue: total and a 7-day series. Computed here (not on the
        // client) so the numbers cover every order, not just the current page.
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setHours(0, 0, 0, 0);
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);

        const deliveredStats = await orderModel.aggregate([
            {
                $match: {
                    'items.foodPartner': partnerId,
                    status: 'delivered'
                }
            },
            {
                $group: {
                    _id: null,
                    deliveredRevenue: { $sum: "$pricing.totalAmount" },
                    deliveredOrders: { $sum: 1 }
                }
            }
        ]);

        const revenueByDay = await orderModel.aggregate([
            {
                $match: {
                    'items.foodPartner': partnerId,
                    status: 'delivered',
                    createdAt: { $gte: sevenDaysAgo }
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
                    revenue: { $sum: "$pricing.totalAmount" },
                    orders: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]);

        res.status(200).json({
            message: "Order statistics retrieved successfully",
            statistics: {
                byStatus: stats,
                today: todayStats[0] || { todayOrders: 0, todayRevenue: 0 },
                delivered: deliveredStats[0] || { deliveredRevenue: 0, deliveredOrders: 0 },
                revenueByDay
            }
        });

    } catch (error) {
        console.error("Error getting order statistics:", error);
        serverError(res, error);
    }
};
const getOrderById = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await orderModel
            .findOne({ _id: orderId })
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name description image video price currency preparationTime postType')
            .populate('items.foodPartner', 'companyName email mobile address');

        if (!order) {
            return res.status(404).json({ error: "Order not found" });
        }

        if (order.user._id.toString() !== req.user._id.toString()) {
            return res.status(403).json({ error: "Unauthorized access to this order" });
        }

        res.status(200).json({
            message: "Order retrieved successfully",
            order
        });

    } catch (error) {
        console.error("Error getting order:", error);
        serverError(res, error, 'Failed to retrieve order');
    }
};

const cancelOrder = async (req, res) => {
    try {
        const { orderId } = req.params;
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';

        // `let` because the atomic claim below reassigns it to the claimed doc.
        let order = await orderModel.findById(orderId)
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name price')
            .populate('items.foodPartner', 'companyName email');

        if (!order) {
            return res.status(404).json({ error: "Order not found" });
        }

        // Verify user owns this order
        if (order.user._id.toString() !== req.user._id.toString()) {
            return res.status(403).json({ error: "Unauthorized to cancel this order" });
        }

        // Check if already cancelled
        if (order.cancellation?.isCancelled || order.status === 'cancelled') {
            return res.status(400).json({ 
                error: "Order is already cancelled",
                cancelledAt: order.cancellation?.cancelledAt,
                cancelledBy: order.cancellation?.cancelledBy
            });
        }

        // Check if order can be cancelled (only pending, confirmed, or preparing)
        // A 'cancel_requested' order is still a live order — the admin has not
        // decided yet — so the customer may still cancel it and take the
        // automatic refund.
        if (!['pending', 'confirmed', 'preparing', 'cancel_requested'].includes(order.status)) {
            return res.status(400).json({
                error: `Cannot cancel order in ${order.status} status`,
                message: `Orders can only be cancelled when pending, confirmed, or preparing. Current status: ${order.status}`
            });
        }

        // Decide what happens to the money before touching the document.
        // A customer cancellation refunds automatically; nothing to refund for COD
        // or an unpaid order.
        const refundDecision = decideRefundOnCancellation({ order, actor: 'user' });

        // Build the cancellation payload in memory first, then claim it
        // atomically so a concurrent status change cannot resurrect a
        // cancelled order (last-write-wins save() previously did exactly that).
        const cancellation = {
            isCancelled: true,
            cancelledBy: 'user',
            cancelledAt: new Date(),
            reason: reason || 'Customer requested cancellation',
            refundStatus: refundDecision.refundStatus,
            refundAmount: refundDecision.amount
        };

        const update = {
            $set: {
                status: 'cancelled',
                cancellation,
                ...(order.cancelRequest?.status === 'pending'
                    ? {
                        'cancelRequest.status': 'rejected',
                        'cancelRequest.decidedAt': new Date(),
                        'cancelRequest.decidedBy': 'system',
                        'cancelRequest.decisionNote':
                            'Order was cancelled by the customer before the request was reviewed',
                    }
                    : {}),
            },
            $push: {
                orderNotes: {
                    note: `Order cancelled by customer. Reason: ${reason || 'Customer requested cancellation'}`,
                    addedBy: 'user',
                },
            },
        };

        const saved = await orderModel.findOneAndUpdate(
            {
                _id: orderId,
                status: { $in: ['pending', 'confirmed', 'preparing', 'cancel_requested'] },
                // The refund decision was computed from this payment snapshot
                'paymentDetails.status': order.paymentDetails?.status ?? null,
            },
            update,
            { new: true }
        );

        if (!saved) {
            return res.status(409).json({
                error: 'Order was modified by another request. Please refresh and retry.',
            });
        }

        // The claim returns an unpopulated doc; repopulate so the response
        // keeps the same shape as the initial fetch above.
        await saved.populate([
            { path: 'user', select: 'firstName lastName email mobile' },
            { path: 'items.foodItem', select: 'name price' },
            { path: 'items.foodPartner', select: 'companyName email' },
        ]);
        order = saved;

        // The order will not be fulfilled, so the redemption returns to the coupon's pool. Idempotent: a repeated cancel cannot double-release.
        if (order.coupon?.couponId) {
          await couponService.releaseCoupon(order);
        }

        // Auto-refund: the customer cancelled, so the money goes back without
        // them having to ask. Claimed atomically, so a duplicate request here
        // cannot produce a second refund.
        let refundResult = null;
        if (refundDecision.outcome === OUTCOME.AUTO_REFUND) {
            const initiated = await initiateClaimedRefund({
                orderId: order._id,
                amount: refundDecision.amount,
                initiatedBy: 'system',
                reason: order.cancellation.reason
            });
            if (initiated.ok) {
                refundResult = initiated.refund;
            } else {
                // The order is still cancelled, but the customer must be told the
                // refund did not start rather than silently leaving them unpaid.
                console.error(`[req:${req.id}] Auto-refund failed for order ${order._id}: ${initiated.code} ${initiated.message}`);
            }
        }

        res.status(200).json({
            success: true,
            message: refundResult
                ? "Order cancelled and refund initiated"
                : "Order cancelled successfully",
            order,
            refundInfo: order.cancellation.refundStatus !== 'not_applicable'
                ? {
                    status: order.cancellation.refundStatus,
                    amount: order.cancellation.refundAmount,
                    ...(refundResult ? { refundId: refundResult.refundId } : {})
                }
                : null
        });

        // Send order cancelled email (fire-and-forget)
        if (order.user?.email) {
          const orderDetails = {
            orderId: order._id,
            items: order.items.map(item => ({
              name: item.foodItem?.name || 'Food Item',
              quantity: item.quantity,
              price: item.priceAtOrder
            })),
            totalAmount: order.pricing?.grandTotal || order.pricing?.totalAmount,
            reason: order.cancellation.reason,
            cancelledBy: order.cancellation.cancelledBy,
            cancelledAt: order.cancellation.cancelledAt,
            refundStatus: order.cancellation.refundStatus,
            refundAmount: order.cancellation.refundAmount
          };
          emailService.sendOrderCancelledEmail(
            order.user.email,
            order.user.firstName,
            orderDetails
          ).catch(err => console.error('Failed to send order cancelled email:', err.message));
        }

    } catch (error) {
        console.error("Error cancelling order:", error);
        serverError(res, error, 'Failed to cancel order');
    }
};

const partnerCancelOrder = async (req, res) => {
    try {
        const { orderId } = req.params;
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';

        // Find order that contains items from this food partner
        const order = await orderModel.findOne({
            _id: orderId,
            'items.foodPartner': req.foodPartner._id
        })
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name price')
            .populate('items.foodPartner', 'companyName email');

        if (!order) {
            return res.status(404).json({ error: "Order not found or you don't have permission to cancel it" });
        }

        // Check if already cancelled
        if (order.cancellation?.isCancelled || order.status === 'cancelled') {
            return res.status(400).json({ 
                error: "Order is already cancelled",
                cancelledAt: order.cancellation?.cancelledAt,
                cancelledBy: order.cancellation?.cancelledBy
            });
        }

        // Partners can only cancel pending or confirmed orders
        if (!['pending', 'confirmed'].includes(order.status)) {
            return res.status(400).json({
                error: `Cannot cancel order in ${order.status} status`,
                message: `Partners can only cancel orders when pending or confirmed. Current status: ${order.status}`
            });
        }

        // A partner cancellation does NOT auto-refund: it goes to pending_approval
        // and waits for a human. Only an admin should release that money.
        const refundDecision = decideRefundOnCancellation({ order, actor: 'partner' });

        // Atomic claim: only cancel if still in a cancellable state, so a
        // concurrent customer cancel or status advance cannot resurrect it.
        const cancellation = {
            isCancelled: true,
            cancelledBy: 'partner',
            cancelledAt: new Date(),
            reason: reason || 'Cancelled by food partner',
            refundStatus: refundDecision.refundStatus,
            refundAmount: refundDecision.amount
        };

        const saved = await orderModel.findOneAndUpdate(
            {
                _id: orderId,
                'items.foodPartner': req.foodPartner._id,
                status: { $in: ['pending', 'confirmed'] },
                // Pin to the payment state the refund decision was based on.
                'paymentDetails.status': order.paymentDetails?.status ?? null,
            },
            {
                $set: { status: 'cancelled', cancellation },
                $push: {
                    orderNotes: {
                        note:
                            refundDecision.outcome === OUTCOME.AWAIT_APPROVAL
                                ? `Order cancelled by partner. Refund of ₹${refundDecision.amount} requires approval. Reason: ${reason || 'Cancelled by food partner'}`
                                : `Order cancelled by partner. Reason: ${reason || 'Cancelled by food partner'}`,
                        addedBy: 'partner',
                    },
                },
            },
            { new: true }
        );

        if (!saved) {
            return res.status(409).json({
                error: 'Order was modified by another request. Please refresh and retry.',
            });
        }

        order = saved;

        // Return the coupon redemption to the pool.
        if (order.coupon?.couponId) {
          await couponService.releaseCoupon(order);
        }

        res.status(200).json({
            success: true,
            message: refundDecision.outcome === OUTCOME.AWAIT_APPROVAL
                ? "Order cancelled. Refund requires approval"
                : "Order cancelled successfully by partner",
            order,
            refundInfo: order.cancellation.refundStatus !== 'not_applicable'
                ? { status: order.cancellation.refundStatus, amount: order.cancellation.refundAmount }
                : null
        });

        // Send order cancelled email (fire-and-forget)
        if (order.user?.email) {
          const orderDetails = {
            orderId: order._id,
            items: order.items.map(item => ({
              name: item.foodItem?.name || 'Food Item',
              quantity: item.quantity,
              price: item.priceAtOrder
            })),
            totalAmount: order.pricing?.grandTotal || order.pricing?.totalAmount,
            reason: reason || 'Cancelled by food partner',
            cancelledBy: 'partner',
            refundStatus: order.cancellation.refundStatus,
            refundAmount: order.cancellation.refundAmount
          };
          emailService.sendOrderCancelledEmail(
            order.user.email,
            order.user.firstName,
            orderDetails
          ).catch(err => console.error('Failed to send order cancelled email:', err.message));
        }

    } catch (error) {
        console.error("Error cancelling order (partner):", error);
        serverError(res, error, 'Failed to cancel order');
    }
};

/**
 * A partner raises a cancellation request for an order it has already started
 * preparing. The order parks in 'cancel_requested' until an admin approves or
 * rejects it — the partner cannot cancel a food-in-progress order on its own.
 */
const partnerRequestCancel = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { reason, details } = req.body || {};

        const order = await orderModel.findOne({
            _id: orderId,
            'items.foodPartner': req.foodPartner._id
        })
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name price')
            .populate('items.foodPartner', 'companyName email');

        if (!order) {
            return res.status(404).json({ error: "Order not found or you don't have permission to cancel it" });
        }

        const decision = decideCancelRequest({ order, reason, details });
        if (!decision.allowed) {
            return res.status(decision.status).json({
                error: decision.message,
                code: decision.code
            });
        }

        // Park the order atomically. The policy check above already validated
        // the state we *read* — but between that read and a plain save() the
        // order could have been cancelled by the customer (or advanced by the
        // partner), and a stale save would resurrect those changes. The
        // precondition matches only the status we actually saw; anything else
        // loses the race and gets a conflict back.
        const requestedAt = new Date();
        const claimed = await orderModel.findOneAndUpdate(
            {
                _id: orderId,
                'items.foodPartner': req.foodPartner._id,
                // Policy guarantees this is 'preparing' or 'ready'; pinning the
                // exact value also means previousStatus is always truthful even
                // if the partner advanced the order mid-request.
                status: order.status
            },
            {
                $set: {
                    status: 'cancel_requested',
                    'statusTimestamps.cancelRequestedAt': requestedAt,
                    cancelRequest: {
                        requestedBy: 'partner',
                        reason: decision.reason,
                        details: decision.details,
                        requestedAt,
                        previousStatus: order.status,
                        status: 'pending'
                    }
                },
                $push: {
                    orderNotes: {
                        note: `Cancellation requested by partner. Awaiting admin review. Reason: ${decision.reason}`,
                        addedBy: 'partner'
                    }
                }
            },
            { new: true }
        );

        if (!claimed) {
            // Someone else moved the order first. Report what it is NOW, not
            // what it was when this request started.
            const current = await orderModel.findById(orderId).select('status').lean();
            const racedPending = current?.status === 'cancel_requested';
            return res.status(409).json({
                error: racedPending
                    ? 'A cancellation request is already awaiting review'
                    : `This order can no longer be sent for review. Current status: ${current?.status ?? 'unknown'}`,
                code: racedPending ? 'REQUEST_ALREADY_PENDING' : 'STATUS_NOT_ELIGIBLE'
            });
        }

        // Populate the claimed document so the caller sees the same shape as
        // every other order read.
        await Promise.all([
            claimed.populate('user', 'firstName lastName email mobile'),
            claimed.populate('items.foodItem', 'name price'),
            claimed.populate('items.foodPartner', 'companyName email'),
        ]);

        res.status(201).json({
            success: true,
            message: "Cancellation request submitted. An admin will review it shortly.",
            order: claimed,
            cancelRequest: claimed.cancelRequest
        });

    } catch (error) {
        console.error("Error requesting order cancellation (partner):", error);
        serverError(res, error, 'Failed to submit cancellation request');
    }
};

// DEV-ONLY: Manually update order status and send email (for testing after direct DB changes)
const devUpdateOrderStatusAndEmail = async (req, res) => {
  // Fail closed: blocked unless the environment explicitly declares itself a
  // throwaway dev context. Previously this allowed the request whenever
  // NODE_ENV was merely not 'production', which is the unset default.
  if (process.env.NODE_ENV !== 'development') {
    return res.status(403).json({ error: 'This endpoint is only available in development mode' });
  }
  
  try {
    const { orderId } = req.params;
    const { status } = req.body;

    if (!status || !ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ error: `Valid status required: ${ORDER_STATUSES.join(', ')}` });
    }

    const order = await orderModel.findById(orderId)
      .populate('user', 'firstName lastName email')
      .populate('items.foodPartner', 'companyName');

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Update status
    order.status = status;
    await order.save();

    // Send email if transitioning to 'ready'
    if (status === 'ready' && order.user?.email) {
      const partnerName = order.items[0]?.foodPartner?.companyName || 'FoodReel Partner';
      const orderDetails = {
        orderId: order._id,
        partnerName,
        estimatedDelivery: order.estimatedDeliveryTime
          ? new Date(order.estimatedDeliveryTime).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
          : 'Soon',
        trackingUrl: `${process.env.FRONTEND_URL}/order/tracking/${order._id}`
      };
      
      emailService.sendOrderShippedEmail(
        order.user.email,
        order.user.firstName,
        orderDetails
      )
        .then(() => console.log(`✅ Ready email sent to ${order.user.email}`))
        .catch(err => console.error('❌ Failed to send ready email:', err.message));
    }

    res.status(200).json({
      success: true,
      message: `Order status updated to ${status} and email sent if applicable`,
      order: {
        id: order._id,
        status: order.status
      }
    });

  } catch (error) {
    console.error('Dev update order status error:', error);
    serverError(res, error);
  }
};

const getPartnerOrderById = async (req, res) => {
    try {
        const { orderId } = req.params;

        const order = await orderModel
            .findOne({ _id: orderId, 'items.foodPartner': req.foodPartner._id })
            .populate('user', 'firstName lastName email mobile')
            .populate('items.foodItem', 'name description image video price currency preparationTime')
            .populate('items.foodPartner', 'companyName email mobile address');

        if (!order) {
            return res.status(404).json({ error: "Order not found or permission denied" });
        }

        // A mixed-partner order must not expose another vendor's items.
        const ownItems = (order.items || []).filter(
            item => item.foodPartner?._id?.toString() === req.foodPartner._id.toString()
        );

        res.status(200).json({
            message: "Order retrieved successfully",
            order: { ...order.toObject(), items: ownItems }
        });

    } catch (error) {
        console.error("Error getting partner order:", error);
        serverError(res, error, 'Failed to retrieve order');
    }
};

export default {
    createOrder,
    validateOrderCoupon,
    getUserOrders,
    getPartnerOrders,
    updateOrderStatus,
    getOrderById,
    getPartnerOrderById,
    getOrderStatistics,
    cancelOrder,
    partnerCancelOrder,
    partnerRequestCancel,
    devUpdateOrderStatusAndEmail
};