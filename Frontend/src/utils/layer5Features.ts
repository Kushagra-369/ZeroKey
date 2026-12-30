// Layer 5 Biometric Capture Helpers.
//
// IMPORTANT:
// - Client NEVER extracts authoritative templates or computes similarity scores.
// - Client captures raw aligned eye/palm ROI frames and full pointer signature
//   trajectories, then sends them to the ZeroKey Backend -> Python BiometricService.
// - Legacy experimental RGB cosine helpers remain disabled and throw by default.

import * as faceapi from "@vladmandic/face-api";
import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";
import { loadFaceModels } from "../components/Layer2/FaceEngine";

export const LAYER5_EXPERIMENTAL_RGB_DISABLED = true as const;

const DISABLED_MSG =
  "Legacy weak RGB descriptor helpers are disabled. Layer 5 uses backend Python BiometricService verification.";

export interface SignaturePoint {
  x: number;
  y: number;
  t: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  pointerType?: string;
}

export interface EyeCaptureResult {
  imageBase64: string;
  irisCenterRel: [number, number];
}

export interface PalmCaptureResult {
  imageBase64: string;
  handedness: "left" | "right";
}

function cropCanvasToJpegBase64(
  video: HTMLVideoElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  outW: number,
  outH: number,
  quality = 0.92
): string {
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Canvas context unavailable.");
  }
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, outW, outH);
  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  return dataUrl;
}

/**
 * Captures a single aligned LEFT or RIGHT eye crop using existing local
 * face-api 68-point landmarks (36-41 = left eye, 42-47 = right eye).
 * Raw JPEG image is sent to the backend Python BiometricService for
 * Daugman 1D Log-Gabor IrisCode + Periocular Gabor feature extraction.
 */
export async function captureEyeRegionCrop(
  video: HTMLVideoElement,
  side: "left" | "right"
): Promise<EyeCaptureResult> {
  if (video.videoWidth < 320 || video.videoHeight < 240) {
    throw new Error("Camera frame not ready yet.");
  }

  await loadFaceModels();
  const det = await faceapi
    .detectSingleFace(
      video,
      new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 })
    )
    .withFaceLandmarks();

  if (!det) {
    throw new Error("No face/eyes detected. Look directly at the camera in even lighting.");
  }

  const pts = det.landmarks.positions;
  // In unmirrored video coordinates: subject's anatomical left eye is indices 42..47
  // in standard frontal mirrored display, wait: face-api 68 landmarks follow image space
  // (36-41 is viewer's left / subject's right; 42-47 is viewer's right / subject's left).
  // Keep side mapping strictly consistent between enrollment and verification!
  const eyePts = side === "left" ? pts.slice(42, 48) : pts.slice(36, 42);

  const xs = eyePts.map((p) => p.x);
  const ys = eyePts.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const ew = Math.max(12, maxX - minX);
  const eh = Math.max(8, maxY - minY);

  const padX = ew * 0.45;
  const padY = eh * 1.15;
  const sx = Math.max(0, minX - padX);
  const sy = Math.max(0, minY - padY);
  const sw = Math.min(video.videoWidth - sx, ew + padX * 2);
  const sh = Math.min(video.videoHeight - sy, eh + padY * 2);

  const centerX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const centerY = ys.reduce((a, b) => a + b, 0) / ys.length;
  const irisCenterRel: [number, number] = [
    Math.min(0.85, Math.max(0.15, (centerX - sx) / Math.max(1, sw))),
    Math.min(0.8, Math.max(0.2, (centerY - sy) / Math.max(1, sh))),
  ];

  // Export crisp high-res eye crop (192x104) for backend IrisCode & periocular Gabor encoding
    console.log("[EYE CROP DEBUG]", {
    video: `${video.videoWidth}x${video.videoHeight}`,
    eye: `${ew.toFixed(1)}x${eh.toFixed(1)}`,
    crop: `${sw.toFixed(1)}x${sh.toFixed(1)}`,
    output: "192x104",
    side,
  });

  const imageBase64 = cropCanvasToJpegBase64(
    video, sx, sy, sw, sh, 192, 104, 0.94
  );
  return { imageBase64, irisCenterRel };
}

/**
 * Captures a centered palm ROI crop matching the on-screen palm guide box.
 * Sends raw JPEG to the backend Python BiometricService for CompCode 6-orientation
 * 2D Gabor palmprint extraction.
 */

let handLandmarkerPromise: Promise<HandLandmarker> | null = null;

async function getHandLandmarker(): Promise<HandLandmarker> {
  if (!handLandmarkerPromise) {
    handLandmarkerPromise = (async () => {
      const vision = await FilesetResolver.forVisionTasks("/mediapipe/wasm");
      return HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: "/models/hand_landmarker.task",
          delegate: "CPU",
        },
        runningMode: "VIDEO",
        numHands: 1,
        minHandDetectionConfidence: 0.65,
        minHandPresenceConfidence: 0.65,
        minTrackingConfidence: 0.65,
      });
    })();
  }

  try {
    return await handLandmarkerPromise;
  } catch (error) {
    handLandmarkerPromise = null;
    throw error;
  }
}

/**
 * Detects the actual hand using MediaPipe, rejects a handedness mismatch,
 * and crops the palm region using detected wrist and MCP landmarks.
 *
 * Note: MediaPipe handedness assumes mirrored selfie input. The camera
 * video pixels here are unmirrored, so the category is inverted.
 */
export async function capturePalmRegionCrop(
  video: HTMLVideoElement,
  expectedSide: "left" | "right"
): Promise<PalmCaptureResult> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  if (vw < 320 || vh < 240) {
    throw new Error("Camera frame not ready yet.");
  }

  const landmarker = await getHandLandmarker();
  const result = landmarker.detectForVideo(video, performance.now());

  if (!result.landmarks?.length || !result.handednesses?.length) {
    throw new Error("No hand detected. Show one open palm clearly to the camera.");
  }

  const category = result.handednesses[0]?.[0]?.categoryName?.toLowerCase();
  if (category !== "left" && category !== "right") {
    throw new Error("Could not determine hand side. Adjust your hand and try again.");
  }

  // MediaPipe labels are reversed for an unmirrored camera image.
  const detectedSide = category === "left" ? "right" : "left";

  if (detectedSide !== expectedSide) {
    throw new Error(
      `Wrong hand detected. Expected ${expectedSide.toUpperCase()}, detected ${detectedSide.toUpperCase()}.`
    );
  }

  const landmarks = result.landmarks[0];

  // Palm boundary: wrist and the four metacarpophalangeal joints.
  const palmPoints = [0, 5, 9, 13, 17].map((index) => landmarks[index]);

  const xs = palmPoints.map((point) => point.x * vw);
  const ys = palmPoints.map((point) => point.y * vh);

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const palmWidth = maxX - minX;
  const palmHeight = maxY - minY;

  if (palmWidth < 35 || palmHeight < 35) {
    throw new Error("Palm is too small. Move your open palm closer to the camera.");
  }

  // Square crop centered on the palm, with a modest margin.
  const cropSize = Math.max(palmWidth, palmHeight) * 1.55;
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  const sx = Math.max(0, Math.min(vw - cropSize, centerX - cropSize / 2));
  const sy = Math.max(0, Math.min(vh - cropSize, centerY - cropSize / 2));
  const sw = Math.min(cropSize, vw - sx);
  const sh = Math.min(cropSize, vh - sy);

  if (sw < 100 || sh < 100) {
    throw new Error("Palm is too close to the camera frame edge. Center your palm.");
  }

  

  
  const imageBase64 = cropCanvasToJpegBase64(
    video,
    sx,
    sy,
    sw,
    sh,
    256,
    256,
    0.94
  );

  return { imageBase64, handedness: detectedSide };
}

/**
 * Captures `count` sequential live frames spaced by `intervalMs` for backend
 * multi-frame motion liveness & static-photo replay rejection.
 */
export async function captureSequentialFrames<T>(
  captureFn: () => Promise<T> | T,
  count = 3,
  intervalMs = 320
): Promise<T[]> {
  const frames: T[] = [];
  for (let i = 0; i < count; i++) {
    frames.push(await captureFn());
    if (i < count - 1) {
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  return frames;
}

// ==========================================
// DISABLED LEGACY WEAK DESCRIPTORS
// (Preserved only as fail-closed guards; never used for authentication.)
// ==========================================

export function extractPalmRegionDescriptor(
  _video: HTMLVideoElement,
  options?: { allowNonAuthoritativeDiagnostic?: boolean }
): number[] {
  if (!options?.allowNonAuthoritativeDiagnostic) {
    throw new Error(DISABLED_MSG);
  }
  throw new Error(DISABLED_MSG);
}

export async function extractBothEyesDescriptor(
  _video: HTMLVideoElement,
  options?: { allowNonAuthoritativeDiagnostic?: boolean }
): Promise<number[]> {
  if (!options?.allowNonAuthoritativeDiagnostic) {
    throw new Error(DISABLED_MSG);
  }
  throw new Error(DISABLED_MSG);
}

export function extractSignatureFeatures(
  _strokes: SignaturePoint[][],
  options?: { allowNonAuthoritativeDiagnostic?: boolean }
): { vector: number[]; strokeCount: number } {
  if (!options?.allowNonAuthoritativeDiagnostic) {
    throw new Error(DISABLED_MSG);
  }
  throw new Error(DISABLED_MSG);
}
