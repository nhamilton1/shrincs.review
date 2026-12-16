// Pure builder for the Activity Atom feeds (site/src/lib/atom.ts wraps it with the configured site origin).
// Kept free of data.ts runtime imports so unit tests can check feed entry identity without loading records.
import type { ActivityItem } from "./data.ts";

// Strip XML 1.0 illegal control characters and non-characters (\uFFFE, \uFFFF) before XML escaping.
// eslint-disable-next-line no-control-regex
const XML10_ILLEGAL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const esc = (s: string) => s.replace(XML10_ILLEGAL_RE, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const iso = (s: string) => {
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : "1970-01-01T00:00:00.000Z";
};

/** Atom 1.0 feed for one origin: entry IDs are stable event identities, with a suffix only for duplicate identities. */
export function activityAtomFeed(
  origin: string,
  title: string,
  selfPath: string,
  items: ActivityItem[],
  hrefFor: (object: string) => string | null,
  fallbackTime: string,
): Response {
  const updated = items[0] ? iso(items[0].at) : iso(fallbackTime);
  const host = new URL(origin).host;
  const seen = new Map<string, number>();
  const entries = items.slice(0, 200).map((i) => {
    const baseId = `tag:${host},2026:activity:${esc(i.object)}:${esc(i.action)}:${iso(i.at)}`;
    const occurrence = (seen.get(baseId) ?? 0) + 1;
    seen.set(baseId, occurrence);
    const id = occurrence === 1 ? baseId : `${baseId}:${occurrence}`;
    const link = `${origin}${hrefFor(i.object) ?? "/activity/"}`;
    const text = `${i.actor} ${i.action} ${i.object}${i.detail ? ` (${i.detail})` : ""}`;
    return `  <entry>
    <id>${id}</id>
    <title>${esc(text)}</title>
    <updated>${iso(i.at)}</updated>
    <author><name>${esc(i.actor)}</name></author>
    <link href="${esc(link)}"/>
    <summary type="text">${esc(text)}</summary>
  </entry>`;
  });
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${esc(title)}</title>
  <id>${esc(origin + selfPath)}</id>
  <link rel="self" href="${esc(origin + selfPath)}"/>
  <link href="${esc(origin)}/activity/"/>
  <updated>${updated}</updated>
${entries.join("\n")}
</feed>
`;
  return new Response(xml, { headers: { "content-type": "application/atom+xml; charset=utf-8" } });
}
