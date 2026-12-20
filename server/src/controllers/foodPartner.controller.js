import foodPartnerModel from "../models/foodPartner.Model.js";
import { serverError, serverFail } from "../utils/apiError.js";
import foodModel from "../models/food.model.js";
import reviewModel from "../models/review.model.js";
import bcrypt from 'bcrypt'
import { hashPassword as hashNewPassword, verifyPassword } from '../utils/password.js'
import jwt from 'jsonwebtoken'
import emailService from '../services/email.service.js';
import { authCookieOptions } from '../utils/cookies.js';
import { normalizeEmail, emailMatch } from '../utils/email.js';

// Account-enumeration guard - see register() below.
const PARTNER_REGISTER_TAKEN_MESSAGE =
    "Registration could not be completed with these details. If you already have an account, please log in instead."; 

async function register(req,res) {
    try{
        const {companyName,email,password,mobile,address,latitude,longitude} = req.body;
        
        // Convert mobile to number and validate
        const mobileNumber = parseInt(mobile);
        if (isNaN(mobileNumber)) {
            return res.status(400).json({error: "Invalid mobile number format"});
        }
        
        // Convert coordinates to numbers if provided
        const lat = latitude ? parseFloat(latitude) : null;
        const lng = longitude ? parseFloat(longitude) : null;
        
        const normalizedEmail = normalizeEmail(email);

        const isPartnerExist = await foodPartnerModel.findOne(emailMatch(normalizedEmail))
        if(isPartnerExist){
            return res.status(409).json({error: PARTNER_REGISTER_TAKEN_MESSAGE});
        }else{
            const hashPassword = await hashNewPassword(password);
            const foodPartner = await foodPartnerModel.create({
                companyName,
                email: normalizedEmail,
                mobile: mobileNumber,
                password: hashPassword,
                address,
                latitude: lat,
                longitude: lng
                // profileImage will be added later via profile update
            })
            const token = jwt.sign({id: foodPartner._id,email: foodPartner.email,tv: foodPartner.tokenVersion ?? 0},process.env.JWT_SECRET, { expiresIn: "7d" });
            res.cookie('partnerToken', token, authCookieOptions());
            res.status(201).json({
                message: "FoodPartner created successfully",
                _id: foodPartner._id,
                companyName: foodPartner.companyName,
                email: foodPartner.email,
                mobile: foodPartner.mobile
            })
        }
    }catch(error){
        console.error('Registration error:', error);
        if (error?.code === 11000) {
            return res.status(409).json({error: PARTNER_REGISTER_TAKEN_MESSAGE});
        }
        serverFail(res, error);
    }
}

async function login(req,res){
    try{
        const {email,password} = req.body;
        const normalizedEmail = normalizeEmail(email);
        
        // Validate input
        if (!normalizedEmail || !password) {
            return res.status(400).json({
                error: "Email and password are required"
            });
        }

        const foodPartner = await foodPartnerModel.findOne(emailMatch(normalizedEmail));
        if(!foodPartner){
            return res.status(400).json({
                error: "Invalid email or password"
            });
        }

        if (foodPartner.isBlocked) {
            return res.status(403).json({
                error: "Your account has been blocked. Please contact support."
            });
        }
        
        // Correct bcrypt.compare usage (returns Promise, no callback needed);
        // upgrades a legacy cost-10 hash on a successful match
        const isPasswordMatched = await verifyPassword(password, foodPartner.password, async (newHash) => {
            foodPartner.password = newHash;
            await foodPartner.save();
        });
        
        if(isPasswordMatched){
            const token = jwt.sign({ id: foodPartner._id, email: foodPartner.email, tv: foodPartner.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: "7d" });
            res.cookie('partnerToken', token, authCookieOptions());
            res.status(200).json({
                message: "FoodPartner logged in successfully",
                foodPartner: {
                    _id: foodPartner._id,
                    companyName: foodPartner.companyName,
                    email: foodPartner.email,
                    mobile: foodPartner.mobile
                }
            });
        } else {
            return res.status(400).json({
                error: "Invalid email or password"
            });
        }
    }catch(error){
        console.error('Login error:', error);
        res.status(500).json({ error: "Internal server error" });
    }  
}

async function logout(req, res) {
    try {
        const token = req.cookies?.partnerToken;
        if (token) {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            if (decoded?.id && decoded.purpose !== 'reset') {
                await foodPartnerModel.updateOne({ _id: decoded.id }, { $inc: { tokenVersion: 1 } });
            }
        }
    } catch {
        // Token already invalid/expired: nothing left to revoke.
    }
    res.clearCookie('partnerToken', authCookieOptions(0));
    res.status(200).json({message: "food partner logout successfully"})
}

async function check(req, res) {
    try {
        // If middleware passes, user is authenticated
        const foodPartner = await foodPartnerModel.findById(req.foodPartner._id).select('-password');
        
        if (!foodPartner) {
            return res.status(401).json({
                isAuthenticated: false,
                message: "Partner not found"
            });
        }

        res.status(200).json({
            isAuthenticated: true,
            foodPartner: {
                _id: foodPartner._id,
                companyName: foodPartner.companyName,
                email: foodPartner.email,
                mobile: foodPartner.mobile,
                address: foodPartner.address,
                bio: foodPartner.bio || "",
                profileImage: foodPartner.profileImage || null,
                verified: foodPartner.verified || false,
                followers: foodPartner.followersCount || 0,
                following: foodPartner.followingCount || 0
            }
        });
    } catch (error) {
        res.status(401).json({
            isAuthenticated: false,
            message: "Not authenticated"
        });
    }
}

// Get partner profile data
async function getProfile(req, res) {
    try {
        const partnerId = req.foodPartner._id;
        
        // Get partner data
        const partner = await foodPartnerModel.findById(partnerId).select('-password');
        if (!partner) {
            return res.status(404).json({ error: "Partner not found" });
        }

        // Get food items count and food items
        const foodItems = await foodModel.find({ 
            foodPartner: partnerId, 
            isActive: true 
        }).sort({ createdAt: -1 });

        // Update food items count
        await foodPartnerModel.findByIdAndUpdate(partnerId, {
            foodItemsCount: foodItems.length
        });

        // Format food items for frontend
        const formattedFoodItems = foodItems.map(item => ({
            id: item._id,
            name: item.name,
            image: item.image,
            video: item.video,
            likeCount: item.likeCount || 0,
            commentCount: item.commentCount || 0,
            type: item.type,
            duration: item.duration,
            description: item.description,
            tags: item.tags || []
        }));

        // console.log('Formatted food items:', formattedFoodItems);

        res.status(200).json({
            partner: {
                companyName: partner.companyName,
                username: partner.username || `@${partner.companyName.toLowerCase().replace(/\s+/g, '_')}`,
                email: partner.email,
                phone: partner.mobile ? `+91 ${partner.mobile}` : "",//+91 is default country code It will use for my contry india
                address: partner.address,
                bio: partner.bio || "",
                followers: partner.followersCount,
                foodItems: partner.foodItemsCount,
                following: partner.followingCount,
                verified: partner.verified,
                profileImage: partner.profileImage || null
            },
            foodItems: formattedFoodItems
        });
    } catch (error) {
        console.error('Get profile error:', error);
        serverError(res, error);
    }
}

// Update partner bio
async function updateBio(req, res) {
    try {
        const partnerId = req.foodPartner._id;
        const { bio } = req.body;

        if (bio && bio.length > 300) {
            return res.status(400).json({ error: "Bio cannot exceed 300 characters" });
        }

        const updatedPartner = await foodPartnerModel.findByIdAndUpdate(
            partnerId,
            { bio: bio || "" },
            { new: true }
        ).select('-password');

        res.status(200).json({
            message: "Bio updated successfully",
            bio: updatedPartner.bio
        });
    } catch (error) {
        console.error('Update bio error:', error);
        serverError(res, error);
    }
}

// Get partner reviews
async function getReviews(req, res) {
    try {
        const partnerId = req.foodPartner._id;
        
        const reviews = await reviewModel.find({ 
            foodPartner: partnerId, 
            isActive: true,
            status: 'approved'
        })
        .populate('user', 'firstName lastName username profileImage')
        .populate('foodItem', 'name')
        .sort({ createdAt: -1 });

        const formattedReviews = reviews.map(review => ({
            id: review._id,
            user: {
                name: [review.user?.firstName, review.user?.lastName].filter(Boolean).join(' ') || review.user?.username || "Anonymous User",
                profileImage: review.user?.profileImage || "/api/placeholder/40/40"
            },
            rating: review.rating,
            comment: review.comment,
            foodItem: review.foodItem?.name || "General Review",
            createdAt: review.createdAt,
            helpful: review.helpfulCount,
            verified: review.isVerifiedPurchase,
            response: review.response?.text || null,
            images: review.images || []
        }));

        res.status(200).json({
            reviews: formattedReviews,
            totalReviews: reviews.length,
            averageRating: reviews.length > 0 
                ? (reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length).toFixed(1)
                : 0
        });
    } catch (error) {
        console.error('Get reviews error:', error);
        serverError(res, error);
    }
}

export default {
    register,
    login,
    logout,
    check,
    getProfile,
    updateBio,
    getReviews
}
