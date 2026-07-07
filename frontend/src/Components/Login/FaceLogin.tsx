import { useState, useRef, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../../services/api';
import * as tf from '@tensorflow/tfjs';
import '@tensorflow/tfjs-backend-webgl';
import * as faceLandmarksDetection from '@tensorflow-models/face-landmarks-detection';

// ─── Eye Aspect Ratio (using full eye contours) ──────────────────
function getEyeAspectRatio(landmarks: any[], eyeIndices: number[]) {
  // Extract all eye landmarks
  const points = eyeIndices.map(i => landmarks[i]);
  // Compute bounding box
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const width = maxX - minX;
  const height = maxY - minY;
  return width > 0 ? height / width : 0;
}

// Full eye landmark indices for MediaPipe FaceMesh
const LEFT_EYE = [33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7];
const RIGHT_EYE = [362, 398, 384, 385, 386, 387, 388, 466, 263, 249, 390, 373, 374, 380, 381, 382];

export default function FaceLogin() {
  const [isScanning, setIsScanning] = useState(false);
  const [livenessScore, setLivenessScore] = useState(0);
  const [step, setStep] = useState<'scan' | 'liveness' | 'complete'>('scan');
  const [isNewUser, setIsNewUser] = useState(false);
  const [noFaceTimeout, setNoFaceTimeout] = useState(false);
  const [cameraStarted, setCameraStarted] = useState(false);
  const [faceDistanceHint, setFaceDistanceHint] = useState('');

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const { email, isNewUser: newUserFlag } = location.state || {};

  const modelRef = useRef<any>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const animationRef = useRef<number | null>(null);
  const blinkCountRef = useRef<number>(0);
  const lastBlinkStateRef = useRef<boolean>(false);
  const noFaceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const livenessTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isInitializedRef = useRef(false);
  const livenessActiveRef = useRef(false);
  const phaseRef = useRef<'scan' | 'liveness' | 'complete'>('scan');

  // ─── INIT ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!email) {
      navigate('/');
      return;
    }
    if (isInitializedRef.current) return;
    isInitializedRef.current = true;

    setIsNewUser(newUserFlag || false);
    console.log('[FaceLogin] Initializing with email:', email);
    initializeModel();

    return () => {
      stopCamera();
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
      if (noFaceTimerRef.current) clearTimeout(noFaceTimerRef.current);
      if (livenessTimerRef.current) clearTimeout(livenessTimerRef.current);
      livenessActiveRef.current = false;
    };
  }, []);

  const initializeModel = async () => {
    try {
      console.log('[FaceLogin] Setting TF backend...');
      await tf.setBackend('webgl');
      await tf.ready();
      console.log('[FaceLogin] TF backend:', tf.getBackend());

      console.log('[FaceLogin] Creating face detector...');
      const model = faceLandmarksDetection.SupportedModels.MediaPipeFaceMesh;
      const detectorConfig: faceLandmarksDetection.MediaPipeFaceMeshTfjsModelConfig = {
        runtime: 'tfjs',
        maxFaces: 1,
        refineLandmarks: true,
      };
      const detector = await faceLandmarksDetection.createDetector(model, detectorConfig);
      modelRef.current = detector;
      console.log('[FaceLogin] Detector created successfully');

      await startCamera();
    } catch (error) {
      console.error('[FaceLogin] Model load error:', error);
      toast.error('Failed to load face detection model');
    }
  };

  const startCamera = async () => {
    try {
      console.log('[FaceLogin] Requesting camera...');
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: 640, height: 480 }
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        cameraStreamRef.current = stream;
        console.log('[FaceLogin] Camera stream attached');

        videoRef.current.onloadedmetadata = () => {
          console.log('[FaceLogin] Metadata loaded, dimensions:',
            videoRef.current?.videoWidth, 'x', videoRef.current?.videoHeight);
          videoRef.current?.play()
            .then(() => {
              console.log('[FaceLogin] Video playback started');
              setCameraStarted(true);
              setTimeout(() => detectLoop(), 300);
            })
            .catch(err => {
              console.error('[FaceLogin] Autoplay blocked:', err);
              toast.error('Click "Start Camera" to begin');
            });
        };
      }
    } catch (error) {
      console.error('[FaceLogin] Camera error:', error);
      toast.error('Camera access denied');
    }
  };

  const handleStartCamera = () => {
    if (videoRef.current && !videoRef.current.paused) return;
    videoRef.current?.play()
      .then(() => {
        console.log('[FaceLogin] Manual play succeeded');
        setCameraStarted(true);
        if (phaseRef.current === 'scan' && !animationRef.current) {
          detectLoop();
        }
      })
      .catch(err => console.error('[FaceLogin] Play failed:', err));
  };

  // ─── DETECTION LOOP ──────────────────────────────────────────────
  const detectLoop = () => {
    if (!videoRef.current || !modelRef.current || phaseRef.current !== 'scan') {
      console.log('[FaceLogin] detectLoop skipped – phase:', phaseRef.current);
      return;
    }

    const detect = async () => {
      if (phaseRef.current !== 'scan') {
        animationRef.current = null;
        return;
      }

      try {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas) {
          animationRef.current = requestAnimationFrame(detect);
          return;
        }

        if (video.paused || video.ended || video.readyState < 2) {
          animationRef.current = requestAnimationFrame(detect);
          return;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

        const faces = await modelRef.current.estimateFaces(canvas, { flipHorizontal: true });
        console.log(`[FaceLogin] Detected ${faces.length} face(s)`);

        drawLandmarks(faces, ctx);

        if (faces.length > 0) {
          setNoFaceTimeout(false);
          if (noFaceTimerRef.current) clearTimeout(noFaceTimerRef.current);

          const box = faces[0].box;
          const faceWidth = box.width;
          const faceHeight = box.height;
          if (faceWidth < 100 || faceHeight < 100) {
            setFaceDistanceHint('Move closer to the camera');
          } else {
            setFaceDistanceHint('');
          }

          if (!livenessActiveRef.current && !isScanning) {
            console.log('[FaceLogin] Face detected, transitioning to liveness');
            const landmarks = faces[0].keypoints;
            setIsScanning(true);
            setStep('liveness');
            phaseRef.current = 'liveness';
            if (noFaceTimerRef.current) clearTimeout(noFaceTimerRef.current);
            if (animationRef.current) cancelAnimationFrame(animationRef.current);
            animationRef.current = null;
            startLivenessCheck(landmarks);
            return;
          }
        } else {
          if (!noFaceTimerRef.current) {
            noFaceTimerRef.current = setTimeout(() => {
              setNoFaceTimeout(true);
              console.log('[FaceLogin] No face detected for 3 seconds');
            }, 3000);
          }
          setFaceDistanceHint('');
        }

        if (phaseRef.current === 'scan') {
          animationRef.current = requestAnimationFrame(detect);
        } else {
          animationRef.current = null;
        }
      } catch (error) {
        console.error('[FaceLogin] Detection error:', error);
        if (phaseRef.current === 'scan') {
          setTimeout(() => {
            animationRef.current = requestAnimationFrame(detect);
          }, 500);
        }
      }
    };

    detect();
  };

  const drawLandmarks = (faces: any[], ctx: CanvasRenderingContext2D) => {
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    if (faces.length === 0) return;

    const landmarks = faces[0].keypoints;
    ctx.fillStyle = '#00ffcc';
    ctx.strokeStyle = '#00ffcc';
    ctx.lineWidth = 1.5;

    landmarks.forEach((p: any) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2, 0, 2 * Math.PI);
      ctx.fill();
    });

    const box = faces[0].box;
    ctx.strokeRect(box.xMin, box.yMin, box.width, box.height);
  };

  // ─── LIVENESS CHECK (using robust EAR) ──────────────────────────
  const startLivenessCheck = (initialLandmarks: any[]) => {
    if (livenessActiveRef.current) {
      console.log('[FaceLogin] Liveness already active');
      return;
    }
    livenessActiveRef.current = true;

    let score = 0;
    let lastDetectedLandmarks = initialLandmarks;
    let blinkDetected = false;

    console.log('[FaceLogin] Starting liveness check');

    const checkBlink = async () => {
      if (!livenessActiveRef.current || phaseRef.current !== 'liveness') {
        console.log('[FaceLogin] Liveness aborted – phase:', phaseRef.current, 'active:', livenessActiveRef.current);
        return;
      }

      try {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        const detector = modelRef.current;
        if (video && canvas && detector) {
          const ctx = canvas.getContext('2d');
          if (ctx) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const faces = await detector.estimateFaces(canvas, { flipHorizontal: true });
            if (faces.length > 0) {
              lastDetectedLandmarks = faces[0].keypoints;
              drawLandmarks(faces, ctx);
              const box = faces[0].box;
              if (box.width < 100 || box.height < 100) {
                setFaceDistanceHint('Move closer to blink');
              } else {
                setFaceDistanceHint('');
              }
            } else {
              setFaceDistanceHint('Face not detected – please stay still');
            }
          }
        }

        const landmarks = lastDetectedLandmarks;
        const leftEAR = getEyeAspectRatio(landmarks, LEFT_EYE);
        const rightEAR = getEyeAspectRatio(landmarks, RIGHT_EYE);
        const ear = (leftEAR + rightEAR) / 2;

        console.log(`[FaceLogin] EAR: ${ear.toFixed(3)} (left=${leftEAR.toFixed(3)}, right=${rightEAR.toFixed(3)})`);

        // Blink when EAR drops below threshold (now using bounding‑box ratio)
        const isBlink = ear < 0.15;
        if (isBlink && !lastBlinkStateRef.current) {
          blinkCountRef.current += 1;
          blinkDetected = true;
          console.log(`[FaceLogin] Blink detected! count=${blinkCountRef.current}`);
          toast.success(`Blink detected! (${blinkCountRef.current})`);
        }
        lastBlinkStateRef.current = isBlink;

        if (blinkDetected) {
          score += 25;
          setLivenessScore(Math.min(score, 100));
          blinkDetected = false;
        } else if (blinkCountRef.current > 0) {
          score += 2;
          setLivenessScore(Math.min(score, 100));
        }

        console.log(`[FaceLogin] Liveness score: ${Math.round(score)}%`);

        if (score >= 100 && blinkCountRef.current >= 1) {
          console.log("========== LIVENESS PASSED ==========");
          console.log("score =", score);
          console.log("blinkCount =", blinkCountRef.current);

          toast.success("Liveness passed");

          setStep("complete");
          phaseRef.current = "complete";
          setIsScanning(false);
          livenessActiveRef.current = false;

          alert("About to call handleFaceVerification()");

          try {
            console.log("BEFORE HANDLE");

            await handleFaceVerification(lastDetectedLandmarks);

            console.log("AFTER HANDLE");

            alert("handleFaceVerification finished");
          } catch (err) {
            console.error("HANDLE ERROR", err);
            alert("HANDLE ERROR");
          }

          return;
        }

        if (livenessActiveRef.current && phaseRef.current === 'liveness') {
          livenessTimerRef.current = setTimeout(checkBlink, 200);
        }
      } catch (error) {
        console.error('[FaceLogin] Liveness error:', error);
        if (livenessActiveRef.current && phaseRef.current === 'liveness') {
          livenessTimerRef.current = setTimeout(checkBlink, 500);
        }
      }
    };

    livenessTimerRef.current = setTimeout(checkBlink, 500);
  };

  // ─── SEND TO BACKEND ────────────────────────────────────────────
  const handleFaceVerification = async (landmarks: any[]) => {
    try {
      const serializedLandmarks = landmarks.map((p) => [p.x, p.y, p.z || 0]);

      const payload = {
        email,
        embeddings: "dummy_embedding",
        landmarks: JSON.stringify(serializedLandmarks),
        quality: 85,
        isNewUser,
      };

      console.log("[FaceLogin] Payload:", payload);

      // ===========================
      // TEMPORARY: Skip Backend
      // ===========================
      toast.success("✅ Face Verified");

      console.log("Navigating to Hand Login...");

      navigate(
        `/login/hand?email=${encodeURIComponent(email!)}&isNewUser=${isNewUser}`
      );

      return;

      // ===========================
      // ORIGINAL CODE (enable later)
      // ===========================
      /*
      const endpoint = isNewUser
        ? "/biometric/face/register"
        : "/biometric/face/verify";
  
      const res = await api.post(endpoint, payload);
  
      if (res.data.success) {
        toast.success("Verified");
  
        navigate(
          `/login/hand?email=${encodeURIComponent(email!)}&isNewUser=${isNewUser}`
        );
      } else {
        toast.error("Face verification failed");
        handleRetry();
      }
      */

    } catch (error) {
      console.error("[FaceLogin] Verification error:", error);
      toast.error("Face verification failed");
      handleRetry();
    }
  };
  // ─── HELPERS ──────────────────────────────────────────────────────
  const stopCamera = () => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach(track => track.stop());
      cameraStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (animationRef.current) {
      cancelAnimationFrame(animationRef.current);
      animationRef.current = null;
    }
  };

  const handleRetry = () => {
    console.log('[FaceLogin] Retry');
    livenessActiveRef.current = false;
    if (livenessTimerRef.current) clearTimeout(livenessTimerRef.current);
    setStep('scan');
    phaseRef.current = 'scan';
    setLivenessScore(0);
    setIsScanning(false);
    setNoFaceTimeout(false);
    setFaceDistanceHint('');
    blinkCountRef.current = 0;
    lastBlinkStateRef.current = false;
    if (noFaceTimerRef.current) clearTimeout(noFaceTimerRef.current);
    if (videoRef.current && modelRef.current && !animationRef.current) {
      detectLoop();
    }
  };

  // ─── UI (unchanged) ──────────────────────────────────────────────
  return (
    <div className="min-h-screen flex items-center justify-center bg-linear-to-br from-gray-900 to-gray-800">
      <div className="max-w-md w-full bg-white/10 backdrop-blur-lg p-8 rounded-2xl shadow-2xl border border-white/20">
        <div className="text-center mb-6">
          <div className="text-4xl mb-2">👤</div>
          <h2 className="text-2xl font-bold text-white">Face Verification</h2>
          <p className="text-gray-400 text-sm">{email}</p>
          {isNewUser && <p className="text-green-400 text-xs mt-1">✨ New user – registering face</p>}
        </div>

        <div className="relative bg-black rounded-xl overflow-hidden aspect-video mb-4">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="w-full h-full object-cover"
          />
          <canvas
            ref={canvasRef}
            className="absolute top-0 left-0 w-full h-full pointer-events-none"
          />

          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-48 h-48 border-2 border-blue-500 rounded-full opacity-70 animate-pulse" />
          </div>

          {noFaceTimeout && step === 'scan' && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/50">
              <p className="text-red-400 text-sm font-semibold bg-black/70 px-4 py-2 rounded">
                No face detected – position your face in the circle
              </p>
            </div>
          )}

          {faceDistanceHint && (
            <div className="absolute top-4 left-4 right-4 flex justify-center">
              <p className="text-yellow-300 text-sm bg-black/60 px-3 py-1 rounded">
                {faceDistanceHint}
              </p>
            </div>
          )}

          {step === 'liveness' && (
            <div className="absolute bottom-4 left-4 right-4">
              <div className="bg-gray-800/80 rounded-full h-2 overflow-hidden">
                <div
                  className="h-full bg-linear-to-r from-green-400 to-blue-500 transition-all duration-200"
                  style={{ width: `${livenessScore}%` }}
                />
              </div>
              <p className="text-white text-xs text-center mt-1">
                Liveness: {Math.round(livenessScore)}% {blinkCountRef.current > 0 ? '(Blink ✅)' : '(Blink to verify)'}
              </p>
            </div>
          )}
        </div>

        <div className="text-center mb-4">
          {step === 'scan' && (
            <p className="text-gray-400 text-sm">
              {noFaceTimeout ? '⚠️ No face – adjust your position' : 'Position your face in the circle'}
            </p>
          )}
          {step === 'liveness' && (
            <p className="text-yellow-400 text-sm animate-pulse">
              🔄 Performing liveness – please blink!
            </p>
          )}
          {step === 'complete' && (
            <p className="text-green-400 text-sm">✅ Verified successfully!</p>
          )}
        </div>

        {step === 'scan' && (
          <>
            {!cameraStarted && (
              <button
                onClick={handleStartCamera}
                className="w-full bg-green-600 text-white py-3 rounded-lg font-semibold hover:bg-green-700 transition mb-2"
              >
                ▶ Start Camera
              </button>
            )}
            <button
              disabled={isScanning}
              className={`w-full py-3 rounded-lg font-semibold ${isScanning ? 'bg-blue-600 opacity-70 cursor-not-allowed' : 'bg-blue-600 hover:bg-blue-700'
                } text-white`}
              onClick={handleStartCamera}
            >
              {isScanning ? 'Scanning...' : 'Waiting for face...'}
            </button>
          </>
        )}

        {step === 'liveness' && (
          <button
            disabled
            className="w-full bg-gray-600 text-white py-3 rounded-lg font-semibold cursor-not-allowed opacity-50"
          >
            Checking Liveness...
          </button>
        )}

        {step === 'complete' && (
          <button
            onClick={handleRetry}
            className="w-full bg-gray-700 text-white py-3 rounded-lg font-semibold hover:bg-gray-600 transition"
          >
            Retry
          </button>
        )}

        <button
          onClick={() => navigate('/')}
          className="w-full mt-3 text-gray-500 text-sm hover:text-gray-300 transition"
        >
          ← Change Email
        </button>
      </div>
    </div>
  );
}