
import { useEffect, useRef, useState } from "react";
import {
    FaceDetector,
    FilesetResolver,
} from "@mediapipe/tasks-vision";
import "./Layer2.css";

type Layer2Props = {
    mode: "signup" | "login";
    onVerified: () => void;
};

type FaceBox = {
    left: number;
    top: number;
    width: number;
    height: number;
};

export default function Layer2({ mode }: Layer2Props) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const detectorRef = useRef<FaceDetector | null>(null);
    const animationRef = useRef<number | null>(null);
    const lastVideoTimeRef = useRef(-1);

    const [cameraActive, setCameraActive] = useState(false);
    const [loading, setLoading] = useState(false);
    const [, setMessage] = useState("Camera is currently inactive.");
    const [error, setError] = useState("");
    const [faces, setFaces] = useState<FaceBox[]>([]);

    const stopCamera = () => {
        if (animationRef.current !== null) {
            cancelAnimationFrame(animationRef.current);
            animationRef.current = null;
        }

        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;

        detectorRef.current?.close();
        detectorRef.current = null;

        if (videoRef.current) {
            videoRef.current.srcObject = null;
        }

        lastVideoTimeRef.current = -1;
        setFaces([]);
        setCameraActive(false);
        setMessage("Camera is currently inactive.");
    };

    const startDetection = (detector: FaceDetector) => {
        const video = videoRef.current;

        if (!video) return;

        const detectFrame = () => {
            if (
                !videoRef.current ||
                !streamRef.current ||
                !detectorRef.current
            ) {
                return;
            }

            if (
                video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
                video.currentTime !== lastVideoTimeRef.current
            ) {
                lastVideoTimeRef.current = video.currentTime;

                try {
                    const result = detector.detectForVideo(
                        video,
                        performance.now()
                    );

                    const width = video.videoWidth;
                    const height = video.videoHeight;

                    const detectedFaces: FaceBox[] = result.detections.map(
                        (detection) => {
                            const box = detection.boundingBox;

                            if (!box) {
                                return {
                                    left: 0,
                                    top: 0,
                                    width: 0,
                                    height: 0,
                                };
                            }

                            // Video is mirrored, so invert horizontal position.
                            return {
                                left:
                                    ((width - box.originX - box.width) / width) * 100,
                                top: (box.originY / height) * 100,
                                width: (box.width / width) * 100,
                                height: (box.height / height) * 100,
                            };
                        }
                    );

                    setFaces(detectedFaces);
                } catch (err) {
                    console.error("Face detection error:", err);
                }
            }

            animationRef.current = requestAnimationFrame(detectFrame);
        };

        animationRef.current = requestAnimationFrame(detectFrame);
    };

    const startCamera = async () => {
        setError("");
        setLoading(true);
        setMessage("Requesting camera access...");

        try {
            if (!navigator.mediaDevices?.getUserMedia) {
                throw new Error(
                    "Camera access is unavailable. Use localhost or the ZeroKey desktop app."
                );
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

            if (!video) {
                throw new Error("Camera preview element was not found.");
            }

            video.srcObject = stream;
            await video.play();

            setCameraActive(true);
            setMessage("Loading face detection model...");

            const vision = await FilesetResolver.forVisionTasks(
                "/mediapipe/wasm"
            );

            const detector = await FaceDetector.createFromOptions(vision, {
                baseOptions: {
                    modelAssetPath: "/models/face_detector.tflite",
                    delegate: "CPU",
                },
                runningMode: "VIDEO",
                minDetectionConfidence: 0.5,
            });

            detectorRef.current = detector;

            setMessage("Face detection is active.");
            startDetection(detector);
        } catch (err) {
            const reason =
                err instanceof Error ? err.message : "Unknown camera error";

            console.error("ZeroKey Layer 2:", err);

            streamRef.current?.getTracks().forEach((track) => track.stop());
            streamRef.current = null;

            detectorRef.current?.close();
            detectorRef.current = null;

            setCameraActive(false);
            setFaces([]);
            setError(reason);
            setMessage("Camera or face detection could not start.");

            if (videoRef.current) {
                videoRef.current.srcObject = null;
            }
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
            detectorRef.current?.close();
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
                        Face detection runs locally in this interface.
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

                        <span className="face-count">
                            FACES: {faces.length}
                        </span>
                    </div>

                    {error && (
                        <div className="biometric-message">
                            {error}
                        </div>
                    )}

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
                        Face detection only. Identity matching and liveness
                        verification are not implemented yet.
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
