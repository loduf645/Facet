# Contributing to Facet

Facet is a 3D modeling app for Android (TypeScript, Three.js, Capacitor)
with an MCP server on Cloudflare Workers so AI agents can build alongside
the user. It works fully without MCP; the server is self-hosted per user.

## Getting started

- Node 24, pnpm 10.
- `pnpm install`, then `pnpm -r typecheck && pnpm -r test`.
- `pnpm dev:app` runs the app in a browser; `pnpm dev:mcp` runs the worker
  locally (copy `workers/mcp/.dev.vars.example` to `.dev.vars` first).
- Read `docs/DEV-GUIDE.md`, `docs/PRD.md` (especially §14), and
  `docs/ARCHITECTURE.md` before large changes.

## Rules of the codebase

- Packages under `packages/` are pure (no DOM) except where noted; all
  scene changes go through deterministic Commands
  (`packages/protocol/src/commands.ts` → `packages/engine/src/document.ts`).
- Right-handed, Y-up, metres; CCW faces; UV (0,0) bottom-left.
- Every behaviour change needs a test. Typecheck and the full test suite
  must be green before a PR.
- UI text is English; touch targets ≥44px; contrast ≥4.5:1; respect
  reduced-motion. The app must remain fully usable without MCP.
- Never commit secrets. `SESSION_SECRET` and Cloudflare tokens live in
  Worker/GitHub secrets only.

## Pull requests

Small, focused PRs with a clear description and test evidence. Mention
any file-format or protocol change explicitly — those need discussion
first.
