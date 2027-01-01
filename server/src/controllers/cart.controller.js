import cartModel from '../models/cart.model.js';
import foodModel from '../models/food.model.js';
import orderModel from '../models/order.model.js';
import userModel from '../models/user.Model.js';
import paymentService from '../services/payment.service.js';
import couponService from '../services/coupon.service.js';
import { runWithTransaction } from '../services/transactionSupport.js';

// Get user's cart
const getCart = async (req, res) => {
    try {
        const userId = req.user._id;

        let cart = await cartModel
            .findOne({ user: userId })
            .populate({
                path: 'items.foodItem',
                select: 'name description image video price currency postType isAvailable'
            })
            .populate({
                path: 'items.foodPartner',
                select: 'companyName'
            })
            .populate('activeRestaurant', 'companyName');

        if (!cart) {
            // Create empty cart if doesn't exist
            cart = await cartModel.create({ user: userId, items: [] });
        }

        // Calculate totals before returning
        const totals = await calculateCartTotals(cart);
        if (totals.couponCleared) await cart.save();

        res.status(200).json({
            success: true,
            cart,
            ...(totals.couponMessage ? { couponNotice: totals.couponMessage } : {})
        });
    } catch (error) {
        console.error('Error getting cart:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to get cart',
        });
    }
};

// Add item to cart
const addToCart = async (req, res) => {
    try {
        const userId = req.user._id;
        const { foodItemId, quantity = 1, specialInstructions } = req.body;

        const normalizedQty = Number.parseInt(quantity, 10);
        if (!Number.isFinite(normalizedQty) || normalizedQty <= 0 || normalizedQty > 99) {
            return res.status(400).json({
                success: false,
                error: 'Quantity must be between 1 and 99'
            });
        }

        const instructions =
            typeof specialInstructions === 'string' && specialInstructions.trim()
                ? specialInstructions.trim().slice(0, 200)
                : undefined;

        if (!foodItemId) {
            return res.status(400).json({
                success: false,
                error: 'Food item ID is required'
            });
        }

        // Get food item details
        const foodItem = await foodModel.findById(foodItemId).populate('foodPartner');
        
        if (!foodItem) {
            return res.status(404).json({
                success: false,
                error: 'Food item not found'
            });
        }

        // Validate item is orderable
        if (foodItem.postType !== 'food') {
            return res.status(400).json({
                success: false,
                error: 'This item is not available for ordering'
            });
        }

        // Check availability
        if (!foodItem.isAvailable) {
            return res.status(400).json({
                success: false,
                error: `${foodItem.name} is currently unavailable`
            });
        }

        // Check price
        if (!foodItem.price || foodItem.price <= 0) {
            return res.status(400).json({
                success: false,
                error: `${foodItem.name} has no valid price`
            });
        }

        // Get or create cart
        let cart = await cartModel.findOne({ user: userId });
        
        if (!cart) {
            cart = await cartModel.create({ 
                user: userId, 
                items: [],
                activeRestaurant: foodItem.foodPartner._id
            });
        }

        // Check if cart has items from different restaurant
        if (cart.items.length > 0 && cart.activeRestaurant && 
            cart.activeRestaurant.toString() !== foodItem.foodPartner._id.toString()) {
            return res.status(409).json({
                success: false,
                error: 'Cart contains items from a different restaurant',
                code: 'DIFFERENT_RESTAURANT',
                currentRestaurant: cart.activeRestaurant,
                newRestaurant: foodItem.foodPartner._id,
                message: 'Your cart contains items from another restaurant. Would you like to clear your cart and add this item?'
            });
        }

        const existingLine = cart.items.find(
            (item) => item.foodItem.toString() === foodItem._id.toString()
        );
        if (existingLine && existingLine.quantity + normalizedQty > 99) {
            return res.status(400).json({
                success: false,
                error: 'Quantity must be between 1 and 99'
            });
        }

        // Atomic line-item mutation. If line already exists, increment quantity.
        const lineMatch = { _id: cart._id, 'items.foodItem': foodItem._id };
        const incrementLine = {
            $inc: { 'items.$.quantity': normalizedQty },
            $set: { 'items.$.priceAtAdd': foodItem.price }
        };
        if (instructions !== undefined) {
            incrementLine.$set['items.$.specialInstructions'] = instructions;
        }

        let updated = await cartModel.findOneAndUpdate(lineMatch, incrementLine, { new: true });

        if (!updated) {
            updated = await cartModel.findOneAndUpdate(
                {
                    _id: cart._id,
                    'items.foodItem': { $ne: foodItem._id },
                    // Reject the push if a concurrent add claimed the cart for another restaurant (closes the check-then-push race).
                    $or: [
                        { activeRestaurant: null },
                        { activeRestaurant: foodItem.foodPartner._id }
                    ]
                },
                {
                    $push: {
                        items: {
                            foodItem: foodItem._id,
                            quantity: normalizedQty,
                            priceAtAdd: foodItem.price,
                            foodPartner: foodItem.foodPartner._id,
                            specialInstructions: instructions,
                            addedAt: new Date()
                        }
                    }
                },
                { new: true }
            );
            if (updated && updated.items.length === 1) {
                // First item wins the active restaurant (only if still unset)
                await cartModel.updateOne(
                    { _id: cart._id, activeRestaurant: null },
                    { $set: { activeRestaurant: foodItem.foodPartner._id } }
                );
            }
        }

        if (!updated) {
            // Either the line was added concurrently, or another restaurant's item won the activeRestaurant race - re-check before proceeding.
            cart = await cartModel.findOne({ user: userId });
            if (!cart) {
                return res.status(404).json({ success: false, error: 'Cart not found' });
            }
            if (cart.items.length > 0 && cart.activeRestaurant &&
                cart.activeRestaurant.toString() !== foodItem.foodPartner._id.toString()) {
                return res.status(409).json({
                    success: false,
                    error: 'Cart contains items from a different restaurant',
                    code: 'DIFFERENT_RESTAURANT',
                    currentRestaurant: cart.activeRestaurant,
                    newRestaurant: foodItem.foodPartner._id,
                    message: 'Your cart contains items from another restaurant. Would you like to clear your cart and add this item?'
                });
            }
            updated = await cartModel.findOneAndUpdate(lineMatch, incrementLine, { new: true });
        }

        cart = updated ?? (await cartModel.findOne({ user: userId }));
        if (!cart) {
            return res.status(404).json({ success: false, error: 'Cart not found' });
        }

        // Calculate totals
        const totals = await calculateCartTotals(cart);
        await cart.save();

        // Populate and return
        await cart.populate([
            { path: 'items.foodItem', select: 'name description image video price currency postType isAvailable' },
            { path: 'items.foodPartner', select: 'companyName' },
            { path: 'activeRestaurant', select: 'companyName' }
        ]);

        res.status(200).json({
            success: true,
            message: `Added ${foodItem.name} to cart`,
            cart,
            ...(totals.couponMessage ? { couponNotice: totals.couponMessage } : {})
        });

    } catch (error) {
        console.error('Error adding to cart:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to add item to cart',
        });
    }
};

// Update item quantity
const updateQuantity = async (req, res) => {
    try {
        const userId = req.user._id;
        const { itemId } = req.params;
        const { quantity } = req.body;

        const normalizedQty = Number.parseInt(quantity, 10);
        if (!Number.isFinite(normalizedQty) || normalizedQty < 0 || normalizedQty > 99) {
            return res.status(400).json({
                success: false,
                error: 'Quantity must be between 0 and 99'
            });
        }

        let cart = await cartModel.findOne({ user: userId });

        if (!cart) {
            return res.status(404).json({
                success: false,
                error: 'Cart not found'
            });
        }

        const itemIndex = cart.items.findIndex(
            item => item._id.toString() === itemId
        );

        if (itemIndex === -1) {
            return res.status(404).json({
                success: false,
                error: 'Item not found in cart'
            });
        }

        // Atomic per-line update instead of read-modify-save
        if (normalizedQty === 0) {
            // Remove item if quantity is 0
            cart = await cartModel.findOneAndUpdate(
                { user: userId, 'items._id': itemId },
                { $pull: { items: { _id: itemId } } },
                { new: true }
            );
            if (cart && cart.items.length === 0) {
                cart.activeRestaurant = null;
            }
        } else {
            cart = await cartModel.findOneAndUpdate(
                { user: userId, 'items._id': itemId },
                { $set: { 'items.$.quantity': normalizedQty } },
                { new: true }
            );
        }

        if (!cart) {
            // Item disappeared between the existence check and the update
            return res.status(404).json({
                success: false,
                error: 'Item not found in cart'
            });
        }

        const totals = await calculateCartTotals(cart);
        await cart.save();

        await cart.populate([
            { path: 'items.foodItem', select: 'name description image video price currency postType isAvailable' },
            { path: 'items.foodPartner', select: 'companyName' },
            { path: 'activeRestaurant', select: 'companyName' }
        ]);

        res.status(200).json({
            success: true,
            message: 'Cart updated',
            cart,
            ...(totals.couponMessage ? { couponNotice: totals.couponMessage } : {})
        });

    } catch (error) {
        console.error('Error updating cart:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to update cart',
        });
    }
};

// Remove item from cart
const removeItem = async (req, res) => {
    try {
        const userId = req.user._id;
        const { itemId } = req.params;

        const existing = await cartModel.findOne({ user: userId });

        if (!existing) {
            return res.status(404).json({
                success: false,
                error: 'Cart not found'
            });
        }

        const hadItem = existing.items.some(item => item._id.toString() === itemId);
        if (!hadItem) {
            return res.status(404).json({
                success: false,
                error: 'Item not found in cart'
            });
        }

        // Atomic remove
        const cart = await cartModel.findOneAndUpdate(
            { user: userId, 'items._id': itemId },
            { $pull: { items: { _id: itemId } } },
            { new: true }
        );

        if (!cart) {
            return res.status(404).json({
                success: false,
                error: 'Item not found in cart'
            });
        }

        // Clear active restaurant if cart is empty
        if (cart.items.length === 0) {
            cart.activeRestaurant = null;
        }

        const totals = await calculateCartTotals(cart);
        await cart.save();

        await cart.populate([
            { path: 'items.foodItem', select: 'name description image video price currency postType isAvailable' },
            { path: 'items.foodPartner', select: 'companyName' },
            { path: 'activeRestaurant', select: 'companyName' }
        ]);

        res.status(200).json({
            success: true,
            message: 'Item removed from cart',
            cart,
            ...(totals.couponMessage ? { couponNotice: totals.couponMessage } : {})
        });

    } catch (error) {
        console.error('Error removing item:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to remove item',
        });
    }
};

// Clear entire cart
const clearCart = async (req, res) => {
    try {
        const userId = req.user._id;

        const cart = await cartModel.findOne({ user: userId });

        if (!cart) {
            return res.status(404).json({
                success: false,
                error: 'Cart not found'
            });
        }

        cart.items = [];
        cart.activeRestaurant = null;
        cart.totals = {
            itemsTotal: 0,
            deliveryFee: 0,
            platformFee: 0,
            taxes: 0,
            discount: 0,
            grandTotal: 0
        };
        cart.appliedPromo = undefined;

        await cart.save();

        res.status(200).json({
            success: true,
            message: 'Cart cleared',
            cart
        });

    } catch (error) {
        console.error('Error clearing cart:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to clear cart',
        });
    }
};

// Apply a promo code to the cart
const applyCoupon = async (req, res) => {
    try {
        const userId = req.user._id;
        const code = couponService.normalizeCode(req.body?.code);

        if (!code) {
            return res.status(400).json({
                success: false,
                code: 'COUPON_REQUIRED',
                error: 'Enter a promo code.'
            });
        }

        const cart = await cartModel.findOne({ user: userId });
        if (!cart || cart.items.length === 0) {
            return res.status(400).json({
                success: false,
                code: 'CART_EMPTY',
                error: 'Add items to your cart before applying a promo code.'
            });
        }

        if (!cart.activeRestaurant) {
            return res.status(400).json({
                success: false,
                code: 'CART_NO_RESTAURANT',
                error: 'Your cart has no restaurant assigned yet.'
            });
        }

        const items = cart.items.map((item) => ({
            foodItemId: item.foodItem?._id || item.foodItem,
            quantity: item.quantity,
            price: item.priceAtAdd
        }));

        const validation = await couponService.validateCoupon({
            code,
            userId,
            partnerId: cart.activeRestaurant,
            items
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

        cart.appliedPromo = {
            couponId: validation.coupon._id,
            code: validation.coupon.code,
            discountType: validation.coupon.discountType,
            discountAmount: validation.discountAmount,
            eligibleTotal: validation.eligibleTotal,
            eligibleQuantity: validation.eligibleQuantity
        };

        await calculateCartTotals(cart);
        await cart.save();

        await cart.populate([
            { path: 'items.foodItem', select: 'name description image video price currency postType isAvailable' },
            { path: 'items.foodPartner', select: 'companyName' },
            { path: 'activeRestaurant', select: 'companyName' }
        ]);

        res.status(200).json({
            success: true,
            message: `Promo code ${validation.coupon.code} applied — you saved ₹${validation.discountAmount}.`,
            cart,
            coupon: {
                code: validation.coupon.code,
                discountType: validation.coupon.discountType,
                discountAmount: validation.discountAmount,
                eligibleTotal: validation.eligibleTotal,
                eligibleQuantity: validation.eligibleQuantity,
                scoped: validation.scoped,
                ineligibleItems: validation.ineligibleItems
            }
        });
    } catch (error) {
        console.error('Error applying coupon:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to apply promo code'
        });
    }
};

// Remove the applied promo code from the cart
const removeCoupon = async (req, res) => {
    try {
        const userId = req.user._id;
        const cart = await cartModel.findOne({ user: userId });

        if (!cart) {
            return res.status(404).json({
                success: false,
                error: 'Cart not found'
            });
        }

        cart.appliedPromo = undefined;
        await calculateCartTotals(cart);
        await cart.save();

        await cart.populate([
            { path: 'items.foodItem', select: 'name description image video price currency postType isAvailable' },
            { path: 'items.foodPartner', select: 'companyName' },
            { path: 'activeRestaurant', select: 'companyName' }
        ]);

        res.status(200).json({
            success: true,
            message: 'Promo code removed',
            cart
        });
    } catch (error) {
        console.error('Error removing coupon:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to remove promo code'
        });
    }
};

// Validate cart (check prices, availability)
const validateCart = async (req, res) => {
    try {
        const userId = req.user._id;

        const cart = await cartModel
            .findOne({ user: userId })
            .populate('items.foodItem')
            .populate('activeRestaurant', 'companyName profileImage');

        if (!cart) {
            return res.status(200).json({
                success: true,
                valid: true,
                issues: []
            });
        }

        const deadIssues = pruneDeletedItems(cart);
        if (deadIssues.length) await cart.save();

        if (cart.items.length === 0) {
            return res.status(200).json({
                success: true,
                valid: deadIssues.length === 0,
                issues: deadIssues
            });
        }

        const issues = [...deadIssues, ...auditCartIssues(cart)];

        // Keep totals in sync even when no issues
        const totals = await calculateCartTotals(cart);
        await cart.save();

        res.status(200).json({
            success: true,
            valid: issues.length === 0,
            issues,
            cart,
            ...(totals.couponMessage ? { couponNotice: totals.couponMessage } : {})
        });

    } catch (error) {
        console.error('Error validating cart:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to validate cart',
        });
    }
};

// Checkout - convert cart to order
const checkout = async (req, res) => {
    try {
        const userId = req.user._id;
        const { deliveryAddress, paymentMethod = 'cod', specialInstructions } = req.body;

        if (!deliveryAddress || typeof deliveryAddress !== 'object') {
            return res.status(400).json({
                success: false,
                error: 'Delivery address is required'
            });
        }

        // Same contract as POST /api/orders - validate here so a bad payload
        // is a 400, not a Mongoose ValidationError escaping as a 500.
        const { fullName, phone, addressLine1, city, state, pincode } = deliveryAddress;
        if (!fullName || !phone || !addressLine1 || !city || !state || !pincode) {
            return res.status(400).json({
                success: false,
                error: 'Complete delivery address is required (fullName, phone, addressLine1, city, state, pincode)'
            });
        }
        if (!/^0?[6-9]\d{9}$/.test(String(phone).trim())) {
            return res.status(400).json({
                success: false,
                error: 'Phone must be a valid 10-digit Indian mobile number'
            });
        }
        if (!['razorpay', 'cod'].includes(paymentMethod)) {
            return res.status(400).json({ success: false, error: `Invalid payment method: ${paymentMethod}` });
        }

        // Get cart
        const cart = await cartModel
            .findOne({ user: userId })
            .populate('items.foodItem');

        if (!cart || cart.items.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Cart is empty'
            });
        }

        // Deleted food items can never be ordered - drop them before audit so a single deleted item does not block checkout forever.
        const deadIssues = pruneDeletedItems(cart);
        if (deadIssues.length) await cart.save();

        if (cart.items.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Cart is empty'
            });
        }

        // Validate cart before checkout (handles price changes too)
        const appliedCode = cart.appliedPromo?.code || null;
        const issues = [...deadIssues, ...auditCartIssues(cart)];
        await calculateCartTotals(cart);
        await cart.save();

        if (issues.length > 0) {
            return res.status(400).json({
                success: false,
                error: 'Cart validation failed',
                issues
            });
        }

        // The code was valid when it was applied but is not valid now (expired,
        // exhausted, or the cart dropped below its minimum)
        if (appliedCode && !cart.appliedPromo) {
            return res.status(409).json({
                success: false,
                code: 'COUPON_INVALID',
                error: 'Your promo code is no longer valid. It has been removed from the cart — review the new total and try again.'
            });
        }

        // Create the order directly from the audited cart
        const orderData = {
            user: userId,
            items: cart.items.map(item => ({
                foodItem: item.foodItem._id,
                quantity: item.quantity,
                priceAtOrder: item.priceAtAdd,
                foodPartner: item.foodPartner
            })),
            currency: 'INR',
            deliveryAddress,
            specialInstructions: specialInstructions || '',
            estimatedDeliveryTime: new Date(Date.now() + 45 * 60 * 1000), // 45 mins
            orderSource: 'cart',
            pricing: {
                itemPrice: cart.totals.itemsTotal,
                deliveryFee: cart.totals.deliveryFee,
                platformFee: cart.totals.platformFee,
                taxes: { gst: cart.totals.taxes, total: cart.totals.taxes },
                discount: cart.totals.discount,
                totalAmount: cart.totals.grandTotal
            },
            status: 'pending',
            paymentDetails: {
                method: paymentMethod,
                status: 'pending'
            },
            orderNotes: [{
                note: `Order placed with ${cart.items.length} items from cart`,
                addedBy: 'system'
            }]
        };

        if (cart.appliedPromo?.couponId) {
            orderData.coupon = {
                couponId: cart.appliedPromo.couponId,
                code: cart.appliedPromo.code,
                discountType: cart.appliedPromo.discountType,
                discountAmount: cart.appliedPromo.discountAmount,
                eligibleTotal: cart.appliedPromo.eligibleTotal,
                eligibleQuantity: cart.appliedPromo.eligibleQuantity
            };
        }

        // Atomically claim and clear the cart BEFORE creating the order so two
        // concurrent checkout requests with different idempotency keys cannot
        // both read the same cart and create duplicate orders.
        const claimedCartSnapshot = {
            items: cart.items.map(item => ({
                foodItem: item.foodItem._id,
                foodPartner: item.foodPartner,
                quantity: item.quantity,
                priceAtAdd: item.priceAtAdd,
                addedAt: item.addedAt
            })),
            activeRestaurant: cart.activeRestaurant,
            totals: { ...(cart.totals?.toObject ? cart.totals.toObject() : cart.totals) },
            appliedPromo: cart.appliedPromo?.toObject ? cart.appliedPromo.toObject() : cart.appliedPromo
        };

        const expectedItemFilters = claimedCartSnapshot.items.map((item) => ({
            items: {
                $elemMatch: {
                    foodItem: item.foodItem,
                    quantity: item.quantity,
                    priceAtAdd: item.priceAtAdd
                }
            }
        }));

        const claimFilter = {
            _id: cart._id,
            user: userId,
            items: { $size: claimedCartSnapshot.items.length },
            $and: expectedItemFilters
        };
        const clearCartUpdate = {
            $set: {
                items: [],
                activeRestaurant: null,
                totals: {
                    itemsTotal: 0,
                    deliveryFee: 0,
                    platformFee: 0,
                    taxes: 0,
                    discount: 0,
                    grandTotal: 0
                }
            },
            $unset: { appliedPromo: '' }
        };

        // Claim the cart and create the order in one transaction where supported
        // so a failure/crash cannot lose the cart or leave a duplicate claim.
        let newOrder;
        try {
            newOrder = await runWithTransaction(async (session) => {
                const emptiedCart = await cartModel.findOneAndUpdate(
                    claimFilter,
                    clearCartUpdate,
                    session ? { new: true, session } : { new: true }
                );

                if (!emptiedCart) {
                    throw Object.assign(
                        new Error('Your cart changed while checking out. Please review it and try again.'),
                        { status: 409, code: 'CART_CHANGED' }
                    );
                }

                if (session) {
                    const [created] = await orderModel.create([orderData], { session });
                    return created;
                }
                return orderModel.create(orderData);
            });
        } catch (createErr) {
            if (createErr?.status === 409 && createErr?.code === 'CART_CHANGED') {
                return res.status(409).json({
                    success: false,
                    code: 'CART_CHANGED',
                    error: createErr.message
                });
            }
            // Standalone-database fallback (no transaction): restore the cart
            // when it is still empty after the failed order insert.
            await cartModel.updateOne(
                { _id: cart._id, user: userId, items: { $size: 0 } },
                {
                    $set: {
                        items: claimedCartSnapshot.items,
                        activeRestaurant: claimedCartSnapshot.activeRestaurant,
                        totals: claimedCartSnapshot.totals,
                        ...(claimedCartSnapshot.appliedPromo ? { appliedPromo: claimedCartSnapshot.appliedPromo } : {})
                    }
                }
            ).catch((restoreErr) => {
                console.error(`[req:${req.id}] Failed to restore cart after checkout error:`, restoreErr.message);
            });
            throw createErr;
        }

        // Post-order bookkeeping is strictly non-fatal: once the order exists,
        // returning 500 would release the idempotency key and invite duplicates.
        if (paymentMethod === 'cod' && newOrder.coupon?.couponId) {
            try {
                const consumed = await couponService.consumeCoupon(newOrder);
                if (!consumed.ok) {
                    console.error(`[req:${req.id}] Coupon consume failed for order ${newOrder._id}: ${consumed.code}`);
                }
            } catch (couponErr) {
                console.error(`[req:${req.id}] Coupon consume error for order ${newOrder._id}:`, couponErr.message);
            }
        }

        try {
            await userModel.findByIdAndUpdate(
                userId,
                { $push: { orderHistory: newOrder._id } }
            );
        } catch (histErr) {
            console.error(`[req:${req.id}] Failed to append order ${newOrder._id} to user history:`, histErr.message);
        }

        try {
            await newOrder.populate([
                { path: 'user', select: 'firstName lastName email mobile' },
                { path: 'items.foodItem', select: 'name description image video price currency preparationTime postType' },
                { path: 'items.foodPartner', select: 'companyName email mobile address' }
            ]);
        } catch (popErr) {
            console.error(`[req:${req.id}] Failed to populate order ${newOrder._id}:`, popErr.message);
        }

        res.status(201).json({
            success: true,
            message: 'Order created successfully',
            order: newOrder,
            orderId: newOrder._id
        });

    } catch (error) {
        console.error('Error during checkout:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to process checkout',

        });
    }
};

// Helper function to calculate cart totals. Re-validates any applied coupon so
// the discount shown is always the discount the server will actually honour.
async function calculateCartTotals(cart) {
    let itemsTotal = 0;

    // Calculate items total
    for (const item of cart.items) {
        itemsTotal += item.priceAtAdd * item.quantity;
    }
    itemsTotal = Math.round(itemsTotal * 100) / 100;

    let discount = 0;
    let couponCleared = false;
    let couponMessage = null;

    if (cart.appliedPromo?.code && itemsTotal > 0) {
        const resolved = await couponService.resolveCartDiscount(cart);
        if (resolved.ok) {
            discount = resolved.discount;
        } else {
            couponCleared = true;
            couponMessage = resolved.message || 'Your promo code was removed because it is no longer valid.';
            cart.appliedPromo = undefined;
        }
    } else if (cart.appliedPromo?.code && itemsTotal <= 0) {
        couponCleared = true;
        couponMessage = 'Your promo code was removed because the cart is empty.';
        cart.appliedPromo = undefined;
    }

    // Calculate fees using payment service
    const pricing = paymentService.calculatePricing(itemsTotal, 1, 0, discount);

    cart.totals = {
        itemsTotal: pricing.itemPrice,
        deliveryFee: pricing.deliveryFee,
        platformFee: pricing.platformFee,
        taxes: pricing.taxes.gst,
        discount: pricing.discount || 0,
        grandTotal: pricing.totalAmount
    };

    return { ...cart.totals, couponCleared, couponMessage };
}

// Lines whose food item was deleted can never be ordered or re-priced - drop
// them and report once so checkout is not blocked forever. Run after populate.
function pruneDeletedItems(cart) {
    const dead = cart.items.filter((item) => !item.foodItem);
    if (!dead.length) return [];
    cart.items = cart.items.filter((item) => item.foodItem);
    return dead.map((item) => ({
        itemId: item._id,
        type: 'NOT_FOUND',
        message: 'Item no longer exists'
    }));
}

// Shared cart audit to surface availability/price issues and keep prices fresh
export function auditCartIssues(cart) {
    const issues = [];

    for (const item of cart.items) {
        const foodItem = item.foodItem;

        if (!foodItem) {
            issues.push({
                itemId: item._id,
                type: 'NOT_FOUND',
                message: 'Item no longer exists'
            });
            continue;
        }

        // Match POST /api/orders: 
        if (foodItem.postType !== 'food' || foodItem.isActive === false) {
            issues.push({
                itemId: item._id,
                name: foodItem.name,
                type: 'UNAVAILABLE',
                message: `${foodItem.name} is currently unavailable`
            });
            continue;
        }

        if (!foodItem.isAvailable) {
            issues.push({
                itemId: item._id,
                name: foodItem.name,
                type: 'UNAVAILABLE',
                message: `${foodItem.name} is currently unavailable`
            });
        }

        if (typeof foodItem.price === 'number' && foodItem.price !== item.priceAtAdd) {
            issues.push({
                itemId: item._id,
                foodItemId: foodItem._id,
                name: foodItem.name,
                type: 'PRICE_CHANGE',
                oldPrice: item.priceAtAdd,
                newPrice: foodItem.price,
                message: `Price changed from ₹${item.priceAtAdd} to ₹${foodItem.price}`
            });

            item.priceAtAdd = foodItem.price;
        }
    }

    return issues;
}

export default {
    getCart,
    addToCart,
    updateQuantity,
    removeItem,
    clearCart,
    applyCoupon,
    removeCoupon,
    validateCart,
    checkout
};
