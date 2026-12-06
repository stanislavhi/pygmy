export const PROTOCOL = 1;

/** A message for the user when the daemon's hello is not one this client can talk to; undefined when it is. */
export function helloCheck(j: any): string | undefined {
  if (!j || typeof j !== "object" || !Number.isInteger(j.protocol)) return "the daemon does not speak the versioned protocol (an older pygmy daemon?); restart it with `pygmy ensure` after stopping the old one";
  if (j.protocol !== PROTOCOL) return `daemon ${j.version ?? "?"} speaks protocol ${j.protocol}; this client speaks ${PROTOCOL}; update pygmy or restart the daemon (pygmy ensure)`;
  return undefined;
}
