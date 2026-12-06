# Plan: <task name>

<!--
  Produced in a Mina planning session, saved to mina/tmp/<task>-plan.md.
  This is the structured artifact that seeds the execution session.
  The richer and more precise it is, the less the model needs to explore the repo.
  Fill the sections that apply; a thin plan means a less focused execution.
  (For high-risk work you can pair this with the optional boundary contract — not required.)
-->

## Objective
<One or two sentences. What outcome ships when this is done. Not how — what.>

## Requirements
<Numbered, concrete, testable. Each is a thing that must be true when done.>
1.
2.

## Acceptance Criteria
<How "done" is verified. Prefer observable behaviour and the test that proves it.>
- [ ]
- [ ]

## Constraints
<Hard limits the model must respect: APIs it must not change, patterns it must follow,
 performance/transaction/idempotency boundaries, things it must NOT touch.>
-

## Approved Context (files execution should rely on)
<Explicit paths. Execution prefers these and what they directly reference over wider exploration.
 (Becomes a hard limit only if you pair the plan with the optional boundary contract.)>
- `<path>`
- `<path>`

## Relevant Mina Knowledge
<Pointers (path, not copies) to mina/ files that carry the durable context for this task.>
- `mina/<area>/<file>.md`
- `mina/architecture.md` (decomposition / dependency rules)

## Boundary References
<file:line pointers to authoritative code the implementation must conform to.
 Pointers, never pasted snippets — snippets rot.>
- `path/to/Port.java:NN` — contract the implementation must satisfy
- `path/to/ExistingAdapter.java:NN` — pattern to mirror

## Open Questions / Known Gaps
<Anything unresolved. Resolve in planning before execution where you can; whatever's
 left is what execution may need to ask about.>
-

## Execution Notes
<Sequencing, what to do first, anything order-dependent. Optional.>
-
