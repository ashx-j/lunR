# Built-in features

lunR ships these workflows as baked-in extensions. You do not need a third-party package for MCP, subagents, planning, or todos.

Sample code under `examples/extensions/plan-mode`, `examples/extensions/todo.ts`, and `examples/extensions/subagent/` is **Extension API sample code**, not the product implementation.

PR watching polls GitHub every minute without model calls during quiet cycles. The `pr_watch` tool starts or waits on a session-owned finite watch. Set its duration in `/settings`; use `/pr-watch` to view, cancel, or restart watches. A new head resets the original duration. Monitoring ends at its deadline, PR completion, or user cancellation and never declares the PR ready. See [PR watching](pr-watch.md).

## Permissions and planning

Permission modes: `yolo | auto | ask | read-only`. Shift+Tab cycles in that order, from least to most strict, then back to yolo. The TUI labels read-only as `read` in its footer and settings. Ctrl+T cycles thinking levels.

- **yolo** auto-approves tools. Large subagent launch confirmation is optional and off by default. This is the default mode.
- **auto** has a review model check each risky action before it runs, the way Claude Code, Codex, Grok Build and Qwen Code do in their own auto modes. Reads, informational shell commands, edits inside the project, todos and goal updates run straight away. Other shell commands, writes outside the project, MCP calls, browser and computer actions, cron changes and full-access subagent launches go to the reviewer first. The reviewer sees what you asked for, the agent's earlier actions this turn and the pending action, but never tool output, so text in files or web pages can't argue with it. A blocked action returns the reviewer's reason to the model. After 3 blocks in a row or 20 in a session, lunR asks you instead; the gateway asks on your phone, and cron or `-p` runs keep the action blocked. Each review is one extra request and appears in `/usage`.
- **Which model reviews.** Anthropic sessions use the newest Claude Sonnet your login offers, since Claude Code reviews with Sonnet, falling back to the session model when the login offers no Sonnet. OpenAI (API and Codex), xAI and Qwen sessions use the session model at low reasoning effort, since their agents don't name one. Other providers' own agents offer no reviewer, so entering auto warns you and opens the model list to pick one. `/settings` → Auto review model changes or resets the choice. Without a usable reviewer, auto asks you before each risky action. If a review request fails, the blocked action names the review model that failed.
- **No questions** is separate from the permission mode. `/goal`, subagents and the ACP Autonomous mode work without stopping to ask you and skip the large-launch confirmation. Subagents follow their parent's mode: reviewed in auto, unreviewed in yolo.
- **ask** asks you before each call that read-only mode would block: shell commands that change things, edits and writes, MCP tool calls, browser and computer actions, cron changes, unknown extension tools and full-access subagent launches. It also asks before `fetch_content`, `web_search` and a browser navigation, because the URL or search query the model picks leaves the machine; the question names every host and shows the start of what the call sends. A read-only subagent started in ask mode launches without a question, and its web calls run unasked, as in read-only mode. Reads, informational shell commands, todos and goal updates run straight away. Choose Approve once, Approve for this session (a shell command or file tool: only that exact command or file; `fetch_content` or browser navigation: the hosts that call named, by scheme, host and port, except a `fetch_content` call with a video `prompt`, which asks every time; `web_search`: every search), Always allow (saves an allow rule for that exact command or file, or `web_search`, to global settings, so it applies in every project; `fetch_content` and browser have none, because a rule can't name a host), Reject, or Reject with feedback, which the model sees. Subagent calls, other browser actions, computer, MCP and cron calls have no session answer, because one such call says nothing about the next. A full-access child can't ask you, so its launch question says it runs commands and edits files without asking; it then runs as in yolo. The gateway asks with buttons (no feedback or Always allow). Where nobody can answer, such as `-p`, cron, subagents, and RPC or SDK sessions without an approval handler, or when a gateway question goes unanswered, the call is blocked and the model is told which allow rule would permit it. `/goal` keeps asking in ask mode. ACP has no ask mode: its client approves each tool already, so an ask default runs as Build there.
- **read-only** permits investigation but blocks writes, full-access child launches, MCP tool calls, and unknown extension actions. MCP search and tool descriptions remain available. Shell calls permit known informational forms. A here-document (`cat <<EOF`) is blocked. Project scripts and tests such as `npm test`, package executors, interpreter execution, and unknown Git operations require a writable mode. The shell command check is heuristic, not an OS sandbox. Read-only mode stops changes, not data leaving the machine: `fetch_content`, `web_search`, browser navigation and read-only subagents run without a question.

### Allow and deny rules

`permissions.allow` and `permissions.deny` in settings.json list rules. A rule is a tool name, which matches every call of that tool, or `tool(pattern)`. Tool names match in any case, and Claude Code's `bash(npm run test:*)` form works too.

- `bash(pattern)` matches the command, where `*` matches any text, flags included: `bash(npm test)` is exactly `npm test`, while `bash(git diff*)` would also allow `git diff --output=../file`, which writes a file. A `*` right after a word also matches longer words: `bash(git push*)` blocks `git push-docs` too, so write `bash(git push)` plus `bash(git push *)` when that matters.
- For `read`, `edit`, `write`, `ls`, `grep`, `find` and `code_rewrite` the pattern is a path glob relative to the working directory: `*` and `?` stay inside one folder, `**` spans any number of folders, `~/` is your home folder. `edit(src/**)` covers every file under `src`. Paths compare without case on macOS and Windows.
- Other tools take no pattern. lunR warns at startup about a rule that can never match, such as `mcp(github)` or `bash()`.
- Each settings list reads at most 200 rules of up to 300 characters. lunR warns about the rest; a deny rule it can't read blocks every call of its tool until you shorten or remove it.

```json
{
  "permissions": {
    "allow": ["bash(npm test)", "bash(npm run lint)", "edit(src/**)"],
    "deny": ["bash(git push*)", "read(~/.ssh/**)"]
  }
}
```

A path rule covers only the file tools: `read(~/.ssh/**)` stops the `read` tool, but `cat ~/.ssh/id_rsa` in bash still prints the key.

Deny rules block in every mode, including yolo, and win over allow rules. Allow rules skip the question in ask mode and the review request in auto mode. No rule lets a call past read-only mode or a protected file.

A deny rule checks every command the line runs, and only commands: quoted text, commit messages, here-document bodies and comments are data, so `git commit -m "explain git push"` is not blocked by `bash(git push*)`. A denied command is caught in a chain (`make && git push`), a subshell, a function or `case` body, `$(...)` or backticks, `sh -c '...'`, `bash <<EOF`, `eval`, `env -S`, `find -exec`, `if`/`then` blocks, after `VAR=1` or a redirect, behind wrappers such as `sudo`, `env`, `command`, `nohup`, `timeout 5`, `nice`, `ionice`, `setsid`, `flock`, `taskset`, `strace`, `stdbuf`, `busybox` or `xargs` (a rule naming the wrapper, like `bash(sudo*)`, matches too), with quotes or backslashes in its name and as `/usr/bin/touch`. Options and one value each may sit between a pattern's words, so `bash(git push*)` matches `git -C repo push`, and also `git -C push-repo log`. A short-flag word is a set: `bash(rm -rf*)` matches `rm -r -f`. The set is case-sensitive and long options don't count, so it misses `rm -Rf` and `rm --recursive --force`. A command name bash expands before running (`{touch,x}`, `$'touch'`) matches every deny rule. A command that nests `sh -c`, `eval` or similar more than 4 levels deep, or has more than 15 wrappers or `-exec`s in one command, or costs more to match than about 4 steps per character per rule, can't be checked, so every bash deny rule blocks it.

Allow rules match strictly: never a command with `;`, `&`, `|`, `<`, `>`, `$`, backticks, parentheses or backslashes, so `bash(npm test*)` can't approve `npm test; rm -rf ~`, and only the real path, so a link inside `src` can't approve a write outside it.

Rules stop a model from running something by accident; they are not a sandbox. Deny rules don't see commands built while the shell runs (`$(echo touch)`, `$T`, `${X:-touch}`, globs in the command name), text piped or redirected into a shell (`echo 'touch x' | bash`, `bash <<< '...'`), interpreters (`python -c`, `node -e`, `perl -e`, `awk`'s `system`), `git -c alias...`, `sed`'s `e` command, `ssh`, `docker`, `su -c`, `coproc`, a wrapper's value glued to a flag cluster (`sudo -iu root`), a substitution inside an unquoted here-document body (`cat <<EOF` with `$(touch x)` in it), a `case` pattern's `)` inside a quoted `"$(...)"`, or sourced files. A hard link to a denied file gets past a path rule.

Rules in global settings apply everywhere. A project's `.lunr/settings.json` can always add deny rules, trusted or not; its allow rules count only when you trust the project, so a cloned repository can't grant itself permissions.

Use `/mode read` to inspect without changing files. `/plan` switches to read-only mode, and `/plan <task>` asks for a plan in that mode. If already read-only, `/plan <task>` stays read-only. Use `/plan off` to leave read-only mode. `present_plan` is available in read-only mode when a plan is needed. Approving a plan restores the previous mode before the tool result resolves, or enters yolo if no writable previous mode exists.

## Subagents

`/settings` has two independent switches, both on by default. Automatic subagent delegation controls the built-in system prompt: off tells the agent to work directly and launch children only when you explicitly ask. Tier selection and other launch instructions remain available when you do ask. Custom system prompts and project instruction files are unchanged.

Subagent communication controls messages between a child and its parent while work is in progress. Off removes child `contact_supervisor` and `intercom`, parent questions and live steering for new children. Final results, status, cancellation, and `subagent_wait` still work. New launches and resumed children use the selected mode for their whole run, including queued steps. Turning it off blocks new parent questions and live steering immediately; already-running children retain their tools, and pending requests can still receive replies. The setting does not disable intercom between unrelated lunR sessions.

Advertised subagents always start **fresh** (no forked parent context). Default parallel concurrency / max tasks / global run cap are unlimited; an explicit `concurrency` is still honored.

Each run keeps its task, reply copy, transcript and metadata outside the project: in `subagent-artifacts/` next to the parent's session in your lunR profile, or in a temp directory only you can read (`pi-subagents-uid-<uid>/artifacts`, 0700) when the parent has no saved session (`--no-session`). A relative `output` name is saved in that directory under `outputs/<runId>/` (it used to go to `.pi-subagents/artifacts/outputs/<runId>/` in the project), and the result names the file's absolute path. A chain without `chainDir` works in `chain-runs/<runId>/` there, so its relative step outputs land there too (they used to go to `.pi-subagents/chain-runs/` in the project). An absolute `output` path and a `chainDir` you set are used where you gave them. lunR leaves an existing `.pi-subagents/` directory in a project alone; resuming a run from before this change writes its new files to the new place.

Single, parallel, and chain launches run async when `async` is omitted. Set `async:false` for an immediate foreground result or use `clarify:true` for the interactive preview/editor. Continue independent work after an async launch, then yield for normal interactive completion. Use `subagent_wait` only when the same turn or skill must finish after its children. Headless sessions auto-drain current-session work. Use status for one-time inspection rather than polling or sleeping for completion.

In the interactive TUI, normal Enter during an executing `subagent_wait` releases only the parent's local wait. It does not stop background children or parallel sibling tools. After the current tool batch fully settles, lunR submits the text as a fresh parent prompt rather than a steering message. Alt+Enter remains a follow-up, and normal Enter outside `subagent_wait` remains steering while the parent works.

The legacy extension config keys `asyncByDefault` and `forceTopLevelAsync` remain accepted but no longer change launch mode. Omitted `async` resolves to async, while explicit `async:false`, `clarify:true`, and internal `foregroundOnly` calls stay foreground. RPC and scheduled launches remain always async.

`/prompt-workflow <name> [args]` runs a prompt workflow with a declared `tier` through native subagents. `/chain analyze -> fix -- auth --foreground` runs those workflows as a native chain with shared arguments. Omit `--foreground` to run in the background. Use `/prompt-workflow list` to list available workflows.

`/chain analyze -> fix --loop 3 --chain-context` runs prompt templates through the separate prompt-template engine. It supports template model selection, loops, and delegated step summaries. The optional `run-prompt` tool uses this same engine and queues commands until the current turn ends. A successful queue receipt confirms acceptance. Disabled, busy, uninitialized, empty, or already-queued requests return tool errors. `/prompt-tool on` enables the tool, and `/prompt-tool off` disables it.

`/chain` picks its engine from the arguments. A first step with inline `[tier=...]` or `[model=...]` config, or one that opens a `(` parallel group, runs a subagent task chain, so a task step named like a workflow always stays a task chain. Otherwise, when every step is a single workflow name, it runs those workflows; when every step names a prompt template, it runs the template chain. Anything else is treated as a task chain and gets its usual usage error. A workflow wins when a name is both. `/chain-workflows` and `/chain-prompts` still work as hidden aliases for one release.

Collapsed subagent rows (foreground and async) are one line: status glyph, description, selected tier or explicit model, tokens, and elapsed time. Mixed async runs use the same flat child rows without an aggregate tree. Running rows keep a live spinner and clock; completed collapsed rows freeze those stats. Choose the running child spinner under `/settings` → Customize. Async launches show `subagent async` in the tool header. Completed notify cards show title and status only; the model still receives the full result text.

Enable Confirm big subagent launches in `/settings` to receive one aggregate confirmation in **yolo** for 3+ parallel children in one `tasks`/`chain.parallel` call, or 3+ same-turn SINGLE `subagent` calls. This setting is off by default. Sequential work stays `chain`. Auto, where the reviewer checks full-access launches, and sessions that work without questions (`/goal`, subagents, ACP Autonomous) bypass confirmation even when the setting is enabled.

Commands for running children: `/subagents-stop [run-id]` stops an async run from this session (it offers a list without an id), `/subagents-fleet` or Ctrl+Alt+F opens a read-only view of every child, `/subagent-cost` shows parent and child usage cost, `/subagents-doctor` prints diagnostics, and `/subagents-watchdog` shows or toggles the watchdog, which is off by default.

`/goal` sets a session goal and makes the session work without asking questions, keeping your permission mode. A read-only session switches to yolo for the goal and back afterwards.

### Child communication

Children own reversible implementation choices within their assigned scope. Define file ownership and required outputs at launch. Establish a shared contract before dependent parallel work, then pass it through chain outputs or an artifact. Native child intercom reaches the supervisor only; it cannot discover or message siblings.

`contact_supervisor` separates delivery by purpose:

- `progress_update` records a UI-only entry. It never enters parent model context or starts a parent turn. Existing activity indicators usually make an explicit progress call unnecessary.
- `handoff` delivers actionable dependency findings or corrections without waiting for a reply. State what another task can now do, consolidate related findings, and reference one artifact for supporting detail. Continue independent work.
- `need_decision` and `interview_request` wait for a supervisor reply. Use them for decisions outside the child's authority, permission or safety concerns, and blockers. Include the blocked decision, evidence, and recommended choice.

Blocking requests and handoffs wake an idle parent. Headless waits yield to queued messages so a child can receive a decision before it finishes. Expired requests, stopped runs, and requests owned by another session cannot wake it. Legacy children retain model-facing progress delivery; UI-only progress requires the new protocol advertised by the spawning parent.

Inactivity and threshold notices stay in diagnostic entries rather than parent context or intercom relays. Repeated tool failures remain model-facing. Completion-guard diagnostics do not duplicate the normal terminal failure report.

Return one self-contained final report with outcomes, verification, blockers, and artifact paths. The runtime delivers it. A final report that only says findings were sent earlier is insufficient.

Communication cards are collapsed tool-style rows. Click to show `From` or `To`, the child's description, and the message. Routing IDs stay in structured diagnostics. Outgoing steering also shows its delivery state when expanded; delivery acknowledgement is not a model answer.

### Questions to async children

The parent can use `subagent_supervisor` with `action: "ask"` to ask a running async child for information it needs before the final report. The request names the run, selects one child, and includes a `reason` explaining which decision needs the answer.

Asking returns a question ID without waiting. The child receives the question at a safe turn boundary, replies from its current findings, and continues its assigned task. Answers arrive separately from the run's final result and wake an idle parent. A delivery receipt is not an answer. Questions do not change the assignment, broadcast to other children, or restart finished children.

The parent calls `subagent_supervisor({ action: "ask", id, index, reason, message })`. It must select an `index` or private `childId` when several children are running. The child answers with `contact_supervisor({ action: "reply", replyTo: questionId, message })`. If the parent's next decision must wait, `subagent_wait({ questionId })` returns the answer instead of sending a second notification. Read-only children can reply without receiving editing tools.

A child must have an active question-capable input channel. Only one question may be outstanding per child. Questions expire after ten minutes by default, and child termination, failed delivery, process replacement, or parent session replacement cancels pending questions. A wait timeout ends the wait, not the question. Existing blocking child-to-parent requests take priority to avoid mutual waiting.

The agent must ask only when the child has missing context, the answer changes a concrete next decision, and waiting for completion would block progress or risk rework. It must use available results first and batch related questions. Routine progress checks, duplicate questions, polling, and step-by-step supervision are prohibited. A follow-up is appropriate only when the answer leaves the original decision unresolved.

## Token usage

`/usage` and `/session` separate parent requests, completed child receipts, and their combined total. Input includes ordinary input, cache reads, and cache writes. Output includes reasoning when the provider reports it. Summary and automatic-title requests count as parent requests even though their text does not enter the chat. Goal token budgets use parent and child totals and retain consumed tokens after branch navigation.

Child totals include failed fallback attempts and auxiliary requests. Completion notifications, waits, and resumed sessions deduplicate requests rather than charging the same history again. A fork retains the conversation as context but starts with zero newly incurred usage. Children still running may not have supplied their final receipt yet.

Current context and its visible-thinking breakdown are estimates of the next request. They include the system prompt and tool definitions, and exclude `!!` shell output. The `~` footer marker means the context count includes an estimate. Image sizes, provider formatting, and hidden reasoning can differ from local estimates. Cache-miss estimates describe inferred overlap, not measured waste.

Costs use a provider's reported charge when available, otherwise catalog prices. Subscription quota remains the provider's account measurement and can be cached for up to 60 seconds. Missing or incomplete usage is labeled separately from reported zero. Older sessions cannot recover requests or breakdowns that were never recorded.

## Todos, memory, and global instructions

- **Todos** — lunr-todos is a full-replace list. `/settings` → Todos disables its system-prompt guidance, model-facing tool, and editor widget. Collapsed lists show all four active items; lists of five or more show three and a `+N more` line. Completed todos prune on the next user turn, so the footer does not leave a `✓ N done` line.
- **Agent memory** — durable established facts and stable preferences in `~/.lunr/simple-memory/memory.md`. `/settings` → Agent memory controls injection and the `memory_add`, `memory_remove`, and `memory_load` tools without deleting stored facts. `memoryCharCap` defaults to 5000; `/memory-char-cap [n]` shows or sets it. Behavior instructions, transient task state, transcripts, guesses, and secrets do not belong in memory.
- **Global instructions** — create `~/.lunr/agent/agents/AGENTS.md` yourself when you want global behavior or instructions. lunR injects it through the normal context loader; `/reload` picks up changes. The model cannot modify this user-managed file.
- **Model instructions** — `/settings` can enable `~/.lunr/agent/agents/<model-name>/AGENTS.md` and choose **Both** (global then model-specific) or **Model only**. The folder name is provider-independent and filesystem-safe. Project `AGENTS.md`/`CLAUDE.md` files are unaffected, and `--no-context-files` disables all instruction files.

## Cron

`/cron list | create <schedule> <prompt> | pause|resume|run|remove|rebind <id-or-name> | status`

Jobs persist in `~/.lunr/agent/cron/` (`jobs.json`). One process owns scheduling for a profile until its work and shutdown settle. Interactive TUI cron admits a turn only when its live session is idle. `lunr gateway` uses fresh headless sessions and can deliver to platforms. A TUI owner saves output locally and records platform delivery as unavailable. Stop that operator before starting the gateway to move scheduling there. A nonowner manual run returns an owner conflict.

Gateway creation preserves the requester, chat and approved project directory. Delivery checks current grants before every chunk. Legacy origin jobs keep local output but report a delivery error until an approved gateway requester uses `/cron rebind <id-or-name>`. Explicit approved destinations follow their own current grants. After a crash during started work, the next owner pauses that job with an unknown-effects error. Inspect its effects before using `/cron run` to retry deliberately. Timeout and stop cancel the owned request and wait for cleanup before recording one terminal result or releasing ownership.

`cronFallbackModels` in settings is a hand-edited list of `provider/modelId` entries tried in order when gateway session setup fails before prompt dispatch. Failures after admission never replay the prompt through a fallback model.

Schedule examples: `every 30m`, `every 2h`, `every 1d`, a duration one-shot (`30m`), an ISO timestamp, or a 5-field cron expression.

## Gateway for Telegram and Discord

Run `lunr gateway setup` in your terminal. Use Up/Down and Enter to choose the platform, saved token and approved-user options, default project, startup preference, provider, and model. Long lists scroll; Escape cancels. Only a new bot token, user ID, or custom folder path needs typing. Token entry stays hidden. Setup explains bot creation, validates the bot identity, and asks before saving or starting the gateway. Log in to a model provider locally with `/login` first. Setup does not create model-provider accounts.

Telegram uses BotFather and long polling. Discord needs the bot and `applications.commands` installation scopes. Enable Message Content Intent for ordinary text messages. GuildMembers intent is not required. Discord registers native slash commands; Telegram registers a command menu. Both platforms use buttons for selections and approvals.

Your computer must stay awake and online. Startup cannot make a sleeping or disconnected computer available.

### Service controls

```bash
lunr gateway setup
lunr gateway start
lunr gateway stop
lunr gateway restart
lunr gateway status
lunr gateway logs
lunr gateway doctor
lunr gateway run
lunr gateway autostart login
lunr gateway autostart boot
lunr gateway autostart off
```

Bare `lunr gateway` also runs in the foreground. The terminal's `/settings` Gateway menu opens setup, service controls, logs, and diagnostics.

Login startup runs after you sign in. Boot startup runs before login and may require administrator approval or OS-managed account credentials. Linux uses a systemd user service, with lingering for boot startup. macOS uses a LaunchAgent for login or a LaunchDaemon running as your user for boot. Windows uses Scheduled Tasks; its boot option asks Windows to obtain the account credentials rather than saving the password in lunR. lunR checks the native installation command before recording a successful startup change. Changing or disabling startup removes the previous lunR service, not other applications' services.

Encrypted home directories, missing user-service support, network restrictions, and OS permissions can prevent boot startup. Use `status`, `doctor`, and `logs` to check the installed service and bot connections. Service definitions are separate for each lunR profile.

### Gateway access

Configuration lives in `~/.lunr/agent/gateway.json` and may contain bot tokens. It is written with mode 0600 where supported; Windows security follows the profile directory's ACL. Tokens are not stored in `install-features.json` or startup command arguments. Environment tokens override file tokens in this order: `LUNR_<PLATFORM>_BOT_TOKEN`, then `<PLATFORM>_BOT_TOKEN`.

If you skipped your user ID during setup, message the bot privately and approve its pairing code locally:

```bash
lunr gateway pair approve telegram <code>
lunr gateway pair approve discord <code>
lunr gateway pair list
```

Approval grants full gateway access, including local projects, saved TUI conversations, permission changes, and file downloads. Existing paired users work immediately without pairing again or receiving a separate owner grant. User allowlists and approved chats use the same access check for messages and commands. Only approve people and chats you trust with this computer. In shared chats, other members may see replies and downloaded files.

Legacy `owners` entries and the `--owner` flag remain compatible, but do not grant a separate permission level. Unapproved users remain blocked. Removing every applicable access grant prevents later commands, approvals, and result delivery. Picker and approval buttons still belong to the user who requested them; session transfer and tool permission checks remain in effect.

### Projects and mobile controls

Approved users can send `/start` to check setup before the first task, `/model` to select an authenticated model before a task, and a normal message immediately when setup's default project remains approved. With multiple approved roots and no explicit default, choose `/project` first. Use `/project` to browse approved roots, open child folders, go back, select a folder, or create one. `/project <path>` opens the browser at an approved path. The gateway remembers the selected working directory for that conversation. Project instruction files, skills, tools, and trust checks use that directory rather than the daemon's launch directory.

**The selected project is a working directory, not a shell sandbox.** Shell commands and tools can access other locations allowed by your OS account. The folder browser and `/download` check their own path boundaries, including symlinks.

- `/model`, `/thinking`, `/settings`, and `/mode` control the active session. `/fast` controls Codex fast mode.
- `/plan <task>` starts planning. The plan appears in chat with approval buttons. Approval returns the session to yolo mode.
- `/goal`, `/cron`, `/run`, `/chain`, and `/parallel` use the same built-in extensions as the terminal. Pass arguments when an extension's interactive editor requires the terminal.
- `/skill` selects a loaded skill and asks for a task. `/mcp` and `/lsp` expose their text status commands; the agent retains the configured coding tools.
- `/usage` reports session tokens and provider-plan usage. `/status` includes the selected project.
- `/stop` aborts the current turn and pending transfer. `/stopall` also requests cancellation of background subagents and tracked shell processes. `/processes` lists this session's processes; `/processes stop <pid>` requests a stop.
- `/cancel` cancels a pending selection or transfer. `/new` aborts the current turn and drops queued input, but refuses to discard a session that still has attached background work.

Upload images or documents in chat. Images reach the model as images; documents are saved under the project's `.lunr/gateway-uploads/` directory and passed to the model as paths. `/download <project-relative path>` sends a file back. Files are limited to 8 MB; common credential filenames are blocked from download. This filename check is not a content-based secret scanner. Only send files you intend to share with the chat platform.

Foreground replies, follow-up answers, errors, and extension notices enter a disk-backed outbox before sending. Successfully sent chunks are acknowledged in order; failed sends retry up to five times per destination without blocking other chats. A failed final preview edit falls back to a full reply. Permanently failed deliveries remain in `gateway-outbox.json` with `failed: true` and an error in gateway logs for diagnosis; they do not retry forever. A send can still reach the platform just before the process exits without recording its acknowledgement, so a restart can repeat that chunk. Existing outbox entries without the newer fields remain eligible for delivery. Session changes cancel stale interactive prompts and notices, but finished assistant results still reach their originating chat when authorized. Revoked access prevents delivery. Tool approvals, pickers, and text questions do not become model prompts; they expire when the session changes. Terminal-only custom screens report that limitation rather than pretending they accepted a selection.

### Continue between desktop and phone

In the terminal, `/handoff` marks the current saved session for eight hours. Repeat it to refresh the mark; `/handoff cancel` removes it. Unsaved sessions must be persisted first.

On your phone, `/continue` opens the only marked session, or offers a picker if several are marked. Without an active mark, it selects the latest TUI activity. TUI activation, user prompts, and state-changing user commands count as activity. Background results and file timestamps do not. Closed TUI sessions remain eligible.

`/sessions [filter]` browses saved sessions across projects, including locally registered custom session paths. It works before you have sent the bot its first task. Continuation preserves the session file, selected conversation branch, original project directory, and permission checkpoint. Resuming `auto` or `yolo` asks for confirmation on the phone and defaults to read-only if declined.

Only one updated lunR process may write a persistent session at a time. A running owner must release it cooperatively. If it is busy, choose Wait, Stop and continue, or Cancel. Wait retries busy requests for up to two minutes. Stop and continue aborts the foreground turn; it does not migrate children or shell processes. Those must finish or actually stop before transfer. Cancellation stops pending acquisition, but cannot undo extension shutdown once release has begun.

A detached terminal keeps its draft and can use `/reclaim` to reopen fresh state after the phone releases ownership. It does not append from its old in-memory conversation. Marks remain until expiry or cancellation, even after a successful continuation. Expiry only removes the preference; it neither deletes the conversation nor disconnects it.

All concurrent writers must use a lunR version with session ownership support. Old versions and external file editors cannot honor these locks. Recovery only clears an owner after verified local process death. Uncertain, foreign-host, or incomplete ownership records fail closed; inspect them rather than deleting a live lock.

## MCP, LSP, web search

- **MCP** — `/mcp`, `/mcp-auth`. Footer MCP segment is on by default (`footerMcp`). An HTTP server URL may redirect only within the same origin (scheme, host and port), so the server's auth headers never reach another host. A redirect elsewhere fails with `Redirect to … not followed`; put the final URL in the config.
- **LSP** — `/lsp`, `/lsp-restart`, `/lsp-config`, and `/lsp-lombok <path-to-lombok.jar>` for Java. After an `edit` or `write`, the result lists the errors the file's language server reports, waiting at most 0.5 s; a later answer comes with a later tool result. Footer LSP segment is off by default (`footerLsp`). On Windows, npm `.cmd` shims need a real LSP start (`shell: true`); if the server never starts, tools silently fall back to tree-sitter. Check `/lsp` if language features look missing.
- **Web search** — `/search <query>[, query...]` opens the search curator; `/search` alone lists stored results. `/curator [on|off]` turns the curator step on or off. Interactive TUI attaches web-access after first paint; print/RPC/gateway load it before the first turn. Search providers use an API key, or a Codex login for OpenAI. lunR does not use a signed-in Google browser session: Gemini Web and `/google-account` were removed, and a saved `allowBrowserCookies` setting is ignored. Use `GEMINI_API_KEY` for Gemini search.

On Claude Sonnet, Opus and Fable 4.5 or newer with the `anthropic` provider, new sessions start 17 rarely used tools unloaded: subagents, web search, LSP, `browser`, `code_rewrite`, `cron` and `pr_watch`. The model loads a group with `load_tools` when a task needs it, which keeps the first request small. Turn it off in `/settings` → Advanced → Load tools on demand (`deferredToolsEnabled`).

Stored web results belong to the current session. `get_search_content` returns pages of at most 50 KiB and 2,000 lines, including selector lists and errors. Start with `responseId` and a query or URL selector. If the page is truncated, repeat the same call with `offset` set to the returned `nextOffset`. Offsets count UTF-8 bytes. Direct HTTP extraction limits decoded bodies to 5 MiB for text and 20 MiB for PDFs before parsing.

## Headless browser

The first-party `browser` tool is on by default. Normal installation and updates install matching Chromium automatically. Browser in `/settings` turns the tool off and closes active contexts immediately; cached binaries remain. Offline or ignored-script installs can recover later with `lunr browser install`. Startup and tool execution never install Chromium. The browser handles JavaScript-rendered pages and accessible website interactions, while `web_search` remains discovery and `fetch_content` remains URL reading. There is no automatic browser fallback.

The browser uses ephemeral session-owned contexts. Read-only mode blocks interactions. Yolo and auto allow them without per-action approval. Public HTTP(S) is the default; local/private access requires explicit user configuration. Website effects cannot be reversed by `/undo`.

See [Headless browser](browser.md) for action parameters, installation exceptions, legacy setting precedence, private-network risks, lifecycle limits, and validation.

## Computer use

`/computer setup` downloads and installs the runtime for image-only desktop control on Windows and Apple Silicon macOS. Setup is unavailable in headless and gateway sessions, and the computer tools need an image-capable model. See [Computer use](computer-use.md) for permissions and limits.

## Thinking, usage, streaming, UI

- `/thinking <level>` sets the level when the current model supports it; `/effort` and `/reasoning` are hidden aliases. `/thinking` completions follow the session model. `xhigh` and `max` are opt-in. `/thinking hide|show|toggle` still hides thinking blocks.
- `/usage` is **this-session** context plus every stored-credential subscription plan. The current provider is included for env-only auth.
- `/fast [on|off|status]` controls `service_tier: "fast"` for OpenAI Codex subscriptions only. It persists across new sessions, gateway turns, and subagents. Paid `openai` API models do not use it.
- Footer plan usage shows the weekly window by default. Set `planUsageWindow` to `5h` in `/settings` → Plan usage window; a plan without a 5h window falls back to weekly. In Customize, Plan usage hides the whole segment while Plan bar hides only the █░ fill and keeps the percent.
- `/settings` Notifications (default off) rings the terminal bell or sends a desktop notification when a run finishes or stops for an approval or question. lunR asks the terminal for focus reports and stays quiet while you are looking at it; terminals without focus reports get every notice. Desktop notices use OSC 9, which iTerm2, WezTerm and Ghostty show. Other terminals ignore it, so pick the bell there.
- Click a ✻ Thought or tool card to expand/collapse that item. `app.tools.expand` is unbound. `/tree` still uses `ctrl+o` for filters.
- Smooth streaming (`smoothStreaming`, default off) reveals assistant text and thinking in small character batches at about 30 FPS in the interactive TUI. The thinking preview shows the last four revealed lines. Completed thinking collapses after its reveal catches up. Message completion flushes any remaining text immediately. Print, RPC, and gateway stay unsmoothed.
- Image paste inserts `[image_n]` chips. Windows uses **Alt+V**; VS Code must forward it because it owns Ctrl+V and Alt+V. `/paste-image` bypasses terminal shortcuts.
- Model selection: every child launch chooses exactly one of `tier: light|standard|heavy` (default) or an explicit `model: provider/id` when the user names a model. Configure tier routes in `/settings`. Optional `thinking` is only valid with an explicit model; tier launches use configured tier thinking. Direct model launches do not require tier mode. Missing, both, inherit, unavailable, or unauthenticated selections fail closed before spawn.
- Settings changes stay on `/settings`. The agent does not get `settings_load` or other agent-managed settings tools, and direct file-tool writes to lunR `settings.json` are blocked.

## Updates, catalogs, local models

- `lunr update` / `lunr update --self` reinstalls global `@ashx-j/lunr` only.
- Catalog refresh is `/refresh`. First paint is cache-only. `/model` lists stored-cred providers only.
- **xAI SuperGrok:** `/login xai` can import `~/.grok/auth.json` from the Grok CLI. `/logout xai` does not delete that file.
- **Ollama / LM Studio:** `/login` and select the local provider (localhost probe).
- **OpenCode Zen:** `/login opencode` then `/refresh`.

## Intercom and skill-creator

- **Intercom** — `/intercom` or Alt+M for the built-in intercom broker.
- **Skill-creator** — `/skill:skill-creator` (model invocation disabled by default). Global skills go in `~/.lunr/agent/skills/<name>/`; project skills in `.lunr/skills/<name>/` (requires trust).
