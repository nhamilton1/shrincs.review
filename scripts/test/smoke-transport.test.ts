import { expect, it, vi } from "vitest";
import { apiChecks } from "../smoke/checks.ts";
import { main } from "../smoke/cli.ts";

const base = "https://smoke.invalid";

it("collects nullish fetch and body failures and keeps probing once per route", async () => {
  const response = new Response();
  vi.spyOn(response, "text").mockRejectedValue(undefined);
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(null)
    .mockResolvedValueOnce(response)
    .mockImplementationOnce(() => { throw new Error("fetch failed", { cause: { code: "ECONNRESET", message: "closed" } }); })
    .mockResolvedValueOnce(Response.json({ error: "invalid-input" }, { status: 404 }));

  expect(await apiChecks({ base, fetch })).toEqual([
    { name: "GET /healthz", ok: false, detail: "smoke transport failed" },
    { name: "GET /api/v1/queue", ok: false, detail: "smoke transport failed" },
    { name: "POST /internal/events unsigned", ok: false, detail: "fetch failed (ECONNRESET)" },
    { name: "unknown API route", ok: true, detail: '404 {"error":"invalid-input"}' },
  ]);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("returns a complete failed CLI report without exposing throwing getters or coercing objects", async () => {
  const opaque = { toString: vi.fn(() => "private payload") };
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce({ get message() { throw new Error("private getter"); } })
    .mockRejectedValueOnce({ message: "read failed", get cause() { throw new Error("private cause"); } })
    .mockRejectedValue({ message: opaque, cause: { code: opaque } });
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    expect(await main(["--base", base, "--json"])).toBe(1);
    const output = String(stdout.mock.calls[0]?.[0]);
    const report = JSON.parse(output);
    expect(report).toMatchObject({ ok: false, passed: 0, failed: 16 });
    expect(report.results[0].detail).toBe("smoke transport failed");
    expect(report.results[1].detail).toBe("read failed");
    expect(report.results.at(-1).name).toBe("GET /api/v1/mcp");
    expect(output).not.toContain("private");
    expect(opaque.toString).not.toHaveBeenCalled();
  } finally {
    stdout.mockRestore();
    fetch.mockRestore();
  }
});
