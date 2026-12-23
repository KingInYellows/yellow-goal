# Contributing / Dev setup

Solo, **spec-driven, eval-driven**. The short version: the spec is the source of truth, the eval set is the gate, and you read both before you code.

## Prerequisites
- **Node 22+** (`.nvmrc`).
- **M1+ only:** a host (Proxmox LXC/VM — ADR-0011) with `claude` logged in; Postgres for persistence. M0 (planner) needs neither.

## Setup
Run from `goal-gen/`:
```bash
nvm use
npm install
npm test            # full deterministic suite; bwrap tests skip without a working bubblewrap
npm run eval:planner
npm run typecheck
```

## The loop: explore → plan → code → commit
1. Read the relevant `.claude/specs/*.md` and any linked ADR in `docs/decisions/` **before** implementing.
2. Use **Plan Mode** for multi-file work; review the plan before editing.
3. Code **types-first**; validate all model output with **zod**.
4. Run `npm run eval:planner` and `npm test` — the eval set is the acceptance gate (plan-validity ≥ 98%).
5. Commit with a tight message that references the spec/ADR; review the diff (a fresh subagent is ideal).

## Hard rules (from CLAUDE.md / AGENTS.md)
- The **planner is deterministic** — no LLM inside it.
- **World state comes from real results** (exit codes/tests/diffs), never declared effects.
- **Every `Action` has a `verify`.**
- **Never edit a test, fixture, or `verify` to make it pass.** If you think a fixture is wrong, stop and flag it. If behavior must change, update the spec (and add/supersede an ADR) **first**.
- Secrets via env only; no destructive git ops without approval.

## Decisions
Locked decisions live in `docs/decisions/` (MADR). Changing one is a **new superseding ADR**, not an edit to an accepted one.

## Milestones (docs/prd.md §12)
**M0** planner + dynamic extraction (dry-run) — *done* → **M1** single `claude -p` executor end-to-end *(release bar)* — *partial: core loop shipped; event pipeline, HTTP API, live view and the live acceptance run open* → **M2** multi-executor + dashboard + container isolation → **M3** pgvector memory. The read-only **Repository Goal Packet Compiler** (contracts, inspector, evidence ledger, pack renderer, packet validator, CLI — see `.claude/specs/packet-compiler.md`) shipped alongside M1 as a separate subsystem.

## Git / repo root
This repo (yellow-goal) already exists with the research docs at the root `docs/`; `goal-gen/` is a subdirectory, and `npm`/Claude Code run from there (its `CLAUDE.md` is the agent memory).
