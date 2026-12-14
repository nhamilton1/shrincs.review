import { Schema, SchemaIssue } from "effect";

/** Recognize typed schema errors, direct issues and assertion failures wrapped in Error.cause. */
export function schemaFailurePath(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  while (!seen.has(error)) {
    if (Schema.isSchemaError(error)) return `$${issuePath(error.issue)}`;
    if (SchemaIssue.isIssue(error)) return `$${issuePath(error)}`;
    if (!(error instanceof Error)) break;
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}

// Only declared names and array positions are safe. Record keys and issue messages may contain input.
function issuePath(issue: SchemaIssue.Issue): string {
  switch (issue._tag) {
    case "Encoding":
    case "Filter":
      return issuePath(issue.issue);
    case "AnyOf":
      return issue.issues.length ? issuePath(issue.issues[0]!) : "";
    case "Composite": {
      const child = issue.issues[0];
      if (child._tag !== "Pointer") return issuePath(child);
      const key = child.path[0];
      const ast = issue.ast;
      const segment = ast._tag === "Objects" && ast.propertySignatures.some((p) => p.name === key)
        ? `.${String(key)}`
        : ast._tag === "Arrays" && typeof key === "number" ? `[${key}]` : "[*]";
      return segment + issuePath(child.issue);
    }
    case "Pointer":
      return "[*]" + issuePath(issue.issue);
    default:
      return "";
  }
}
