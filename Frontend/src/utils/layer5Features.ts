// Genuine EXPERIMENTAL RGB-webcam & behavioral feature extractors for Layer 5.
// NOT true NIR palm-vein or dedicated iris biometrics.
// Zero mock/placeholder vectors — rejects dark, flat, blank, or empty inputs.

import * as faceapi from "@vladmandic/face-api";
import { loadFaceModels } from "../components/Layer2/FaceEngine";

function computeVariance(vec: number[]): number {
  const mean = vec.reduce((s, v) => s + v, 0) / vec.length;
  return vec.reduce((s, v) => s + (v - mean) ** 2, 0) / vec.length;
}

function l2Normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (!Number.isFinite(norm) || norm === 0) return vec;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

/**
 * Extracts a 96-d experimental RGB descriptor (spatial luminance grid +
 * Sobel edge orientation histogram + normalized RGB color histogram) from the
 * center ROI of a live webcam video element.
 */
export function extractPalmRegionDescriptor(video: HTMLVideoElement): number[] {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (vw < 160 || vh < 120) {
    throw new Error("Camera frame not ready yet.");
  }

  // Center 55% ROI (matches UI guide box)
  const size = Math.floor(Math.min(vw, vh) * 0.55);
  const sx = Math.floor((vw - size) / 2);
  const sy = Math.floor((vh - size) / 2);

  const canvas = document.createElement("canvas");
  const W = 64;
  const H = 64;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas context unavailable.");

  ctx.drawImage(video, sx, sy, size, size, 0, 0, W, H);
  const { data } = ctx.getImageData(0, 0, W, H);

  const gray = new Float32Array(W * H);
  const rHist = new Float32Array(12);
  const gHist = new Float32Array(12);
  const bHist = new Float32Array(12);

  let sum = 0;
  for (let i = 0; i < W * H; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const y = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    gray[i] = y;
    sum += y;
    rHist[Math.min(11, Math.floor((r / 256) * 12))] += 1;
    gHist[Math.min(11, Math.floor((g / 256) * 12))] += 1;
    bHist[Math.min(11, Math.floor((b / 256) * 12))] += 1;
  }

  const meanLuma = sum / (W * H);
  if (meanLuma < 0.08) {
    throw new Error("Frame is too dark. Improve lighting and hold palm in the frame.");
  }

  // 1) 6x6 spatial luminance mean grid (36 dims)
  const grid: number[] = [];
  const step = Math.floor(W / 6);
  for (let gy = 0; gy < 6; gy++) {
    for (let gx = 0; gx < 6; gx++) {
      let acc = 0;
      let cnt = 0;
      for (let y = gy * step; y < (gy + 1) * step; y++) {
        for (let x = gx * step; x < (gx + 1) * step; x++) {
          acc += gray[y * W + x];
          cnt++;
        }
      }
      grid.push(cnt > 0 ? acc / cnt : 0);
    }
  }

  // 2) Sobel orientation histogram (24 dims: 8 bins x 3 coarse bands)
  const hog = new Float32Array(24);
  for (let y = 1; y < H - 1; y++) {
    const band = Math.min(2, Math.floor((y / H) * 3));
    for (let x = 1; x < W - 1; x++) {
      const gx =
        -gray[(y - 1) * W + (x - 1)] + gray[(y - 1) * W + (x + 1)] -
        2 * gray[y * W + (x - 1)] + 2 * gray[y * W + (x + 1)] -
        gray[(y + 1) * W + (x - 1)] + gray[(y + 1) * W + (x + 1)];
      const gy =
        -gray[(y - 1) * W + (x - 1)] - 2 * gray[(y - 1) * W + x] - gray[(y - 1) * W + (x + 1)] +
        gray[(y + 1) * W + (x - 1)] + 2 * gray[(y + 1) * W + x] + gray[(y + 1) * W + (x + 1)];
      const mag = Math.hypot(gx, gy);
      const angle = (Math.atan2(gy, gx) + Math.PI) / (2 * Math.PI); // 0..1
      const bin = Math.min(7, Math.floor(angle * 8));
      hog[band * 8 + bin] += mag;
    }
  }

  const totalPx = W * H;
  const feature = [
    ...grid,
    ...Array.from(hog).map((v) => v / totalPx),
    ...Array.from(rHist).map((v) => v / totalPx),
    ...Array.from(gHist).map((v) => v / totalPx),
    ...Array.from(bHist).map((v) => v / totalPx),
  ];

  if (computeVariance(feature) < 1e-5) {
    throw new Error("Captured region lacks detail. Position your palm clearly inside the guide box.");
  }

  return l2Normalize(feature); // 36 + 24 + 36 = 96 dims
}

/**
 * Extracts a real experimental RGB both-eye region descriptor using existing
 * local face-api 68 landmarks (36-47). NOT true NIR iris recognition.
 */
export async function extractBothEyesDescriptor(video: HTMLVideoElement): Promise<number[]> {
  await loadFaceModels();
  const det = await faceapi
    .detectSingleFace(
      video,
      new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 })
    )
    .withFaceLandmarks();

  if (!det) {
    throw new Error("No face/eyes detected. Look directly at the camera in good lighting.");
  }

  const pts = det.landmarks.positions;
  const leftEye = pts.slice(36, 42);
  const rightEye = pts.slice(42, 48);

  const bbox = (points: { x: number; y: number }[]) => {
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const padX = (maxX - minX) * 0.25;
    const padY = (maxY - minY) * 0.7;
    return {
      x: Math.max(0, minX - padX),
      y: Math.max(0, minY - padY),
      w: Math.max(8, maxX - minX + padX * 2),
      h: Math.max(8, maxY - minY + padY * 2),
    };
  };

  const cropHistogram = (box: { x: number; y: number; w: number; h: number }): number[] => {
    const c = document.createElement("canvas");
    c.width = 32;
    c.height = 16;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Canvas context unavailable.");
    ctx.drawImage(video, box.x, box.y, box.w, box.h, 0, 0, 32, 16);
    const { data } = ctx.getImageData(0, 0, 32, 16);

    const grid: number[] = [];
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 8; gx++) {
        let acc = 0;
        for (let y = gy * 4; y < (gy + 1) * 4; y++) {
          for (let x = gx * 4; x < (gx + 1) * 4; x++) {
            const idx = (y * 32 + x) * 4;
            acc += (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) / 255;
          }
        }
        grid.push(acc / 16);
      }
    }
    return grid; // 32 dims per eye
  };

  const leftVec = cropHistogram(bbox(leftEye));
  const rightVec = cropHistogram(bbox(rightEye));

  // Geometric ratios (inter-ocular, eye aspect ratios) — 4 dims
  const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);
  const ear = (e: { x: number; y: number }[]) =>
    (dist(e[1], e[5]) + dist(e[2], e[4])) / Math.max(1e-3, 2 * dist(e[0], e[3]));
  const faceW = Math.max(1, det.detection.box.width);
  const ratios = [
    ear(leftEye),
    ear(rightEye),
    dist(leftEye[0], rightEye[3]) / faceW,
    dist(leftEye[3], rightEye[0]) / faceW,
  ];

  const vec = [...leftVec, ...rightVec, ...ratios]; // 68 dims
  if (computeVariance(vec) < 1e-5) {
    throw new Error("Eye region frame lacks detail.");
  }
  return l2Normalize(vec);
}

export interface SignaturePoint {
  x: number;
  y: number;
  t: number;
}

/**
 * Extracts a 68-d behavioral signature descriptor from drawn strokes:
 * normalized resampled x/y trajectory (60 dims) + direction/aspect/velocity stats (8 dims).
 */
export function extractSignatureFeatures(strokes: SignaturePoint[][]): {
  vector: number[];
  strokeCount: number;
} {
  const all = strokes.flat();
  if (all.length < 12) {
    throw new Error("Signature is too short. Draw your full natural signature.");
  }

  const minX = Math.min(...all.map((p) => p.x));
  const maxX = Math.max(...all.map((p) => p.x));
  const minY = Math.min(...all.map((p) => p.y));
  const maxY = Math.max(...all.map((p) => p.y));
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  const totalTime = Math.max(1, all[all.length - 1].t - all[0].t);

  const norm = all.map((p) => ({
    x: (p.x - minX) / w,
    y: (p.y - minY) / h,
    t: (p.t - all[0].t) / totalTime,
  }));

  // Resample to 30 evenly spaced points (60 dims)
  const samples: number[] = [];
  for (let i = 0; i < 30; i++) {
    const idx = Math.min(norm.length - 1, Math.floor((i / 29) * (norm.length - 1)));
    samples.push(norm[idx].x, norm[idx].y);
  }

  // Direction histogram (6 bins) + aspect ratio + avg normalized speed
  const dirBins = new Float32Array(6);
  let totalDist = 0;
  for (let i = 1; i < norm.length; i++) {
    const dx = norm[i].x - norm[i - 1].x;
    const dy = norm[i].y - norm[i - 1].y;
    const d = Math.hypot(dx, dy);
    totalDist += d;
    if (d > 1e-4) {
      const ang = (Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI);
      dirBins[Math.min(5, Math.floor(ang * 6))] += d;
    }
  }
  const dirNorm = Array.from(dirBins).map((v) => v / Math.max(1e-4, totalDist));
  const vec = [
    ...samples,
    ...dirNorm,
    Math.min(5, w / h) / 5,
    Math.min(1, totalDist / 10),
  ];

  return { vector: l2Normalize(vec), strokeCount: strokes.length };
}

export interface PatternEvent {
  cell: number; // 0..15 (4x4 grid)
  t: number;
}

/**
 * Extracts cell sequence + normalized inter-cell rhythm timing vector (16 dims).
 */
export function extractPatternFeatures(events: PatternEvent[]): {
  sequence: number[];
  timingVector: number[];
} {
  if (events.length < 4) {
    throw new Error("Select at least 4 grid nodes for your custom dynamic pattern.");
  }

  const sequence = events.map((e) => e.cell);
  const deltas: number[] = [];
  for (let i = 1; i < events.length; i++) {
    deltas.push(Math.max(1, events[i].t - events[i - 1].t));
  }
  const total = Math.max(1, deltas.reduce((s, d) => s + d, 0));

  // Fixed 12-dim normalized timing + velocity summary vector
  const timingVector: number[] = [];
  for (let i = 0; i < 10; i++) {
    const idx = Math.min(deltas.length - 1, Math.floor((i / 9) * (deltas.length - 1)));
    timingVector.push(deltas[idx] / total);
  }
  const mean = total / deltas.length;
  const std = Math.sqrt(deltas.reduce((s, d) => s + (d - mean) ** 2, 0) / deltas.length);
  timingVector.push(std / Math.max(1, mean));
  timingVector.push(Math.min(1, events.length / 16));

  return { sequence, timingVector: l2Normalize(timingVector) };
}
