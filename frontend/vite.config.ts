import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],

  optimizeDeps: {
    exclude: [
      "@mediapipe/face_mesh",
      "@mediapipe/camera_utils",
      "@mediapipe/hands",
      "@mediapipe/selfie_segmentation",
    ],
  },
});