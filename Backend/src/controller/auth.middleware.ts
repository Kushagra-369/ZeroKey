
import { Request, Response, NextFunction } from "express";
import { SessionModel } from "../models/session.model";
import {
  EnrollmentTokenModel,
  type FlowTokenPurpose,
} from "../utils/enrollment-token";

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

/**
 * Requires a short-lived, device-bound flow token (via X-Flow-Token header).
 * Never grants a Vault session.
 */
export function requireFlowToken(allowedPurposes: FlowTokenPurpose[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tokenHeader = req.headers["x-flow-token"];
      const token = typeof tokenHeader === "string" ? tokenHeader.trim() : "";

      if (!token) {
        return res.status(401).json({
          success: false,
          message: "Scoped flow token required.",
        });
      }

      const record = await EnrollmentTokenModel.validate(token, allowedPurposes);
      if (!record) {
        return res.status(401).json({
          success: false,
          message: "Invalid, expired, consumed, or revoked flow token.",
        });
      }

      res.locals.flowAuth = {
        tokenId: record.id,
        userId: record.user_id,
        deviceId: record.device_id,
        purpose: record.purpose,
        challengeId: record.challenge_id,
        approvalId: record.approval_id,
      };

      next();
    } catch (error) {
      console.error("[FLOW TOKEN MIDDLEWARE]", error);
      return res.status(500).json({
        success: false,
        message: "Flow authentication service unavailable.",
      });
    }
  };
}

/**
 * Accepts EITHER a full Vault session (Bearer) OR a scoped enrollment flow token (X-Flow-Token).
 * Preserves authentication on enrollment endpoints while allowing signup without a Vault session.
 */
export function requireAuthOrFlowToken(allowedPurposes: FlowTokenPurpose[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authorization = req.headers.authorization;
      if (authorization && authorization.startsWith("Bearer ")) {
        const token = authorization.slice(7).trim();
        const session = await SessionModel.validate(token);
        if (session) {
          res.locals.auth = {
            userId: session.user_id,
            deviceId: session.device_id,
            sessionId: session.id,
          };
          return next();
        }
      }

      const tokenHeader = req.headers["x-flow-token"];
      const flowToken = typeof tokenHeader === "string" ? tokenHeader.trim() : "";
      if (flowToken) {
        const record = await EnrollmentTokenModel.validate(flowToken, allowedPurposes);
        if (record) {
          res.locals.flowAuth = {
            tokenId: record.id,
            userId: record.user_id,
            deviceId: record.device_id,
            purpose: record.purpose,
            challengeId: record.challenge_id,
            approvalId: record.approval_id,
          };
          return next();
        }
      }

      return res.status(401).json({
        success: false,
        message: "Authentication or valid enrollment flow token required.",
      });
    } catch (error) {
      console.error("[AUTH OR FLOW MIDDLEWARE]", error);
      return res.status(500).json({
        success: false,
        message: "Authentication service unavailable.",
      });
    }
  };
}
