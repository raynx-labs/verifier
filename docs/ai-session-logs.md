# AI session logs: what is collected, what is checked, what it proves

For the person who owns the verifier or writes tasks. Contributors get their own, shorter text in the task package.

Using AI tools is allowed whenever the task allows it. Nothing here judges how a contributor used a tool. What is checked is that the record is complete and matches what the contributor declared.

## The pieces

| Piece | File | Runs where |
|---|---|---|
| Collector | `task-package/tools/ai-log.mjs`, shapes in `task-package/tools/lib/ai-formats.mjs` | the contributor's computer |
| Intake | `verifier/lib/ai-sessions.mjs` | the verifier |
| Rules | `verifier/rules/ai-use.mjs` | the verifier |
| Tests | `tests/ai-log.test.mjs`, `tests/verifier-ai-sessions.test.mjs` | CI |

The collector writes logs to `.studio/ai-sessions/` with a `manifest.json` next to them. The contributor reads them and commits the folder. The verifier reads the folder from the checkout.

The verifier side uses no clock, no randomness, no network and no AI model. The collector has no network code at all; a test reads its source to make sure.

## The two shapes the verifier reads

A log is a `.jsonl` file: one JSON object per line. The verifier decides the shape by counting which kind of line the file holds more of.

### 1. Claude Code session file, kept as it is

Fields the verifier reads, and nothing else:

| Field | Used for |
|---|---|
| `type` (`user` or `assistant`) and `message` | which lines are part of the conversation |
| `timestamp` | times, order, own-work minutes |
| `sessionId` | `mixed_sessions` |
| `uuid` | `duplicate_ids` (every line type that carries one) |
| `isSidechain` | side conversations are left out of counts and times |
| `message.id` | one reply is often written over several lines with the same id; it counts once |
| `message.model` | models (names in angle brackets, which the tool writes for its own notices, are left out) |
| `message.content[]` blocks `tool_use.id` and `tool_result.tool_use_id` | tool calls, waiting time, `tool_call_without_result` |
| `origin.kind`, `entrypoint` | `scripted_prompts` |
| `isMeta`, `isCompactSummary`, `isVisibleInTranscriptOnly` | lines the tool wrote itself |

A user line is a prompt when it is not a side conversation, is not a tool result, has text, and was not written by the tool itself. The tool writes several kinds of line under the user role: meta lines, the summary it inserts when it shortens a long conversation, the record of a slash command and its output, reminders, notices from background tasks, and the notice that a request was interrupted. These are recognised by the three fields above, by `origin.kind` being `task-notification`, or by the text starting with one of a fixed list of tags (`<command-name>`, `<local-command-stdout>`, `<system-reminder>`, `<task-notification>` and a few more, or `[Request interrupted by user`). They are not prompts, and they take no part in the time checks, because untouched logs show them stamped out of order.

### 2. The generic shape `rx-ai-log/1`

Written by the collector for every other tool. One object per line:

| Field | Meaning |
|---|---|
| `v` | `"rx-ai-log/1"` |
| `session` | session id, the same on every line of a file |
| `id` | line id, unique in the file |
| `time` | ISO 8601 time, required on every line |
| `role` | `user`, `assistant`, `tool` or `note` |
| `text` | what was written |
| `model` | on assistant lines, when known |
| `tool` | `{ name, call, result, input }`: a call on an assistant line, a result on a `tool` line; `call` pairs the two |
| `input` | on user lines, when known: `typed`, `pasted` or `scripted` |
| `app` | the tool that produced the session, when the line knows it |
| `kind` | free label on `note` lines; a wrapped export has `export` |

Four things here are additions to the shape as first specified, and should be confirmed:

- **`role: "note"`**. Text kept for the record that is neither a prompt nor a reply: a wrapped export, a tool notice. It counts as no turn. Its time counts toward first and last.
- **`app`**. The verifier takes the tool name from the manifest entry, then from `app`, then says `unknown`.
- **`kind`** on note lines and **`tool.input`** (the arguments of a call). The verifier ignores both; they are there for a person reading the log.

An assistant line that only carries a tool call is part of the reply around it and is not counted as a reply of its own. A call with a `name` and no `call` id is counted as a tool call and is never asked for a result.

## The manifest `rx-ai-manifest/1`

```json
{
  "schema": "rx-ai-manifest/1",
  "generatedBy": "ai-log.mjs 1.0.0",
  "files": [
    {
      "path": ".studio/ai-sessions/2026-12-18-1a2b3c4d.jsonl",
      "tool": "claude-code",
      "sourceHash": "<sha256 of the file the log was made from>",
      "sha256": "<sha256 of the log as written>",
      "bytes": 2743, "lines": 8, "turns": 5, "userTurns": 2, "toolCalls": 1,
      "firstAt": "2026-12-18T09:00:00.000Z", "lastAt": "2026-12-18T09:05:30.000Z",
      "redactions": 0
    }
  ]
}
```

Optional per file: `truncated` (how many very long base64 values were cut out) and `converted` (`codex`, `gemini-cli`, `cline`, `aider` or `wrapped-text`). The manifest holds no time of its own, so collecting twice gives the same bytes.

A log is named `<date of its first line>-<first 8 hex of sha256 of the source path>.jsonl`. The same session collected again later keeps its name and replaces the older copy.

## What the report carries for each log

`{ path, tool, models, turns, userTurns, toolCalls, firstAt, lastAt, ownWorkMinutes, sha256, bytes, flags }`, sorted by path.

- `userTurns`: prompts as defined above. `turns`: prompts plus distinct replies.
- `models`: the model names as the log gives them, cut to 80 plain characters each, at most 20.
- `tool`: `claude-code` for the first shape; for the generic shape the manifest's name, folded to a short lower-case form (`Claude Code` and `claude` both become `claude-code`).
- `toolCalls`: tool calls in the main conversation.
- `firstAt`, `lastAt`: earliest and latest time of the main conversation.
- `ownWorkMinutes`: from the first prompt to the last reply, less the time spent waiting for tools. Waiting stretches that overlap are counted once. Rounded to whole minutes, never below 0.

**Own-work minutes include idle time.** A session left open overnight and continued the next day counts the night. One real session on the development machine comes out at more than eleven thousand minutes. The number is an upper bound on attention, not a measure of it. Proposal, not built: cap each gap between a reply and the next prompt at 30 minutes and report that as a second number. This needs a decision, because it changes the meaning of a contract field.

A log that is empty or in no known shape gets no entry (an entry needs real times). It is listed under `problems` and `unreadable` in the intake result and reported by `ai_use.log-integrity`.

`intakeAiSessions` returns more than the contract entries: `problems` (see below), `details` (for each log and flag, the line and a short text built only from line numbers, shortened ids and times) and `unreadable`. It takes `project`, `task`, `headDate` and, for tests, `readText`.

## The flags

The first five mean the log cannot be trusted as written, and `ai_use.log-integrity` reports them (major, blocking). The last three are facts about the log, not faults.

| Flag | Raised when | Not raised when |
|---|---|---|
| `malformed_lines` | a line is not a JSON object; a conversation line has no readable time; a generic line has an unknown role | blank lines; Windows line ends; Claude Code bookkeeping lines of other types |
| `mixed_sessions` | a second session id appears on a conversation line | |
| `duplicate_ids` | two lines carry the same line id | one reply written over several lines (same reply id, different line ids) |
| `timestamps_backwards` | a line is stamped more than 2 seconds earlier than the line before it | side conversations; lines the tool wrote itself; steps of 2 seconds or less |
| `tool_call_without_result` | a tool call has no result anywhere in the log **and** the conversation went on after it (a new prompt, or a different reply) | the log stops in the middle of a turn; a generic call with no call id |
| `scripted_prompts` | a prompt whose record says a program entered it: `origin.kind` other than `human`, or `entrypoint` starting with `sdk`; in the generic shape `input: "scripted"` | the log does not record how prompts were entered |
| `secrets_redacted` | the log holds a `[REDACTED:<kind>]` marker, or the manifest counts redactions for it | |
| `outside_task_window` | the log starts more than 15 minutes before `task.generatedAt`, or ends more than 15 minutes after the date of the submitted commit | either of the two dates is unknown |

`scripted_prompts` is reported by `ai_use.scripted-prompts` (minor), `outside_task_window` by `ai_use.session-outside-task-window` (minor). `secrets_redacted` has no rule: it is in the report for the reviewer.

## Problems with the folder and the manifest

All reported by `ai_use.log-integrity`, one finding each.

| Problem | Meaning |
|---|---|
| `manifest_missing` | logs and no `manifest.json` |
| `manifest_invalid` | `manifest.json` is not a list of files |
| `unlisted_log` | a log the manifest does not list |
| `listed_file_absent` | the manifest lists a log that is not in the repository |
| `hash_mismatch`, `size_mismatch` | the log is not the bytes the manifest describes |
| `empty_log`, `unknown_format` | nothing to read in the file |
| `too_large` | one log over 64 MiB, or all logs together over 256 MiB; not read |
| `too_many_logs` | over 200 logs; the first 200 by name are read |

A manifest over 4 MiB is not parsed and counts as `manifest_invalid`. When the manifest lists more than 20 logs that are not there, the first 20 are reported one by one and the rest in one line.

Reporting `manifest_missing` and `manifest_invalid` under the blocking integrity rule was a choice made while building; the rule list as specified did not name them. A contributor who copies a session file into the folder by hand is blocked until the collector is run. The fix text says so.

The project view of the verifier leaves out files over 1 MB. Session logs are often larger, so intake reads `.studio/ai-sessions/` from disk itself. A side effect: `security.secret-in-code` does not scan logs over 1 MB.

**A checkout is not trusted.** Intake never follows a link: a log that is a symbolic link, or a session folder reached through one, is treated as not there, so no file outside the checkout is read. File names, ids, model names and manifest values are written by whoever made the checkout; before one of them goes into a finding it is cut to letters, digits and `_ . : / @ + -` and to a fixed length. Titles stay within 110 characters and evidence within 240 whatever the checkout holds.

## The rules

| Rule | Severity | Blocking | Says |
|---|---|---|---|
| `ai_use.declared-without-logs` | major | yes | SUBMISSION.md says AI tools were used and the folder holds no log |
| `honesty.no-ai-declared-but-logs-found` | major | yes | SUBMISSION.md says no AI tools, and there are logs, commit trailers or tool files the contributor added |
| `ai_use.log-integrity` | major | yes | a log carries an integrity flag (one finding per log, naming the first problem and counting the rest), or the folder and the manifest disagree |
| `ai_use.scripted-prompts` | minor | no | prompts were entered by a program |
| `ai_use.session-outside-task-window` | minor | no | a session lies outside the time of the task |
| `ai_use.commit-without-log` | suggestion | no | a commit names an AI tool and no log of that tool covers its time |
| `ai_use.not-declared` | minor | no | there are signs of AI use and the declaration line is missing or still the template |
| `ai_use.prohibited-by-task` | major | yes | the task forbids AI tools and there are signs of use |

Signs outside the logs come from `aiTraces`: `Co-Authored-By` trailers and "Generated with" lines that name a tool, aider's commit prefix and author suffix, and tool folders or instruction files (`.claude/`, `CLAUDE.md`, `.cursor/`, `AGENTS.md` and others) that the contributor added or changed. Files that came with the task are not signs.

No finding quotes a log. Evidence is built from line numbers, counts, shortened ids and times. A test puts a marker phrase into every invented prompt, reply and tool result and fails if any finding or report entry repeats it.

## What this proves and what it does not

Logs are plain files written on the contributor's computer. They are not signed.

**Caught:** a deleted log; a log edited after collection without running the collector again; lines cut out carelessly (a tool call left without its result, a time out of order, a repeated id); two sessions pasted together; a file that is not a log; a declaration that contradicts the folder, the commit messages or the tree.

**Not caught:**

- A log edited with care and then collected again. The collector computes the manifest from whatever it is given.
- A manifest written by hand with matching hashes.
- A session that was never collected, when nothing else points at it. Work done in a chat window in a browser leaves no trace in the repository.
- A session continued after the last collection. The log in the repository is then honest and incomplete.
- A whole log written from nothing.

What would close the gap, none of it built: logs signed by the tool that produced them (no tool does this today); collection done by the platform during the session instead of by the contributor afterwards; or a spoken review in which the contributor explains the work, which does not depend on logs at all. Until then the logs are a record given in good faith, and the rules check that it is consistent.

## The collector

```
node tools/ai-log.mjs                                   collect the Claude Code sessions of this folder
node tools/ai-log.mjs --from <file or folder> --tool <name>   add a session or an exported chat of another tool
node tools/ai-log.mjs --dry-run                         show what would be written, write nothing
node tools/ai-log.mjs --check                           say whether logs are present and match the manifest
node tools/ai-log.mjs --remove <log file>               take one collected log out again
```

Also `--project <dir>` (default: the folder above `tools/`) and `--claude-dir <dir>` (default: `CLAUDE_CONFIG_DIR`, then `~/.claude`), both used by the tests.

**Where it looks.** Claude Code keeps the sessions of a project in `<claude dir>/projects/<name>/`, where the name is the project's absolute path with every character that is not a letter or digit turned into `-`. The collector looks in that folder and in folders whose name starts with it followed by `-` (sessions started in a sub-folder). Because different paths can give the same name, a file is only taken when one of its lines names a working folder inside the project. Sub-folders of side conversations (`<session>/subagents/`) are not collected.

**Redaction.** Each line is parsed, every string value is checked, and only changed lines are written again; a line with nothing to redact is kept byte for byte. The patterns are the `RULES` of `qc/secret-scan.mjs`, imported, with the same entropy floor and the same list of placeholders, plus the extra formats the verifier knows (AI provider keys and others). Tests keep all three lists in step. Differences from the scan, all on the side of redacting more:

- A private key is replaced as a whole block, not only its first line.
- A field of an object named like a credential (`"password": "..."`) is treated like `password = "..."` in a source file.
- Lines of any length are checked. The scan skips lines over 2000 characters.

The marker is `[REDACTED:<pattern id>]`. Where the secret was a quoted value after a name such as `password`, it is written `<[REDACTED:assigned-secret]>`; without the angle brackets the package's secret scan would report the marker itself as a credential.

Long random strings that match no pattern are not redacted. Doing so would also remove the ids that pair tool calls with results.

**Truncation.** A base64 value over 100 KB (a pasted picture) becomes `[TRUNCATED:base64:<length>]` and is counted in the manifest.

**A session still running.** If the last line of the source is half written, it is left out and the collector says so.

**Exit codes.** Collecting: 0, also when there is nothing to collect in the default mode; 2 for a wrong option or a `--from` that gave no log. `--check`: 0 when at least one log is present and every log matches the manifest; 1 when there is no log; 3 when logs and manifest disagree.

**What it prints.** One line per log (tool, turns, size, redactions, path), notes for anything left out, then three closing lines: how many were collected, a reminder to read them before committing, and the `git add` line. It never prints text from a session; a test checks this on every run.

On the development machine: 55 real session files, 240 MB, collected in under 10 seconds. The collector's counts and the verifier's counts agreed on all 55. After collection no log carried any flag other than `secrets_redacted`, and the package scan found nothing blocking in any of them. 347 values were redacted in 23 of the files; they were not inspected, so how many were real secrets is not known.

## Other tools

| Converter | Reads | Confidence |
|---|---|---|
| `claude-code` | Claude Code session file | checked against 55 real files |
| `rx-ai-log` | a log already in the generic shape | defined here |
| `codex` | Codex CLI rollout file, lines of `{ timestamp, type, payload }` | **from memory**, no real file tested |
| `gemini-cli` | Gemini CLI saved session, one JSON object with `messages` | **from memory**, no real file tested |
| `cline` | Cline `ui_messages.json`, an array of `{ ts, type, say, ask, text }` | **from memory**, no real file tested |
| `aider` | `.aider.chat.history.md` | **from memory**; structure simple, times coarse |
| `wrapped-text` | anything else | no parsing at all |

None of these tools is installed on the development machine, so the four converters marked "from memory" have only been run on invented files shaped the way the formats are remembered. Each one checks the shape strictly and falls back to wrapped text when it does not fit. Treat their counts as approximate until someone runs them on a real file.

Choices that keep an unverified converter from causing a blocking finding:

- A converter numbers the line ids itself, so `duplicate_ids` cannot arise from conversion.
- A tool call gets a `call` id only when the converter has seen its result. Otherwise the call is written without one and the verifier does not ask for a result.
- One output file per session, so `mixed_sessions` cannot arise. An aider history with several sessions becomes several logs.
- `input` is never set by a converter. None of these formats is known well enough to say how a prompt was entered, so `scripted_prompts` cannot arise from a converted log.

`timestamps_backwards` can still arise if a tool writes its lines out of time order by design. This was not seen and cannot be tested here.

Per converter:

- **Codex.** Prompts come from the `user_message` events when the file has them, otherwise from user items whose text does not start with a tag. The model comes from the latest `turn_context`. Older rollout files without a time on each line are not recognised.
- **Gemini CLI.** A tool call carries the time of the reply it belongs to, so no waiting time is taken off own-work minutes.
- **Cline.** The file does not name the model. Tool calls carry no id.
- **aider.** The file records one time per session, in local time with no zone. Every line of a session carries that time, read as the time of the computer running the collector, and own-work minutes come out as 0. A reply that itself starts a line with `####` or `>` is read as a prompt or a notice.

**No converter, by decision:** Cursor, GitHub Copilot Chat, Windsurf, Continue, browser chats (ChatGPT, Claude, Gemini) and everything else. Their storage is a database or an export whose format is not known well enough to parse without guessing. The contributor exports the conversation in whatever form the tool offers and runs `--from <file> --tool <name>`. The collector keeps the text as one `note` line with `kind: "export"` and `converted: "wrapped-text"` in the manifest. Such a log has 0 turns and 0 own-work minutes; its time is the time the export file was last saved. It is evidence that a record was submitted, for a person to read. `ai_use.declared-without-logs` is satisfied by it.

## What was seen in real Claude Code logs, and what is a guess

Seen, on one macOS machine, reading field names and counts only:

- The folder naming rule matched the `cwd` of the lines in all 54 files checked. 25 files carry more than one `cwd` (the person changed folder during the session).
- One session id per file in all files. No malformed lines.
- Before lines written by the tool were excluded, 9 of 54 untouched logs raised `timestamps_backwards`. After: none.
- Typed prompts carry `origin.kind: "human"`.

Guesses:

- **`entrypoint` values starting with `sdk`** mean a program entered the prompt. Only `claude-vscode` was seen here. `cli` and `sdk-*` are from memory.
- **`turnOrigin: "sdk"`**. 30 prompts in 28 files carry it, with no `origin.kind`, and never in a file that also has a human-origin prompt. That pattern suggests prompts entered by a program (for example sessions started by another agent). It is **not** flagged today, because the instruction when this was built was to flag only `origin.kind` and `entrypoint`. Worth a decision.
- **Windows.** The folder naming rule applied to a path like `C:\Users\name\task` gives `C--Users-name-task`. Not verified on a Windows machine.
- Other `origin.kind` values exist (`peer` was seen once, on a meta line). Any value other than `human` and `task-notification` on a real prompt counts as scripted.

## Known gaps

- Side conversations of Claude Code (`subagents/`) are not collected, so tool calls made inside them are not in the counts.
- The collector redacts what the patterns find. A secret in an unusual format stays in the log. The closing message tells the contributor to read the files; that is the real safeguard.
- A Claude Code log keeps the absolute path of the contributor's home folder in its `cwd` fields, and the content of every file the tool opened. Contributors should know this before committing.
- Logs can be large. Nothing here stops a 60 MB log from being committed.
- `--check` compares logs with the manifest. It does not know whether a session went on after the last collection.
- The four "from memory" converters, as said above.
