import * as faceapi from "@vladmandic/face-api";

let modelsLoaded = false;
let loadingPromise: Promise<void> | null = null;

export async function loadFaceModels(): Promise<void> {
  if (modelsLoaded) return;

  if (!loadingPromise) {
    loadingPromise = (async () => {
      const modelPath = "/models/face-api";

      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(modelPath),
        faceapi.nets.faceLandmark68Net.loadFromUri(modelPath),
        faceapi.nets.faceRecognitionNet.loadFromUri(modelPath),
      ]);

      modelsLoaded = true;
    })();
  }

  try {
    await loadingPromise;
  } catch (error) {
    loadingPromise = null;
    throw error;
  }
}

function distance(
  a: { x: number; y: number },
  b: { x: number; y: number }
) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function eyeAspectRatio(points: { x: number; y: number }[]) {
  const vertical1 = distance(points[1], points[5]);
  const vertical2 = distance(points[2], points[4]);
  const horizontal = distance(points[0], points[3]);

  return horizontal === 0
    ? 0
    : (vertical1 + vertical2) / (2 * horizontal);
}

export async function getFaceDescriptors(video: HTMLVideoElement) {
  await loadFaceModels();

  const detections = await faceapi
    .detectAllFaces(
      video,
      new faceapi.TinyFaceDetectorOptions({
        inputSize: 320,
        scoreThreshold: 0.5,
      })
    )
    .withFaceLandmarks()
    .withFaceDescriptors();

  return detections.map((result) => {
    const landmarks = result.landmarks.positions;
    const box = result.detection.box;

    const leftEye = landmarks.slice(36, 42);
    const rightEye = landmarks.slice(42, 48);
    const nose = landmarks[30];

    return {
      box: {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
      },
      descriptor: Array.from(result.descriptor),
      liveness: {
        leftEyeEAR: eyeAspectRatio(leftEye),
        rightEyeEAR: eyeAspectRatio(rightEye),
        noseRatio: (nose.x - box.x) / box.width,
      },
    };
  });
}
