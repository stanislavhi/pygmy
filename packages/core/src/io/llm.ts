export interface LlmReply {
  content: { type: "text"; text: string }[];
  stopReason?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}
export type LlmMessage = { role: "user" | "assistant"; content: { type: "text"; text: string }[]; timestamp?: number };
export type Llm = (system: string, messages: LlmMessage[], signal?: AbortSignal, opts?: { job: "leaf" | "merge" }) => Promise<LlmReply>;
