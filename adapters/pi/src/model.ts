// Pure choice of the compactor model (no pi imports, so tests can load it).
export const DEFAULT_MODEL_ID = "claude-haiku-5-5";

/**
 * The compactor model. Explicit --pygmy-model is used as given. Otherwise the default is DEFAULT_MODEL_ID on
 * the session's own provider, and only if that provider has it: chat content never goes to another provider
 * unasked.
 */
export function pickCompactorModel(
  flag: string,
  sessionProvider: string | undefined,
  has: (provider: string, id: string) => boolean,
): { spec: string; explicit: boolean } | { error: string } {
  const f = flag.trim();
  if (f) return { spec: f, explicit: true };
  if (!sessionProvider) return { error: "no current model, so no default compactor provider; pass --pygmy-model provider/id" };
  if (!has(sessionProvider, DEFAULT_MODEL_ID))
    return { error: `provider ${sessionProvider} has no ${DEFAULT_MODEL_ID}; pass --pygmy-model provider/id` };
  return { spec: `${sessionProvider}/${DEFAULT_MODEL_ID}`, explicit: false };
}
