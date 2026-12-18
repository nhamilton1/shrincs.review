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
  send(command: ConverseCommand): Promise<unknown>;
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

/** Build the Converse request. The cache checkpoint goes after the static system prefix, never after the unique user prompt. */
export function buildConverseInput(modelId: string, req: ModelRequest, explicitCachePoint = supportsExplicitCachePoint(modelId)): CachingConverseInput {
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

  constructor(private readonly client: ConverseSender, readonly model: string) {}

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const input = buildConverseInput(this.model, req);
    const out = await this.client.send(new ConverseCommand(input as never)) as ConverseOutput;
    return responseFromConverse(out);
  }
}
