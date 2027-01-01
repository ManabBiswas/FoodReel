import userModel from "../models/user.Model.js";
import orderModel from "../models/order.model.js";
import adminModel from "../models/admin.model.js";
import foodPartnerModel from "../models/foodPartner.Model.js";
import bcrypt from "bcrypt";
import { hashPassword as hashNewPassword, verifyPassword, hashCostOf } from "../utils/password.js";
import jwt from "jsonwebtoken";
import emailService from "../services/email.service.js";
import storageService from "../services/storage.service.js";
import { authCookieOptions } from "../utils/cookies.js";
import { timingSafeStringEqual } from "../utils/secureCompare.js";
import { serverFail, serverError } from "../utils/apiError.js";
import { normalizeEmail, emailMatch } from "../utils/email.js";

const REGISTER_TAKEN_MESSAGE =
    "Registration could not be completed with these details. If you already have an account, please log in or reset your password.";

// Logout must revoke, not just clear the cookie: a copied token would otherwise stay valid for its full 7-day life. Bumping tokenVersion kills every outstanding token for the account. Best-effort by design — logout itself must never fail because the revocation write did.
const revokeSession = async (model, token) => {
    if (!token) return;
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded?.id && decoded.purpose !== 'reset') {
            await model.updateOne({ _id: decoded.id }, { $inc: { tokenVersion: 1 } });
        }
    } catch {
        // Token already invalid/expired: nothing left to revoke.
    }
};

async function register(req, res) {
    try {
        const { firstName, lastName, email, password, mobile } = req.body;
        const normalizedEmail = normalizeEmail(email);

        // Validate required fields
        if (!firstName || !lastName || !normalizedEmail || !password) {
            return res.status(400).json({
                error: "First name, last name, email, and password are required"
            });
        }

        const isUserExist = await userModel.findOne(emailMatch(normalizedEmail));
        if (isUserExist) {
            return res.status(409).json({ error: REGISTER_TAKEN_MESSAGE });
        }

        const hashPassword = await hashNewPassword(password);

        const userData = {
            firstName,
            lastName,
            email: normalizedEmail,
            password: hashPassword,
            mobile
        };

        const user = await userModel.create(userData);

        // Handle profile image if uploaded — store an ImageKit URL, not a
        // 2 MB Buffer inside the MongoDB document.
        if (req.file) {
            try {
                const uploaded = await storageService.uploadFile(
                    req.file.buffer,
                    `profile-${user._id}`,
                    req.file.mimetype
                );
                await userModel.findByIdAndUpdate(user._id, { profileImage: uploaded.url });
                user.profileImage = uploaded.url;
            } catch (err) {
                console.error('Profile image upload failed:', err.message);
                // Continue without the image rather than failing registration.
            }
        }

        const token = jwt.sign({ id: user._id, email: user.email, tv: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: "7d" });
        res.cookie("userToken", token, authCookieOptions());

        res.status(201).json({
            message: "User created successfully",
            user: {
                _id: user._id,
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                mobile: user.mobile,
                profileImage: user.profileImage || null
            }
        });

        // Send welcome email (fire-and-forget)
        emailService.sendWelcomeEmail(user.email, user.firstName)
            .catch(err => console.error('Failed to send welcome email:', err.message));

        // console.log("User created successfully", user);
    } catch (error) {
        console.error('Registration error:', error);
        if (error?.code === 11000) {
            return res.status(409).json({ error: REGISTER_TAKEN_MESSAGE });
        }
        serverFail(res, error);
    }
}

async function login(req, res) {
    try {
        const { email, password } = req.body;
        const normalizedEmail = normalizeEmail(email);

        // Validate input
        if (!normalizedEmail || !password) {
            return res.status(400).json({
                error: "Email and password are required"
            });
        }

        const user = await userModel.findOne(emailMatch(normalizedEmail));
        if (!user) {
            return res.status(400).json({
                error: "Invalid email or password"
            });
        }

        if (user.isBlocked) {
            return res.status(403).json({
                error: "Your account has been blocked. Please contact support."
            });
        }

        // Compare password (upgrades a legacy cost-10 hash on success)
        const isPasswordMatched = await verifyPassword(password, user.password, async (newHash) => {
            user.password = newHash;
            await user.save();
        });

        if (isPasswordMatched) {
            const token = jwt.sign({ id: user._id, email: user.email, tv: user.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: "7d" });
            res.cookie('userToken', token, authCookieOptions());

            res.status(200).json({
                message: "User logged in successfully",
                user: {
                    _id: user._id,
                    firstName: user.firstName,
                    lastName: user.lastName,
                    email: user.email,
                    mobile: user.mobile
                }
            });
        } else {
            return res.status(400).json({
                error: "Invalid email or password"
            });
        }
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: "Internal server error" });
    }
}

async function getProfile(req, res) {
    try {
        const userId = req.user._id;
        
        // Populate savedFoods and savedPosts with actual data
        const user = await userModel.findById(userId)
            .populate({
                path: 'savedFoods',
                select: 'name description image video price isAvailable type'
            })
            .populate({
                path: 'savedPosts',
                select: 'title description image video type postedBy createdAt likeCount commentCount',
                populate: {
                    path: 'postedBy',
                    select: 'firstName lastName profileImage'
                }
            });
        
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }
        
        res.status(200).json({
            _id: user._id,
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            mobile: user.mobile,
            bio: user.bio || '',
            dateOfBirth: user.dateOfBirth,
            address: user.address,
            preferences: user.preferences,
            isEmailVerified: user.isEmailVerified,
            isMobileVerified: user.isMobileVerified,
            profileImage: user.profileImage || null,
            savedFoods: user.savedFoods || [],
            savedPosts: user.savedPosts || [],
            followersCount: user.followersCount || 0,
            followingCount: user.followingCount || 0,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt
        });
    } catch (error) {
        serverError(res, error, 'Failed to load profile');
    }
}

async function updateProfile(req, res) {
    try {
        const userId = req.user._id;
        const { firstName, lastName, mobile, bio } = req.body;

        // Build update object with only provided fields
        const updateData = {};
        if (firstName) updateData.firstName = firstName;
        if (lastName) updateData.lastName = lastName;
        if (mobile) updateData.mobile = mobile;
        if (bio !== undefined) updateData.bio = String(bio ?? '').slice(0, 150); // Limit to 150 chars

        // Handle profile image if uploaded — store an ImageKit URL, not a Buffer.
        if (req.file) {
            try {
                const uploaded = await storageService.uploadFile(
                    req.file.buffer,
                    `profile-${userId}`,
                    req.file.mimetype
                );
                updateData.profileImage = uploaded.url;
            } catch (err) {
                console.error('Profile image upload failed:', err.message);
            }
        }

        const updatedUser = await userModel.findByIdAndUpdate(
            userId,
            updateData,
            { new: true, runValidators: true }
        );

        if (!updatedUser) {
            return res.status(404).json({ error: "User not found" });
        }

        res.status(200).json({
            message: "Profile updated successfully",
            user: {
                _id: updatedUser._id,
                firstName: updatedUser.firstName,
                lastName: updatedUser.lastName,
                email: updatedUser.email,
                mobile: updatedUser.mobile,
                bio: updatedUser.bio || '',
                profileImage: updatedUser.profileImage || null,
                updatedAt: updatedUser.updatedAt
            }
        });

    } catch (error) {
        serverError(res, error, 'Failed to update profile');
    }
}

async function changePassword(req, res) {
    try {
        const userId = req.user._id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({ error: "Current password and new password are required" });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ error: "New password must be at least 6 characters long" });
        }

        const user = await userModel.findById(userId);
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }

        // Verify current password
        const isCurrentPasswordValid = await bcrypt.compare(currentPassword, user.password);
        if (!isCurrentPasswordValid) {
            return res.status(400).json({ error: "Current password is incorrect" });
        }

        // Hash new password
        const hashedNewPassword = await hashNewPassword(newPassword);

        // Update password and revoke other sessions, then reissue this session's cookie with the new tokenVersion so the current tab stays signed in.
        const updatedUser = await userModel.findByIdAndUpdate(
            userId,
            {
                password: hashedNewPassword,
                $inc: { tokenVersion: 1 }
            },
            { new: true }
        );

        const token = jwt.sign(
            { id: updatedUser._id, email: updatedUser.email, tv: updatedUser.tokenVersion ?? 0 },
            process.env.JWT_SECRET,
            { expiresIn: "7d" }
        );
        res.cookie("userToken", token, authCookieOptions());

        res.status(200).json({ message: "Password changed successfully" });

    } catch (error) {
        serverError(res, error, 'Failed to change password');
    }
}

const RESET_LINK_TTL = "10m";

async function forgotPassword(req, res) {
    try {
        const email = normalizeEmail(req.body?.email);
        const user = email ? await userModel.findOne(emailMatch(email)) : null;
        const partner = user || !email ? null : await foodPartnerModel.findOne(emailMatch(email));
        const account = user || partner;

        if (account) {
            const token = jwt.sign(
                {
                    id: account._id,
                    kind: user ? "user" : "partner",
                    purpose: "reset",
                    tv: account.tokenVersion ?? 0
                },
                process.env.JWT_SECRET,
                { expiresIn: RESET_LINK_TTL }
            );
            const resetLink = `${process.env.FRONTEND_URL}/reset-password?token=${encodeURIComponent(token)}`;
            const name = user ? user.firstName : account.companyName;
            //fire-and-forget: Process exit can lose the mail. Queue it when delivery must be guaranteed.
            emailService.sendPasswordResetEmail(account.email, name, resetLink)
                .catch((error) => console.error("Password reset email failed:", error.message));
        }

        res.status(200).json({
            success: true,
            message: "If that address has an account, a reset link is on its way."
        });
    } catch (error) {
        serverError(res, error, "Could not start the password reset");
    }
}

async function resetPassword(req, res) {
    try {
        const { token, password } = req.body;

        if (typeof password !== "string" || password.length < 6 || password.length > 128) {
            return res.status(400).json({ error: "Password must be at least 6 characters long" });
        }

        let decoded;
        try {
            decoded = jwt.verify(String(token ?? ""), process.env.JWT_SECRET);
        } catch {
            return res.status(400).json({ error: "This reset link is invalid or has expired" });
        }

        if (decoded.purpose !== "reset" || (decoded.kind !== "user" && decoded.kind !== "partner")) {
            return res.status(400).json({ error: "This reset link is invalid or has expired" });
        }

        const model = decoded.kind === "user" ? userModel : foodPartnerModel;
        const expected = decoded.tv ?? 0; 
        // The version check lives in the write, so only one request can consume the link.
        const filter = expected === 0
            ? { _id: decoded.id, $or: [{ tokenVersion: 0 }, { tokenVersion: { $exists: false } }] }
            : { _id: decoded.id, tokenVersion: expected };

        const result = await model.updateOne(filter, {
            $set: { password: await hashNewPassword(password) },
            $inc: { tokenVersion: 1 }
        });

        if (result.modifiedCount === 0) {
            return res.status(400).json({ error: "This reset link is invalid or has expired" });
        }

        res.status(200).json({
            success: true,
            message: "Password updated. You can sign in now."
        });
    } catch (error) {
        serverError(res, error, "Could not reset the password");
    }
}

async function deleteAccount(req, res) {
    try {
        const userId = req.user._id;
        const { password } = req.body;

        if (!password) {
            return res.status(400).json({ error: "Password is required to delete account" });
        }

        const user = await userModel.findById(userId);
        if (!user) {
            return res.status(404).json({ error: "User not found" });
        }

        // Verify password
        const isPasswordValid = await bcrypt.compare(password, user.password);
        if (!isPasswordValid) {
            return res.status(400).json({ error: "Incorrect password" });
        }

        // Block deletion when any non-terminal order exists (including ready and cancel_requested).
        const liveOrders = await orderModel.countDocuments({
            user: userId,
            status: { $nin: ['delivered', 'cancelled'] },
        });
        if (liveOrders > 0) {
            return res.status(409).json({
                error: 'Cannot delete account with pending or active orders. Cancel or complete them first.',
            });
        }

        // Delete user account
        await userModel.findByIdAndDelete(userId);

        // Clear cookie
        res.clearCookie('userToken', authCookieOptions(0));

        res.status(200).json({ message: "Account deleted successfully" });

    } catch (error) {
        serverError(res, error, 'Failed to delete account');
    }
}

async function logout(req, res) {
    await revokeSession(userModel, req.cookies?.userToken);
    res.clearCookie('userToken', authCookieOptions(0));
    res.status(200).json({ message: "User logged out successfully" });

}

async function verify(req, res) {
    // This endpoint uses the isLoggedin middleware to verify the token
    try {
        res.status(200).json({
            isAuthenticated: true,
            message: "User is authenticated",
            user: {
                _id: req.user._id,
                firstName: req.user.firstName,
                lastName: req.user.lastName,
                email: req.user.email,
                mobile: req.user.mobile
            }
        });
    } catch (error) {
        res.status(401).json({
            isAuthenticated: false,
            message: "Not authenticated"
        });
    }
}

// ============ ADMIN AUTHENTICATION ============
async function adminLogin(req, res) {
    try {
        const { email, code } = req.body;

        if (!email || !code) {
            return res.status(400).json({
                error: "Email and code are required"
            });
        }

        const admin = await adminModel.findOne({ email });
        if (!admin) {
            return res.status(400).json({
                error: "Invalid email or code"
            });
        }

        if (admin.isActive === false) {
            return res.status(400).json({
                error: "Invalid email or code"
            });
        }

        
        const storedCode = String(admin.code || '');
        let codeOk;
        if (hashCostOf(storedCode) !== null) {
            codeOk = await verifyPassword(String(code), storedCode);
        } else {
            codeOk = timingSafeStringEqual(storedCode, String(code));
            if (codeOk && typeof admin.save === 'function') {
                try {
                    admin.code = await hashNewPassword(String(code));
                    await admin.save();
                } catch (hashErr) {
                    console.error('Admin code hash upgrade failed:', hashErr.message);
                }
            }
        }
        if (!codeOk) {
            return res.status(400).json({
                error: "Invalid email or code"
            });
        }

        const token = jwt.sign({ id: admin._id, email: admin.email, tv: admin.tokenVersion ?? 0 }, process.env.JWT_SECRET, { expiresIn: "7d" });
        res.cookie('adminToken', token, authCookieOptions());
        
        res.status(200).json({ 
            message: "Admin login successful",
            admin: {
                id: admin._id,
                email: admin.email,
                name: [admin.firstName, admin.lastName].filter(Boolean).join(' ')
            }
        });
    } catch (error) {
        console.error('Admin login error:', error);
        res.status(500).json({
            error: "Internal server error"
        });
    }
}

async function adminLogout(req, res) {
    try {
        await revokeSession(adminModel, req.cookies?.adminToken);
        res.clearCookie('adminToken', authCookieOptions(0));
        res.status(200).json({ message: "Admin logout successful" });
    } catch (error) {
        console.error('Admin logout error:', error);
        res.status(500).json({ error: "Internal server error" });
    }
}

async function adminVerify(req, res) {
    try {
        const token = req.cookies.adminToken;
        if (!token) {
            return res.status(401).json({
                isAuthenticated: false,
                message: "Not authenticated"
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const admin = await adminModel.findById(decoded.id).select('-code');
        

        if (!admin || admin.isActive === false) {
            return res.status(401).json({
                isAuthenticated: false,
                message: "Not authenticated"
            });
        }

        if ((decoded.tv ?? 0) !== (admin.tokenVersion ?? 0)) {
            return res.status(401).json({
                isAuthenticated: false,
                message: "Not authenticated"
            });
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
        console.error('Admin verify error:', error);
        res.status(401).json({ 
            isAuthenticated: false,
            error: "Unauthorized" 
        });
    }
}

async function adminProfile(req, res) {
    try {
        const token = req.cookies.adminToken;
        if (!token) {
            return res.status(401).json({
                error: "Not authenticated"
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const admin = await adminModel.findById(decoded.id).select('-code');
        
        // This route does not run through isAdmin, so the kill switch and
        // tokenVersion have to be enforced here too.
        if (!admin || admin.isActive === false) {
            return res.status(401).json({ error: "Not authenticated" });
        }

        if ((decoded.tv ?? 0) !== (admin.tokenVersion ?? 0)) {
            return res.status(401).json({ error: "Not authenticated" });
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

export default {
    register,
    login,
    logout,
    verify,
    getProfile,
    updateProfile,
    changePassword,
    forgotPassword,
    resetPassword,
    deleteAccount,
    adminLogin,
    adminLogout,
    adminVerify,
    adminProfile
}