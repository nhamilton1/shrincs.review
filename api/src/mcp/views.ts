// Public views of corpus entries for MCP responses. Every contributor-written string is wrapped in the protocol
// Part 8 untrusted envelope with one boundary per response (REQ-572); maintainer-gated text (pins, maintainer-scoped
// task scopes) is returned as is. A pin reference's `symbol` is free text its record's author wrote, so it is wrapped. Views only ever read Entry fields, so nothing outside the repo import and the
// public task rows can reach a response (ADR 0029).
import { envelope, neutralizeForContext, type Envelope } from "@shrincs/checker";
import type { Ctx } from "../context.ts";
import type { Entry } from "./corpus.ts";

export type Text = string | Envelope;

export interface ViewOpts {
  boundary: string;
  /** Include every text field (get); otherwise only title and summary. */
  full?: boolean;
  bodyOffset?: number;
  bodyMax?: number;
}

export const BODY_MAX_DEFAULT = 12_000;
export const BODY_MAX_LIMIT = 40_000;

function wrap(e: Entry, text: string, boundary: string, field: string): Text {
  if (e.trusted) return text;
  return envelope(text, field === "title" || field === "summary" ? e.id : `${e.id}#${field}`, e.authors[0] ?? null, boundary);
}

export function sourceUrl(ctx: Ctx, e: Entry): string | null {
  return e.path ? `https://github.com/${ctx.config.contentRepo}/blob/main/${e.path}` : null;
}

/** Short view: identity, state and enveloped, guardrail-sanitized title/summary. Used by lists, search and the context pack. */
export function brief(ctx: Ctx, e: Entry, boundary: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: e.id, kind: e.kind, type: e.type, state: e.state, severity: e.severity, baseline: e.baseline, created: e.created,
  };
  if (e.text.title) out.title = wrap(e, e.trusted ? e.text.title : neutralizeForContext(e.text.title), boundary, "title");
  if (e.text.summary) out.summary = wrap(e, e.trusted ? e.text.summary : neutralizeForContext(e.text.summary), boundary, "summary");
  if (e.targets.length) out.targets = e.targets.slice(0, 20);
  const url = sourceUrl(ctx, e);
  if (url) out.source_url = url;
  return out;
}

export function full(ctx: Ctx, e: Entry, o: ViewOpts): Record<string, unknown> {
  const out = brief(ctx, e, o.boundary);
  out.path = e.path;
  out.updated = e.updated;
  out.authors = e.authors;
  out.targets = e.targets;
  out.links = e.links.map((l) => (l.note ? { type: l.type, target: l.target, note: wrap(e, l.note, o.boundary, "link-note") } : { type: l.type, target: l.target }));
  out.pins = e.pins.map((p) => ({ pin: p.pin, path: p.path, ...(p.lines ? { lines: p.lines } : {}), ...(p.blob ? { blob: p.blob } : {}), ...(p.symbol ? { symbol: wrap(e, e.trusted ? p.symbol : neutralizeForContext(p.symbol), o.boundary, "pin-symbol") } : {}), ...(p.permalink ? { permalink: p.permalink } : {}) }));
  out.facts = e.facts;
  const text: Record<string, Text> = {};
  for (const [k, v] of Object.entries(e.text)) {
    if (!v || k === "title" || k === "summary") continue;
    if (k === "body") {
      const off = Math.max(0, o.bodyOffset ?? 0);
      const max = Math.min(BODY_MAX_LIMIT, o.bodyMax ?? BODY_MAX_DEFAULT);
      const part = v.slice(off, off + max);
      text.body = wrap(e, part, o.boundary, "body");
      out.body_chars = v.length;
      out.body_next_offset = off + max < v.length ? off + max : null;
    } else {
      text[k] = wrap(e, v, o.boundary, k);
    }
  }
  out.text = text;
  return out;
}
