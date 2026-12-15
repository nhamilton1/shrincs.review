import { resolve } from "node:path";
import { mergeConfig } from "vitest/config";
import rootConfig from "../vitest.config.ts";

// Running `vitest` directly from `api/` must still use the repository root config, projects, worker cap,
// and real-repo cache globalSetup instead of silently falling back to unconfigured full-repo loads.
export default mergeConfig(rootConfig, {
  root: resolve(import.meta.dirname, ".."),
});
