
import { Request, Response, NextFunction } from "express";
import { SessionModel } from "../models/session.model";

// ==========================================
// AUTHENTICATION MIDDLEWARE
// ==========================================

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
) {
  try {
    const authorization = req.headers.authorization;

    if (!authorization || !authorization.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const token = authorization.slice(7).trim();

    const session = await SessionModel.validate(token);

    if (!session) {
      return res.status(401).json({
        success: false,
        message: "Invalid, expired or revoked session.",
      });
    }

    // Attach verified identity to request context
    res.locals.auth = {
      userId: session.user_id,
      deviceId: session.device_id,
      sessionId: session.id,
    };

    next();

  } catch (error) {
    console.error("[AUTH MIDDLEWARE]", error);

    return res.status(500).json({
      success: false,
      message: "Authentication service unavailable.",
    });
  }
}
