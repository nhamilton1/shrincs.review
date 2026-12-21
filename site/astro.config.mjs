import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";

// Static build (ADR 0003). Inputs: CONTENT_ROOT, API_SNAPSHOT, CONTENT_REPO, PLATFORM_REPO, SITE_ORIGIN (see site/src/lib/config.ts).
// CSP-friendly output: no inline styles or scripts (stylesheets always external; scripts are public/js files or Vite-bundled modules).
export default defineConfig({
  site: (process.env.SITE_ORIGIN || "https://shrincs.review").replace(/\/+$/, ""),
  output: "static",
  compressHTML: true,
  trailingSlash: "ignore",
  build: { format: "directory", inlineStylesheets: "never" },
  devToolbar: { enabled: false },
  // assetsInlineLimit 0 keeps every asset (and processed script) a separate same-origin file for CSP.
  // The hero's three.js chunk is ~520 kB and loads lazily after a WebGL probe, so raise the warning limit.
  // Keep Astro's ContentLayer cache (./.astro-cache) and Vite's cache (./.vite-cache) inside the active site/shard root
  // rather than shared node_modules/.astro or node_modules/.vite.
  cacheDir: "./.astro-cache",
  vite: { cacheDir: "./.vite-cache", plugins: [tailwindcss()], build: { assetsInlineLimit: 0, chunkSizeWarningLimit: 600 } },
});
