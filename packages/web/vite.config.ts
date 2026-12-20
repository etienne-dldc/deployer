import stylex from "@stylexjs/unplugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const controllerProxy = {
  "/api": {
    target: "http://127.0.0.1:8787",
    changeOrigin: false,
  },
};

export default defineConfig({
  plugins: [stylex.vite(), react()],
  server: {
    proxy: controllerProxy,
  },
  preview: {
    proxy: controllerProxy,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
