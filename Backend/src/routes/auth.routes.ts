import { FinalLoginController } from "../controller/final-login.controller";

import { Router } from "express";
import { AuthController } from "../controller/auth.controller";
import { ApprovalController } from "../controller/approval.controller";
import { requireAuth } from "../controller/auth.middleware";

const router = Router();

// Public authentication endpoints
router.post("/login/initiate", AuthController.initiateLogin);
router.post("/login/verify-device", AuthController.verifyDevice);

// Authenticated trusted-device approval endpoints
router.get("/approvals/pending", requireAuth, ApprovalController.getPending);
router.post("/approvals/:id/approve", requireAuth, ApprovalController.approve);
router.post("/approvals/:id/reject", requireAuth, ApprovalController.reject);

router.post("/login/finalize/:id", FinalLoginController.finalize);

export default router;
