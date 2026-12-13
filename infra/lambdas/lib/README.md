# `infra/lambdas/lib`: shared adapters for the Lambdas

Workspace package `@shrincs/lambdas` (`infra/lambdas/package.json`). It pins the AWS SDK v3 clients, and they are
bundled into each zip. Design notes: ADRs 5020–5025.

## Layout

| File | What |
|---|---|
| `ports.ts` | Port interfaces: `ObjectStore` (S3), `Queue` (SQS), `SecretStore`, `Signer` (KMS RS256), `FunctionInvoker` (+ `FunctionError`), `Compute` (EC2), `Table` (DynamoDB, structured `Condition`), `Cdn` (CloudFront), `MailSender` (SES raw send), `TokenSource`, `Clock`, `FetchLike` |
| `aws/s3.ts` `S3ObjectStore` | get / put / `putIfAbsent` (`If-None-Match: *`; 412/409 → `false`) / delete / list; `VersionedObjectStore`: `getVersioned` (body + ETag) / `putIfMatch` (`If-Match`; 412/409/404 → `false`); `StreamingObjectStore`: `putStream` (multipart for unknown length, ADR 5037) |
| `aws/sqs.ts` `SqsQueue` | send / sendBatch (chunks of 10, failed indices) / receive / delete / deleteBatch |
| `aws/secrets.ts` `CachedSecretStore` | `getString(arn)` with in-memory cache (TTL 5 min) and coalesced reads |
| `aws/kms.ts` `KmsSigner` | `signRs256(keyId, msg)`: RAW, `RSASSA_PKCS1_V1_5_SHA_256` |
| `aws/lambda.ts` `LambdaInvoker` | `invoke` (RequestResponse, JSON; throws `FunctionError`) / `invokeAsync` (Event) |
| `aws/ec2.ts` `Ec2Compute` | `runInstance` (launch template, tags on instance + volume, spot option, shutdown = terminate) / `terminate` / `describe` |
| `aws/dynamodb.ts` `DynamoTable` | get (consistent) / put / update (`set`, `add`, `remove`) with conditions; `false`/`undefined` when the condition fails; `scan` (`ScannableTable`, ADR 5037) |
| `aws/cloudfront.ts` `CloudFrontCdn` | `invalidate(distributionId, paths)` |
| `aws/ses.ts` `SesMailSender` | `sendRaw({source, destinations, raw})`: SES v1 `SendRawEmail` (so IAM can pin `ses:FromAddress`; ADR 5082) |
| `github.ts` `GitHubClient` | REST + GraphQL over fetch. Covers pulls, files, commits, reviews, contents (raw), tree, compare, check runs, labels, close, `enqueuePullRequest`, tarball/zipball, releases and assets, search count, plus App-level hook deliveries and installation tokens (JWT, broker only). Has retries, rate-limit waits and a per-invocation budget (`used`, `remaining`) |
| `task-api.ts` `TaskApiClient` | `postEvent(ev, delivery?)`, `consumeQuota`, `verifyLease`, `leasesWithGrace`, `orchestratorCredential`, `publicGet`. Signed with `signInternalNow` |
| `broker-client.ts` | `BrokerTokenSource(invoker, BROKER_FUNCTION_NAME)` (the caller's broker; no scope sent), `StaticTokenSource` |
| `env.ts` | `readEnv(REQUIRED, OPTIONAL, env)` throws `EnvError` listing every missing or invalid name. `*_REPO` must be `owner/name` and `TASK_API_BASE` an https origin. Also `intEnv`, `DEFAULT_REPO` = `shrincsnet/shrincs.review`, and `makeLogger()` (JSON lines; redacts secret-named keys, GitHub tokens, JWTs, PEM, `sha256=` HMACs) |
| `proxy.ts` | Egress proxy from `HTTPS_PROXY`/`NO_PROXY`. `proxiedFetch(cfg)` uses undici `fetch` with a `ProxyAgent`. `sdkRequestHandler(cfg, host)` returns a `NodeHttpHandler` with an `HttpsProxyAgent`; pass it as `requestHandler` to any SDK v3 client. `awsHost(prefix, region)` gives the host for NO_PROXY checks. Neither Node fetch nor the SDK reads `HTTPS_PROXY` by itself |
| `tar.ts` | `extractTarGz(stream, dir, limits)`: GitHub tarball → dir. Regular files only; top directory stripped; no traversal; size and entry limits |
| `fakes.ts` | Test only: `MemoryObjectStore`, `MemoryQueue`, `StaticSecrets`, `FakeKmsSigner` (real RSA key, `publicKey`), `FakeInvoker`, `FakeCompute`, `MemoryTable`, `FakeCdn`, `FakeMailSender` (`sent`, `reject` codes), `fakeFetch(...routes)` (records `requests`), `jsonResponse` |

## Wiring a `main.ts`

```ts
import { readEnv, makeLogger, DEFAULT_REPO } from "../lib/env.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { BrokerTokenSource } from "../lib/broker-client.ts";
import { GitHubClient } from "../lib/github.ts";
import { TaskApiClient } from "../lib/task-api.ts";

export const REQUIRED_ENV = ["CONTENT_REPO", "TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "BROKER_FUNCTION_NAME", "AWS_REGION"] as const;

// Pure factory: tests pass fakes, the exported handler passes real adapters.
export function makeX(cfg: Record<(typeof REQUIRED_ENV)[number], string>, ports: { secrets: SecretStore; invoker: FunctionInvoker; fetch?: FetchLike }) {
  const tokens = new BrokerTokenSource(ports.invoker, cfg.BROKER_FUNCTION_NAME);   // module lifetime: reuses tokens
  const api = new TaskApiClient({ base: cfg.TASK_API_BASE, secret: () => ports.secrets.getString(cfg.INTERNAL_HMAC_SECRET_ARN), fetch: ports.fetch });
  return async (event: unknown) => {
    const gh = new GitHubClient({ tokens, repo: cfg.CONTENT_REPO, fetch: ports.fetch, budget: 50 }); // one per invocation
    ...
  };
}

let h: ReturnType<typeof makeX> | undefined;
export async function handler(event: unknown) {
  h ??= makeX(readEnv(REQUIRED_ENV, [], { ...process.env, CONTENT_REPO: process.env.CONTENT_REPO ?? DEFAULT_REPO }),
    { secrets: new CachedSecretStore(), invoker: new LambdaInvoker() });
  return h(event);
}
```

Rules:
- Build clients in the factory, not at import time, so tests never construct an AWS client.
- Create one `GitHubClient` per invocation. The budget is per invocation, and REQ-762 shares are hygiene 55 %,
  checks/dispatcher 25 % and merge/sweep 10 %. `BudgetExhaustedError` and `RateLimitedError` should fail the
  invocation.
- Never log tokens or secrets. Use `makeLogger` and pass errors as `{ error: e }`.
- The Effect HTTP scope covers one attempt, including body reads. Callers own raw responses and download streams:
  consume or cancel them. GitHub retries GET/HEAD, explicit GraphQL queries, REST label set changes and replacement-only
  check completions unless `noRetry` is set. Other writes, including GraphQL mutations, get one attempt. Only GET/HEAD
  may follow redirects automatically.
  Task API retries reuse one signature and body, only for opted-in reads, events, quota and approver involvement.
- Pass a stable `delivery` to `postEvent` (an upstream ID such as `X-GitHub-Delivery`, a job ID, ...) so retries are
  no-ops.
- Tests: `fakeFetch` routes for GitHub and the Task API. Check internal signatures with `verifyInternal` from
  `checker/src/internal-hmac.ts`.

## Entrypoints in this package

| Function | `main.ts` | Event | Env (`REQUIRED_ENV` / optional) |
|---|---|---|---|
| broker | `broker/main.ts` | `{action:"token"}`; reconciler: `{action:"list-deliveries", since?, max_pages?, cursor?}` / `{action:"redeliver", ids}` | `BROKER_APP KMS_KEY_ID GITHUB_APP_ID GITHUB_INSTALLATION_ID CONTENT_REPO AWS_REGION` / `BROKER_SCOPE` (required unless `BROKER_MODE=reconciler`), `BROKER_MODE`, `GITHUB_API_BASE` |
| webhook-ingest | `webhook-ingest/main.ts` | Lambda function URL | `WEBHOOK_SECRET_ARN AUDIT_BUCKET JOB_QUEUE_URL ORCHESTRATOR_QUEUE_URL HYGIENE_FUNCTION_NAME MERGE_QUEUE_FUNCTION_NAME SITE_DEPLOYER_FUNCTION_NAME TASK_API_BASE INTERNAL_HMAC_SECRET_ARN CONTENT_REPO PLATFORM_REPO AWS_REGION` / `SITE_WORKFLOW_PATH BOT_SENDER_IDS DEDUP_LOCK_TTL_SECONDS` (dedup: ADR 5026) |
| site-deployer | `site-deployer/main.ts` | anything (webhook-ingest's `NormalizedEvent`, a schedule, or `{}`); returns `DeployResult` | `SITE_BUCKET DISTRIBUTION_ID PLATFORM_REPO ATTESTATION_SIGNER_WORKFLOW BROKER_FUNCTION_NAME AWS_REGION` / `SITE_PREFIX RELEASE_TAG WORKFLOW_PATH ATTESTATION_REF MIN_SITE_SHA GITHUB_API_BASE GITHUB_CALL_BUDGET` |
| hygiene | `hygiene/main.ts` | `NormalizedEvent` (async invoke) | `CONTENT_REPO TASK_API_BASE INTERNAL_HMAC_SECRET_ARN BROKER_FUNCTION_NAME AWS_REGION` / `DEFAULT_BRANCH GITHUB_API_BASE GITHUB_CALL_BUDGET DISCUSSION_QUEUE_URL` |
| mail-forwarder | `mail-forwarder/main.ts` | SNS records carrying SES "Received" notifications (topic `shrincs-review-mail-inbound`; root `infra/envs/mail`) | `MAIL_BUCKET FORWARD_TO FORWARD_FROM AWS_REGION` / `MAIL_PREFIX MAX_RAW_BYTES` (ADR 5082) |

Messages from webhook-ingest are the JSON `NormalizedEvent` (`webhook-ingest/core.ts`) on every route. That covers SQS
bodies on `JOB_QUEUE_URL` and `ORCHESTRATOR_QUEUE_URL`, and the async-invoke payloads for hygiene, merge-queue and
site-deployer. Deduplicate on `delivery`: an event can arrive twice (ADR 5024, 5026). Routing table: `routesFor` and
`sideRoutesFor` in `core.ts`.
