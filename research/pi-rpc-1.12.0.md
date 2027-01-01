# Pi 1.12.0 RPC as a Looper harness process

**Question:** Can Looper run a stock Pi executable rather than importing an agent SDK? **Yes for driving a conversation; not by itself for enforcing the M1 contract.** The RPC cutover was proposed but retired in favor of [native skill delegation](../docs/decisions/skill.md). These observations are historical research, not a dependency, implementation plan or Looper acceptance run.

## What was checked

- Looper `001c218e0628441857b09a6cbe57da9da743f925`: [worker adapter](https://github.com/thaodangspace/looper/blob/001c218/packages/worker/src/pi-adapter.ts), [resources](https://github.com/thaodangspace/looper/blob/001c218/packages/worker/src/resources.ts), [worker IPC](https://github.com/thaodangspace/looper/blob/001c218/packages/protocol/src/worker.ts) and [M1 evidence](https://github.com/thaodangspace/looper/blob/001c218/docs/quality/m1-evidence.md). These links describe the pre-cutover code.
- Local `@earendil-works/pi-coding-agent` **1.12.0** release documentation, examples and distributed JavaScript. Paths below are relative to that package. The offline probe ran the repository's installed package entry `dist/bundle/cli.js` with Node **24.22.1**. The `cli-runtime.js` it loaded had SHA-256 `3fafe65462d5ebe0e96e98c77a313f26fa93933874b49bb7c7e1ed66349872bc`. This identifies the probe, not a complete release integrity policy.
- Upstream references for navigation (moving branch, not the version pin): [RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md), [commands](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md), [events](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md), [extension UI](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-extension-ui.md), [CLI](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md), [subscriptions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/subscriptions.md). Local examples: `examples/rpc-client.ts`, `examples/rpc-extension-ui.ts`, `examples/extensions/rpc-demo.ts`.

## Command inventory

`dist/modes/rpc/rpc-mode.js:315–580` has 33 command cases. The list is a capability inventory, **not** an allowlist for models, clients or the initial worker. An extension dialog response is a separate protocol record.

| Surface | Commands | Use in Looper |
|---|---|---|
| Execution and queue | `prompt`, `steer`, `follow_up`, `abort`, `clear_queue` | One primary prompt. Stop must address queued work. Future interventions need their own authority and receipts. |
| Inspection | `get_state`, `get_session_stats`, `get_commands` | Check selected model, idle state, resource metadata and aggregate usage. Not a version handshake or proof of tool restrictions. |
| Model and thinking | `set_model`, `cycle_model`, `get_available_models`, `set_thinking_level`, `cycle_thinking_level`, `get_available_thinking_levels` | Configure an exact profile before launch. Do not cycle, choose a nearby model or change provider under an existing lease. |
| Queue policy | `set_steering_mode`, `set_follow_up_mode` | Runtime delivery settings, not a replacement for durable Looper interventions. |
| Retry and context | `compact`, `set_auto_compaction`, `set_auto_retry`, `abort_retry` | Disable automatic work for initial qualification. Explicit compaction and retry require independently demonstrated accounting. |
| Shell | `bash`, `abort_bash` | Independent of the model tool list. No direct shell command in the Looper protocol. |
| Session lifecycle | `new_session`, `switch_session`, `fork`, `clone`, `set_session_name` | Not needed for fresh attempts. Extension handlers can cancel some operations. Never use session switching as crash recovery. |
| History and export | `get_messages`, `get_entries`, `get_tree`, `get_fork_messages`, `get_last_assistant_text`, `export_html` | Unnecessary for normal dispatch. Full history can contain private data. The last text may predate the terminal message. |

The stream includes `agent_start/end/settled`, turns, messages, tool execution, queue changes, compaction, retry, session metadata, extension errors and UI requests. There is no initial JSON-mode session header, `get_tools`, protocol negotiation, pre-request veto, Looper heartbeat or Looper handoff record. RPC session events generally lack command IDs. `get_commands` lists slash commands from resources, **not** the model's tools.

## Offline observations

The probe used fresh temporary HOME, agent, session, work and temp directories, a scrubbed environment and an ephemeral `127.0.0.1` OpenAI-compatible SSE fixture. No real accounts, real provider requests, external services, Looper daemon or user Pi configuration were used. The fixture supplied a synthetic `fixture/fixture-model` catalog and credential. `--offline` disables automatic network activity, **not** an explicitly prompted model call.

Illustrative argv for the positive case, with absolute temporary paths substituted by the probe:

```text
<node24> <pi-cli-entry> --mode rpc --no-session --offline
  --agent-dir <agent> --session-dir <sessions> --no-approve
  --no-context-files --no-extensions --no-mcp --no-themes
  --no-skills --skill <probe-skill/SKILL.md> --no-prompt-templates
  --provider fixture --model fixture-model --tools read
```

| Probe | Observed on the completed run |
|---|---|
| Disable automatic retry and compaction; inspect state | Both commands succeeded. State included the fixture model, session ID, queue and compaction fields; no session file or active tool list. |
| Put decoys in project `AGENTS.md`, `.pi/SYSTEM.md` and `.pi/settings.json` (default Bash); supply one explicit skill | `get_commands` reported only `skill:probe-skill`; `get_tools` failed. Both intercepted requests declared only `read`, contained the skill metadata and omitted the decoy text. This proves neither universal isolation nor skill execution. |
| Send a prompt containing U+2028; return one synthetic answer | `started` → `agent_start` → turn/message events → `agent_end` → `agent_settled` with `aborted: false`. Session stats matched 21 input + 7 output tokens, not a second charge. |
| Hold the second response open; send `steer`, `follow_up`, `clear_queue`, then `abort` | Both dispositions were `queued`. Clear returned one item per queue. Aborted settlement arrived **before** the abort response. Two fixture calls total, no third call. |
| Close stdin after settlement | Exit 0, zero stderr bytes on this run, no session JSONL file under the temporary root. This is not evidence of descendant containment on crash. |
| Separate startup with `.pi/commands/marker.md`, no tools, no model, no prompt, same isolation switches | Pi moved the marker to `.pi/prompts/marker.md` and emitted a migration notice on stderr. `get_state` succeeded without a model. Exit 0. **A read-only role can mutate the workspace before the first RPC command.** |

The first exploratory driver stopped early due to a driver variable error. The complete rerun above used a request-arrival barrier. These were ad hoc probes, not checked-in tests. Reproduce them as automated negative and positive controls before qualification.

## Why a transport change is not enough

1. **Startup can write.** `dist/main.js:588–610` calls `runMigrations(cwd)` and reads startup settings before final trust handling. `dist/migrations.js:124–129,232–237,274–279` renames project `commands` when `prompts` is absent. `--no-session` does not make startup read-only. Check the workspace before spawning, including symlinks and project settings. Do not rely on post-start inspection to undo changes.
2. **Observation is later than authorization.** M1 registers `before_provider_request`, `after_provider_response`, `session_before_compact` and `tool_call` in `packages/worker/src/pi-adapter.ts:839–858`. `dist/modes/rpc/rpc-mode.js:240–247` forwards session events, not these hooks. An external abort after `turn_start` or `tool_execution_start` is not a veto. Even a Pi extension throwing in `before_provider_request` is insufficient: `dist/core/extensions/runner.js:1081–1108` catches the error and returns the payload. A separate, tested enforcement mechanism is needed where policy requires synchronous denial.
3. **Accounting is partial.** Streaming usage is cumulative; completed messages can reappear in turn and agent events. Session stats include tools and summaries. Compaction can involve multiple calls and failure can omit usage. There is no stable provider-request ledger on this wire. Test interrupted and hidden calls against an independent fixture counter, not just the event log.
4. **Transport is untrusted.** RPC messages can include thinking, credentials in tool output, full messages and extension diagnostics. `dist/modes/rpc/rpc-client.js:42–52,411–430` is not a drop-in Looper boundary: its defaults include environment inheritance and stderr handling, and it tolerates malformed lines. The packaged `RpcClient` also reintroduces a dependency on the agent package. Implement the small validated wire subset in the worker instead.
5. **Authentication is independent of transport.** Pi's `docs/subscriptions.md` lists supported plans, not a general right to automate them. It does not list a Claude subscription for this release. No subscription, OAuth refresh, real billing, CLI portability, production hook or provider compatibility was validated here.

The key distinction from the [agent-loop comparison](agent-loop-architectures.md): replacing the transport does not itself deliver failure feedback, safe shell access or stronger verification. Those remain separate design and evaluation tasks.
