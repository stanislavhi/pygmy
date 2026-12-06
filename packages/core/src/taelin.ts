// Taelin's rollback push (spec 3.1), ported from the `push` snippet in his gist https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449; used by tests only.
export interface Entry {
  keep: number;
  life: number;
  state: number;
  older: Entry | null;
}

export function push(newState: number, states: Entry | null): Entry {
  if (states === null) return { keep: 0, life: 0, state: newState, older: null };
  const { keep, life, state, older } = states;
  if (keep === 0) return { keep: 1, life, state, older };
  if (life > 0) return { keep: 0, life: 0, state: newState, older: { keep: 0, life: life - 1, state, older } };
  return { keep: 0, life, state: newState, older: push(state, older) };
}

/** Entry states, newest first. */
export function states(list: Entry | null): number[] {
  const out: number[] = [];
  for (let e = list; e; e = e.older) out.push(e.state);
  return out;
}
