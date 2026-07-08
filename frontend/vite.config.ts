import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],

  optimizeDeps: {
    // Force Vite to pre-bundle these heavy dependencies
    include: [
      "@tensorflow/tfjs",
      "@tensorflow/tfjs-backend-webgl",
      "@tensorflow-models/handpose",
    ],
    // MediaPipe packages are large and may cause issues – keep excluded
    exclude: [
      "@mediapipe/face_mesh",
      "@mediapipe/camera_utils",
      "@mediapipe/hands",
      "@mediapipe/selfie_segmentation",
    ],
  },
});