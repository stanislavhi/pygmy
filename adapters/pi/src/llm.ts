// Nested model calls for the compactor, via the registry's streamSimple.
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Llm } from "../../../packages/core/src/io/llm.ts";
import { PauseError, providerMismatch } from "../../../packages/core/src/retry.ts";
import { pickThinking, thinkingFor } from "../../../packages/core/src/policy.ts";
import { markView } from "../../../packages/core/src/io/cache.ts";

/**
 * The compactor talks LlmMessage / LlmReply (text blocks); pi's messages are structurally those plus fields the registry needs, and a reply is
 * pushed back as the assistant turn of a retry. Both pass through untouched, so the request is what pi-unii sent.
 * `sameProvider`: when set, every call checks that the session's provider is still the model's provider.
 */
export function makeLlm(ctx: ExtensionContext, modelSpec: string, sameProvider: boolean): Llm {
  const [provider, ...rest] = modelSpec.split("/");
  const model = ctx.modelRegistry.find(provider, rest.join("/"));
  if (!model) throw new Error(`unii: compactor model not found: ${modelSpec}`);
  const levels = getSupportedThinkingLevels(model) as string[];
  return async (system, messages, signal, opts) => {
    const reasoning = pickThinking(levels, thinkingFor(opts?.job ?? "leaf")) as any;
    if (providerMismatch(ctx.model?.provider, model.provider, sameProvider))
      throw new PauseError("provider_mismatch", "compactor paused: session provider differs from the compactor model's (pass --unii-model to choose)");
    const stream = ctx.modelRegistry.streamSimple(
      model,
      { systemPrompt: system, messages: messages as any },
      { reasoning, maxTokens: 16000, signal, onPayload: (p) => markView(p) },
    );
    const msg = await stream.result();
    if (msg.stopReason === "error" || msg.stopReason === "aborted") throw new Error(msg.errorMessage ?? msg.stopReason);
    return msg as any;
  };
}
