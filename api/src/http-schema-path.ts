import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

// An issue can supply its own AST. Only these fixed contract names may reach diagnostics.
const diagnosticFields = new Set([
  "limits", "rates", "version", "leases", "hoarding", "min_slots",
  "tasks", "priority", "id", "slots", "active", "fulfilled",
]);

/** Recognize typed schema errors, direct issues and assertion failures wrapped in Error.cause. */
export function schemaFailurePath(error: unknown): string | undefined {
  try {
    // Bound both cause and issue traversal, including cycles and getters returning fresh nodes.
    for (let depth = 0; depth < 32; depth++) {
      if (error instanceof Schema.SchemaError) return issuePath(error.issue);
      if (SchemaIssue.isIssue(error)) return issuePath(error);
      if (!(error instanceof Error)) break;
      error = error.cause;
    }
  } catch {
    // A malformed issue or throwing accessor must not derail the original error response.
    return undefined;
  }
  return undefined;
}

function issuePath(issue: SchemaIssue.Issue): string | undefined {
  let path = "$";
  for (let depth = 0; depth < 32; depth++) {
    if (issue instanceof SchemaIssue.Encoding || issue instanceof SchemaIssue.Filter) {
      issue = issue.issue;
    } else if (issue instanceof SchemaIssue.AnyOf) {
      if (!issue.issues.length) return path;
      issue = issue.issues[0]!;
    } else if (issue instanceof SchemaIssue.Composite) {
      const child: SchemaIssue.Issue = issue.issues[0];
      if (!(child instanceof SchemaIssue.Pointer)) {
        issue = child;
        continue;
      }
      const key = child.path[0];
      const ast = issue.ast;
      if (typeof key === "string" && diagnosticFields.has(key) && ast._tag === "Objects"
        && ast.propertySignatures.some((p) => p.name === key)) {
        path += `.${key}`;
      } else {
        // Keep the first-item marker used by projection monitoring, never render arbitrary indices.
        path += ast._tag === "Arrays" && key === 0 ? "[0]" : "[*]";
      }
      issue = child.issue;
    } else if (issue instanceof SchemaIssue.Pointer) {
      path += "[*]";
      issue = issue.issue;
    } else {
      return issue instanceof SchemaIssue.InvalidType || issue instanceof SchemaIssue.InvalidValue
        || issue instanceof SchemaIssue.MissingKey || issue instanceof SchemaIssue.UnexpectedKey
        || issue instanceof SchemaIssue.Forbidden || issue instanceof SchemaIssue.OneOf ? path : undefined;
    }
  }
  return undefined;
}
