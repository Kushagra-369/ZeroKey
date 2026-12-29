import { Router } from "express";
import { requireAuth } from "../controller/auth.middleware";
import { VaultController } from "../controller/vault.controller";

const router = Router();

// Every Vault endpoint strictly requires an authenticated session (all 5 layers verified).
router.use(requireAuth);

router.get("/items", VaultController.listItems);
router.post("/secrets", VaultController.createSecret);
router.get("/secrets/:id", VaultController.getSecret);
router.put("/secrets/:id", VaultController.updateSecret);
router.delete("/items/:id", VaultController.deleteItem);

router.post("/files/initiate", VaultController.initiateFileUpload);
router.put("/files/:id/chunks/:index", VaultController.uploadChunkMiddleware, VaultController.uploadFileChunk);
router.post("/files/:id/commit", VaultController.commitFileUpload);
router.get("/files/:id/download", VaultController.downloadFile);

router.post("/reconcile", VaultController.reconcile);

export default router;
