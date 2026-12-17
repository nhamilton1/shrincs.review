import { describe, expect, it } from "vitest";
import {
  componentFromBody, componentFromTitle, isManualIssueAuthor, manualIssueKind, manualIssueLabelAdditions,
} from "../hygiene/issue-labels.ts";

describe("manual Protocol 9.5 c issue labels", () => {
  it("reads the kind and component from the title", () => {
    expect(manualIssueKind("bug: api: broken gate")).toBe("bug");
    expect(manualIssueKind("feature: merge-queue: faster")).toBe("feature");
    expect(manualIssueKind("Bug: site: type")).toBe("bug");
    expect(manualIssueKind("chore: api: cleanup")).toBeUndefined();
    expect(componentFromTitle("bug: api: broken gate")).toBe("api");
    expect(componentFromTitle("feature: merge-queue: faster")).toBe("merge-queue");
    expect(componentFromTitle("bug: unknown: broken gate")).toBeUndefined();
    expect(componentFromTitle("bug: broken gate")).toBeUndefined();
  });

  it("reads the Component field from GitHub form bodies and plain markdown", () => {
    expect(componentFromBody("### Component\n\napi\n\n### Severity\n\nmajor")).toBe("api");
    expect(componentFromBody("### Component\n\n**merge-queue**\n\n### Severity")).toBe("merge-queue");
    expect(componentFromBody("**Component:** `site`\n\nrest")).toBe("site");
    expect(componentFromBody("Component: docs\n")).toBe("docs");
    expect(componentFromBody("Component\n\nprotocol\n")).toBe("protocol");
    expect(componentFromBody("### Component\n\nnot-a-component")).toBeUndefined();
    expect(componentFromBody("### Steps\n\n1. call it")).toBeUndefined();
    expect(componentFromBody(null)).toBeUndefined();
  });

  it("adds all missing labels in the canonical order, deriving the component from title or body", () => {
    expect(manualIssueLabelAdditions({ title: "bug: api: broken", labels: [] })).toEqual(["kind:platform", "bug", "component:api"]);
    expect(manualIssueLabelAdditions({ title: "feature: site: layout", labels: [] })).toEqual(["kind:platform", "enhancement", "component:site"]);
    expect(manualIssueLabelAdditions({ title: "bug: summary without component", body: "### Component\n\ngate", labels: [] }))
      .toEqual(["kind:platform", "bug", "component:gate"]);
    // GitHub forms already add kind:platform and bug/enhancement; only the component label is missing.
    expect(manualIssueLabelAdditions({ title: "bug: auth: sign-in", body: "### Component\n\nauth", labels: ["kind:platform", "bug"] }))
      .toEqual(["component:auth"]);
    expect(manualIssueLabelAdditions({ title: "feature: leases: expire", body: "### Component\n\nleases", labels: ["kind:platform", "enhancement"] }))
      .toEqual(["component:leases"]);
    // Nothing to add when every expected label is present (idempotent).
    expect(manualIssueLabelAdditions({ title: "bug: docs: typo", labels: ["kind:platform", "bug", "component:docs"] })).toEqual([]);
    // An existing component label is not replaced by a second one.
    expect(manualIssueLabelAdditions({ title: "bug: api: x", labels: ["component:site"] })).toEqual(["kind:platform", "bug"]);
  });

  it("does not label unrelated titles", () => {
    for (const title of ["question: help", "FND-000001 sec: x", "bug without colon", ""]) {
      expect(manualIssueLabelAdditions({ title, labels: [] }), title).toEqual([]);
    }
  });

  it("recognises manual authors only", () => {
    expect(isManualIssueAuthor({ authorType: "User", authorLogin: "alice" })).toBe(true);
    expect(isManualIssueAuthor({ authorType: "User", authorLogin: undefined })).toBe(true);
    expect(isManualIssueAuthor({ authorType: "Bot", authorLogin: "other[bot]" })).toBe(false);
    expect(isManualIssueAuthor({ authorType: "User", authorLogin: "shrincs-review-bot[bot]" })).toBe(false);
    expect(isManualIssueAuthor({ authorType: undefined, authorLogin: "some-bot[bot]" })).toBe(false);
  });
});
