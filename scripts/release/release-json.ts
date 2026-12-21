import * as Schema from "effect/Schema";

/** Only deliberate diagnostics may reach the terminal. Raw parser errors can contain secrets. */
export class ReleaseError extends Error {}

/** Validate the original object so OpenTofu fields outside the projection still participate in drift checks. */
export function parseReleaseJson<S extends Schema.Constraint>(schema: S, text: string, source: string): S["Type"] {
  try {
    const value: unknown = JSON.parse(text);
    if (Schema.is(schema)(value)) return value;
  } catch {
    // Never include the offending JSON or schema issue in the operator transcript.
  }
  throw new ReleaseError(`Invalid ${source} JSON`);
}

const commit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const version = Schema.String.check(Schema.isPattern(/^[a-f0-9]{10,40}$/));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const pin = Schema.Struct({ version, sha256: digest });
const manifest = Schema.Struct({
  commit, ci_run: positive, launch_sha256: digest,
  before: Schema.Struct({ "api-host": pin, "merge-train": pin }),
  packages: Schema.Struct({ "api-host": Schema.optionalKey(pin), "merge-train": Schema.optionalKey(pin) }),
  zips: Schema.Record(Schema.String, digest),
});
export type ReleaseBundle = typeof manifest.Type;

/** Our private manifest has a closed format; extra pins must never be silently dropped. */
export function parseReleaseManifest(text: string): ReleaseBundle {
  try {
    return Schema.decodeUnknownSync(manifest, { onExcessProperty: "error" })(JSON.parse(text));
  } catch {
    throw new ReleaseError("Invalid release manifest JSON");
  }
}

export const hostManifest = Schema.Struct({
  version, git_commit: commit, artifact: Schema.NonEmptyString, sha256: digest, rust_api_sha256: Schema.optionalKey(digest),
});
export const lambdaManifest = Schema.Struct({
  version, functions: Schema.Array(Schema.Struct({ zip: Schema.NonEmptyString, sha256: digest })),
});
export const ciRun = Schema.Struct({
  head_sha: commit, event: Schema.String, head_branch: Schema.String, path: Schema.String, conclusion: Schema.NullOr(Schema.String),
});
export const ciJobs = Schema.Struct({
  jobs: Schema.Array(Schema.Struct({ name: Schema.String, conclusion: Schema.NullOr(Schema.String) })), total_count: Schema.Int,
});
export const siteDeployment = Schema.Struct({ sha: commit, file_count: positive, deployed_at: Schema.NonEmptyString });
export const apiHealth = Schema.Struct({
  mode: Schema.String, components: Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.String })),
});

const attributes = Schema.Record(Schema.String, Schema.Unknown);
const values = Schema.Record(Schema.String, Schema.Struct({ value: Schema.Unknown }));
const mode = Schema.Literals(["managed", "data"]);
const actions = Schema.NonEmptyArray(Schema.String);
const resourceChange = Schema.Struct({
  address: Schema.NonEmptyString, mode, type: Schema.NonEmptyString, previous_address: Schema.optionalKey(Schema.String),
  change: Schema.Struct({
    actions, before: Schema.optionalKey(Schema.NullOr(attributes)), after: Schema.optionalKey(Schema.NullOr(attributes)),
    after_unknown: Schema.optionalKey(attributes), importing: Schema.optionalKey(Schema.Unknown),
  }),
});
/** Check the OpenTofu shape we consume, including the action list for every output. */
export const releasePlan = Schema.Struct({
  variables: values, resource_changes: Schema.Array(resourceChange),
  output_changes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ actions }))),
});
export type ReleasePlan = typeof releasePlan.Type;

/** Preserve the full state including serial, lineage, nested attributes and provider metadata. */
export const releaseState = Schema.Struct({
  outputs: values,
  check_results: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({
    config_addr: Schema.NonEmptyString,
    objects: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ object_addr: Schema.NonEmptyString })))),
  })))),
  resources: Schema.Array(Schema.Struct({
    mode, type: Schema.NonEmptyString, instances: Schema.Array(Schema.Struct({ attributes })),
  })),
});
export type ReleaseState = typeof releaseState.Type;

/** OpenTofu state pull emits the two address maps in arbitrary order. Preserve every other field and array. */
export function orderedReleaseState(state: ReleaseState): ReleaseState {
  if (!state.check_results) return state;
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const checks = state.check_results.map(check => check.objects ? {
    ...check, objects: [...check.objects].sort((a, b) => compare(a.object_addr, b.object_addr)),
  } : check);
  return { ...state, check_results: checks.sort((a, b) => compare(a.config_addr, b.config_addr)) };
}
