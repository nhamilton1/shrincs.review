import { resolve } from "node:path";
import { mergeConfig } from "vitest/config";
import rootConfig from "../../vitest.config.ts";

export default mergeConfig(rootConfig, {
  root: resolve(import.meta.dirname, "../.."),
});
