import { useState, useRef, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import * as tf from '@tensorflow/tfjs';
import '@tensorflow/tfjs-backend-webgl';
import * as handpose from '@tensorflow-models/handpose';
import api from '../../services/api';

export default function HandLogin() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const email = searchParams.get('email');
  const isNewUser = searchParams.get('isNewUser') === 'true';

  const [isScanning, setIsScanning] = useState(false);
  const [gestureDetected, setGestureDetected] = useState(false);
  const [cameraError, setCameraError] = useState(false);
  const [modelLoading, setModelLoading] = useState(true);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const modelRef = useRef<any>(null);
  const animationRef = useRef<number | null>(null);
  const landmarksRef = useRef<any[]>([]);

  // ─── Guard ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!email) {
      toast.error('Session expired – please start over');
      navigate('/login/face');
    } else {
      initHandDetection();
    }
    return () => {
      stopCamera();
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
    };
  }, [email]);

  // ─── Load Handpose Model ──────────────────────────────────────
  const initHandDetection = async () => {
    try {
      await tf.setBackend('webgl');
      await tf.ready();
      // Load the handpose model
      const model = await handpose.load({
        maxContinuousChecks: 5, // optional
        detectionConfidence: 0.8,
        iouThreshold: 0.3,
        scoreThreshold: 0.6,
      });
      modelRef.current = model;
      setModelLoading(false);
      await startCamera();
    } catch (error) {
      console.error('Hand model load error:', error);
      toast.error('Failed to load hand detection model');
      setModelLoading(false);
    }
  };

  // ─── Camera ─────────────────────────────────────────────────────
  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: 640, height: 480 }
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        streamRef.current = stream;
        await videoRef.current.play();
        setCameraError(false);
      }
    } catch (error) {
      console.error('Camera error:', error);
      setCameraError(true);
      toast.error('Camera access denied');
    }
  };

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (animationRef.current) {
      cancelAnimationFrame(animationRef.current);
      animationRef.current = null;
    }
  };

  // ─── Detection Loop ─────────────────────────────────────────────
  const startDetectionLoop = useCallback(() => {
    if (!videoRef.current || !modelRef.current) return;

    const detect = async () => {
      if (!isScanning || gestureDetected) {
        animationRef.current = null;
        return;
      }

      try {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || video.paused || video.readyState < 2) {
          animationRef.current = requestAnimationFrame(detect);
          return;
        }

        // Run hand detection using handpose
        const predictions = await modelRef.current.estimateHands(video, {
          flipHorizontal: true, // mirror for front camera
        });

        // Draw landmarks on canvas
        drawHand(predictions);

        if (predictions.length > 0) {
          // Hand detected – extract landmarks
          const landmarks = predictions[0].landmarks.map((p: any) => [p[0], p[1], p[2] || 0]);
          landmarksRef.current = landmarks;

          // Stop scanning and proceed to verification
          setGestureDetected(true);
          toast.success('Hand detected! 🤚');
          setIsScanning(false);
          if (animationRef.current) cancelAnimationFrame(animationRef.current);
          animationRef.current = null;

          // Send to backend for verification
          await verifyHand(landmarks);
        } else {
          // No hand – continue scanning
          animationRef.current = requestAnimationFrame(detect);
        }
      } catch (error) {
        console.error('Detection error:', error);
        setTimeout(() => {
          if (isScanning && !gestureDetected) {
            animationRef.current = requestAnimationFrame(detect);
          }
        }, 500);
      }
    };

    detect();
  }, [isScanning, gestureDetected]);

  // ─── Draw hand landmarks on canvas ─────────────────────────────
  const drawHand = (predictions: any[]) => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (predictions.length === 0) return;

    const landmarks = predictions[0].landmarks; // array of [x,y,z]
    ctx.fillStyle = '#00ffcc';
    ctx.strokeStyle = '#00ffcc';
    ctx.lineWidth = 2;

    // Draw keypoints
    landmarks.forEach((p: number[]) => {
      ctx.beginPath();
      ctx.arc(p[0], p[1], 4, 0, 2 * Math.PI);
      ctx.fill();
    });
  };

  // ─── Verify Hand with Backend ──────────────────────────────────
  const verifyHand = async (landmarks: any[]) => {
    try {
      const payload = {
        email,
        landmarks: JSON.stringify(landmarks),
        geometry: JSON.stringify(landmarks),
        quality: 85,
        isNewUser,
      };

      const endpoint = isNewUser ? '/biometric/hand/register' : '/biometric/hand/verify';
      const res = await api.post(endpoint, payload);

      if (res.data.success) {
        toast.success(isNewUser ? 'Hand registered!' : 'Hand verified!');
        setTimeout(() => {
          navigate(
            `/login/gesture?email=${encodeURIComponent(email!)}&isNewUser=${isNewUser}`
          );
        }, 800);
      } else {
        toast.error('Hand verification failed. Please try again.');
        setGestureDetected(false);
        setIsScanning(false);
      }
    } catch (error) {
      console.error('Verification error:', error);
      toast.error('Hand verification failed. Please try again.');
      setGestureDetected(false);
      setIsScanning(false);
    }
  };

  // ─── Scan Hand Button Handler ──────────────────────────────────
  const handleScanClick = () => {
    if (isScanning || gestureDetected || modelLoading) return;
    setIsScanning(true);
    setGestureDetected(false);
    landmarksRef.current = [];
    startDetectionLoop();
  };

  // ─── Back to Face ──────────────────────────────────────────────
  const goBackToFace = () => {
    navigate(
      `/login/face?email=${encodeURIComponent(email!)}&isNewUser=${isNewUser}`
    );
  };

  // ─── UI ──────────────────────────────────────────────────────────
  if (!email) return null;

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-gray-900 to-gray-800">
      <div className="max-w-md w-full bg-white/10 backdrop-blur-lg p-8 rounded-2xl shadow-2xl border border-white/20">
        <div className="text-center mb-6">
          <div className="text-4xl mb-2">🤚</div>
          <h2 className="text-2xl font-bold text-white">Hand Verification</h2>
          <p className="text-gray-400 text-sm">{email}</p>
          {isNewUser && <p className="text-green-400 text-xs mt-1">✨ New user – registering hand</p>}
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
            <div className="w-56 h-56 border-2 border-purple-500 rounded-full opacity-70 animate-pulse" />
          </div>

          {modelLoading && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/50">
              <p className="text-white text-sm">Loading hand model...</p>
            </div>
          )}

          {gestureDetected && (
            <div className="absolute top-4 right-4 bg-green-500/80 text-white px-3 py-1 rounded-full text-sm font-medium">
              ✅ Hand Detected
            </div>
          )}
          {cameraError && (
            <div className="absolute top-4 left-4 bg-red-500/80 text-white px-3 py-1 rounded-full text-sm">
              ⚠️ No Camera
            </div>
          )}
        </div>

        <div className="text-center mb-4 min-h-8">
          {!cameraError && !modelLoading && !isScanning && !gestureDetected && (
            <p className="text-gray-400 text-sm">Show your hand, then tap "Scan Hand"</p>
          )}
          {isScanning && !gestureDetected && (
            <p className="text-yellow-400 text-sm animate-pulse">🔍 Scanning for hand...</p>
          )}
          {gestureDetected && (
            <p className="text-green-400 text-sm">✅ Hand verified! Moving to gesture challenge...</p>
          )}
          {cameraError && (
            <p className="text-red-400 text-sm">⚠️ Camera not available – please allow access</p>
          )}
          {modelLoading && (
            <p className="text-gray-400 text-sm">⏳ Loading AI model...</p>
          )}
        </div>

        {!cameraError && !modelLoading && !isScanning && !gestureDetected && (
          <button
            onClick={handleScanClick}
            className="w-full bg-gradient-to-r from-purple-500 to-pink-600 text-white py-3 rounded-lg font-semibold hover:opacity-90 transition shadow-lg"
          >
            🤚 Scan Hand
          </button>
        )}

        {(isScanning || gestureDetected) && (
          <button
            disabled
            className="w-full bg-gray-600 text-white py-3 rounded-lg font-semibold cursor-not-allowed opacity-50"
          >
            {isScanning ? 'Scanning...' : 'Verified!'}
          </button>
        )}

        {cameraError && (
          <button
            onClick={startCamera}
            className="w-full bg-blue-600 text-white py-3 rounded-lg font-semibold hover:bg-blue-700 transition"
          >
            🔄 Retry Camera
          </button>
        )}

        <button
          onClick={goBackToFace}
          className="w-full mt-3 text-gray-500 text-sm hover:text-gray-300 transition"
        >
          ← Back to Face Login
        </button>
      </div>
    </div>
  );
}