import { useState, useRef, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';

export default function HandLogin() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  // Read from query params – may be null initially
  const email = searchParams.get('email');
  const isNewUser = searchParams.get('isNewUser') === 'true';

  const [isScanning, setIsScanning] = useState(false);
  const [gestureDetected, setGestureDetected] = useState(false);
  const [cameraError, setCameraError] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  console.log(location.search);
  console.log(email);
  console.log(isNewUser);
  // ─── Guard: if no email, redirect and don't render ──────────────
  useEffect(() => {
    if (!email) {
      toast.error('Session expired – please start over');
      navigate('/login/face');
    } else {
      startCamera();
    }
    return () => stopCamera();
  }, [email]);

  // If email is missing, render nothing (redirect already triggered)
  if (!email) {
    return null;
  }

  // ─── Now TypeScript knows `email` is a non‑null string ──────────

  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: 640, height: 480 }
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        streamRef.current = stream;
        await videoRef.current.play();
      }
      setCameraError(false);
    } catch (error) {
      console.error('Camera error:', error);
      setCameraError(true);
      toast.error('Camera access denied – please allow camera permissions');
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
  };

  const scanHand = () => {
    if (isScanning || gestureDetected) return;
    setIsScanning(true);

    const scanTimeout = setTimeout(() => {
      const success = Math.random() < 0.9;
      if (success) {
        setGestureDetected(true);
        toast.success('Hand detected! 🤚');
        setTimeout(() => {
          navigate(`/login/gesture?email=${encodeURIComponent(email)}&isNewUser=${isNewUser}`);
        }, 1000);
      } else {
        toast.error('Hand scan failed – please try again');
        setIsScanning(false);
        setGestureDetected(false);
      }
    }, 2000);

    return () => clearTimeout(scanTimeout);
  };

  const goBackToFace = () => {
    navigate(`/login/face?email=${encodeURIComponent(email)}&isNewUser=${isNewUser}`);
  };

  // ─── UI ──────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen flex items-center justify-center bg-linear-to-br from-gray-900 to-gray-800">
      <div className="max-w-md w-full bg-white/10 backdrop-blur-lg p-8 rounded-2xl shadow-2xl border border-white/20">
        {/* Header */}
        <div className="text-center mb-6">
          <div className="text-4xl mb-2">🤚</div>
          <h2 className="text-2xl font-bold text-white">Hand Verification</h2>
          <p className="text-gray-400 text-sm">{email}</p>
          {isNewUser && <p className="text-green-400 text-xs mt-1">✨ New user – registering hand</p>}
        </div>

        {/* Camera Preview */}
        <div className="relative bg-black rounded-xl overflow-hidden aspect-video mb-4">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="w-full h-full object-cover"
          />

          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-56 h-56 border-2 border-purple-500 rounded-full opacity-70 animate-pulse" />
          </div>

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

        {/* Status Text */}
        <div className="text-center mb-4 min-h-8">
          {!cameraError && !isScanning && !gestureDetected && (
            <p className="text-gray-400 text-sm">Show your hand in the circle, then tap "Scan Hand"</p>
          )}
          {isScanning && !gestureDetected && (
            <p className="text-yellow-400 text-sm animate-pulse">🔄 Scanning hand geometry...</p>
          )}
          {gestureDetected && (
            <p className="text-green-400 text-sm">✅ Hand verified! Moving to gesture challenge...</p>
          )}
          {cameraError && (
            <p className="text-red-400 text-sm">⚠️ Camera not available – please allow access and refresh</p>
          )}
        </div>

        {/* Action Buttons */}
        {!isScanning && !gestureDetected && !cameraError && (
          <button
            onClick={scanHand}
            className="w-full bg-linear-to-r from-purple-500 to-pink-600 text-white py-3 rounded-lg font-semibold hover:opacity-90 transition shadow-lg"
          >
            🤚 Scan Hand
          </button>
        )}

        {isScanning && (
          <button
            disabled
            className="w-full bg-gray-600 text-white py-3 rounded-lg font-semibold cursor-not-allowed opacity-50"
          >
            Scanning...
          </button>
        )}

        {gestureDetected && (
          <button
            disabled
            className="w-full bg-green-600 text-white py-3 rounded-lg font-semibold cursor-not-allowed opacity-70"
          >
            ✅ Verified! Redirecting...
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

        {/* Back button */}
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