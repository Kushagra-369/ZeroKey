import { FinalLoginController } from "../controller/final-login.controller";
import { WebAuthnController } from "../controller/webauthn.controller";
import { PhonePairingCompletionController } from "../controller/phone-pairing-completion.controller";
import { Router } from "express";
import { VoiceController } from "../controller/voice.controller";
import { AuthController } from "../controller/auth.controller";
import { ApprovalController } from "../controller/approval.controller";
import { requireAuth } from "../controller/auth.middleware";
import { PhonePairingController } from "../controller/phone-pairing.controller";
import { DeviceRegistrationController } from "../controller/device-registration.controller";
const router = Router();

// Voice authentication
router.post("/voice/enroll", requireAuth, VoiceController.enrollmentUpload, VoiceController.enroll);
router.post("/voice/login/challenge/:approvalId", VoiceController.createLoginChallenge);
router.post("/voice/login/verify/:approvalId", VoiceController.verificationUpload, VoiceController.verifyLogin);


// Public authentication endpoints
router.post("/login/initiate", AuthController.initiateLogin);
router.post("/login/verify-device", AuthController.verifyDevice);

// Authenticated trusted-device approval endpoints
router.get("/approvals/pending", requireAuth, ApprovalController.getPending);
router.get("/approvals/:id/status", ApprovalController.getStatus);
router.post("/approvals/:id/approve", ApprovalController.approve);
router.post("/approvals/:id/reject", requireAuth, ApprovalController.reject);
router.post("/signup/register-device",DeviceRegistrationController.register);
router.post("/login/final-challenge/:id", ApprovalController.getFinalChallenge);
router.post("/login/finalize/:id", FinalLoginController.finalize);

router.post("/webauthn/register/options", WebAuthnController.registrationOptions);
router.post("/webauthn/register/verify", WebAuthnController.verifyRegistration);
router.post("/webauthn/login/options", WebAuthnController.authenticationOptions);
router.post("/webauthn/login/verify", WebAuthnController.verifyAuthentication);

// Phone pairing
router.post("/phone-pairing/initiate", PhonePairingController.initiate);
router.post("/phone-pairing/issue-qr", PhonePairingController.issueQR);
router.get("/phone-pairing/:pairingId/status", PhonePairingController.pairingStatus);
router.post("/phone-pairing/complete",PhonePairingCompletionController.complete);
export default router;
