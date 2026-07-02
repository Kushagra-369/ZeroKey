import { useState, useRef, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../../services/api';
import * as tf from '@tensorflow/tfjs';
import '@tensorflow/tfjs-backend-webgl';
import * as faceLandmarksDetection from '@tensorflow-models/face-landmarks-detection';

export default function FaceLogin() {
  const [isScanning, setIsScanning] = useState(false);
  const [livenessScore, setLivenessScore] = useState(0);
  const [step, setStep] = useState<'scan' | 'liveness' | 'complete'>('scan');
  const [isNewUser, setIsNewUser] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const { email, isNewUser: newUserFlag } = location.state || {};
  const modelRef = useRef<any>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (!email) {
      navigate('/');
      return;
    }
    setIsNewUser(newUserFlag || false);
    initializeModel();
    return () => {
      stopCamera();
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, []);

  const initializeModel = async () => {
    try {
      // Load face landmarks model
      console.log("Loading TF...");

      await tf.setBackend('webgl');
      await tf.ready();
      console.log("Backend:", tf.getBackend());

      const model = faceLandmarksDetection.SupportedModels.MediaPipeFaceMesh;
      const detectorConfig: faceLandmarksDetection.MediaPipeFaceMeshTfjsModelConfig = {
        runtime: "tfjs",
        maxFaces: 1,
        refineLandmarks: true,
      };

      const detector = await faceLandmarksDetection.createDetector(
        model,
        detectorConfig
      );
      console.log("Detector created:", detector);

      modelRef.current = detector;

      // Start camera after model is loaded
      await startCamera();
    } catch (error) {
      console.error('Model load error:', error);
      toast.error('Failed to load face detection model');
    }
  };

  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: 640, height: 480 }
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        cameraStreamRef.current = stream;
        console.log("Starting camera...");
        await videoRef.current.play();

        console.log("Video playing");

        detectFace();

        console.log("Video ready:", videoRef.current.videoWidth, videoRef.current.videoHeight);
        // Start detection loop
      }
    } catch (error) {
      toast.error('Camera access denied');
    }
  };

  const detectFace = async () => {
    console.log("Detect loop");

    if (!videoRef.current || !modelRef.current) return;
    try {
      const video = videoRef.current;
      const detector = modelRef.current;
      const faces = await detector.estimateFaces(video, {
        flipHorizontal: false,
      });
      console.log(faces);
      console.log({
        readyState: video.readyState,
        currentTime: video.currentTime,
        width: video.videoWidth,
        height: video.videoHeight
      });
      if (faces.length > 0 && step === 'scan' && !isScanning) {
        // Face detected
        setIsScanning(true);
        toast.success('Face detected!');
        setStep('liveness');
        simulateLivenessCheck();
      }

      // Continue detection loop (every 200ms)
      requestAnimationFrame(detectFace);
    } catch (error) {
      console.error('Detection error:', error);
      // Retry after a delay
      setTimeout(detectFace, 200);
    }
  };

  const simulateLivenessCheck = () => {
    let score = 0;
    intervalRef.current = setInterval(() => {
      score += Math.random() * 10 + 5;
      setLivenessScore(Math.min(score, 100));

      if (score >= 100) {
        if (intervalRef.current) clearInterval(intervalRef.current);
        toast.success('Liveness check passed! ✅');
        setStep('complete');
        setIsScanning(false);
        // Proceed to face verification
        handleFaceVerification();
      }
    }, 200);
  };

  const handleFaceVerification = async () => {
    try {
      // In a real app, you would extract actual face embeddings/landmarks.
      // Here we send a mock payload; you can later replace with actual data.
      const payload = {
        email,
        embeddings: 'mock_face_embedding_data',
        landmarks: 'mock_face_landmarks',
        quality: 85,
        isNewUser
      };

      const endpoint = isNewUser ? '/biometric/face/register' : '/biometric/face/verify';
      const res = await api.post(endpoint, payload);

      if (res.data.success) {
        toast.success(isNewUser ? 'Face registered!' : 'Face verified!');
        setTimeout(() => {
          navigate('/login/hand', { state: { email, isNewUser } });
        }, 500);
      } else {
        toast.error('Face verification failed. Please try again.');
        setStep('scan');
        setIsScanning(false);
      }
    } catch (error) {
      console.error('Verification error:', error);
      toast.error('Face verification failed. Please try again.');
      setStep('scan');
      setIsScanning(false);
    }
  };

  const stopCamera = () => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach(track => track.stop());
      cameraStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  };

  const handleRetry = () => {
    setStep('scan');
    setLivenessScore(0);
    setIsScanning(false);
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-gray-900 to-gray-800">
      <div className="max-w-md w-full bg-white/10 backdrop-blur-lg p-8 rounded-2xl shadow-2xl border border-white/20">
        <div className="text-center mb-6">
          <div className="text-4xl mb-2">👤</div>
          <h2 className="text-2xl font-bold text-white">Face Verification</h2>
          <p className="text-gray-400 text-sm">{email}</p>
          {isNewUser && <p className="text-green-400 text-xs mt-1">✨ New user - registering face</p>}
        </div>

        <div className="relative bg-black rounded-xl overflow-hidden aspect-video mb-4">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="w-full h-full object-cover"
          />
          <canvas ref={canvasRef} className="hidden" />

          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-48 h-48 border-2 border-blue-500 rounded-full opacity-70 animate-pulse" />
          </div>

          {step === 'liveness' && (
            <div className="absolute bottom-4 left-4 right-4">
              <div className="bg-gray-800/80 rounded-full h-2 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-green-400 to-blue-500 transition-all duration-200"
                  style={{ width: `${livenessScore}%` }}
                />
              </div>
              <p className="text-white text-xs text-center mt-1">
                Liveness Check: {Math.round(livenessScore)}%
              </p>
            </div>
          )}
        </div>

        <div className="text-center mb-4">
          {step === 'scan' && (
            <p className="text-gray-400 text-sm">Position your face in the circle</p>
          )}
          {step === 'liveness' && (
            <p className="text-yellow-400 text-sm animate-pulse">
              🔄 Performing liveness detection...
            </p>
          )}
          {step === 'complete' && (
            <p className="text-green-400 text-sm">✅ Verified successfully!</p>
          )}
        </div>

        {step === 'scan' && (
          <button
            disabled
            className="w-full bg-blue-600 text-white py-3 rounded-lg font-semibold opacity-70 cursor-not-allowed"
          >
            {isScanning ? 'Scanning...' : 'Waiting for face...'}
          </button>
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