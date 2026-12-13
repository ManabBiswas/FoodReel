import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { parseCookie } from "cookie";
import userModel from "../models/user.Model.js";
import foodPartnerModel from "../models/foodPartner.Model.js";
import adminModel from "../models/admin.model.js";
import FoodFestEvent from "../models/FoodFestEvent.model.js";
import FoodFestTicket from "../models/FoodFestTicket.model.js";

let io = null;

/** Only the event's organizer, an admin, or a ticket holder may listen in. */
export const canJoinEventRoom = async ({ user, eventId }) => {
    if (!user || !mongoose.isValidObjectId(eventId)) return false;
    const event = await FoodFestEvent.findById(eventId).select('organizer organizerType coOrganizers');
    if (!event) return false;
    if (user.type === 'admin') return true;
    if (user.type !== 'user') return false;
    if (event.organizerType === 'user') {
        const userId = String(user.id);
        if (String(event.organizer) === userId) return true;
        if (event.coOrganizers.some((id) => String(id) === userId)) return true;
    }
    return Boolean(await FoodFestTicket.exists({
        eventId,
        user: user.id,
        status: { $in: ['valid', 'used'] }
    }));
};

/** Resolve a session id to its account, in the same order the HTTP plane tries. */
const loadAccount = async (id) => {
    const user = await userModel.findById(id).select('isBlocked tokenVersion');
    if (user) return { account: user, type: 'user' };
    const partner = await foodPartnerModel.findById(id).select('isBlocked tokenVersion');
    if (partner) return { account: partner, type: 'partner' };
    const admin = await adminModel.findById(id).select('isActive tokenVersion');
    if (admin) return { account: admin, type: 'admin' };
    return null;
};

/** Mirror the session checks in the HTTP middlewares; null means still valid. */
const sessionProblem = ({ account, type }, tokenVersion = 0) => {
    if (type === 'admin') {
        if (account.isActive === false) return 'Account deactivated';
    } else if (account.isBlocked) {
        return 'Account blocked';
    }
    if (tokenVersion !== (account.tokenVersion ?? 0)) return 'Session expired';
    return null;
};

export const initSocketIO = (httpServer) => {
    io = new Server(httpServer, {
        cors: {
            origin: process.env.FRONTEND_URL,
            credentials: true
        }
    });

    io.use(async (socket, next) => {
        try {
            // Auth via cookie
            const cookies = parseCookie(socket.handshake.headers.cookie || '');
            const token = cookies.userToken || cookies.partnerToken || cookies.adminToken;
            if (!token) return next(new Error("Authentication required"));

            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            // Reset tokens are not sessions (see isLoggedin middleware).
            if (!decoded?.id || decoded.purpose === 'reset') return next(new Error("Invalid token"));

            const found = await loadAccount(decoded.id);
            if (!found) return next(new Error("Account not found"));
            const problem = sessionProblem(found, decoded.tv ?? 0);
            if (problem) return next(new Error(problem));

            socket.user = { id: decoded.id, type: found.type, tv: decoded.tv ?? 0 };
            return next();
        } catch (err) {
            next(new Error("Invalid token"));
        }
    });

    io.on('connection', (socket) => {
        console.log(`Socket connected: ${socket.id} (User: ${socket.user.id})`);

        socket.on('joinEvent', async (eventId) => {
            try {
                // The handshake proved identity once; a block or password change
                // after connect must still stop new room subscriptions.
                const found = await loadAccount(socket.user.id);
                const problem = found ? sessionProblem(found, socket.user.tv) : 'Account not found';
                if (problem) {
                    socket.emit('event:error', { message: problem });
                    return;
                }

                if (!(await canJoinEventRoom({ user: socket.user, eventId }))) {
                    socket.emit('event:error', { message: 'You cannot join this event room' });
                    return;
                }
                socket.join(`event:${eventId}`);
                console.log(`Socket ${socket.id} joined event:${eventId}`);
            } catch (error) {
                console.error(`Socket ${socket.id} join failed:`, error.message);
                socket.emit('event:error', { message: 'Could not join this event room' });
            }
        });

        socket.on('leaveEvent', (eventId) => {
            socket.leave(`event:${eventId}`);
        });

        socket.on('disconnect', () => {
            console.log(`Socket disconnected: ${socket.id}`);
        });
    });

    return io;
};

export const getIO = () => {
    if (!io) throw new Error("Socket.io not initialized");
    return io;
};

// Emitters for controllers

// io.to(...).emit(...) → sends a message to all clients connected to the room event:<eventId>.
export const emitZoneUpdate = (eventId, data) => {
    if (io) io.to(`event:${eventId}`).emit('zone.update', data);
};

export const emitZoneAlert = (eventId, data) => {
    if (io) io.to(`event:${eventId}`).emit('zone.alert', data);
};

export const emitTicketSold = (eventId, data) => {
    if (io) io.to(`event:${eventId}`).emit('ticket.sold', data);
};

// Each emitter represents a different domain event in your FoodFest system — zone management, ticketing, or food orders. They all broadcast to the same event room, but with distinct event names so clients can react appropriately.