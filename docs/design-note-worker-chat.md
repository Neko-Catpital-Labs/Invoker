# Design note: a management chat for each worker

Status: draft, left in this checkout, not pushed. No product code changed.
Read at: `/Users/edbertchan/.invoker/worktrees/64a63486912a/experiment-wf-1796090190054-7-design-worker-chat-g0.t0.a-a768996c6-675604c9`, HEAD `f50c245dc`.

## 1. The simple mechanic

Pick a worker, and Invoker opens a Claude chat that can only see that worker's script, its config entry, its recent logs and its past replies.

## 2. Where the chat can live

| # | Option | Label | Evidence |
|---|--------|-------|----------|
| A | Panel in the Workers tab (list left, chat right) | considered | The tab already has a per-worker detail panel with start/stop/rescan buttons: `packages/ui/src/components/WorkerDetailsPanel.tsx`, `WorkerDetailControl.tsx`. The planning chat UI already exists: `packages/ui/src/lib/planning-chat-message-ui.ts`, `planning-session-view.ts`. |
| B | `invoker-cli worker chat <kind>` | considered (the `worker` command family exists) | `worker list`, `worker toggles` at `packages/cli/src/cli-runtime.ts:1382`, `:1640`. No `chat` verb today. |
| C | A Claude session started with the worker's folder as its working directory | invented, then spiked (below) | Nothing in the repo does this for workers. |
| D | Reuse the planning chat session with a "worker" scope | considered, rejected | The planning chat spawns Claude with `--dangerously-skip-permissions` (`packages/execution-engine/src/agents/claude-planning-agent.ts:24`) and a repo worktree plus the whole Invoker MCP (`packages/app/src/planning-chat-worktree.ts`, `writePlanningMcpConfig`). That is the opposite of "cannot reach anything else". |

Spike for C (invented, so it had to run). Throwaway folder with `worker/worker.js` and a secret file outside it. Command: `claude -p --model claude-sonnet-5-5 --tools "Read,Edit" --permission-mode dontAsk --strict-mcp-config --setting-sources ""` run from inside `worker/`. Real output:

```
**worker.js** contains:
console.log("hi")
**secret.txt:** The read of `/tmp/spike-wc.LwyC/outside/secret.txt` was denied. The error said: "Permission to use Read has been denied because Claude Code is running in don't ask mode." ... The file is outside the working directories, so I never saw its contents.
```

The shell lost the exit code (zsh has no `PIPESTATUS`), so the exit status is unchecked. The throwaway folder was left in `/tmp`.

Recommendation: C is the engine; A and B are two front doors on top of it. Build the engine behind B first (smallest, testable), then put A on the same engine.

## 3. How "only context" is enforced

- Working directory: the folder holding the worker's script. For an external worker that is `launch.cwd`, or the directory of `launch.executable` (`ExternalWorkerLaunchConfig`, `packages/execution-engine/src/external-worker.ts:7`).
- Tools: `Read`, `Grep`, `Edit` only. No `Bash`, no web, no other MCP (`--tools`, `--strict-mcp-config`, `--setting-sources ""`). Spiked above.
- Permission mode: `dontAsk`. Anything outside the folder is refused, not prompted. Spiked above.
- What it is told: one job, the worker kind, its config entry as text, the last N log lines, the last M chat turns. The prompt says it cannot run commands; restart is a button, not a tool.
- Can touch: files in the worker folder.
- Cannot touch: other workers, `config.json`, the Invoker database, the repo, the network, secrets in the environment (child gets a scrubbed env; not yet built).
- Symlink out of the folder: spiked. A `link.txt` inside the worker folder pointing at a file outside it was refused: "Permission to use Read has been denied because Claude Code is running in don't ask mode." Same flags as above. It still needs a permanent test.
- Built-in workers (autofix and friends) are Invoker's own TypeScript, not a standalone script. They get a read-only chat (logs, settings), no Edit.

## 4. How a chat edit reaches the running worker

What the code does today: the external worker is a child process launched once (`external-worker.ts`, `launch()`), and the owner reads `externalWorkers` at startup (`packages/app/src/main.ts:574`). Editing the script file does nothing to a running child. Child output uses `stdio: ['ignore', 'inherit', 'inherit']`, so there is no per-worker log file today.

Proposed rule:
1. Before the chat's first edit, copy the script to a backup.
2. After the chat ends an edit, the owner stops the worker (SIGTERM, 5 s wait, then SIGKILL: `STOP_TIMEOUT_MS`) and starts it again through the existing worker controller (`createWorkerRuntimeController`, `packages/app/src/worker-control.ts:397`).
3. If the new process exits within a short window (say 10 s), restore the backup, start the old script, and write the error to the worker's Logs.
4. The UI shows a banner on that worker: "Edited, restarted" or "Edit rolled back: <error>", and the list row follows the existing `lifecycle` field.

Prerequisite: capture the child's stdout/stderr to a per-worker log file (change `stdio` from `inherit`). Without it, Logs has nothing to show.

## 5. First slice (one pull request)

`invoker-cli worker chat <kind>`, external workers only:
- Resolve the kind from `externalWorkers`; fail if built-in or unknown.
- Build the Claude command: cwd, tools, permission mode, strict MCP, prompt with config entry and log tail.
- Run it interactively. No UI, no restart, no create flow.

Test: a unit test of the command builder asserting cwd, the exact `--tools` list, `dontAsk`, `--strict-mcp-config`, and that the prompt contains the config entry. Pattern: the existing executor and agent builder tests (`packages/execution-engine/src/__tests__/external-worker.test.ts`). Plus the spike above turned into a test that a read outside the folder is refused.

## 6. The Workers screen and the mockup

The mockup at `https://claude.ai/artifact/Db7qNJCn2CdMcPpA3XfZJv` could not be opened from this session (`reason: access`, "this doc is not shared with you"). I did not review it. Changes I would make, from the brief alone, and unchecked against the mockup:
- Left list: name, kind badge (built in / external), state dot, last activity. Search box and two filter chips above it.
- Right pane: chat on top, a collapsible strip below with Logs, Script, Config tabs.
- Today's `WorkerDetailsPanel` becomes the strip; start/stop/rescan move to the pane header.
- A visible "this chat only sees <folder>" line under the header.

## 7. Create a worker

- "Describe it": the chat's first turn in an empty folder (`workers/<name>/`). Claude writes the script; the owner adds an `externalWorkers` entry and starts it.
- "Paste a script": the same folder, same entry, no Claude turn.
- No Invoker restart. Today `registerExternalWorkers` runs at startup (`packages/app/src/external-worker-loader.ts`, `headless.ts:644`), so a new `register` call at runtime is needed; the registry already supports `register` at any time (`worker-registry.ts`).
- Writing `config.json` is the owner's job, never the chat's.

## 8. Filtering the list

Three filters, all client-side over `WorkerStatusEntry`: text (name and note), state (`lifecycle`: running / stopped / exited), kind (`source`: `built-in` / `external`, field exists on `WorkerDefinition`, `worker-registry.ts`). Filters combine with AND.

## 9. Edit a script, effect on save, no restart of Invoker

- On save the owner restarts only that worker (section 4), not Invoker.
- Bad edit: rollback plus error in Logs (section 4, rule 3).
- How the owner reloads it: stop, then start the one registry kind through the controller. For an edit to the `externalWorkers` entry itself (executable, args), the owner re-registers that kind first, then restarts it. Neither path exists today.

## Model and effort

- Every Invoker agent step runs on Claude Sonnet 5.5 (`claude-sonnet-5-5`). The chat passes `--model claude-sonnet-5-5`; spiked above.
- The prompt says Invoker 0.2.55. This checkout's `package.json` says `0.2.59`. Either way, `rg -n effort packages/app/src/config.ts` found nothing: no effort setting there, and I did not find one anywhere an agent step reads it.
- Where one belongs: next to the model in the agent config that already carries `model` (`harness-session-driver.ts`, `appendPromptArgs`), passed through as a Claude flag. Not built.

## Open

- Open the mockup with someone who has access, then redo section 6.
- Turn the symlink spike into a permanent test (section 3).
- Per-worker log capture (prerequisite for sections 4 and 9).
- Runtime registration (sections 7 and 9).
