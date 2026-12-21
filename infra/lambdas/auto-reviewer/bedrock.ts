// Bedrock Converse provider for `auto-reviewer` with explicit prompt caching on the static system prefix.
//
// Why this lives beside the Lambda instead of reusing `orchestrator/providers.ts`: the orchestrator's BedrockProvider
// sends `system: [{ text }]` with no cachePoint blocks, so every panel call pays full input price for the ~2k-token
// static instructions + severity policy. Bedrock Converse prompt caching requires a standalone
// `{ cachePoint: { type: "default" } }` content block after the cached prefix.
//
// Model support (AWS Bedrock docs, checked 2026-12-17):
//  - Amazon Ergo 1.0 (`global.amazon.ergo-1.0`): explicit caching on `system` and `tools`, >= 1,024 tokens.
//  - Anthropic Claude (Opus 5.5 etc.): explicit caching on `system`, `messages` and `tools`, >= 512 tokens.
//  - xAI Grok 4.7: implicit prompt caching only (no cachePoint in Converse); keep static content first.
//  - Moonshot Kimi K3.1: explicit caching is not supported by the Converse API (implicit only).
// Sending a cachePoint to an unsupported model can fail validation, so callers gate it with
// `supportsExplicitCachePoint(modelId)`.
import { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import type { ConverseOutput, ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "../orchestrator/providers.ts";

/** Subset of the SDK client this provider needs; tests inject a fake. */
export interface ConverseSender {
  send(command: ConverseCommand, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

export interface ConverseSystemBlock {
  text?: string;
  cachePoint?: { type: "default" };
}

export interface CachingConverseInput {
  modelId: string;
  system: ConverseSystemBlock[];
  messages: { role: "user"; content: { text: string }[] }[];
  inferenceConfig: { maxTokens: number };
}

/**
 * Whether `modelId` supports explicit `cachePoint` blocks in Converse `system`. Ergo and Claude do; Grok and Kimi
 * (global.* inference profiles) only support implicit caching or explicit caching outside Converse.
 */
export function supportsExplicitCachePoint(modelId: string): boolean {
  const bare = modelId.replace(/^(?:global|us|eu|apac)\./, "");
  return bare === "amazon.ergo-1.0" || bare.startsWith("anthropic.claude-") || bare.startsWith("amazon.nova");
}

export interface ConverseCacheOptions {
  /** Explicit opt-in for models whose single-turn cachePoint is a net surcharge (Ergo). */
  enableExplicitCache?: boolean;
  /** How many times the prompt is expected to be reused; single-turn reviews are <= 1. */
  expectedReuse?: number;
}

/**
 * Whether to send an explicit `cachePoint` for a Converse request. Bedrock Mantle bills the entire unique 15k-38k-token
 * single-turn user prompt on Amazon Ergo 1.0 as a 1.25x 30m cache write (+22.6% observed surcharge for ~2% reads), so
 * Ergo explicit caching is off by default for single-turn review calls unless the operator opts back in. Claude/Nova
 * single-turn prompts keep the capability default; unsupported models never get a cachePoint.
 */
export function decideConverseCache(modelId: string, opts: ConverseCacheOptions = {}): boolean {
  if (!supportsExplicitCachePoint(modelId)) return false;
  if (opts.enableExplicitCache === true) return true;
  const bare = modelId.replace(/^(?:global|us|eu|apac)\./, "");
  const singleTurn = (opts.expectedReuse ?? 1) <= 1;
  if (singleTurn && bare === "amazon.ergo-1.0") return false;
  return true;
}

/** Build the Converse request. The cache checkpoint goes after the static system prefix, never after the unique user prompt. */
export function buildConverseInput(modelId: string, req: ModelRequest, explicitCachePoint = decideConverseCache(modelId)): CachingConverseInput {
  const system: ConverseSystemBlock[] = explicitCachePoint
    ? [{ text: req.system }, { cachePoint: { type: "default" } }]
    : [{ text: req.system }];
  return {
    modelId,
    system,
    messages: [{ role: "user", content: [{ text: req.user }] }],
    // No tools: the model can only return text we validate. Claude-family models reject temperature/topP on Bedrock.
    inferenceConfig: { maxTokens: req.maxTokens },
  };
}

/** Extract the text + usage from a Converse response (same accounting as the orchestrator's BedrockProvider). */
export function responseFromConverse(out: ConverseOutput): ModelResponse {
  const text = (out.output?.message?.content ?? []).map((c) => c.text ?? "").join("");
  const u = out.usage;
  const n = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.ceil(v) : 0);
  const usage: ModelUsage | null = u && typeof u.inputTokens === "number" && typeof u.outputTokens === "number"
    ? {
      inputTokens: n(u.inputTokens),
      outputTokens: n(u.outputTokens),
      cacheReadTokens: n(u.cacheReadInputTokens),
      cacheWriteTokens: n(u.cacheWriteInputTokens),
    }
    : null;
  return { text, usage, stopReason: out.stopReason ?? "unknown" };
}

export class PromptCachingBedrockProvider implements ModelProvider {
  readonly name = "bedrock" as const;
  private readonly cacheOptions: ConverseCacheOptions;

  constructor(private readonly client: ConverseSender, readonly model: string, cacheOptions: ConverseCacheOptions = {}) {
    this.cacheOptions = { enableExplicitCache: cacheOptions.enableExplicitCache === true, ...(cacheOptions.expectedReuse !== undefined ? { expectedReuse: cacheOptions.expectedReuse } : {}) };
  }

  async complete(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const input = buildConverseInput(this.model, req, decideConverseCache(this.model, this.cacheOptions));
    const cmd = new ConverseCommand(input as never);
    const out = await (signal ? this.client.send(cmd, { abortSignal: signal }) : this.client.send(cmd)) as ConverseOutput;
    return responseFromConverse(out);
  }
}
