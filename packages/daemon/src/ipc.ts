import * as fs from "node:fs";
import { Agent, request } from "node:http";
import { join } from "node:path";

export const sockTooLong = (sock: string): boolean => Buffer.byteLength(sock) > SUN_PATH_MAX;
export const daemonSock = (home: string): string => join(home, "daemon.sock");
const SUN_PATH_MAX = 100; // 104 on macOS, 108 on Linux

// Keep-alive: a request with a big body answered and closed at once loses its response to EPIPE.
const keep = new Agent({ keepAlive: true, maxSockets: 16 });

export class IpcError extends Error {
  kind: "unreachable" | "timeout" | "error" | "stale";
  constructor(kind: IpcError["kind"], message = kind) {
    super(message);
    this.kind = kind;
  }
}

/** The socket must be a socket owned by us, in a directory owned by us: nobody else can have put it there. */
export function trustedSock(sock: string): void {
  if (sockTooLong(sock)) throw new IpcError("error", `socket path is too long (${Buffer.byteLength(sock)} bytes > ${SUN_PATH_MAX}); use a shorter PYGMY_HOME`);
  const uid = process.getuid?.();
  const dir = fs.statSync(join(sock, ".."), { throwIfNoEntry: false });
  const st = fs.lstatSync(sock, { throwIfNoEntry: false });
  if (!st || !st.isSocket()) throw new IpcError("unreachable");
  if (uid !== undefined && (st.uid !== uid || !dir || dir.uid !== uid)) throw new IpcError("error", "the pygmy socket is not owned by this user; refusing to use it");
}

/** One JSON request over a Unix socket. The caller names the socket inside its own 0700 home, never a port from a file. */
export async function ucall(sock: string, method: "GET" | "POST", path: string, token: string, body?: unknown, ms = 2000): Promise<{ status: number; json: any }> {
  try {
    return await once(sock, method, path, token, body, ms);
  } catch (e: any) {
    if (!(e instanceof IpcError) || e.kind !== "stale") throw e;
    return once(sock, method, path, token, body, ms); // a pooled socket of a daemon that has gone: its replacement answers on a new one
  }
}

function once(sock: string, method: "GET" | "POST", path: string, token: string, body: unknown, ms: number): Promise<{ status: number; json: any }> {
  return new Promise((ok, bad) => {
    try {
      trustedSock(sock);
    } catch (e) {
      return bad(e);
    }
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      { agent: keep, socketPath: sock, method, path, headers: { host: "pygmy", authorization: `Bearer ${token}`, ...(payload && { "content-type": "application/json", "content-length": payload.length }) }, timeout: ms },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", () => bad(new IpcError("error")));
        res.on("end", () => {
          let json: any = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {}
          ok({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("timeout", () => (req.destroy(), bad(new IpcError("timeout"))));
    req.on("error", (e: any) => bad(e instanceof IpcError ? e : new IpcError(e?.code === "EPIPE" || e?.code === "ECONNRESET" ? "stale" : "unreachable")));
    req.end(payload);
  });
}
