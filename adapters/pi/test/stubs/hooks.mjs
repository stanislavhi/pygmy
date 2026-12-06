// Loader hook for tests: pi supplies these packages to extensions at run time; node cannot resolve them.
const map = {
  typebox: new URL("./typebox.mjs", import.meta.url).href,
  "@earendil-works/pi-ai": new URL("./pi-ai.mjs", import.meta.url).href,
};
export async function resolve(spec, ctx, next) {
  return map[spec] ? { url: map[spec], shortCircuit: true } : next(spec, ctx);
}
