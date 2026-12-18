// Byte-oriented front matter parsing (used by LeanRecordCache via the disk checkout) and the Bun YAML guard cases.
import { describe, expect, it } from "vitest";
import { FrontMatterError, parseFrontMatter, parseFrontMatterBytes } from "../src/frontmatter.ts";

const bytes = (text: string) => Buffer.from(text, "utf8");

function outcome<T>(fn: () => T): { ok: true; value: T } | { ok: false; message: string } {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

describe("parseFrontMatterBytes", () => {
  it("matches parseFrontMatter for LF, CRLF, unicode, fences and malformed input", () => {
    const docs = [
      "---\nid: A\ntitle: ok\n---\nbody\n",
      "---\r\nid: A\r\ntitle: ok\r\n---\r\nbody\r\nline2\r\n",
      "---\nid: A\n---\nbody ünïcode 🦀\n",
      "---\nid: A\n---  \t \nbody\n",
      "---\nid: A\n---",
      "---\nid: A\n---trailing\nbody\n",
      "---\na: 1\n\n---\n\n",
      "no front matter\n",
      "---\na: [1\n---\n",
      "---\n- 1\n---\n",
      "---\na: 1\na: 2\n---\n",
      "---\nid: A\x00\n---\n",
    ];
    for (const text of docs) {
      const a = outcome(() => parseFrontMatter(text, "doc.md"));
      const b = outcome(() => {
        const parsed = parseFrontMatterBytes(bytes(text), "doc.md");
        return { data: parsed.data, body: Buffer.from(parsed.body).toString("utf8") };
      });
      if (a.ok) {
        expect(b.ok, text).toBe(true);
        if (b.ok) expect(b.value, text).toEqual(a.value);
      } else {
        expect(b.ok, text).toBe(false);
        if (!b.ok) expect(b.message, text).toBe(a.message);
      }
    }
  });

  it("returns the body as a view into the input bytes without decoding it", () => {
    const text = "---\nid: A\n---\nhello 🦀\n";
    const buf = bytes(text);
    const parsed = parseFrontMatterBytes(buf, "doc.md");
    expect(parsed.data).toEqual({ id: "A" });
    const body = buf.subarray(text.indexOf("hello"));
    expect(Buffer.compare(parsed.body, body)).toBe(0);
    expect(parsed.body.buffer).toBe(buf.buffer);
  });

  it("throws the same FrontMatterError for missing and unterminated front matter", () => {
    expect(() => parseFrontMatterBytes(bytes("plain\n"), "x.md")).toThrow(FrontMatterError);
    expect(() => parseFrontMatterBytes(bytes("---\na: 1\n"), "x.md")).toThrow(/unterminated front matter/);
  });
});

describe("Bun YAML guard accepted forms", () => {
  it("parses multiline plain, single- and double-quoted scalars", () => {
    const plain = parseFrontMatter("---\nsummary: first line\n  second line\nnext: 1\n---\n").data;
    expect(plain).toEqual({ summary: "first line second line", next: 1 });
    expect(parseFrontMatter("---\ntitle: 'first\n  second'\nnext: 1\n---\n").data).toEqual({ title: "first second", next: 1 });
    expect(parseFrontMatter('---\ntitle: "first \\"quoted\\"\n  second"\nnext: 1\n---\n').data).toEqual({ title: 'first "quoted" second', next: 1 });
  });

  it("parses flow sequences and mappings with unquoted keys and values", () => {
    const doc = [
      "---",
      "links: [{type: about, target: X}, {type: cites, target: Y}]",
      "subagents: [{model: gpt-6, tool: codex, role: research subagent}]",
      "targets: [",
      "  alpha,",
      "  beta",
      "]",
      "---",
      "body",
    ].join("\n");
    expect(parseFrontMatter(doc).data).toEqual({
      links: [{ type: "about", target: "X" }, { type: "cites", target: "Y" }],
      subagents: [{ model: "gpt-6", tool: "codex", role: "research subagent" }],
      targets: ["alpha", "beta"],
    });
  });

  it("parses a whole flow mapping as the document root", () => {
    expect(parseFrontMatter('---\n{\n  "id": "A",\n  "n": 1,\n  "nested": {"x": true}\n}\n---\nbody\n').data).toEqual({
      id: "A", n: 1, nested: { x: true },
    });
  });

  it("skips block scalar content that starts with flow or anchor characters", () => {
    const data = parseFrontMatter("---\nwhat: >-\n  [0, 1) and {x} and *y and &z\nnext: 1\n---\n").data;
    expect(data).toEqual({ what: "[0, 1) and {x} and *y and &z", next: 1 });
  });

  it("accepts quotes, &, * and ! inside an already-started plain scalar", () => {
    expect(parseFrontMatter("---\nsummary: StateStore impl for &mut S, a * b, don't stop!\nnext: 1\n---\n").data).toEqual({
      summary: "StateStore impl for &mut S, a * b, don't stop!", next: 1,
    });
  });

  it("still rejects duplicate flow keys and falls back to the strict parser", () => {
    expect(() => parseFrontMatter("---\nlinks: [{type: about, type: cites}]\n---\n")).toThrow(FrontMatterError);
    expect(() => parseFrontMatter('---\n{"id": "A", id: "B"}\n---\n')).toThrow(FrontMatterError);
  });
});
