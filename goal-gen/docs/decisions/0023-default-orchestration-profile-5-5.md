---
status: accepted
date: 2026-12-02
decision-makers: KingInYellow
---

# 0023. Default orchestration profile moves to `claude-fable-opus-sonnet@2`

## Context and problem statement

ADR-0015 made orchestration resolution deterministic and shipped `claude-fable-opus-sonnet@1`
(Fable 5, Opus 5, Sonnet 5) as the profile a request resolves when it names none. The 5.5
generation profile `claude-fable-opus-sonnet@2` was later added as an opt-in. Requests that
name no profile still got the older generation. The question was which profile the default
should be.

## Decision

A request that names no orchestration profile now resolves `claude-fable-opus-sonnet@2`: Fable
5.1 lead; Opus 5.5 for architecture, security, complex-debugging and release-review; Sonnet 5.5
for implementation, unit-tests and documentation; Haiku 5.5 for evidence-mapping. Every default
site uses `@2`: intake normalization, analysis, and compile's "absent means default" check.

Both profile versions stay frozen and resolvable. A request can still select `@1` explicitly.
Resolution stays deterministic code, as ADR-0015 clause 2 requires. This ADR supersedes ADR-0015
only on which profile version is the default; the rest of ADR-0015 (provider seams,
deterministic resolution, fail-closed permission modes) stays in force, the same pattern as
ADR-0021 over ADR-0020.

## Alternatives considered

- **Keep `@1` as the default and let operators opt in to `@2`.** Rejected by the owner
  (2026-12-02): new packets should target the current generation.
- **Retire `@1`.** Rejected. Analysis bundles and requests that recorded `@1` must keep
  compiling, and profile versions are frozen contracts.

## Consequences

- 👍 New packets bind current models. The `@2` role costs are the same as `@1` or lower, and
  read-only evidence mapping uses Haiku 5.5.
- 👎 An analysis bundle produced before this change, with no profile named in its request,
  recorded `@1`. Compiling that bundle with the same profile-less request now fails the
  profile-match check. Re-run `analyze`, or name `@1` in the request.
- 👎 The launch scripts' last-resort lead literal (used only when the packet has no
  `contracts/orchestration.json`) changes to `claude-fable-5-1`.

## Confirmation

The compiler golden test pins the default resolution to `@2`. A separate test pins an explicit
`@1` request end to end. The analysis and intake tests assert the new default.

## Links

- `.claude/specs/packet-compiler.md` "Orchestration profile"
- ADR-0015 (clause 2's default amended here)
