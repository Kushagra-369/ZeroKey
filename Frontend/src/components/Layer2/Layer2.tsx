
import { useEffect, useRef, useState } from "react";
import {
  getFaceDescriptors,
  loadFaceModels,
} from "./FaceEngine";
import {
  saveFaceTemplate,
  loadFaceTemplateWithSource,
  inspectFaceStorage,
  deleteFaceTemplate,
} from "./FaceStorage";
import { apiRequest } from "../../utils/api";
import "./Layer2.css";

type Layer2Props = {
  mode: "signup" | "login";
  identity?: { user_id: string; device_id: string };
  challengeId?: string;
  challenge?: string;
  onSign?: (message: string) => Promise<string>;
  onVerified: () => void;
};

type FaceBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type MatchResult = {
  distance: number;
  matched: boolean;
};

type LivenessData = {
  leftEyeEAR: number;
  rightEyeEAR: number;
  noseRatio: number;
};

type Challenge = "BLINK" | "TURN";

const REQUIRED_SAMPLES = 5;
const EXPERIMENTAL_THRESHOLD = 0.6;

export default function Layer2({
  mode,
  identity,
  challengeId,
  challenge,
  onSign,
  onVerified,
}: Layer2Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const animationRef = useRef<number | null>(null);

  const latestDescriptorRef = useRef<number[] | null>(null);
  const samplesRef = useRef<Float32Array[]>([]);
  const detectionBusyRef = useRef(false);
  const lastDetectionRef = useRef(0);
  const completedDescriptorRef = useRef<Float32Array | null>(null);

  const challengesRef = useRef<Challenge[]>([]);
  const challengeIndexRef = useRef(0);
  const blinkClosedRef = useRef(false);
  const lastEARLogRef = useRef(0);
  const openEARBaselineRef = useRef<number | null>(null);
  const earCalibrationSumRef = useRef(0);
  const earCalibrationCountRef = useRef(0);
  const baselineNoseRef = useRef<number | null>(null);
  const headMovedRef = useRef(false);
  const livenessPassedRef = useRef(false);

  const [challengeText, setChallengeText] = useState("");
  const [livenessPassed, setLivenessPassed] = useState(false);

  const [cameraActive, setCameraActive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("Camera is currently inactive.");
  const [error, setError] = useState("");
  const [faces, setFaces] = useState<FaceBox[]>([]);
  const [descriptorReady, setDescriptorReady] = useState(false);
  const [sampleCount, setSampleCount] = useState(0);
  const [enrollmentComplete, setEnrollmentComplete] = useState(false);
  const [enrollmentSaved, setEnrollmentSaved] = useState(false);
  const [matchResult, setMatchResult] = useState<MatchResult | null>(null);

  const stopCamera = () => {
    if (animationRef.current !== null) {
      cancelAnimationFrame(animationRef.current);
      animationRef.current = null;
    }

    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;

    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }

    latestDescriptorRef.current = null;
    detectionBusyRef.current = false;
    lastDetectionRef.current = 0;

    setFaces([]);
    setCameraActive(false);
    setDescriptorReady(false);
    setMatchResult(null);
    setMessage("Camera is currently inactive.");
  };

  const processLiveness = (data: LivenessData) => {
    if (livenessPassedRef.current) return;

    const challenge = challengesRef.current[challengeIndexRef.current];
    if (!challenge) return;

    if (challenge === "BLINK") {
      const ear = (data.leftEyeEAR + data.rightEyeEAR) / 2;

      if (openEARBaselineRef.current === null) {
        earCalibrationSumRef.current += ear;
        earCalibrationCountRef.current += 1;

        if (earCalibrationCountRef.current >= 12) {
          openEARBaselineRef.current =
            earCalibrationSumRef.current / earCalibrationCountRef.current;

          setChallengeText("Baseline ready. Blink your eyes naturally.");
          console.log("[ZeroKey] Open-eye baseline:", openEARBaselineRef.current);
        } else {
          setChallengeText(
            `Keep eyes open for calibration (${earCalibrationCountRef.current}/12).`
          );
        }
        return;
      }

      const closeThreshold = openEARBaselineRef.current * 0.82;
      const reopenThreshold = openEARBaselineRef.current * 0.95;

      if (performance.now() - lastEARLogRef.current > 150) {
        console.log("[ZeroKey EAR]", {
          current: ear.toFixed(3),
          baseline: openEARBaselineRef.current.toFixed(3),
          closeBelow: closeThreshold.toFixed(3),
          reopenAbove: reopenThreshold.toFixed(3),
        });
        lastEARLogRef.current = performance.now();
      }

      if (ear < closeThreshold) {
        blinkClosedRef.current = true;
      } else if (blinkClosedRef.current && ear > reopenThreshold) {
        blinkClosedRef.current = false;
        openEARBaselineRef.current = ear;
        advanceChallenge();
      }
      return;
    }

    if (baselineNoseRef.current === null) {
      baselineNoseRef.current = data.noseRatio;
      return;
    }

    const delta = Math.abs(data.noseRatio - baselineNoseRef.current);

    if (delta > 0.065) {
      headMovedRef.current = true;
    } else if (headMovedRef.current && delta < 0.025) {
      headMovedRef.current = false;
      baselineNoseRef.current = data.noseRatio;
      advanceChallenge();
    }
  };

  const advanceChallenge = () => {
    challengeIndexRef.current += 1;

    if (challengeIndexRef.current >= challengesRef.current.length) {
      livenessPassedRef.current = true;
      setLivenessPassed(true);
      setChallengeText("Movement challenge completed. Now verify your face.");
      return;
    }

    const next = challengesRef.current[challengeIndexRef.current];
    setChallengeText(
      next === "BLINK"
        ? "Blink your eyes naturally."
        : "Turn your head slightly, then face the camera again."
    );
  };

  const startDetection = () => {
    const detectFrame = async () => {
      const video = videoRef.current;

      if (!video || !streamRef.current) return;

      const now = performance.now();

      if (
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        now - lastDetectionRef.current >= 80 &&
        !detectionBusyRef.current
      ) {
        detectionBusyRef.current = true;
        lastDetectionRef.current = now;

        try {
          const results = await getFaceDescriptors(video);

          const boxes: FaceBox[] = results.map((result) => ({
            left:
              ((video.videoWidth - result.box.x - result.box.width) /
                video.videoWidth) *
              100,
            top: (result.box.y / video.videoHeight) * 100,
            width: (result.box.width / video.videoWidth) * 100,
            height: (result.box.height / video.videoHeight) * 100,
          }));

          setFaces(boxes);

          if (results.length === 1) {
            latestDescriptorRef.current = results[0].descriptor;
            setDescriptorReady(true);

            if (mode === "login" && results[0].liveness) {
              processLiveness(results[0].liveness);
            }
          } else {
            latestDescriptorRef.current = null;
            setDescriptorReady(false);
          }
        } catch (err) {
          console.error("Face detection error:", err);
          setError("Face analysis failed. Check model files and console.");
        } finally {
          detectionBusyRef.current = false;
        }
      }

      if (streamRef.current) {
        animationRef.current = requestAnimationFrame(detectFrame);
      }
    };

    animationRef.current = requestAnimationFrame(detectFrame);
  };

  const loadStoredEnrollment = async (reason: "mount" | "camera_start") => {
    const userId = identity?.user_id;
    const { descriptor, source } = await loadFaceTemplateWithSource(userId);
    console.info("[ZeroKey Layer2]", {
      event: "template_load",
      reason,
      mode,
      hasUserId: Boolean(userId),
      userIdPrefix: userId ? userId.slice(0, 8) : null,
      source,
      found: Boolean(descriptor),
      origin: window.location.origin,
    });

    if (descriptor) {
      completedDescriptorRef.current = new Float32Array(descriptor);
      setEnrollmentSaved(true);
      setEnrollmentComplete(true);
      return { found: true as const, source };
    }

    completedDescriptorRef.current = null;
    setEnrollmentSaved(false);
    setEnrollmentComplete(false);
    return { found: false as const, source };
  };

  useEffect(() => {
    if (mode !== "login") return;
    let cancelled = false;

    loadStoredEnrollment("mount")
      .then((res) => {
        if (cancelled) return;
        if (res.found) {
          setMessage("Saved face enrollment loaded. Start camera to verify.");
        }
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[ZeroKey Layer2] Failed to read stored enrollment:", err);
        setError("Could not read saved face enrollment from this browser.");
      });

    return () => {
      cancelled = true;
    };
  }, [mode, identity?.user_id]);

  const startCamera = async () => {
    setError("");
    setLoading(true);
    setMatchResult(null);
    setMessage("Requesting camera access...");

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Camera access is unavailable.");
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });

      streamRef.current = stream;

      const video = videoRef.current;
      if (!video) throw new Error("Camera preview element not found.");

      video.srcObject = stream;
      await video.play();

      setCameraActive(true);
      setMessage("Loading face recognition models...");

      await loadFaceModels();

      if (mode === "login") {
        const sequence: Challenge[] = Math.random() < 0.5
          ? ["BLINK", "TURN"]
          : ["TURN", "BLINK"];

        challengesRef.current = sequence;
        challengeIndexRef.current = 0;
        blinkClosedRef.current = false;
        openEARBaselineRef.current = null;
        earCalibrationSumRef.current = 0;
        earCalibrationCountRef.current = 0;
        baselineNoseRef.current = null;
        headMovedRef.current = false;
        livenessPassedRef.current = false;
        setLivenessPassed(false);

        setChallengeText(
          sequence[0] === "BLINK"
            ? "Blink your eyes naturally."
            : "Turn your head slightly, then face the camera again."
        );

        setMessage("Loading saved face enrollment...");

        const loadRes = await loadStoredEnrollment("camera_start");

        if (loadRes.found) {
          setMessage("Saved face enrollment loaded. Ready to verify.");
        } else {
          setError(
            "No enrolled face template found in this browser for this account. Layer 2 templates are stored locally per browser/origin — complete signup (or re-enroll) on this browser first."
          );
          setMessage("No saved face enrollment found.");
        }
      } else {
        setMessage("Face recognition engine ready.");
      }

      startDetection();
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : "Unknown error";

      console.error("ZeroKey Face Engine:", err);

      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;

      setCameraActive(false);
      setDescriptorReady(false);
      setFaces([]);
      setError(reason);
      setMessage("Face recognition could not start.");

      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    } finally {
      setLoading(false);
    }
  };

  const captureSample = () => {
    const descriptor = latestDescriptorRef.current;

    if (!descriptor || faces.length !== 1) {
      setError("A single clearly detected face is required.");
      return;
    }

    if (samplesRef.current.length >= REQUIRED_SAMPLES) return;

    samplesRef.current.push(new Float32Array(descriptor));

    const count = samplesRef.current.length;
    setSampleCount(count);
    setError("");
    setMatchResult(null);

    if (count === REQUIRED_SAMPLES) {
      const average = new Float32Array(128);

      for (const sample of samplesRef.current) {
        for (let i = 0; i < 128; i++) {
          average[i] += sample[i] / REQUIRED_SAMPLES;
        }
      }

      completedDescriptorRef.current = average;
      setEnrollmentComplete(true);
      setMessage("Five samples captured. Save your enrollment.");
    } else {
      setMessage(`Enrollment sample ${count} captured.`);
    }
  };

  const saveEnrollment = async () => {
    const descriptor = completedDescriptorRef.current;

    if (!descriptor || !enrollmentComplete) {
      setError("Capture all five samples first.");
      return;
    }

    setLoading(true);
    setError("");
    setMessage("Encrypting and saving face enrollment...");

    try {
      const userId = identity?.user_id;
      await saveFaceTemplate(Array.from(descriptor), userId);

      // Verify persistence immediately before advancing past Layer 2.
      const verification = await inspectFaceStorage(userId);
      const persisted = userId
        ? verification.hasUserTemplate
        : verification.hasLegacyTemplate;

      console.info("[ZeroKey Layer2]", {
        event: "enrollment_saved",
        hasUserId: Boolean(userId),
        userIdPrefix: userId ? userId.slice(0, 8) : null,
        persisted,
        source: verification.source,
        origin: window.location.origin,
      });

      if (!persisted) {
        throw new Error(
          "Face template could not be verified in browser storage after saving."
        );
      }

      setEnrollmentSaved(true);
      setMessage("Face enrollment saved successfully.");
      stopCamera();
      onVerified();
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : "Unknown storage error";

      console.error("Face enrollment save failed:", err);
      setError(`Could not save enrollment: ${reason}`);
      setMessage("Enrollment save failed.");
    } finally {
      setLoading(false);
    }
  };

  const verifyFaceMatch = async () => {
    const enrolled = completedDescriptorRef.current;
    const current = latestDescriptorRef.current;

    if (!enrolled) {
      setError("No saved face enrollment is loaded.");
      return;
    }

    if (!current || faces.length !== 1) {
      setError("A single detected face is required.");
      return;
    }

    if (mode === "login" && !livenessPassedRef.current) {
      setError("Complete the live movement challenge first.");
      return;
    }

    let sum = 0;

    for (let i = 0; i < 128; i++) {
      const difference = enrolled[i] - current[i];
      sum += difference * difference;
    }

    const distance = Math.sqrt(sum);
    const matched = distance < EXPERIMENTAL_THRESHOLD;

    setMatchResult({ distance, matched });
    setError("");

    if (!matched) {
      setMessage("Face descriptors do not match.");
      return;
    }

    if (mode === "signup") {
      // Never skip saveFaceTemplate() when clicking TEST FACE MATCH during signup.
      setMessage(
        enrollmentSaved
          ? "Test match passed. Face enrollment is saved."
          : "Test match passed. Click SAVE ENROLLMENT to save your face template before continuing."
      );
      return;
    }

    if (mode === "login" && identity && challengeId && challenge && onSign) {
      setLoading(true);
      setMessage("Recording Layer 2 verification with backend...");
      try {
        const confirmMessage = JSON.stringify([
          "ZEROKey-LAYER2-CONFIRM-v1",
          challengeId,
          identity.user_id,
          identity.device_id,
          challenge,
          "layer2_passed",
        ]);
        const signature = await onSign(confirmMessage);
        await apiRequest("/auth/login/layer2-confirm", {
          body: {
            user_id: identity.user_id,
            device_id: identity.device_id,
            challenge_id: challengeId,
            challenge,
            signature,
          },
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : "Backend Layer 2 confirmation failed.";
        setError(reason);
        setMessage("Layer 2 backend confirmation failed.");
        setLoading(false);
        return;
      }
      setLoading(false);
    }

    setMessage("Face verification successful.");
    stopCamera();
    onVerified();
  };

  const resetEnrollment = () => {
    samplesRef.current = [];
    completedDescriptorRef.current = null;

    setSampleCount(0);
    setEnrollmentComplete(false);
    setEnrollmentSaved(false);
    setMatchResult(null);
    setError("");
    setMessage("Enrollment reset. Capture five new samples.");
  };

  const removeEnrollment = async () => {
    setLoading(true);
    setError("");

    try {
      await deleteFaceTemplate(identity?.user_id);

      samplesRef.current = [];
      completedDescriptorRef.current = null;

      setSampleCount(0);
      setEnrollmentComplete(false);
      setEnrollmentSaved(false);
      setMatchResult(null);
      setError("");
      setMessage("Saved face enrollment deleted.");
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : "Unknown storage error";

      setError(`Could not delete enrollment: ${reason}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    return () => {
      if (animationRef.current !== null) {
        cancelAnimationFrame(animationRef.current);
      }

      streamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  const faceStatus = !cameraActive
    ? "CAMERA INACTIVE"
    : faces.length === 0
      ? "NO FACE DETECTED"
      : faces.length === 1
        ? "ONE FACE DETECTED"
        : "MULTIPLE FACES DETECTED";

  return (
    <main className="layer-two">
      <section className="biometric-panel">
        <header className="biometric-header">
          <div className="biometric-logo">Z</div>
          <span>
            ZERO<span>KEY</span>
          </span>
          <small>SECURITY LAYER 02</small>
        </header>

        <div className="biometric-center">
          <p className="biometric-eyebrow">
            {mode === "signup"
              ? "BIOMETRIC ENROLLMENT"
              : "IDENTITY VERIFICATION"}
          </p>

          <h1>Face Recognition</h1>

          <p className="biometric-description">
            Position your face inside the camera frame.
            Face descriptors are generated locally.
          </p>

          <div className="camera-frame">
            <video
              ref={videoRef}
              className={
                cameraActive ? "camera-video active" : "camera-video"
              }
              autoPlay
              muted
              playsInline
            />

            {!cameraActive && (
              <div className="camera-placeholder">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h3l2-2h6l2 2h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z" />
                  <circle cx="12" cy="13" r="4" />
                </svg>
                <span>CAMERA PREVIEW</span>
              </div>
            )}

            {cameraActive &&
              faces.map((face, index) => (
                <div
                  key={index}
                  className="face-detection-box"
                  style={{
                    left: `${face.left}%`,
                    top: `${face.top}%`,
                    width: `${face.width}%`,
                    height: `${face.height}%`,
                  }}
                />
              ))}

            <div className="camera-corner top-left" />
            <div className="camera-corner top-right" />
            <div className="camera-corner bottom-left" />
            <div className="camera-corner bottom-right" />
          </div>

          <div className="face-info">
            <div className="biometric-status">
              <span
                className={
                  cameraActive && faces.length === 1
                    ? "biometric-dot active"
                    : "biometric-dot"
                }
              />
              {faceStatus}
            </div>

            <span className="face-count">FACES: {faces.length}</span>
          </div>

          <div className="descriptor-status">
            <span>FACE DESCRIPTOR</span>
            <strong>
              {descriptorReady ? "128 DIMENSIONS READY" : "WAITING"}
            </strong>
          </div>

          {mode === "signup" && cameraActive && (
            <div className="enrollment-progress">
              <p>
                ENROLLMENT SAMPLES: {sampleCount}/{REQUIRED_SAMPLES}
              </p>

              <div className="enrollment-track">
                <div
                  className="enrollment-fill"
                  style={{
                    width: `${(sampleCount / REQUIRED_SAMPLES) * 100}%`,
                  }}
                />
              </div>

              <button
                className="biometric-button"
                onClick={captureSample}
                disabled={
                  !descriptorReady ||
                  enrollmentComplete ||
                  loading
                }
              >
                <span>
                  {enrollmentComplete
                    ? "SAMPLES CAPTURED"
                    : "CAPTURE FACE SAMPLE"}
                </span>
                <span>+</span>
              </button>

              {enrollmentComplete && !enrollmentSaved && (
                <button
                  className="biometric-button"
                  onClick={saveEnrollment}
                  disabled={loading}
                >
                  <span>SAVE ENROLLMENT</span>
                  <span>↓</span>
                </button>
              )}

              {enrollmentSaved && (
                <div className="biometric-message success">
                  <strong>ENROLLMENT SAVED</strong>
                  <p>Encrypted face template stored locally.</p>
                </div>
              )}

              {enrollmentComplete && (
                <button
                  className="biometric-button"
                  onClick={verifyFaceMatch}
                  disabled={!descriptorReady || loading}
                >
                  <span>TEST FACE MATCH</span>
                  <span>→</span>
                </button>
              )}

              <button
                className="biometric-continue"
                onClick={resetEnrollment}
                disabled={loading}
              >
                RESET SAMPLES
              </button>

              {enrollmentSaved && (
                <button
                  className="biometric-continue"
                  onClick={removeEnrollment}
                  disabled={loading}
                >
                  DELETE SAVED ENROLLMENT
                </button>
              )}
            </div>
          )}

          {mode === "login" && (
            <div className="enrollment-progress">
              <div className="biometric-message">
                <strong>LIVE MOVEMENT CHECK</strong>
                <p>{challengeText || "Start the camera to begin."}</p>
                <p>{livenessPassed ? "CHALLENGE PASSED" : "CHALLENGE PENDING"}</p>
              </div>
              <div className="descriptor-status">
                <span>STORED ENROLLMENT</span>
                <strong>
                  {enrollmentSaved ? "LOADED" : "NOT AVAILABLE"}
                </strong>
              </div>

              <button
                className="biometric-button"
                onClick={verifyFaceMatch}
                disabled={
                  !cameraActive ||
                  !descriptorReady ||
                  !enrollmentSaved ||
                  !livenessPassed ||
                  loading
                }
              >
                <span>VERIFY FACE</span>
                <span>→</span>
              </button>
            </div>
          )}

          {enrollmentComplete && mode === "signup" && (
            <div className="biometric-message success">
              Five samples captured. Average descriptor is available.
              {enrollmentSaved
                ? " Enrollment has been saved."
                : " Save enrollment to persist it."}
            </div>
          )}

          {matchResult && (
            <div
              className={
                matchResult.matched
                  ? "biometric-message success"
                  : "biometric-message"
              }
            >
              <strong>
                {matchResult.matched
                  ? "EXPERIMENTAL MATCH"
                  : "NO MATCH"}
              </strong>
              <p>
                Descriptor distance: {matchResult.distance.toFixed(4)}
              </p>
              <p>
                {matchResult.matched
                  ? "Current descriptor is within the experimental threshold."
                  : "Current descriptor is outside the experimental threshold."}
              </p>
            </div>
          )}

          {error && <div className="biometric-message">{error}</div>}

          <div className="biometric-status">{message}</div>

          <button
            className="biometric-button"
            onClick={cameraActive ? stopCamera : startCamera}
            disabled={loading}
          >
            <span>
              {loading
                ? "INITIALIZING..."
                : cameraActive
                  ? "STOP CAMERA"
                  : "START CAMERA"}
            </span>
            <span>{cameraActive ? "■" : "→"}</span>
          </button>

          <p className="camera-note">
            Experimental face recognition only. This implementation does
            not provide reliable anti-spoofing or production-grade identity
            authentication.
          </p>
        </div>

        <footer className="biometric-footer">
          <span>ZERO TRUST ARCHITECTURE</span>
          <span>LOCAL CAMERA ACCESS</span>
        </footer>
      </section>
    </main>
  );
}
