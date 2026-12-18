// zoom, date, chats, pin and unpin tools (spec 6); the logic is in recall.ts.
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { MAX_DEPTH } from "../../../packages/core/src/zoom.ts";
import { ChatReader } from "../../../packages/core/src/io/reader.ts";
import { INACTIVE, active, chatsList, runDate, runZoom, zoom } from "./recall.ts";
import type { Session } from "./session.ts";

export { zoom };

const text = (t: string, details?: Record<string, number | string>) => ({ content: [{ type: "text" as const, text: t }], details });

/** Where the chats live, resolved when used so a test can move HOME. */
const chatsRoot = (): string => join(homedir(), ".pi", "agent", "pygmy");
const CHAT_HINT = "Ids belong to the named chat: pass the same chat in every follow-up call into it.";
const chatParam = Type.Optional(Type.String({ description: "Another repo's chat: its slug from `chats`, its name without the 12 hex, or the repo's absolute path. Omit for this chat." }));

/** Shown by pin and unpin in a read-only side session. */
export const READ_ONLY_PIN = "read-only side session: pin and unpin are done by the session that holds the chat";

/** `side`: the chat slug of a read-only side session, when there is one. */
export function registerTools(pi: ExtensionAPI, get: () => Session | undefined, reader: ChatReader = new ChatReader(chatsRoot()), side: () => string | undefined = () => undefined): void {
  pi.registerTool({
    name: "zoom",
    label: "zoom",
    description:
      "Open the line id+n of the view into the lines `depth` levels under it (depth 1: the two lines of n/2; 2: four; max 4); n = 1 gives the message whole (long messages come in pages). n is a power of 2, and id a multiple of n. depth applies only when n >= 2 (n = 1 gives the message whole); page applies only when n = 1. Output over 64 KB is cut with a marker: zoom deeper on a line. With chat (read-only), the same on another repo's chat; without id and n it returns that chat's top lines, the entry point for drilling down. " + CHAT_HINT,
    parameters: Type.Object({
      id: Type.Optional(Type.Integer({ minimum: 0, description: "First message of the line" })),
      n: Type.Optional(Type.Integer({ minimum: 1, description: "Messages the line covers (power of 2)" })),
      page: Type.Optional(Type.Integer({ minimum: 1, description: "Page of a long message (n = 1 only)" })),
      depth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DEPTH, description: "Levels to open, 1..4 (default 1; n >= 2 only)" })),
      chat: chatParam,
    }),
    async execute(_id, p) {
      const r = runZoom(get, reader, p, side());
      return text(r.text, r.details);
    },
  });
  pi.registerTool({
    name: "date",
    label: "date",
    description: "The date and time of message id. With chat, of a message in another repo's chat. " + CHAT_HINT,
    parameters: Type.Object({ id: Type.Integer({ minimum: 0 }), chat: chatParam }),
    async execute(_id, p) {
      const r = runDate(get, reader, p, side());
      return text(r.text, r.details);
    },
  });
  pi.registerTool({
    name: "chats",
    label: "chats",
    description: "List the pygmy chats of all repos (read-only): slug, message count, first and last date, a live owner pid, and which one is this chat. Pass a slug as chat to zoom or date to read another repo's chat.",
    parameters: Type.Object({}),
    async execute() {
      const s = get();
      return text(chatsList(reader, s ? basename(s.store.dir) : side()));
    },
  });
  for (const [name, desc] of [
    ["pin", "Pin message id so it shows in <pinned>, the section after </chat>, from the next turn. Use when the user says to remember or pin something, or for a key decision. At most 20 pins and 8 KB."],
    ["unpin", "Remove the pin of message id."],
  ] as const)
    pi.registerTool({
      name,
      label: name,
      description: desc,
      parameters: Type.Object({ id: Type.Integer({ minimum: 0, description: "Message id" }) }),
      async execute(_id, p) {
        const s = active(get());
        if (!s) return text(side() !== undefined ? READ_ONLY_PIN : INACTIVE);
        return text(name === "pin" ? s.pin(p.id) : s.unpin(p.id));
      },
    });
}
