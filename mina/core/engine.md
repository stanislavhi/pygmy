# Engine (pure core)

Tree, view, tail, budget and turn planning in `packages/core/src/`. No I/O; state comes in as arguments and goes out as values. Related: [settings-prompt.md](settings-prompt.md), [../io/store.md](../io/store.md), [../io/summarizer.md](../io/summarizer.md).

```mermaid
flowchart TB
  msgs[messages 0..count-1] --> leaves[leaves, 512 B each]
  leaves --> merges[merges id+n]
  merges --> view["view: &lt;chat&gt; lines"]
  msgs --> tail["tail: &lt;recent&gt; verbatim blocks"]
  pins --> pinned["&lt;pinned&gt;"]
  view & pinned & tail --> plan[planTurn]
  budget[turnBudget] --> plan
  plan --> blocks["blocks + now: line"]
```

## Invariants

- Messages are append-only; a summary never replaces a message, it only shortens how it is shown.
- A node `id+n` has `n` a power of 2 and `id` a multiple of `n`; a merge exists only when both children are built.
- The view covers messages from 0 up to the tail start; the tail covers the rest. Together they cover every message once.
- Blocks up to the previous turn's last tail block are byte-identical between turns unless the tail jumped (`tailJumped`) or the view merged.
- Nothing is sent above the window: a turn that does not fit shrinks the tail, then falls back to the newest messages that fit.
- `planTurn` is pure: the `View` and frozen tail it receives are not mutated (tested in `packages/core/test/turn-plan.test.ts:42`).

## Pieces and reusable helpers

| Area | Pointer | Notes |
| --- | --- | --- |
| Tree | `Tree` `packages/core/src/tree.ts:36`; `nextJobs` `:135`, `nextLiveLeaves` `:177`, `unbuiltBefore` `:107` | jobs are `leaf` or `merge` (`:16`); `LIVE_WINDOW` 64, `BACKLOG_LEAVES` 64 |
| Node names | `nodeKey`, `span`, `nameOf`, `fromName` `packages/core/src/tree.ts:18-24` | use these, never format `id+n` by hand |
| View | `View` `packages/core/src/view.ts:40`; `drain` `:73`, `appendRange` `:108`; `pickMerge` `:13` | high/low watermarks in bytes; `validViewState` `:139` checks restored state |
| Rendering | `viewLine` `packages/core/src/render.ts:31`, `renderBlocks` `:46`, `PLACEHOLDER` `:8` | 4 lines per block (`LINES_PER_BLOCK`) |
| Tail | `chooseTail` `packages/core/src/tail.ts:72`, `fitTail` `:93`, `renderTailBlocks` `:142`, `clipHead`/`clipTail` `:37`/`:51` | long tool output clipped by kind with a zoom pointer; `TAIL_CLIP` 2000 |
| Budget | `turnBudget` `packages/core/src/budget.ts:34`, `calibrate` `:90`, `anchorFor` `:75`, `tailStepBytes` `:96` | `FLOOR` 64 KB; `BYTES_PER_TOKEN` 3, clamped 1.5-4 |
| Turn | `planTurn` `packages/core/src/turn-plan.ts:72`; result type `TurnPlan` `:51` | fits, or a reason (`leaves`, `size`, `budget`, `deadline`) |
| Turn slicing | `sliceTurn` `packages/core/src/turn.ts:10`, `capTurn` `:84`, `messageBytes` `:30` | images count 5 KB |
| Fallback | `newestFitting` `packages/core/src/split.ts:78` | used by the proxy fallback and pi |
| Pins | `addPin` `packages/core/src/pins.ts:16`, `removePin` `:26`, `renderPinned` `:37` | `MAX_PINS` 20, `MAX_PIN_BYTES` 8 KB; refusals are text, not errors |
| Zoom | `zoomTargets` `packages/core/src/zoom.ts:9`, `capLines` `:18` | depth 1-4, output cap 64 KB |
| Dates | `nowLine` `packages/core/src/dates.ts:16`, `dateRange` `:5` | the `now:` line closes `</recent>` |
| Identifiers | `extractIds` `packages/core/src/ids.ts:49`, `looksSecret` `:20`, `idsSuffix` `:86` | token-shaped strings are dropped from the `{ids}` suffix |
| Metrics | `callMetric` `packages/core/src/metrics.ts:27`, `summarize` `:53` | |

## Lessons

- A sliding tail cost about 8x plain pi in cache writes; the stepped tail with frozen blocks fixed it. Keep tail changes behind a recall test.
- After a wait for leaves, `planTurn` re-runs the early budget check with real leaf sizes: stricter than a size-only re-plan, never looser.
