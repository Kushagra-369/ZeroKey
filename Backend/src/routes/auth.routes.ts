import { Router } from "express";
import { FinalLoginController } from "../controller/final-login.controller";
import { WebAuthnController } from "../controller/webauthn.controller";
import { PhonePairingCompletionController } from "../controller/phone-pairing-completion.controller";
import { VoiceController } from "../controller/voice.controller";
import { TotpController } from "../controller/totp.controller";
import { Layer5Controller } from "../controller/layer5.controller";
import { EnrollmentController } from "../controller/enrollment.controller";
import { DeviceController } from "../controller/device.controller";
import { AuthController } from "../controller/auth.controller";
import { ApprovalController } from "../controller/approval.controller";
import {
  requireAuth,
  requireFlowToken,
  requireAuthOrFlowToken,
} from "../controller/auth.middleware";
import { PhonePairingController } from "../controller/phone-pairing.controller";
import { DeviceRegistrationController } from "../controller/device-registration.controller";

const router = Router();

// Enrollment status & signup state machine (L1 Ed25519 proof or scoped flow token)
router.post("/enrollment-status", EnrollmentController.getStatus);
router.post(
  "/signup/complete",
  requireFlowToken(["enrollment_flow"]),
  EnrollmentController.completeSignup
);

// Layer 1 — Device registration & login challenge/proof
router.post("/signup/register-device", DeviceRegistrationController.register);
router.post("/login/initiate", AuthController.initiateLogin);
router.post("/login/verify-device", AuthController.verifyDevice);

// Layer 2 — Bind client-side face/liveness check to active login challenge
router.post("/login/layer2-confirm", EnrollmentController.confirmLayer2);

// Layer 3 — Phone pairing & login approval
router.post("/phone-pairing/initiate", PhonePairingController.initiate);
router.post("/phone-pairing/issue-qr", PhonePairingController.issueQR);
router.get("/phone-pairing/resolve", PhonePairingController.resolve);
router.get("/phone-pairing/:pairingId/status", PhonePairingController.pairingStatus);
router.post("/phone-pairing/complete", PhonePairingCompletionController.complete);

router.get("/approvals/pending", requireAuth, ApprovalController.getPending);
router.get("/approvals/:id/status", ApprovalController.getStatus);
router.post("/approvals/:id/approve", ApprovalController.approve);
router.post("/approvals/:id/reject", requireAuth, ApprovalController.reject);

// Issue short-lived login_flow token after Layer 3 approval (requires laptop Ed25519 signature)
router.post("/login/flow-token/:approvalId", EnrollmentController.issueLoginFlowToken);

// Layer 4 — Voice authentication (authenticated session or scoped flow token; NEVER public)
router.post(
  "/voice/enroll",
  requireAuthOrFlowToken(["enrollment_flow", "voice_enroll"]),
  VoiceController.enrollmentUpload,
  VoiceController.enroll
);
router.post(
  "/voice/login/challenge/:approvalId",
  requireFlowToken(["login_flow"]),
  VoiceController.createLoginChallenge
);
router.post(
  "/voice/login/verify/:approvalId",
  requireFlowToken(["login_flow"]),
  VoiceController.verificationUpload,
  VoiceController.verifyLogin
);

// Layer 4 (TOTP replacement) — Internal RFC 6238 Authenticator (gated by LAYER4_METHOD=totp)
router.post(
  "/totp/enroll/initiate",
  requireAuthOrFlowToken(["enrollment_flow"]),
  TotpController.initiateEnrollment
);
router.get(
  "/totp/enroll/:enrollmentId/status",
  requireAuthOrFlowToken(["enrollment_flow"]),
  TotpController.getEnrollmentStatus
);
router.post(
  "/totp/enroll/confirm",
  TotpController.confirmEnrollment
);
router.get(
  "/totp/login/status/:approvalId",
  requireFlowToken(["login_flow"]),
  TotpController.getLoginStatus
);
router.post(
  "/totp/login/verify/:approvalId",
  requireFlowToken(["login_flow"]),
  TotpController.verifyLogin
);

// Layer 5 — Signature biometric and secret URL verification.
// Signature uses Python BiometricService; secret URL uses server-side HMAC-SHA256.
router.post(
  "/layer5/enroll/:component",
  requireAuthOrFlowToken(["enrollment_flow", "layer5_enroll"]),
  Layer5Controller.enroll
);
router.post(
  "/layer5/login/challenge/:approvalId/:component",
  requireFlowToken(["login_flow"]),
  Layer5Controller.createLoginChallenge
);
router.get(
  "/layer5/login/status/:approvalId",
  requireFlowToken(["login_flow"]),
  Layer5Controller.getLoginStatus
);
router.post(
  "/layer5/login/verify/:approvalId/:component",
  requireFlowToken(["login_flow"]),
  Layer5Controller.verifyLogin
);

// Final confirmation & Vault session creation (requires ALL 5 layers verified server-side)
router.post("/login/final-challenge/:id", ApprovalController.getFinalChallenge);
router.post("/login/finalize/:id", FinalLoginController.finalize);

// Authenticated session & device management
router.post("/logout", requireAuth, EnrollmentController.logout);
router.get("/sessions", requireAuth, EnrollmentController.listSessions);
router.post("/sessions/:id/revoke", requireAuth, EnrollmentController.revokeSession);
router.post("/sessions/revoke-others", requireAuth, EnrollmentController.revokeOtherSessions);
router.get("/devices", requireAuth, DeviceController.getDevices);
router.get("/devices/:id", requireAuth, DeviceController.getDevice);
router.post("/devices/:id/revoke", requireAuth, DeviceController.revokeDevice);

// Optional WebAuthn hardware passkey endpoints (preserved, not replacing Layer 5)
router.post("/webauthn/register/options", WebAuthnController.registrationOptions);
router.post("/webauthn/register/verify", WebAuthnController.verifyRegistration);
router.post("/webauthn/login/options", WebAuthnController.authenticationOptions);
router.post("/webauthn/login/verify", WebAuthnController.verifyAuthentication);

export default router;
