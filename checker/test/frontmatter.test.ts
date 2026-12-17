import { describe, expect, it } from "vitest";
import { isBunYamlVersionSupported, parseFrontMatter } from "../src/frontmatter.ts";

describe("isBunYamlVersionSupported", () => {
  it("rejects Bun 1.3.x and missing or malformed versions", () => {
    expect(isBunYamlVersionSupported("1.3.10")).toBe(false);
    expect(isBunYamlVersionSupported("1.3.0")).toBe(false);
    expect(isBunYamlVersionSupported("0.9.5")).toBe(false);
    expect(isBunYamlVersionSupported(undefined)).toBe(false);
    expect(isBunYamlVersionSupported("")).toBe(false);
    expect(isBunYamlVersionSupported("not-a-version")).toBe(false);
  });

  it("accepts Bun >= 1.4.0", () => {
    expect(isBunYamlVersionSupported("1.4.0")).toBe(true);
    expect(isBunYamlVersionSupported("1.4.5")).toBe(true);
    expect(isBunYamlVersionSupported("2.0.0")).toBe(true);
  });
});

describe("parseFrontMatter", () => {
  it("parses a mapping and body", () => {
    const r = parseFrontMatter("---\nid: CON-x\n---\nbody\n");
    expect(r.data.id).toBe("CON-x");
    expect(r.body).toBe("body\n");
  });
  it("rejects bidi control characters in front matter", () => {
    expect(() => parseFrontMatter("---\ntitle: a‮b\n---\n")).toThrow(/control/);
  });
  it("parses unquoted line ranges such as 298-309 as strings", () => {
    const r = parseFrontMatter(
      "---\nid: GRV-000001\npins:\n  - pin: PIN-R4-bip\n    path: bip-XXXX.md\n    lines: 298-309\n---\nbody\n",
    );
    const pins = r.data.pins as Array<{ lines: unknown }>;
    expect(pins[0]?.lines).toBe("298-309");
  });
  it("parses single-line JSON flow values and still rejects duplicate keys or aliases", () => {
    const ok = parseFrontMatter(
      '---\nid: GRV-000001\nagent: {"tool":"codex","model":"gpt-6","operator_reviewed":false}\nsubagents: [{"model":"gpt-6","role":"a: b"}]\n---\nbody\n',
    );
    expect(ok.data.agent).toEqual({ tool: "codex", model: "gpt-6", operator_reviewed: false });
    expect(ok.data.subagents).toEqual([{ model: "gpt-6", role: "a: b" }]);

    expect(() => parseFrontMatter('---\nid: GRV-000001\nagent: {"a":1,"a":2}\n---\n')).toThrow(/unique|duplicate/i);
    expect(() => parseFrontMatter('---\nid: GRV-000001\nagent: {"a":1,"\\u0061":2}\n---\n')).toThrow(/unique|duplicate/i);
    expect(() => parseFrontMatter('---\nid: GRV-000001\nx: &a {"k":1}\ny: *a\n---\n')).toThrow(/alias/i);
  });
});
