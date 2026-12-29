import { Request, Response } from "express";
import {
  createPublicKey,
  verify,
} from "crypto";
import { PhonePairingModel } from "../models/phone-pairing.model";

function isUUID(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function decodeSignature(value: unknown): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }

  const signature = Buffer.from(value, "base64url");

  return signature.length === 64 &&
    signature.toString("base64url") === value
    ? signature
    : null;
}

export class PhonePairingController {
  static async initiate(req: Request, res: Response) {
    try {
      const { user_id, laptop_device_id } = req.body;

      if (!isUUID(user_id) || !isUUID(laptop_device_id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid device identity.",
        });
      }

      const pairing = await PhonePairingModel.initiate(
        user_id,
        laptop_device_id
      );

      if (!pairing) {
        return res.status(403).json({
          success: false,
          message: "Laptop device is not authorized.",
        });
      }

      return res.status(201).json({
        success: true,
        data: pairing,
      });
    } catch (error) {
      console.error("[PHONE PAIRING] Initiation failed:", error);
      return res.status(500).json({
        success: false,
        message: "Unable to initiate phone pairing.",
      });
    }
  }

  static async issueQR(req: Request, res: Response) {
    try {
      const { pairing_id, challenge, signature } = req.body;
      const decodedSignature = decodeSignature(signature);

      if (
        !isUUID(pairing_id) ||
        typeof challenge !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
        !decodedSignature
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid pairing proof.",
        });
      }

      const pairing = await PhonePairingModel.getForVerification(pairing_id);

      if (!pairing) {
        return res.status(404).json({
          success: false,
          message: "Pairing request expired or unavailable.",
        });
      }

      const signedMessage = JSON.stringify([
        "ZEROKey-PHONE-PAIRING-v1",
        pairing.id,
        pairing.user_id,
        pairing.laptop_device_id,
        challenge,
        "phone_pairing",
      ]);

      let valid = false;

      try {
        const publicKey = createPublicKey(pairing.device_public_key);

        valid =
          publicKey.asymmetricKeyType === "ed25519" &&
          verify(
            null,
            Buffer.from(signedMessage, "utf8"),
            publicKey,
            decodedSignature
          );
      } catch {
        valid = false;
      }

      if (!valid) {
        return res.status(401).json({
          success: false,
          message: "Laptop signature verification failed.",
        });
      }

      const qr = await PhonePairingModel.issueQR(pairing_id, challenge);

      if (!qr) {
        return res.status(409).json({
          success: false,
          message: "Pairing challenge already used or expired.",
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          pairing_id: qr.pairing_id,
          token: qr.token,
          expires_at: qr.expires_at,
        },
      });
    } catch (error) {
      console.error("[PHONE PAIRING] QR issuance failed:", error);
      return res.status(500).json({
        success: false,
        message: "Unable to issue pairing QR.",
      });
    }
  }

  static async resolve(req: Request, res: Response) {
    try {
      const token = req.query.token;
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return res.status(400).json({
          success: false,
          message: "Invalid pairing token.",
        });
      }

      const decoded = Buffer.from(token, "base64url");
      if (decoded.length !== 32 || decoded.toString("base64url") !== token) {
        return res.status(400).json({
          success: false,
          message: "Invalid pairing token.",
        });
      }

      // Strictly read-only lookup; token is consumed atomically only during /complete.
      const pairing = await PhonePairingModel.findByToken(token);
      if (!pairing) {
        return res.status(404).json({
          success: false,
          message: "Pairing request not found, expired, or already used.",
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          pairing_id: pairing.id,
          user_id: pairing.user_id,
          laptop_device_id: pairing.laptop_device_id,
          expires_at: pairing.expires_at,
        },
      });
    } catch (error) {
      console.error("[PHONE PAIRING RESOLVE]", error);
      return res.status(500).json({
        success: false,
        message: "Unable to resolve pairing request.",
      });
    }
  }

  static async pairingStatus(req: Request, res: Response) {
    try {
      const pairingId = String(req.params.pairingId ?? "");
      const { user_id, laptop_device_id } = req.query;

      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (
        !uuid.test(pairingId) ||
        typeof user_id !== "string" || !uuid.test(user_id) ||
        typeof laptop_device_id !== "string" || !uuid.test(laptop_device_id)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid pairing status request.",
        });
      }

      const pairing = await PhonePairingModel.getPairingStatus(
        pairingId, user_id, laptop_device_id
      );

      if (!pairing) {
        return res.status(404).json({
          success: false,
          message: "Pairing request not found.",
        });
      }

      return res.json({ success: true, data: pairing });
    } catch (error) {
      console.error("[PHONE PAIRING STATUS]", error);
      return res.status(500).json({
        success: false,
        message: "Unable to check pairing status.",
      });
    }
  }

}
