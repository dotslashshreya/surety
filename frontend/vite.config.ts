/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // The dashboard shares the bots' ABIs and price maths, and reads ../deployments.
  server: { fs: { allow: [".."] } },
  test: { environment: "node" },
});
