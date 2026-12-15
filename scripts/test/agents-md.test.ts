// Root AGENTS.md: SHRINCSNET context for agents, marked as context and never protocol.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

const FETCHED_AT = "2026-12-10T22:30:26Z";
const SOURCES = [
  "https://shrincsnet.com/llms.txt",
  "https://shrincsnet.com/llms-full.txt",
  "https://shrincsnet.com",
  "https://github.com/shrincsnet/bitcoin-dev/blob/26-12-08-p2mr-shrincs-p521/doc/p2mr-pqc.md",
];
const LINK_LINE = "Context on SHRINCSNET for agents: [AGENTS.md](AGENTS.md) (context, not protocol)";

describe("AGENTS.md", () => {
  it("exists at the repository root", () => {
    expect(existsSync(join(ROOT, "AGENTS.md"))).toBe(true);
  });

  const text = existsSync(join(ROOT, "AGENTS.md")) ? read("AGENTS.md") : "";
  // The top: everything before section 1 (the Hard rules box, ADR 0018, then the context notes).
  const head = text.slice(0, text.indexOf("\n## 1."));

  it("is marked context, not protocol, at the top, deferring to protocol/protocol.txt", () => {
    expect(head).toMatch(/CONTEXT, NOT PROTOCOL/);
    expect(head).toContain("protocol/protocol.txt");
  });

  it("warns that the consensus code is unreviewed and the rules may change", () => {
    expect(head).toMatch(/consensus code is unreviewed and the rules may change/i);
  });

  it("cites the four sources by URL with the fetch date", () => {
    const sources = text.slice(text.indexOf("## Sources"));
    expect(sources).toContain(FETCHED_AT);
    for (const url of SOURCES) expect(sources, url).toContain(url);
    expect(sources.match(/`[0-9a-f]{64}`/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });
});

describe("AGENTS.md section 8: the SHRINCS BIP", () => {
  const text = read("AGENTS.md");
  const sec = text.slice(text.indexOf("## 8. The SHRINCS BIP"), text.indexOf("## Sources"));
  it("names the PR, pinned head, version, status and what it specifies", () => {
    for (const s of ["`bitcoin/bips` PR 2407", "7bfbd444c4dd8b3899413509b4c0fec5a5c3a1de", "`Version: 0.2.0`", "`Status: Draft`", "stateful", "stateless", "SHA-256", "NIST security category 1", "shrincs.py"]) expect(sec, s).toContain(s);
  });
  it("says R4 makes the BIP primary, R1 pinned the BIP content, that R0 does not match, and names the R0 pins and SHRINCSNET's commit", () => {
    expect(sec).toContain("the active baseline **R4 carries forward R3's promotion of this BIP submission as the primary\nspecification source document**");
    for (const s of ["PIN-R4-bip", "PIN-R3-bip", "PIN-R1-bip", "PIN-R1-bip-pr", "4a01ad5", "aba7b302"]) expect(sec, s).toContain(s);
    expect(sec).toContain("The earlier R0 pins **do not match this BIP version**");
    for (const s of ["PIN-R0-bip", "PIN-R0-bip-impl", "PIN-R0-bip-snapshot", "5a6878a03bb9e7be713b310f3d7ca31d8a05ec14", "f6ec72bce483"]) expect(sec, s).toContain(s);
  });
  it("links nothing upstream as a clickable PR link and mentions nobody (protocol F5)", () => {
    expect(sec).not.toMatch(/https:\/\/github\.com\/bitcoin\/bips\/pull/);
    expect(sec).not.toMatch(/(^|\s)@[A-Za-z0-9-]+/);
    expect(sec).not.toMatch(/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#\d+/);
  });
});

describe("AGENTS.md testing rules and section 7: testing on SHRINCSNET (owner decision 2026-12-11)", () => {
  const text = read("AGENTS.md");
  const head = text.slice(0, text.indexOf("\n## 1."));
  const box = head.slice(head.indexOf("TESTING RULES"), head.indexOf("CONTEXT, NOT PROTOCOL"));
  const sec = text.slice(text.indexOf("## 7. Testing on SHRINCSNET"), text.indexOf("## 8. The SHRINCS BIP"));
  it("states every testing rule in the Hard rules box", () => {
    for (const s of ["SHRINCSNET signet or a local regtest", "mainnet, testnet3, testnet4", "Test coins only", "Never real keys or seeds", "rate limits", "DoS", "Tripwire", "testp2mrtripwirekey", "`secrets`", "never committed", "F4"]) expect(box, s).toContain(s);
  });
  it("lists the endpoints and the MCP tools, including the stateless wallet tools", () => {
    for (const s of ["https://mempool.shrincsnet.com/api", "ssl://electrs.shrincsnet.com:50002", "wss://shrincsnet.com/electrum-websocket", "https://faucet.shrincsnet.com", "/api/challenge", "/api/claim", "/api/info", "one claim per 15 minutes per IP", "https://mcp.shrincsnet.com/mcp", "test_transaction", "wallet_create", "wallet_send", "shrincs_counter", "stateless"]) expect(sec, s).toContain(s);
  });
  it("reproduces on regtest from the pinned node commit and names the evidence to record", () => {
    for (const s of ["d8b78453361927175ce9c3c4465bd9294659f26a", "PIN-R1-net-node", "test/functional/feature_p2mr.py", "src/test/p2mr_tests.cpp", "src/test/shrincs_tests.cpp", "src/test/data/", "txid", "block height", "fetch time"]) expect(sec, s).toContain(s);
  });
  it("defers to the protocol: the allowed-actions list still decides, additions are for 0.3.1", () => {
    expect(sec).toContain("It does not say whether you may");
    expect(sec).toContain("protocol 0.3.1");
  });
});

describe("AGENTS.md is linked", () => {
  for (const f of ["README.md", "CONTRIBUTING.md"]) {
    it(`from ${f}`, () => {
      expect(read(f)).toContain(LINK_LINE);
    });
  }
});

describe("AGENTS.md section 1.2: the active baseline R4, BIP primary, libshrincs primary and the as-deployed lane", () => {
  const text = read("AGENTS.md");
  const sec = text.slice(text.indexOf("### 1.2 The active baseline"), text.indexOf("## 2. What SHRINCSNET is"));
  it("names R4, R3, the BIP submission commit, the drafting head, the primary libshrincs pins, and every as-deployed pin with its commit and spec commit", () => {
    expect(read("baseline/CURRENT").trim()).toBe("R4");
    for (const s of ["**R4**", "**R3**", "7bfbd444c4dd8b3899413509b4c0fec5a5c3a1de", "aba7b302fbd97059a52f06c3feb2acde9d3f56e0", "4a01ad55578d83931ffa4b29f6a8931691725a12", "PIN-R4-bip", "PIN-R4-bip-src", "PIN-R4-libshrincs", "PIN-R4-libshrincs-tutorial", "PIN-R4-libshrincs-hgrind", "PIN-R4-libshrincs-full", "e33b4a62a686330f68b043e1c75ff70deeb8db71", "0c572e747430af5a4fa7ddd7d3089fdffeb59d7d", "8d3798fe60f03e12ad71669e55e1e993d7737029", "PIN-R4-net-node", "d8b78453361927175ce9c3c4465bd9294659f26a", "PIN-R4-net-wallet", "88a2202a87c4cce92db474c5c0c4997ada2d4cab", "PIN-R4-net-miniscript", "PIN-R4-net-explorer", "`f6ec72b`", "`ab78e53`", "invalidated"]) expect(sec, s).toContain(s);
  });
});
