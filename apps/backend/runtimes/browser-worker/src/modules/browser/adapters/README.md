# Browser Execution Adapters

## Backend Ownership & Status

| Backend | Status | Purpose |
| --- | --- | --- |
| `playwright-sdk` | **Default** | In-process Playwright SDK over CDP (`chromium.connectOverCDP`). Enforces Strict Mode, native auto-waiting/actionability, pre-registered network + DOM post-assertions, controlled Playwright Tracing, `AbortSignal` cancellation (`Page.stopLoading`), and deterministic-first Accessibility Tree self-healing. |
| `cli` (`playwright-cli`) | **Rollback / Legacy compat** | Retained strictly for explicit rollback (`BROWSER_DEFAULT_BACKEND=cli`) and legacy `recorder-state` file capture/restore hooks until callers finish migrating off CLI snapshot files. |
| `chrome-devtools` | **Opt-in debug compat** | Retained solely for explicit CDP/DevTools MCP inspection requests. Not used in default replay. |

## Key Invariants (ADR-005)

- `control-plane` owns macroscopic plan DAG, step leases, approvals, and takeover orchestration.
- `session-broker` stays a thin session/lease facade (`<= 200` lines in `cdp.executor.ts`).
- `browser-worker` owns in-session execution, DOM/network assertions, tracing, and cancellation.
