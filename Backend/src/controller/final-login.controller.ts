import { Request, Response } from "express";
import { ApprovalModel } from "../models/approval.model";

function isValidUUID(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

function decodeSignature(value: unknown): Buffer | null {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) return null;

  const signature = Buffer.from(value, "base64url");

  if (
    signature.length !== 64 ||
    signature.toString("base64url") !== value
  ) return null;

  return signature;
}

export class FinalLoginController {
  static async finalize(req: Request, res: Response) {
    try {
      const id = req.params.id;
      const challenge = req.body?.challenge;
      const signature = decodeSignature(req.body?.signature);

      if (
        !isValidUUID(id) ||
        typeof challenge !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
        !signature
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid final login payload."
        });
      }

      const session = await ApprovalModel.completeFinalLogin(
        id,
        challenge,
        signature
      );

      if (!session) {
        return res.status(401).json({
          success: false,
          message: "Final confirmation failed or challenge expired."
        });
      }

      return res.status(200).json({
        success: true,
        message: "Login completed.",
        data: {
          session_id: session.id,
          token: session.token,
          expires_at: session.expires_at
        }
      });

    } catch (error) {
      console.error("[FINAL LOGIN] Failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to complete login."
      });
    }
  }
}
