// User-facing validation for lease note text (protocol 5.6 accepts "content", with "text" as an alias).
// Lives outside leases.ts so the error wording can be shared by the HTTP route and unit tests without
// changing note storage or lease state handling.
import { ApiError } from "./util.ts";

const KNOWN_FIELDS = new Set(["type", "content", "text", "agent", "guardrail_encountered", "guardrail_note"]);
const TEXT_HINT = 'send the note text in "content" ("text" is accepted as an alias)';

export function validateLeaseNoteText(body: Record<string, unknown>): void {
  const content = body.content ?? body.text;
  if (typeof content === "string") {
    if (!content.trim()) throw new ApiError("invalid-input", `"content" must be a non-empty string: ${TEXT_HINT}`);
    return;
  }
  if (content !== undefined && content !== null) {
    throw new ApiError("invalid-input", `note text must be a string: ${TEXT_HINT}`);
  }
  const unknown = Object.keys(body).find((key) => !KNOWN_FIELDS.has(key));
  if (unknown !== undefined) {
    throw new ApiError("invalid-input", `unknown field "${unknown}"; ${TEXT_HINT}`);
  }
  throw new ApiError("invalid-input", `missing note text: ${TEXT_HINT}`);
}
