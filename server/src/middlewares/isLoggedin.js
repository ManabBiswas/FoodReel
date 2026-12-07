import userModel from "../models/user.Model.js";
import jwt from "jsonwebtoken";

async function isLoggedin(req, res, next) {
    const token = req.cookies.userToken;
    if (!token) {
        return res.status(401).json({ 
            isAuthenticated: false,
            message: "Please login first" 
        });
    }
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        // A password-reset token is not a session: it must never authenticate API/socket access directly (it is only valid at reset-password).
        if (decoded.purpose === 'reset') {
            return res.status(401).json({
                isAuthenticated: false,
                message: "Unauthorized"
            });
        }
        const user = await userModel.findById(decoded.id);
        
        if (!user) {
            return res.status(401).json({ 
                isAuthenticated: false,
                message: "User not found" 
            });
        }

        if (user.isBlocked) {
            return res.status(403).json({
                isAuthenticated: false,
                message: "Your account has been blocked. Please contact support."
            });
        }

        // Session revocation
        
        if ((decoded.tv ?? 0) !== (user.tokenVersion ?? 0)) {
            return res.status(401).json({
                isAuthenticated: false,
                message: "Session expired, please log in again"
            });
        }

        req.user = user;
        next();
    } catch (error) {
        console.error('Auth middleware error:', error);
        res.status(401).json({ 
            isAuthenticated: false,
            message: "Unauthorized" 
        });
    }
}

export default isLoggedin;