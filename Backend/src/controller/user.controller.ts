
import { Request, Response } from "express";
import { UserModel } from "../models/user.model";
import { randomUUID } from "crypto";

// ==========================================
// VALIDATION
// ==========================================

function isValidUUID(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

// ==========================================
// USER CONTROLLER
// ==========================================

export class UserController {

  // ========================================
  // CREATE USER
  // ========================================

  static async create(req: Request, res: Response) {
    try {
      const { display_name } = req.body;

      if (
        typeof display_name !== "string" ||
        display_name.trim().length < 2 ||
        display_name.trim().length > 100
      ) {
        return res.status(400).json({
          success: false,
          message: "Display name must be between 2 and 100 characters.",
        });
      }

      const user = await UserModel.create({
        display_name: display_name.trim(),
      });

      return res.status(201).json({
        success: true,
        message: "User profile created successfully.",
        data: {
          id: user.id,
          display_name: user.display_name,
          status: user.status,
          created_at: user.created_at,
        },
      });

    } catch (error) {
      console.error("[USER] Creation failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to create user.",
      });
    }
  }

  // ========================================
  // GET USER PROFILE
  // ========================================

  static async getProfile(req: Request, res: Response) {
    try {
      const id = req.params.id;

      if (typeof id !== "string") {
        return res.status(400).json({
          success: false,
          message: "Invalid user ID"
        });
      }

      if (!isValidUUID(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid user ID.",
        });
      }

      const user = await UserModel.findById(id);

      if (!user) {
        return res.status(404).json({
          success: false,
          message: "User not found.",
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          id: user.id,
          display_name: user.display_name,
          status: user.status,
          created_at: user.created_at,
          updated_at: user.updated_at,
        },
      });

    } catch (error) {
      console.error("[USER] Profile retrieval failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to retrieve user profile.",
      });
    }
  }

  // ========================================
  // UPDATE DISPLAY NAME
  // ========================================

  static async updateProfile(req: Request, res: Response) {
    try {
      const id = req.params.id;

      if (typeof id !== "string") {
        return res.status(400).json({
          success: false,
          message: "Invalid user ID"
        });
      }
      const { display_name } = req.body;

      if (!isValidUUID(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid user ID.",
        });
      }

      if (
        typeof display_name !== "string" ||
        display_name.trim().length < 2 ||
        display_name.trim().length > 100
      ) {
        return res.status(400).json({
          success: false,
          message: "Display name must be between 2 and 100 characters.",
        });
      }

      const user = await UserModel.update(
        id,
        display_name.trim()
      );

      if (!user) {
        return res.status(404).json({
          success: false,
          message: "User not found.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Profile updated successfully.",
        data: {
          id: user.id,
          display_name: user.display_name,
          updated_at: user.updated_at,
        },
      });

    } catch (error) {
      console.error("[USER] Profile update failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to update profile.",
      });
    }
  }
}
