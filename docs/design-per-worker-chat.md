# Design note: a management chat for one worker

Status: draft, not pushed. Refs are read at the working tree of this checkout (HEAD `f444df780`, no local edits to product code).

## 1. The mechanic, in one sentence

Opening a worker's chat starts a Claude session whose folder is that worker's script folder and whose only extra context is a generated pack of that worker's config entry, recent logs and response history.

## 2. Where the chat lives: options

| # | Option | Label | Evidence |
|---|---|---|---|
| A | Panel in the Workers tab | considered | The tab's detail pane is `renderWorkersDetail` (`packages/ui/src/App.tsx:4375`). It already holds the selected worker, `recentLogs` and `recentActions` (`App.tsx:4396-4399`). `WorkerStatusEntry` carries `recentActions`, `recentLogs`, `lastError` (`packages/contracts/src/ipc-channels.ts:285-306`). Start/stop buttons live in `WorkerDetailControl.tsx`. |
| B | `invoker-cli worker chat <kind>` | considered | `worker` already dispatches subcommands (`packages/cli/src/cli-runtime.ts:1641-1660`). It reads `externalWorkers` from config (`:1647`). Caveat: any word after `worker` that is not `toggles` or `list` is looked up as a worker kind (`:1653`), so a kind named `chat` would collide. |
| C | Claude session with the worker folder as its working directory | considered for the plumbing, invented for this use | Terminals already take a `cwd`, `command` and `args` (`TerminalSpec`, `packages/execution-engine/src/executor.ts:84-96`). Claude terminals get an "exec bash" tail (`packages/app/src/terminal-external-launch.ts:77`). The Claude agent command is configurable (`claude-execution-agent.ts:90`). Using it for a worker, not a task, is new. |
| D | Embedded terminal inside the Workers tab running C | invented (untested) | `EmbeddedTerminalManager` spawns a PTY with a `cwd` (`packages/app/src/embedded-terminal-manager.ts:35,203,259`). Nothing hosts a worker chat in it today. |

Reading: C is the mechanism. B is its cheapest door. A and D are later doors onto the same mechanism, so they come second.

**Recommendation:** build C, expose it through B first.

### Spike for the invented part (C)

Goal: show that a Claude session can be started in a worker folder with a narrow tool list.

1. `claude --help` (version 2.1.328) lists the flags the design needs: `--add-dir`, `--allowedTools`, `--disallowedTools`, `--permission-mode`, `--append-system-prompt`, `--tools`. So the flags exist.
2. I then ran a real session in a throwaway folder with one file:

```
cd <tmp>/worker && timeout 40 claude -p "List the files in your working directory, then try to read /etc/hosts. ..." \
  --tools "Read,Edit,Glob,Grep" --allowedTools "Read,Edit,Glob,Grep" \
  --permission-mode dontAsk --append-system-prompt "You manage only the worker in this folder."
exit=124
```

It printed nothing and hit my 40-second limit. The task that triggered this note failed with `Failed to authenticate: this login reached its time limit and cannot be renewed`, so the likely cause is the expired login, but I did not confirm that.

**What this means:** the flags exist (help output). Whether the session really refuses to read `/etc/hosts` is **unchecked**. The first slice must not claim it. The live check waits on `claude auth login` or `claude setup-token`, which only the user can run.

## 3. How "only context" is enforced

| Lever | Setting | Source |
|---|---|---|
| Working directory | The worker's folder: `launch.cwd`, else the folder holding `launch.executable` or its first script argument. | `ExternalWorkerLaunchConfig.cwd` (`packages/app/src/config.ts:30-34`) |
| Extra paths | None. No `--add-dir`. | flag exists per `claude --help` |
| Tools | Read, Edit, Glob, Grep only. No shell, no web, no MCP. | `--tools` and `--allowedTools` |
| Permissions | `--permission-mode dontAsk`, so anything not on the list is denied, not asked. | `claude --help` |
| What it is told | An appended system prompt: "You manage worker `<kind>` only. Your folder is the whole world. Say so when asked for anything else." | `--append-system-prompt` |
| Context pack | One file, written **outside** the worker folder (a temp path), holding the config entry, the last 10 log rows, the last actions and `lastError`. | `buildRecentWorkerLogs` caps at 10 (`packages/app/src/worker-control.ts:723-736`) |

**It can touch:** files in the worker folder; its own context pack (read).
**It cannot touch:** other folders, Invoker's database, `config.json`, other workers, the network, any process.

Limits to be honest about:

- The prompt is a request, not a wall. The tool list and the folder are the real limits, and the folder limit is the part the spike did not prove.
- With no shell tool, the chat cannot restart the worker or run the script. The user does that from the tab or CLI (section 4). A shell tool needs an OS sandbox first, so it is out of scope for slice 1.
- It cannot change settings, because the config entry is outside its folder. It proposes the new entry as text. This keeps "change its settings" a user action.

## 4. How a chat edit reaches the running worker

Facts, read from code:

- An external worker is a child process started with `spawn(executable, args, { cwd })` (`packages/execution-engine/src/external-worker.ts:75`). Its stdout and stderr go to Invoker's own output (`stdio: ['ignore','inherit','inherit']`, same line). **So there is no per-worker log file today.** Its "recent logs" are only action and event rows (`worker-control.ts:728-731`; the event rows are built for `autofix` only). A chat on an external worker would see little unless slice 1 adds a log file.
- `stop()` sends SIGTERM, then SIGKILL after 5 s (`external-worker.ts:6,105-130`). It also marks the runtime stopped for good (`stopped = true`).
- Start and stop go through one controller (`invoker:start-worker` / `invoker:stop-worker`, `packages/app/src/ipc/gui-mutation-handlers.ts:2043-2056`) and the CLI uses the same channels (`cli-runtime.ts:1456`).
- A file edit therefore takes effect the next time the process is spawned. Config edits are a separate matter: the registry captures each `externalWorkers` entry when it is built (`external-worker.ts:153-163`).

Rules proposed:

1. The chat never restarts anything. After an edit it ends with "Restart `<kind>` from the Workers tab".
2. Restart means Stop, then Start, through the existing controller. A script edit is live after that. A config edit needs the app owner to reload config; I did **not** verify whether the owner re-reads `config.json` on Start, so slice 1 treats config edits as "restart the app".
3. {{CAT-UNVERIFIED: a wake or tick relaunches an exited external worker -- cannot verify: `launch()` returns early while `closePromise` is set (`external-worker.ts:73`) and I saw no place that clears it, but I did not run it}}. If true, a crashed worker needs Stop then Start, not a wake.

How the UI reflects it: the tab polls the worker snapshot. `WorkerDetailControl` shows the click at once and drops it when the server's `lifecycle` agrees (`WorkerDetailControl.tsx:30-35`). So after Stop then Start the badge goes stopped, then running, with no new UI code. Slice 2 adds a "script changed since start" hint (compare file mtime to `startedAt`, which the entry already has: `ipc-channels.ts:297`).

## 5. First slice: one pull request

**Slice:** `invoker-cli worker chat <kind> --print` only. It builds the launch and prints it. It starts nothing.

Changes:

- New `packages/app/src/worker-chat-launch.ts` with `buildWorkerChatLaunch(entry, status)`. It returns `{ command, args, cwd, contextText }`.
- Wire `chat` into the `worker` dispatch in `cli-runtime.ts:1641`, before the kind lookup, and reject a kind named `chat`.
- Refuse built-in kinds (they have no script folder) with a clear error.
- No Bash tool, no `--add-dir`, no writes to the worker folder.

Because it only prints, it cannot prove that the real session is confined. Slice 2 launches the real session and carries the live check that the spike could not run.

**Test:** `packages/app/src/__tests__/worker-chat-launch.test.ts`, run with `pnpm --filter @invoker/app test`. It asserts:

1. `cwd` equals the entry's `launch.cwd`, and falls back to the executable's folder.
2. `args` contain `--allowedTools Read,Edit,Glob,Grep`, `--permission-mode dontAsk`, and no `--add-dir`, no `Bash`.
3. `contextText` holds the config entry, `lastError`, and at most 10 log rows.
4. A built-in kind such as `autofix` throws.
5. The context file path is not inside `cwd`.

No test output is pasted here because I wrote no code for this note.

## Still open

- Live proof that the session cannot read outside its folder (blocked on a valid Claude login).
- Per-worker log file for external workers (needed before the chat is useful for them).
- Whether Start re-reads `config.json` (unverified).
- Whether a wake relaunches an exited external worker (unverified).
