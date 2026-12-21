# Writing held-out tests for a task

A task has two sets of tests.

- **The public harness** is in the task package. The contributor reads it, runs it, and uses it to know when the work is close. It checks the plain case of each acceptance criterion.
- **The held-out tests** are ours. The real ones live in a private folder of the studio's and, packed as a bundle, on the platform. The verifier fetches the bundle at the start of each run, before any of the contributor's code runs. The contributor never sees them. They check the cases around each criterion: the limits, wrong input, an empty store, several requests at the same time.

A submission that only satisfies what the contributor could read passes the first set and fails the second. That gap is the reason the stage exists.

**Status of this code.** The stage is `verifier/lib/heldout.mjs`, the fetch of bundles is `verifier/lib/heldout-fetch.mjs` with `verifier/fetch-heldout.mjs`, packing is `verifier/scripts/pack-heldout.mjs`, the runner is `verifier/lib/sandbox.mjs`, and the tests are `tests/verifier-heldout.test.mjs`, `tests/verifier-heldout-fetch.test.mjs` and `tests/verifier-sandbox.test.mjs`. The fetch is tested against a fake platform and a fake token service; it has not met the real ones yet. The worked example under `verifier/examples/paginated-cache/` runs for real in those tests, with Node's own test runner and without a container. The container command line has only been checked against a fake. pytest, jest and vitest were not installed where this was written, so their parsing is tested against sample output and their command templates below are starting points that nobody has run yet. See "Not yet confirmed" at the end.

## The one rule that must never be broken

Held-out files never enter a task package, a starter repository, an assignment, an example folder, a report, a log that a contributor can open, or a chat with a contributor.

- Real suites are kept in a private place the owner chooses. The suggestion: `heldout/<key>/` in the private handbook repository `raynxai-intern-projects`. From there they are packed and uploaded to the platform, and nowhere else.
- The verifier repository can be public. Its `verifier/heldout/` holds worked samples only, with keys that start with `sample-`. `tests/verifier-heldout-fetch.test.mjs` fails when any other key is there, and the platform refuses a bundle whose key starts with `sample-`.
- `tests/verifier-heldout.test.mjs` fails when a file with the name or the content of a sample held-out file is found under `task-package/`, `assignments/`, `variants/` or `verifier/examples/`, and when a folder named `__rx_heldout__` is found there.
- The report carries the title you wrote for each test file and the names of the checks that did not pass. It never carries test code, assertion messages or output. Write titles and names with that in mind: they are public.
- A real suite that was ever in a public place is spent and has to be written again.

## The three parts

### 1. The block in `task.json`

```json
"heldout": {
  "key": "sample-paginated-cache",
  "command": "node --test --test-reporter=tap {file}",
  "timeoutSeconds": 120,
  "network": false
}
```

| Field | Meaning |
| --- | --- |
| `key` | The key of the suite: its folder name, and the `taskKey` of its bundle on the platform. 2 to 61 lower-case letters, digits and hyphens. Only the samples start with `sample-`. |
| `command` | Run once per test file, from the root of the scratch copy. `{file}` becomes the path of the copied test file, for example `__rx_heldout__/c1-pages.test.mjs`. `{dir}` becomes the folder name. |
| `timeoutSeconds` | The limit for one test file. 120 when missing. A file that passes the limit fails its criteria. |
| `network` | Leave it `false`. Only the exact value `true` switches the network on. |

A task without this block, or with an empty `key`, has no held-out stage: the check is `skipped`, and the workflow asks the platform for nothing.

### 2. The manifest

`<key>/manifest.json`, at the top of the suite's folder:

```json
{
  "schema": "rx-heldout/1",
  "copyTo": "__rx_heldout__",
  "tests": [
    { "file": "c2-bad-input.test.mjs", "criteria": ["C2"], "expect": 8, "title": "Wrong page numbers and page sizes must be refused with status 400" }
  ],
  "support": ["heldout-helpers.mjs"]
}
```

| Field | Meaning |
| --- | --- |
| `schema` | Always `rx-heldout/1`. |
| `copyTo` | The folder the files are copied to, inside the scratch copy. Leave it out to get `__rx_heldout__`. It may not be `src`, `tests`, `test`, `qc`, `hooks` or `node_modules`. |
| `tests[].file` | A test file in this folder. Each one is run on its own. |
| `tests[].criteria` | The acceptance criteria this file decides, as written in `task.json` and `PROBLEM.md`: `C1`, `C2` and so on. |
| `tests[].expect` | How many checks the file holds. See "Why `expect` matters". |
| `tests[].title` | One sentence the contributor will read. See "Titles and names". |
| `tests[].checks` | Optional. One line, at most 200 characters: what behaviour the file checks, in words ("1,000 booking requests at the same instant"). Never the inputs themselves. |
| `tests[].expected` | Optional. The expected behaviour as a phrase ("at most 5 succeed"). |
| `tests[].hint` | Optional. A nudge toward the usual cause ("two requests may read the count at the same moment"). |
| `tests[].observed` | Optional. A phrase with `{n}` ("{n} succeeded"). The test prints `rx-observed: <n>` on a line of its own when it fails; the verifier puts that whole number, and nothing else the run printed, in place of `{n}`. Without it the verifier says how many checks did not pass. |

When a file with these words fails, its criterion in the report carries `feedback: { checks, expected, observed, hint }`, and the person whose work failed reads: "C4 failed. We checked: 1,000 booking requests at the same instant. Expected: at most 5 succeed. Got: 7 succeeded. Hint: two requests may read the count at the same moment." The test code and its inputs stay secret, so nobody can code to the test. Code under test shares the process and could print an `rx-observed` line of its own: at most one whole number gets through that way. Old manifests without the words still work: the person reads the criterion's text.
| `support` | Files the tests import: helpers, fixtures, a runner settings file. They are copied along and are not run. |

A manifest with a mistake is our fault. Run locally against `verifier/heldout`, the check is then `neutral`. In the workflow, where the suite comes from the platform, it is `fail` with a summary that says the tests did not run, and the platform holds the work for the administrator's ruling: a held-out stage that did not run is never let through. `pack-heldout.mjs` reads the manifest the same way before it writes a bundle, so a broken manifest is found before upload. The message names every mistake at once.

### 3. The test files

One file per criterion is the simplest layout and gives the clearest report. A criterion passes only when every file that lists it passes. One file may list several criteria; all of them then fail together, so do that only when the criteria cannot be told apart.

Criteria that no file lists are left out of the result. The stage says nothing about them.

## From a folder to the platform

1. Write the suite in its private folder: `<key>/manifest.json` and the files it names. Try it locally against a reference answer and a weak answer (see "Before a suite is used").
2. Pack it:

   ```
   node verifier/scripts/pack-heldout.mjs --dir <private folder>/<key> --out /tmp/<key>.bundle.json
   ```

   `--key` sets the key when the folder has another name. The script refuses links, hidden files, anything that is not a plain file, a key that starts with `sample-`, and a manifest the verifier would not accept. It checks the same caps as the fetch: at most 300 files, at most 1,048,576 bytes per file and for all files together, at most 1,572,864 bytes for the bundle, paths of at most 240 characters and 8 folders. A file that can be run keeps mode 493 (0755), every other file gets 420 (0644). It prints counts and the SHA-256 of the bundle, never its content.
3. Upload the file on the task's page in the platform (administrator only). The platform keeps every version and serves the latest. Delete the local copy afterwards.
4. Set `heldout.key` in the task's `task.json` to the same key.

The bundle is JSON, schema `rx-heldout/1`: `{ "schema": "rx-heldout/1", "taskKey": "<key>", "files": [{ "path": "manifest.json", "mode": 420, "base64": "..." }], "harness": { ... } }`. `harness` is optional, passed through untouched, and not used by the verifier yet.

In the workflow the verifier unpacks the bundle to `$RUNNER_TEMP/heldout/<key>/`, outside the contributor's checkout and outside anything a container sees, and runs it from there. See `docs/workflow.md`, "Held-out bundles".

## Titles and names

When a file fails, the contributor reads this:

> Criterion C2 is not met: Wrong page numbers and page sizes must be refused with status 400

and in the detail:

> Wrong page numbers and page sizes must be refused with status 400: 5 of 8 checks did not pass: page 0 is refused; a page with a decimal point is refused; a page size of 0 is refused; a page size above the limit is refused; and 1 more.

So:

- **The manifest title** says what must hold, with the word "must". It has no full stop at the end and is at most 85 characters, so that it fits behind "Criterion C12 is not met: ".
- **The name of each check** says the behaviour, in the present tense: "page 0 is refused", "a failed read answers 500 and is not kept for the next request". A contributor who reads the name should know what to try, and should not learn the exact assertion.
- Plain sentences. No scolding. No dash and no hyphen used as punctuation. None of the words "just", "simply", "obviously".
- In a name, do not use `#`, a backslash or a backtick, and do not build a name from variables. The stage matches names from the output against the names written in the file. A name it cannot match is counted but not shown.
- Give every check in a file its own name.
- Write flat checks. A group (`describe`) is reported as one more failing line with the name of the group, which reads oddly.

Only the first four failing names of a file are listed, and a detail is cut at 300 characters. Put the most telling checks first.

## Why `expect` matters

A contributor's code is loaded into the same process as the tests. If that code ends the process while it is being loaded, Node's test runner reports the whole file as one passing test and exits with code 0. Nothing failed, because nothing ran.

`expect` closes that door. The stage compares the number of checks the runner reports with `expect`:

- fewer or more: the file fails with "ran X of Y checks: the tests stopped early or reported a different number of checks";
- with Node's test runner, the names of the reported checks must also be the names written in the file. A file with one check that ended early reports one passing test, which matches the count and not the name;
- an exit code other than 0 fails the file even when the output says everything passed.

Always give `expect`. Without it the stage has to believe the output, and for a runner it does not know, the exit code. `tests/verifier-heldout.test.mjs` checks that `expect` equals the number of `test(` lines in each file of the sample suite. Copy that test for a new suite when its files are written in the same style.

## Determinism

A held-out test that sometimes fails will fail an honest contributor. The result is blocking, so a flaky test is a fault of ours with a real cost.

- **Inject time.** The task should hand the code a clock (`clock.now()`), and the tests bring a fake one that they move by hand. Test the exact edges: one millisecond before the lifetime ends, and the millisecond it ends.
- **Inject storage.** The tests bring their own store. It counts reads and writes, can fail on demand, and for concurrency can hold a read until the test lets it go. "20 requests at the same time cause one read" is then exact, with no timing involved.
- **No sleeps.** No `setTimeout` to wait for something. Wait for a condition with a bounded number of event loop turns, as `turns()` and `readsReached()` do in `verifier/heldout/sample-paginated-cache/heldout-helpers.mjs`.
- **No network and no fixed ports.** The network is off in the container. Call the code through a function (`app.handle(request)`) where the task allows it. If a real server is needed, listen on port 0 and read the port back.
- **No dependence on order.** Every check builds its own app, store and clock.
- **No dependence on the machine.** No real dates, no locale, no time zone (the runner sets `TZ=UTC`), no random numbers without a fixed seed.
- Run the suite 20 times in a row on the reference answer before it is used. One failure in 20 is a failure.

The tests check that two runs of the sample suite on the same submission give the same result apart from the measured durations.

## Before a suite is used

Every suite needs two submissions to be tried against, kept next to the task and never shown to contributors:

1. **A reference answer** that passes every held-out file. If it does not, the tests are wrong or the criteria are unclear.
2. **A weak answer** that passes the public harness and fails the held-out tests on the criteria you expect. If the weak answer passes, the held-out tests add nothing over the public harness.

`verifier/examples/paginated-cache/` has both, as `solution/` and `weak/`, and the tests assert the exact outcome: 29 of 29 for the reference, and C2, C4 and C5 not met for the weak one.

Also check that a criterion in `PROBLEM.md` promises everything its held-out file tests. A contributor can only be held to what the criterion says. "A parameter given more than once is refused" must be in the text of C2 if a held-out check tries it.

## Language notes

The files are copied to `__rx_heldout__/` in the root of the scratch copy, and the command runs from that root. Import the contributor's code by a relative path such as `../src/app.mjs`.

Import your own helpers first, with ordinary imports at the top of the file, and load the contributor's code after them. Files that are loaded before the contributor's code runs cannot be swapped by it.

**Freeze what is shared.** In Node, the assertion library and the test function are objects that every module in the process shares. Code under test can assign a function that does nothing to `assert.equal`, and every later assertion then passes. This was tried on the sample: it turned a failing criterion of the weak answer into a pass. The sample helpers therefore start with

```js
import plainAssert from 'node:assert';
import assert from 'node:assert/strict';
import nodeTest from 'node:test';

for (const shared of [assert, plainAssert, nodeTest]) Object.freeze(shared);
```

and load the contributor's code only after that. Do the same in every Node suite. If a suite uses another library that the contributor's code could also import (an HTTP client, a fake timer library), freeze or copy what you use from it in the same place.

### Node, with the built-in runner

```
node --test --test-reporter=tap {file}
```

This is the template the sample uses, and the only one that has been run for real. The runner is part of Node, so it comes from the container image and not from the contributor's dependencies. Prefer it for every JavaScript task, also when the contributor's own tests use jest or vitest. Held-out tests need only `node:test` and `node:assert`.

### Python, with pytest

```
python -m pytest -q --noconftest -p no:cacheprovider -c {dir}/pytest.ini {file}
```

Not run here. What each part is for:

- `--noconftest` ignores every `conftest.py`. A `conftest.py` in the contributor's repository would otherwise be loaded for our tests and could rewrite their results. Put shared helpers in an ordinary module listed under `support`.
- `-c {dir}/pytest.ini` makes pytest read our settings file (list it under `support`) and not the contributor's `pytest.ini`, `pyproject.toml` or `setup.cfg`.
- `-p no:cacheprovider` writes no cache folder.
- pytest itself must come from the container image. Do not run `pip install -r requirements.txt` for a version of pytest the contributor chose.
- `python -m` puts the current folder first on the import path, so a file named `pytest.py` in the contributor's repository would be loaded in place of pytest. `tamperSignals` (below) reports such a file. On Python 3.11 or newer, `python -P -m pytest ...` avoids it; the helpers then have to add the root of the scratch copy to `sys.path` themselves, at the end of the list.

Names of failing checks are read from the `FAILED path::test_name` lines, so run without `-q -q` and keep the short summary on.

### jest and vitest

```
npx jest --ci --config {dir}/jest.config.json {file}
npx vitest run --config {dir}/vitest.config.mjs {file}
```

Not run here. Give our own settings file through `support`, so that the contributor's settings (setup files, reporters, module mappers) are not used. Be aware of what this cannot fix: jest and vitest are installed from the contributor's own `package.json`, so the program that prints the result is one the contributor chose. Use Node's built-in runner where you can.

### Go and Rust

A task names its runtime in `task.json`: `"runtime": { "name": "go" }` or `"rust"` (`node` when it is left out). The verifier then runs every command in that runtime's one fixed image from `lib/runtimes.mjs` (`golang:1.27-bookworm`, `rust:1.100-slim-bookworm`), offline: `GOPROXY=off` and `GOTOOLCHAIN=local` for Go, `CARGO_NET_OFFLINE=true` for Rust. The studio's copy of `task.json` decides, so a contributor cannot pick another image. Starters use the standard library only, so nothing has to be downloaded.

Write these suites in black-box mode and run the contributor's program from the checks:

- A command line task declares `"service": null` and calls the program with `t.cli`. `heldout/go-ledger/native-lib.mjs` (copied byte for byte into every Go and Rust suite) builds the program once into `.rx-cache/` and runs a batch of cases in one shell, so a suite of a few hundred cases costs one build.
- A service task declares a `service` whose `start` builds with `go build` (or `cargo build --release --offline`) into `.rx-cache/bin` and runs the binary, and reaches it with `t.request`.

`.rx-cache/` is never copied from the contributor's repository. The contributor's own tests are parsed from `go test -v ./...` (top-level `--- PASS`/`--- FAIL` lines) and `cargo test` (the `test result:` lines).

### Anything else

For a runner the stage does not know, the exit code decides and `expect` cannot be checked. Add a parser to `parseTestOutput` in `verifier/lib/heldout.mjs`, with a sample of real output in the tests, before using such a runner for a blocking result.

## What the report says

For each criterion that a held-out file covers, the report has one entry in `heldout.criteria`:

| Status | Detail |
| --- | --- |
| `pass` | "8 of 8 checks passed. Checked: <title>." |
| `fail` | "<title>: 5 of 8 checks did not pass: <names>." or one of the reasons below |

The other reasons for `fail`: the tests did not finish within the time limit; they ran a different number or a different set of checks than expected; they reported success and ended with an error; the copied test files were changed while the tests ran; the submission already contains a folder with the name kept for our tests.

Each failed criterion also becomes one blocking finding, `tests.heldout-criterion-failed`, on the line of that criterion in `PROBLEM.md`. Write criteria in `PROBLEM.md` as `- **C1** text` so the line is found.

The check `heldout_tests` is `pass`, `fail`, `skipped` (the task has no held-out block) or `neutral` (the key, the command or the manifest is wrong, which is our fault). In the workflow, where `run.mjs` is given `--heldout-status`, `neutral` becomes `fail` with the same summary, and so does every case where the bundle could not be had: the fetch was refused, the platform holds no bundle for the task (404 `NO_BUNDLE`), the bundle was broken or for another key, or the status file of the fetch is missing. The summary then starts with "Counted as not passed until the administrator rules." The platform shows it as "The held-out tests did not run".

## Trying it locally

The whole verifier, on a checkout of a submission:

```
node verifier/run.mjs --repo <path to the checkout> --task <path to task.json> --base <base commit> --out <report.json> --heldout-root <folder that holds <key>/>
```

Only the held-out stage, from a small script in the repository root:

```js
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHeldout } from './verifier/lib/heldout.mjs';
import { createRunner, scratchCopy } from './verifier/lib/sandbox.mjs';

const example = 'verifier/examples/paginated-cache';
const scratch = join(mkdtempSync(join(tmpdir(), 'rx-try-')), 'copy');
scratchCopy(join(example, 'weak'), scratch);
const result = await runHeldout({
  task: JSON.parse(readFileSync(join(example, 'task.json'), 'utf8')),
  heldoutRoot: 'verifier/heldout',
  scratchDir: scratch,
  run: createRunner({ sandbox: 'none' }),
});
console.log(result.check.summary);
for (const item of result.heldout.criteria) console.log(item.criterion, item.status, item.detail);
```

And the tests of the stage itself:

```
node --test tests/verifier-heldout.test.mjs tests/verifier-sandbox.test.mjs
```

Locally the runner is sandbox `none`. That is fine for your own reference answer. Do not run a stranger's submission that way: see the next section.

## Where the contributor's code runs

Everything the verifier executes on a submission goes through one runner from `verifier/lib/sandbox.mjs`: the task's install, build and test commands, and the held-out tests.

### The scratch copy

Commands never run in the checkout. `scratchCopy` makes a copy without `.git` and without the contributor's `qc/`, `hooks/`, `.github/` and `.studio/` at the top level, and tells the caller which of those it left out. Whatever a command says, the contributor's copies of the checking files cannot run, because they are not there. Symbolic links are never followed. A link is copied as a link only when it is relative and stays inside the tree; a link to `/etc`, to the home folder or to the verifier's own files is dropped and listed.

`refuseCommand` is a second guard for the commands in `task.json`: it gives a reason when a command names `qc/`, `hooks/`, `.github/` or `.studio/`, uses `sudo`, or names the workflow's identity token. It reads the text of the command, so it is a guard against mistakes and plain attempts, not a proof.

### Why a container in CI

The verify job may ask GitHub for an identity token, and the platform trusts a report that arrives with that token. A program running as the same user as the job can read the request token and its address from the environment, or from `/proc` of a parent process, ask for a genuine identity token and post a report of its own. A clean environment does not stop that; a separate set of processes with no network does. So in CI every command of a submission runs with sandbox `docker`.

Sandbox `none` passes on only `PATH`, a scratch `HOME`, `LANG`, `TZ=UTC`, `CI=true` and `NODE_ENV=test`, plus what the caller adds. `GITHUB_TOKEN`, the identity token variables, `TASK_EVIDENCE_KEY` and everything else stay behind; the tests prove that. It contains nothing else. `run.contained` is `true` only for sandbox `docker`, and the workflow should refuse to sign a report when it is `false`.

### The container command line

```
docker run --rm --init --name rx-verify-<pid>-<n>
  --network none            (bridge only for a step that asks for the network, such as an install)
  --user <uid>:<gid>
  --cap-drop ALL
  --security-opt no-new-privileges
  --pids-limit 512
  --memory 2g --memory-swap 2g
  --cpus 2
  --volume <scratch copy>:/work --workdir /work
  --env CI=true --env HOME=/tmp/home --env LANG=C.UTF-8 --env NODE_ENV=test --env TZ=UTC
  <image> sh -c <command>
```

| Flag | Why |
| --- | --- |
| `--rm` | The container is removed when the command ends. Every command gets a new one, so nothing a command starts lives on into the next. |
| `--init` | A small first process, so that signals arrive and leftover children are collected. |
| `--name` | Lets a timeout stop the container: `docker kill <name>`. Killing the docker client alone leaves the container running. |
| `--network none` | No network. The held-out files cannot be sent anywhere and nothing can be fetched. |
| `--user` | Never root. The ids are those of the verifier process, so the files in the scratch copy stay writable and removable. |
| `--cap-drop ALL` | No Linux capabilities. |
| `--security-opt no-new-privileges` | A setuid program cannot raise privileges. |
| `--pids-limit` | A fork bomb stops at 512 processes. |
| `--memory`, `--memory-swap` | 2 GB, and no swap on top of it. |
| `--cpus` | 2 processors. |
| `--volume`, `--workdir` | Only the scratch copy is visible, as `/work`. No other host folder and no Docker socket is mounted. The runner refuses to mount a Docker socket, the held-out folder, `$RUNNER_TEMP` or any folder that holds one of them. |
| `--env` | The five fixed variables and what the caller adds, sorted by name. Nothing is taken from the host environment. A variable reaches a container only when it is on `CONTAINER_ENV_ALLOWED` in `lib/sandbox.mjs` (`CI`, `HOME`, `LANG`, `NODE_ENV`, `PORT`, `TZ` and a few cache settings) or the caller declares it, as a black-box manifest does for its `service.env`. A variable of the runner (`ACTIONS_*`, `GITHUB_*`, `RUNNER_*`, `INPUT_*`, `STATE_*`, `DOCKER_*`, `GH_TOKEN`) is refused even when declared, and a manifest that sets one is not valid. |

The docker client program itself gets `PATH`, `HOME` and the `DOCKER_*` variables it needs to find the daemon. None of them goes into the container.

## What this stage cannot prove

The stage raises the cost of cheating a great deal. It does not make it impossible, and a reviewer should know where the edges are.

1. **The code under test shares a process with the tests.** It can read the copied test files from disk while they run, change shared objects that a suite forgot to freeze (including built-in ones such as `Array.prototype` or `JSON`), or send the test runner made-up results in the runner's own internal format. The count, the names, the exit code, the frozen assertion library and the integrity check of the files catch the plain forms. A contributor who studies the runner can get past them.
2. **`tamperSignals(project)`** in `verifier/lib/heldout.mjs` reads the submission for the direct forms: code that names `__rx_heldout__`, asks whether a test runner started it, assigns to a function of `assert` or `expect`, replaces `process.stdout.write`, ends the process when a module is loaded, loads `node:test` outside test files, or ships a file named `pytest.py`, `sitecustomize.py` and the like. It reads text, so code that hides the name (built from pieces, or decoded at run time) is not found. A hit is a reason for a person to read the file, and that reading is the real safeguard.
3. **What the tests are leaks a little with every run.** The report gives the names of failing checks and the counts. A contributor can push many times and learn the shape of the suite. The names are written to be public for that reason. Keep the exact inputs and expected values out of names.
4. **A runner from the contributor's dependencies** (jest, vitest, a pinned pytest) is a program the contributor chose.
5. **Criteria without a held-out file** are not judged here at all.
6. **Passing means the cases we wrote passed.** It does not mean the code has no faults.
7. **Sandbox `none` contains nothing.** Only the container result is to be trusted.

## Not yet confirmed

These could not be checked where the code was written. Confirm each one on the first real workflow run, on the sample task, before a contributor depends on it.

- No `docker` command has been run. Every flag in the table above is from the Docker documentation as remembered, in particular `--init`, `--memory-swap` equal to `--memory`, `--pids-limit`, and `docker kill <name>` after a timeout.
- `HOME=/tmp/home` assumes the image has a `/tmp` that any user may write to, and that tools create the folder when it is missing.
- `--user <uid>:<gid>` with the runner's ids assumes the image works for a user that has no entry in its `/etc/passwd`. Some tools complain about that.
- With `--network bridge` during an install step, the container can reach the internet and, on a cloud runner, possibly the machine's metadata address. No secret is inside the container, but the install step should be the only one with the network on.
- `task.runtime.image` in the example `task.json` is a proposed place for the image name. The workflow decides the real one.
- The pytest, jest and vitest templates, and the exact text of those runners' summaries in current versions.
- Node 22 was used here. The format of `--test-reporter=tap` and the way a file that ends early is reported should be checked again on the Node version of the image.
- The fetch of bundles assumes that a GitHub identity token minted inside the reusable workflow names the caller's repository in `repository` and the pushed commit in `sha`, and the reusable workflow at its tag in `job_workflow_ref`. That is how GitHub documents reusable workflows, and the report path relies on the same claims, but neither has run for real yet.
- `env -u` in the workflow removes the two token request variables from `run.mjs`. That they are the only way to ask for a token from inside a step is GitHub's documented behaviour, not something seen here.

## Checklist for a new suite

- [ ] One file per criterion, flat checks, every check with its own plain name.
- [ ] Manifest titles say what must hold, at most 85 characters, no full stop.
- [ ] `expect` given for every file and equal to the number of checks.
- [ ] Clock and store injected; no sleeps, no network, no fixed port.
- [ ] Every held-out check is covered by the words of its criterion in `PROBLEM.md`.
- [ ] The reference answer passes all of it, 20 runs in a row.
- [ ] A weak answer that passes the public harness fails where you expect.
- [ ] Nothing from the suite is in the task package: `node --test tests/verifier-heldout.test.mjs` passes.
