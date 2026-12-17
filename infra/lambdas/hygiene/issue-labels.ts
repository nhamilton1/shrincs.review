// Manual Protocol 9.5 c issue labelling: an issue filed by hand through the bug.yml/feature.yml forms or the
// `gh issue create` fallback carries `kind:platform` and `bug`/`enhancement` (when the form or command supplies
// them), but no `component:<component>` label, and a hand-filed issue without labels carries none. The hygiene App
// derives the missing labels from the issue title (`bug: <component>: <summary>` / `feature: ...`) or the body's
// Component field and adds only those not already present. Pure; the Lambda calls GitHub.
export const PLATFORM_COMPONENTS = ["site", "api", "mcp", "gate", "merge-queue", "leases", "auth", "docs", "protocol", "other"] as const;
export type PlatformComponent = (typeof PLATFORM_COMPONENTS)[number];

export const PLATFORM_LABEL = "kind:platform";
export const REPORTER_APP_LOGIN = "shrincs-review-bot[bot]";

export interface LabelableIssue {
  title: string;
  body?: string | null;
  labels?: readonly string[];
  authorType?: string | null;
  authorLogin?: string | null;
}

const COMPONENTS = new Set<string>(PLATFORM_COMPONENTS);

export function isPlatformComponent(value: string): value is PlatformComponent {
  return COMPONENTS.has(value);
}

/** `bug` or `feature` from the Protocol 9.5 c title prefix (`bug: <component>: <summary>`), if present. */
export function manualIssueKind(title: string): "bug" | "feature" | undefined {
  const m = /^\s*(bug|feature)\s*:/i.exec(title);
  return m ? (m[1]!.toLowerCase() as "bug" | "feature") : undefined;
}

/** The `<component>` in `bug: <component>: <summary>` or `feature: <component>: <summary>`. */
export function componentFromTitle(title: string): PlatformComponent | undefined {
  const m = /^\s*(?:bug|feature)\s*:\s*([A-Za-z0-9-]+)\s*:/i.exec(title);
  if (!m) return undefined;
  const component = m[1]!.toLowerCase();
  return isPlatformComponent(component) ? component : undefined;
}

function plainFieldValue(value: string): string {
  return value
    .replace(/^```[a-z0-9_-]*\s*$/i, "")
    .replace(/^[-*]\s+/, "")
    .replace(/[*`]/g, "")
    .replace(/^["']|["']$/g, "")
    .trim();
}

/** The Component dropdown/field value from a form-rendered body (`### Component\n\napi`) or plain markdown. */
export function componentFromBody(body: string | null | undefined): PlatformComponent | undefined {
  if (!body) return undefined;
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/^#{1,6}\s*/, "").trim().replace(/\*\*/g, "");
    const m = /^component\b\s*:?\s*(.*)$/i.exec(line);
    if (!m) continue;
    let value = plainFieldValue(m[1] ?? "");
    if (value === "") {
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!.trim();
        if (next === "") continue;
        if (/^#{1,6}\s/.test(next)) break;
        value = plainFieldValue(next);
        break;
      }
    }
    const token = /^([A-Za-z][A-Za-z-]*)\b/.exec(value)?.[1]?.toLowerCase();
    if (token && isPlatformComponent(token)) return token;
  }
  return undefined;
}

/** True for an issue opened by a person (not the reporter App or another bot). */
export function isManualIssueAuthor(issue: Pick<LabelableIssue, "authorType" | "authorLogin">): boolean {
  if (issue.authorType?.toLowerCase() === "bot") return false;
  const login = issue.authorLogin ?? "";
  if (login === REPORTER_APP_LOGIN || login.endsWith("[bot]")) return false;
  return true;
}

/**
 * Labels to add to a manual Protocol 9.5 c issue: `kind:platform`, `bug`/`enhancement` and `component:<component>`,
 * omitting those already present. Non-protocol titles (no `bug:`/`feature:` prefix) yield no additions.
 */
export function manualIssueLabelAdditions(issue: LabelableIssue): string[] {
  const kind = manualIssueKind(issue.title);
  if (!kind) return [];
  const existing = new Set((issue.labels ?? []).map((l) => l.trim().toLowerCase()));
  const add: string[] = [];
  if (!existing.has(PLATFORM_LABEL)) add.push(PLATFORM_LABEL);
  const kindLabel = kind === "feature" ? "enhancement" : "bug";
  if (!existing.has(kindLabel)) add.push(kindLabel);
  const hasComponent = [...existing].some((l) => l.startsWith("component:") && isPlatformComponent(l.slice("component:".length)));
  if (!hasComponent) {
    const component = componentFromTitle(issue.title) ?? componentFromBody(issue.body);
    if (component) add.push(`component:${component}`);
  }
  return add;
}
