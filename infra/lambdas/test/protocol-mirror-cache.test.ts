// Regression for issue #55416: the short protocol mirrors (/protocol.txt and /swarm/protocol.txt)
// are overwritten in place when the protocol version changes. Their uploaded Cache-Control must
// bound staleness to the short HTML lifetime and require revalidation, while content-hashed Astro
// bundles remain immutable.
import { describe, expect, it } from "vitest";
import { cacheControl, isHashedAsset } from "../site-deployer/handler.ts";

const REVALIDATE = "public, max-age=60, must-revalidate";

describe("protocol mirror cache headers", () => {
  it.each(["protocol.txt", "swarm/protocol.txt"])("requires prompt revalidation for the %s mirror", (path) => {
    expect(cacheControl(path)).toBe(REVALIDATE);
  });

  it("keeps content-hashed assets immutable", () => {
    for (const path of ["_astro/app.Ab12Cd34.css", "_astro/index.Zz98Yy76.js"]) {
      expect(isHashedAsset(path)).toBe(true);
      expect(cacheControl(path)).toBe("public, max-age=31536000, immutable");
    }
  });
});
