# Fork patches

loom-code runs on a fork of OpenCode, pinned in `FORK_PIN` (checked by `test/fork-pin.test.ts`).
Behaviour lives in loom-code's plugin; a fork patch is allowed only when upstream could accept
it (ADR 0016 rule 10). Every patch is listed here.

## 1. model.request refuse

- Branch: `loom/model-call-refuse` in the fork.
- Commit: `c254b51` ("feat(core): let a plugin refuse a model call before it is sent"), plus an
  uncommitted typecheck fix in the fork's working tree (`packages/core/src/session/generate.ts`,
  `title.ts`, and `test/session-model-request-hooks.test.ts`). Land that fix as a commit on the
  branch and move `FORK_PIN` to it.
- Adds: the session `model.request` hook may return `refuse: { reason }`. The turn then fails with
  a `model.refused` step error before any request is built or sent. Touches
  `packages/core/src/session/model-request.ts` and the effect and promise plugin types.
- Why upstream could accept it: the hook already lets a plugin change the base URL and headers
  but not stop a call. Budget, rate-limit and policy plugins all need a veto that is not a
  side effect. The change is additive: a hook that returns no `refuse` behaves as before, and it
  carries its own tests.
- Why loom-code needs it: Loom's lease, epoch and budget checks must be able to stop a model
  call, not only a tool call.
