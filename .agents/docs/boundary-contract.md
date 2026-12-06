# Mina Boundary Contract (optional)

This is an **optional escalation tool, not part of the normal flow.** Most execution sessions don't need it — a rich plan plus vanilla implementation keeps the model focused. Reach for this only when scope discipline genuinely matters: a large or risky refactor on a messy module where you don't trust the model not to wander, or a context window small enough that exploration would push the plan out.

When you do want it, paste this block at the start of the execution session (the plan file is the approved context). Skip it otherwise.

---

```
## Context Boundary
You are not allowed to perform broad repository exploration or context hunting.

## Allowed Context
You may read and rely only on:
- <PLAN_FILE>            (e.g. mina/tmp/<task>-plan.md)
- <REQUIREMENTS_FILE>    (if separate from the plan)
- Files explicitly named in the plan's "Approved Context" section
- Files explicitly named by the user
- Files directly referenced by the approved files above
- Mina files explicitly listed in the plan's "Relevant Mina Knowledge" section

## Disallowed Context
You must not read, search, summarize, or rely on:
- Unrelated sibling directories
- Repository-wide search results
- Files opened only because they seem potentially useful
- Project conventions inferred from unrelated modules
- Historical notes, old plans, or archived documents unless explicitly included
- External sources unless explicitly authorized

## Retrieval Boundary
Do not open additional files unless they are inside the allowed context.
If additional context appears necessary, STOP and produce a short request containing:
1. The exact file path.
2. The reason the file is needed.
3. The requirement, ambiguity, or design decision it would clarify.
Do not read the file until permission is granted.

## Evidence Rule
All conclusions must be grounded only in the allowed context.
Do not make project-wide assumptions from files outside the approved scope.

## Context Minimization
Read the smallest sufficient set of files needed to complete the task.
Prefer targeted inspection over exploratory search.
If the task can be completed from the approved context, do not seek more context.
```

---

## Why this exists

Unbounded exploration is the main cause of token blowup and low-confidence output: the model reads dozens of files "to understand the architecture," fills its context with noise, and on a small context window (e.g. Copilot CLI) the original plan falls out of context — so it gets *less* confident and errs toward caution.

The contract inverts that. It assumes you did the thinking up front (the plan is rich, the boundaries are real) and forbids the model from second-guessing via exploration. The quality of execution is then bounded by the quality of the plan — which is the right place for the human's judgment to live.

If the model stops and asks often, that's the contract working: it's surfacing gaps in the plan instead of hallucinating across them. Fix the plan, not the contract.
