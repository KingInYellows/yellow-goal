# Architecture Decision Records

Decisions for the GOAL Generator, recorded in [MADR](https://adr.github.io/madr/) format (lightweight, solo-tuned). One file per decision, four-digit sequential numbering. An ADR is **immutable once `accepted`** — to change a decision, add a new ADR that supersedes the old one (mark the old one `superseded by NNNN`).

**Read the relevant ADR before changing a locked decision** (see `CLAUDE.md` / `AGENTS.md`). The chain is: **PRD** (what/why) → **`.claude/specs/`** (component contract) → **ADR** (the decision + drivers) → **eval fixture / test** (the *Confirmation* that proves it's honored).

Template: [`_template.md`](_template.md).

| # | Decision | Status |
|---|----------|--------|
| [0001](0001-use-madr-for-decisions.md) | Record architecture decisions using MADR | accepted |
| [0002](0002-typescript-stack.md) | TypeScript end-to-end stack + Postgres/pgvector | accepted |
| [0003](0003-vendor-goal-ui.md) | Vendor `goal_ui` (MIT) for UI + planner; build backend fresh | accepted |
| [0004](0004-deterministic-planner.md) | Deterministic A\* GOAP planner; no LLM inside | accepted |
| [0005](0005-v1-scope-m1.md) | v1 scope = M1 (single executor, serial, local single-user) | accepted |
| [0006](0006-extraction-via-claude-p.md) | Goal extraction via headless `claude -p` | accepted |
| [0007](0007-hybrid-replanning.md) | Hybrid replanning with bounded re-extraction | accepted |
| [0008](0008-completion-policy.md) | Definition of done via operator-confirmed `completionPolicy` | accepted |
| [0009](0009-worktree-isolation.md) | Worktrees = collision-avoidance, not a sandbox; containers at M2 | accepted (bwrap timing amended by [0022](0022-target-bound-verified-execution.md)) |
| [0010](0010-guardrail-defaults.md) | Guardrail defaults & cap-trip behavior | accepted |
| [0011](0011-single-admin-auth.md) | Single-admin auth on a local Proxmox LXC/VM | accepted |
| [0012](0012-metrics-gate-vs-observed.md) | Success metrics: gate vs observed split | accepted |
| [0013](0013-eval-tooling.md) | Eval tooling: Vitest + fast-check + promptfoo | accepted |
| [0014](0014-defer-verifier-gaming-control.md) | Defer verifier-gaming control (test checksums) to M2 | accepted |
| [0015](0015-compiler-provider-seams-and-failclosed-permissions.md) | Packet-compiler provider seams reuse `claude -p`; permission modes fail closed | superseded by [0023](0023-default-orchestration-profile-5-5.md) (default profile version only; rest stands) |
| [0016](0016-ci-gates-and-tarball-installation.md) | CI gates in GitHub Actions; installation via npm tarball with a tsx bin shim | superseded by [0019](0019-operator-recipe-ci-gate.md) |
| [0017](0017-provider-protocol-v1-stdio.md) | Provider Protocol v1 over installed stdio | accepted |
| [0018](0018-verified-single-milestone-execution.md) | Verified single-milestone execution is a harness outcome, not a protocol expansion | accepted |
| [0019](0019-operator-recipe-ci-gate.md) | Operator Path A/B recipe is a third CI gate | accepted |
| [0020](0020-approval-gated-real-execution.md) | Approval-gated real execution (VS layer 4a): single-use, TTY-minted, hash-bound approvals | superseded by [0021](0021-fresh-approval-challenge-and-no-state-dir.md) |
| [0021](0021-fresh-approval-challenge-and-no-state-dir.md) | Fresh per-ceremony approval challenge; no `--state-dir` on the real run | accepted |
| [0022](0022-target-bound-verified-execution.md) | Target-bound verified execution (VS layer 5): bwrap sandbox, offline verifier, bounded repair loop, local candidate branch, Protocol v3 | accepted |
| [0023](0023-default-orchestration-profile-5-5.md) | Default orchestration profile moves to `claude-fable-opus-sonnet@2` | accepted |
