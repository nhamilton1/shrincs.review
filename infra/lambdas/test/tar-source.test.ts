import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TAR_LIMITS, extractTarGz } from "../lib/tar.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "tar-source-"));
  dirs.push(d);
  return d;
};

/** Yields `chunks` one at a time and records how many were pulled and whether the source was closed. */
function source(chunks: () => Iterator<Buffer>) {
  const s = { pulled: 0, closed: false };
  const iterable = {
    async *[Symbol.asyncIterator]() {
      const it = chunks();
      try {
        for (let r = it.next(); !r.done; r = it.next()) {
          s.pulled++;
          yield r.value;
        }
      } finally {
        s.closed = true;
      }
    },
  };
  return { s, iterable };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("extractTarGz stops reading its source after a failure", () => {
  it("when the input is not gzip", async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x41);
    const { s, iterable } = source(function* () {
      for (let i = 0; i < 10_000; i++) yield chunk;
    });
    await expect(extractTarGz(iterable, scratch())).rejects.toThrow();
    await settle();
    expect(s.closed).toBe(true);
    expect(s.pulled).toBeLessThan(100);
  });

  it("when a limit inside the parser is exceeded", async () => {
    // Incompressible, so most of the compressed stream is still unread when the decompressed limit trips.
    const gz = gzipSync(randomBytes(4 * 1024 * 1024));
    const slice = 16 * 1024;
    const total = Math.ceil(gz.length / slice);
    const { s, iterable } = source(function* () {
      for (let i = 0; i < gz.length; i += slice) yield gz.subarray(i, i + slice);
    });
    await expect(extractTarGz(iterable, scratch(), { ...DEFAULT_TAR_LIMITS, maxTotalBytes: 64 * 1024 })).rejects.toThrow(/decompressed limit/);
    await settle();
    expect(s.closed).toBe(true);
    expect(s.pulled).toBeLessThan(total / 4);
  });
});
