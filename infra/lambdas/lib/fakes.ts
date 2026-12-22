// In-memory fakes for every port in ports.ts, plus a scriptable fetch. For tests of any Lambda; never bundled into
// a deployed handler (main.ts files do not import this module).
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  FunctionError, type Cdn, type Compute, type Condition, type FetchLike, type FunctionInvoker, type InstanceInfo, type Item,
  type MailSender, type Queue, type QueueMessage, type ReadableObjectStore, type RunInstancesInput, type ScannableTable, type SecretStore, type Signer, type StreamingObjectStore, type HeadableObjectStore, type VersionedObjectStore,
} from "./ports.ts";

export class MemoryObjectStore implements VersionedObjectStore, StreamingObjectStore, HeadableObjectStore, ReadableObjectStore {
  readonly objects = new Map<string, { body: Buffer; contentType?: string; cacheControl?: string; contentEncoding?: string; etag?: string }>();
  private n = 0;
  private k = (b: string, k: string) => `${b}/${k}`;
  /** Number of `get` calls (tests assert large objects are never buffered). */
  gets = 0;
  async head(bucket: string, key: string) {
    const o = this.objects.get(this.k(bucket, key));
    return o ? { size: o.body.length } : undefined;
  }
  async getStream(bucket: string, key: string) {
    const o = this.objects.get(this.k(bucket, key));
    if (!o) return undefined;
    const body = o.body;
    return { body: new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array(body)), c.close()) }), length: body.length };
  }
  async putStream(bucket: string, key: string, body: ReadableStream<Uint8Array>, opts: { contentType?: string } = {}) {
    const chunks: Uint8Array[] = [];
    for await (const c of body as unknown as AsyncIterable<Uint8Array>) chunks.push(c);
    const buf = Buffer.concat(chunks);
    this.objects.set(this.k(bucket, key), { body: buf, contentType: opts.contentType, etag: `"e${++this.n}"` });
    return buf.length;
  }
  async get(bucket: string, key: string) {
    this.gets++;
    return this.objects.get(this.k(bucket, key))?.body;
  }
  async put(bucket: string, key: string, body: string | Buffer, opts: { contentType?: string; cacheControl?: string; contentEncoding?: string } = {}) {
    this.objects.set(this.k(bucket, key), { body: Buffer.from(body), contentType: opts.contentType, cacheControl: opts.cacheControl, contentEncoding: opts.contentEncoding, etag: `"e${++this.n}"` });
  }
  async putIfAbsent(bucket: string, key: string, body: string | Buffer, opts: { contentType?: string; contentEncoding?: string } = {}) {
    if (this.objects.has(this.k(bucket, key))) return false;
    await this.put(bucket, key, body, opts);
    return true;
  }
  async getVersioned(bucket: string, key: string) {
    const o = this.objects.get(this.k(bucket, key));
    if (!o) return undefined;
    o.etag ??= `"e${++this.n}"`;
    return { body: o.body, etag: o.etag };
  }
  async putIfMatch(bucket: string, key: string, body: string | Buffer, etag: string, opts: { contentType?: string; cacheControl?: string; contentEncoding?: string } = {}) {
    const o = this.objects.get(this.k(bucket, key));
    if (!o || o.etag !== etag) return false;
    await this.put(bucket, key, body, opts);
    return true;
  }
  async delete(bucket: string, key: string) {
    this.objects.delete(this.k(bucket, key));
  }
  async deleteIfMatch(bucket: string, key: string, etag: string) {
    const o = this.objects.get(this.k(bucket, key));
    if (!o || o.etag !== etag) return false;
    await this.delete(bucket, key);
    return true;
  }
  async deleteBatch(bucket: string, keys: string[]) {
    for (const key of keys) await this.delete(bucket, key);
  }
  async list(bucket: string, prefix: string, limit = 10_000) {
    const p = this.k(bucket, prefix);
    return [...this.objects.entries()].filter(([k]) => k.startsWith(p)).slice(0, limit).map(([k, v]) => ({ key: k.slice(bucket.length + 1), size: v.body.length }));
  }
}

export class MemoryQueue implements Queue {
  readonly queues = new Map<string, QueueMessage[]>();
  private n = 0;
  private q(url: string) {
    let q = this.queues.get(url);
    if (!q) this.queues.set(url, (q = []));
    return q;
  }
  /** Bodies currently in a queue, parsed as JSON. */
  json(url: string): unknown[] {
    return this.q(url).map((m) => JSON.parse(m.body));
  }
  async send(url: string, body: string) {
    const id = `m${++this.n}`;
    this.q(url).push({ id, receiptHandle: `rh-${id}`, body });
    return id;
  }
  async sendBatch(url: string, bodies: string[]) {
    for (const b of bodies) await this.send(url, b);
    return { failed: [] };
  }
  async receive(url: string, opts: { max?: number } = {}) {
    return this.q(url).slice(0, opts.max ?? 1);
  }
  async delete(url: string, receiptHandle: string) {
    const q = this.q(url);
    const i = q.findIndex((m) => m.receiptHandle === receiptHandle);
    if (i >= 0) q.splice(i, 1);
  }
  async deleteBatch(url: string, handles: string[]) {
    for (const h of handles) await this.delete(url, h);
    return { failed: [] };
  }
}

export class StaticSecrets implements SecretStore {
  calls = 0;
  constructor(private readonly values: Record<string, string>) {}
  async getString(arn: string) {
    this.calls++;
    const v = this.values[arn];
    if (v === undefined) throw new Error(`fake secrets: no ${arn}`);
    return v;
  }
}

/** RSA signer standing in for KMS; exposes the public key so tests can verify JWTs. */
export class FakeKmsSigner implements Signer {
  readonly publicKey: KeyObject;
  private readonly privateKey: KeyObject;
  readonly calls: { keyId: string; bytes: number }[] = [];
  constructor() {
    const kp = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.publicKey = kp.publicKey;
    this.privateKey = kp.privateKey;
  }
  async signRs256(keyId: string, message: Buffer) {
    this.calls.push({ keyId, bytes: message.length });
    return createSign("RSA-SHA256").update(message).sign(this.privateKey);
  }
}

export class FakeInvoker implements FunctionInvoker {
  readonly calls: { name: string; payload: unknown; async: boolean }[] = [];
  constructor(private readonly handlers: Record<string, (payload: any) => unknown | Promise<unknown>> = {}) {}
  async invoke<T>(name: string, payload: unknown): Promise<T> {
    this.calls.push({ name, payload, async: false });
    const h = this.handlers[name];
    if (!h) throw new FunctionError(name, "Unhandled", { errorMessage: "no such function" });
    try {
      return (await h(JSON.parse(JSON.stringify(payload ?? {})))) as T;
    } catch (e) {
      throw new FunctionError(name, "Unhandled", { errorType: (e as Error).name, errorMessage: (e as Error).message });
    }
  }
  async invokeAsync(name: string, payload: unknown) {
    this.calls.push({ name, payload, async: true });
  }
}

export class FakeCompute implements Compute {
  readonly instances = new Map<string, InstanceInfo & { input: RunInstancesInput }>();
  private n = 0;
  async runInstance(input: RunInstancesInput) {
    const id = `i-${(++this.n).toString(16).padStart(17, "0")}`;
    this.instances.set(id, { id, state: "pending", tags: { ...input.tags }, launchTime: new Date(), input });
    return id;
  }
  async terminate(ids: string[]) {
    for (const id of ids) {
      const i = this.instances.get(id);
      if (i) i.state = "terminated";
    }
  }
  async describe(q: { ids?: string[]; tags?: Record<string, string>; states?: string[] }) {
    return [...this.instances.values()]
      .filter((i) => !q.ids || q.ids.includes(i.id))
      .filter((i) => Object.entries(q.tags ?? {}).every(([k, v]) => i.tags[k] === v))
      .filter((i) => !q.states?.length || q.states.includes(i.state))
      .map(({ input: _input, ...rest }) => rest);
  }
}

export function holds(item: Item | undefined, cond: Condition | undefined): boolean {
  if (!cond) return true;
  for (const a of cond.notExists ?? []) if (item && item[a] !== undefined) return false;
  for (const a of cond.exists ?? []) if (!item || item[a] === undefined) return false;
  for (const [a, v] of Object.entries(cond.equals ?? {})) if (!item || JSON.stringify(item[a]) !== JSON.stringify(v)) return false;
  return true;
}

export class MemoryTable implements ScannableTable {
  async scan(table: string, opts: { limit?: number } = {}) {
    return [...this.t(table).values()].slice(0, opts.limit ?? 10_000).map((v) => structuredClone(v));
  }
  readonly tables = new Map<string, Map<string, Item>>();
  constructor(private readonly keyAttrs: Record<string, string[]> = {}) {}
  private t(name: string) {
    let t = this.tables.get(name);
    if (!t) this.tables.set(name, (t = new Map()));
    return t;
  }
  private keyOf(table: string, item: Item) {
    const attrs = this.keyAttrs[table] ?? Object.keys(item).slice(0, 1);
    return JSON.stringify(attrs.map((a) => item[a]));
  }
  async get(table: string, key: Item) {
    const v = this.t(table).get(this.keyOf(table, key));
    return v ? structuredClone(v) : undefined;
  }
  async put(table: string, item: Item, cond?: Condition) {
    const k = this.keyOf(table, item);
    if (!holds(this.t(table).get(k), cond)) return false;
    this.t(table).set(k, structuredClone(item));
    return true;
  }
  async update(table: string, key: Item, change: { set?: Item; add?: Record<string, number>; remove?: string[] }, cond?: Condition) {
    const k = this.keyOf(table, key);
    const cur = this.t(table).get(k);
    if (!holds(cur, cond)) return undefined;
    const next: Item = { ...(cur ?? key), ...structuredClone(change.set ?? {}) };
    for (const [a, d] of Object.entries(change.add ?? {})) next[a] = (typeof next[a] === "number" ? (next[a] as number) : 0) + d;
    for (const a of change.remove ?? []) delete next[a];
    this.t(table).set(k, next);
    return structuredClone(next);
  }
}

export class FakeCdn implements Cdn {
  readonly invalidations: { distributionId: string; paths: string[]; callerReference?: string }[] = [];
  async invalidate(distributionId: string, paths: string[], callerReference?: string) {
    this.invalidations.push({ distributionId, paths, ...(callerReference !== undefined ? { callerReference } : {}) });
    return `I${this.invalidations.length}`;
  }
}

// ---------------------------------------------------------------- fetch

export interface FakeRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
}

export type FakeRoute = (req: FakeRequest) => Response | Promise<Response> | undefined;

/**
 * A fetch that dispatches to routes in order (the first one returning a Response wins); unmatched requests get 599
 * so a test fails loudly. Every request is recorded.
 */
export function fakeFetch(...routes: FakeRoute[]): FetchLike & { requests: FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const f = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers as ConstructorParameters<typeof Headers>[0]).forEach((v, k) => (headers[k] = v));
    const req: FakeRequest = { method: (init.method ?? "GET").toUpperCase(), url: new URL(input), headers, body: typeof init.body === "string" ? init.body : init.body ? String(init.body) : "" };
    requests.push(req);
    for (const r of routes) {
      const res = await r(req);
      if (res) return res;
    }
    return new Response(JSON.stringify({ message: `fake: no route for ${req.method} ${req.url.pathname}` }), { status: 599 });
  };
  return Object.assign(f, { requests });
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

// ---------------------------------------------------------------- mail

/** Records every sendRaw; `reject` makes the next sends fail with an error of that `name` (an SES error code). */
export class FakeMailSender implements MailSender {
  readonly sent: { source: string; destinations: string[]; raw: Buffer }[] = [];
  reject: string[] = [];
  async sendRaw(m: { source: string; destinations: string[]; raw: Buffer }) {
    const code = this.reject.shift();
    if (code) throw Object.assign(new Error(`fake SES: ${code}`), { name: code });
    this.sent.push({ ...m, raw: Buffer.from(m.raw) });
    return `ses-${this.sent.length}`;
  }
}
