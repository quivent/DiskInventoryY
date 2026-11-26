import { defineConfig } from "vite";

// https://vitejs.dev/config/
export default defineConfig({
  // Vite options tailored for Tauri development
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // Tauri uses Chromium on Windows and WebKit on macOS and Linux
    target: "safari14",
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_DEBUG,
    outDir: "../dist",
    emptyOutDir: true,
  },
  // Make sure the index.html is properly resolved
  root: "src",
  publicDir: "../public",
});
