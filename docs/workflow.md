# The reusable workflow and what it needs from the owner

`verifier/.github/workflows/verify.yml` is the workflow every task repository calls. In production the folder `verifier/` is the root of its own repository, so the file sits at `.github/workflows/verify.yml` there, and the task package's caller says:

```yaml
jobs:
  verify:
    uses: {{VERIFIER_ORG}}/{{VERIFIER_REPO}}/.github/workflows/verify.yml@{{VERIFIER_REF}}
    with:
      task-id: "{{TASK_ID}}"
```

**Status.** The workflow has not run on GitHub yet. Nothing here could reach GitHub. `tests/verifier-workflow.test.mjs` reads the file and checks the permissions, the order of the steps, the checkouts, the flags given to `fetch-heldout.mjs`, `run.mjs` and `post.mjs`, that no secret is used, and that the caller template matches it. Everything the workflow calls (`fetch-heldout.mjs`, `run.mjs`, `post.mjs`, the runner, the schema, the hashing) is tested locally. The first real run belongs on a sample task repository before a contributor depends on it.

## The verifier repository can be public

The verifier's rules and code are no secret. What must stay secret is the real held-out tests of each task, and those are not in this repository any more:

- `verifier/heldout/` holds worked samples only. Every key there starts with `sample-`. `tests/verifier-heldout-fetch.test.mjs` fails when another key appears.
- The real held-out tests of a task are a bundle stored on the platform. The platform hands it out only to the `check` job of this workflow, at a tag it trusts, for the task's own repository and the commit being checked. See "Held-out bundles" below and `docs/authoring-heldout.md`.
- No secret is passed in. Earlier drafts needed a token to read a private verifier repository (`VERIFIER_READ_TOKEN`). That is gone: any secret a contributor's repository can use, the contributor can read, for example with a second workflow of their own that prints it.

## The two jobs

| Job | Permissions | Checks out | Runs |
| --- | --- | --- | --- |
| `check` | `contents: read`, `id-token: write` | the verifier at the tag; `task.json` alone of the pushed commit (sparse checkout, into `rx-task/`); then the pushed commit with full history into `submission/` | First `fetch-heldout.mjs`, before anything of the contributor's runs: the studio's copy of `task.json`, then the held-out bundle. Then `run.mjs --sandbox docker`. Every command of the contributor's (install, build, tests, held-out tests) runs in `docker run --network none`, as the runner's own non-root user, with only a scratch copy mounted and only the variables on the allow-list. The verifier's output is counts only. `report.md` goes to the run page. The step "Seal the report" writes two job outputs: the SHA-256 of `report.json` and an artifact name made of 16 random bytes. Both files go to that artifact. |
| `post` | `id-token: write` | four files of the verifier (sparse checkout), nothing of the contributor's | `post.mjs --expect-sha256 <the job output>`: refuses a `report.json` whose bytes hash to anything else, then validates it, stamps it with `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF`, `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`, hashes the exact bytes, asks for a token with audience `<origin>#sha256=<hex>`, and sends it with `Authorization: Bearer`. |

An own project (`kind` `own_project` in `task.json`) also runs its tests on the first commit of the history, the package with none of the contributor's code (`lib/own-project.mjs`). The checkout of `submission/` already has the whole history (`fetch-depth: 0`), so that commit is there and the workflow needs nothing more for it. The base run is a second scratch copy that goes through the same runner and the same container rules.

Only an install command on the fetch-only list (`npm ci --ignore-scripts` and the like, see `lib/sandbox.mjs`) gets the network, and only when no project file changes what it does. A dependency audit is not run, because it needs the network.

The job fails only when the run itself fails (no report could be made, or the platform refused it). Findings never fail it. A held-out bundle that could not be fetched does not fail the job either: the report says `heldout_tests` = `fail`, and the platform holds the work for the administrator.

Why the seal: a contributor can add a job of their own next to `verify` in their caller workflow. That job runs in the same workflow run and can upload an artifact with any name, also over an existing one. It cannot change the outputs of the `check` job. So `post` downloads the artifact by the random name `check` gave, and `post.mjs` sends it only if its bytes hash to the value `check` gave. A swapped report is refused before a token is asked for (`tests/verifier-post.test.mjs`, `tests/verifier-workflow.test.mjs`).

## The studio's copy of task.json (rx-task/1)

`task.json` tells the verifier which files are protected and their hashes, which workflows are allowed, the held-out key and how in-process held-out tests are started, and which commands to run. A contributor can edit their own copy, so it can never vouch for itself. The platform keeps the studio's copy of each task's `task.json` (the administrator uploads it on the task's page, next to the held-out tests), and hands it to the `check` job only:

- `fetch-heldout.mjs --manifest-out "$RUNNER_TEMP/task-manifest.json"` asks GitHub for a token with audience `<origin>#task=<task id>@<commit>` and sends `POST <origin>/api/task-manifest` with `{"taskId":"RX-101","sha":"<commit>"}`. The platform checks the token exactly as for the held-out bundle (the studio's workflow at a trusted tag, the task's own repository, the task branch, that commit) and answers with the file, `x-rx-manifest-sha256` and `x-rx-manifest-version`. The bytes are checked against the hash, must be a JSON object for this task id, and are written as received.
- `run.mjs --task-manifest "$RUNNER_TEMP/task-manifest.json"` then works from that copy for everything. The repository's `task.json` is only compared with it, as JSON values (spacing and key order do not matter). Any difference, or a missing file, is the blocking finding `integrity.protected-file-modified` on `task.json`, and `task.json` is listed as a protected file that is changed or missing. Only the administrator can release it.
- The report says which copy was used: `integrity.taskFile` = `{ "source": "platform" | "repository", "sha256": "<hex of the copy used>", "status": "unchanged" | "modified" | "missing" }`. The platform accepts work without a person only when the source is `platform`, the status is `unchanged` and the hash is the one it holds.
- When the platform holds no copy (404 `NO_MANIFEST`) or it cannot be had, the repository's `task.json` is used as before, the source is `repository`, and the platform sends the work to a person.

## Held-out bundles

The order in `check`:

1. Check out the verifier at the tag. Set up Node.
2. Check out `task.json` alone from the pushed commit, into `rx-task/`. It is read as data, and used only when the platform holds no copy of `task.json` for the task. Nothing of the contributor's runs.
3. `fetch-heldout.mjs`. First the studio's copy of `task.json` (above); the held-out key comes from it. When the task declares no `heldout.key`, nothing more is fetched. Otherwise it asks GitHub for a token with audience `<origin>#heldout=<task id>@<commit>` and sends `POST <origin>/api/heldout-bundle` with the body `{"taskId":"RX-101","sha":"<commit>"}`. It checks the SHA-256 of the bytes it received against the header `x-rx-bundle-sha256` before it reads them, checks the whole bundle (plain relative paths only, no `..`, no duplicates, modes 420 or 493 only, the size caps), checks that its `taskKey` is the key `task.json` declares, and writes it to `$RUNNER_TEMP/heldout/<key>/`. It writes a status file, `$RUNNER_TEMP/heldout-status.json`, with counts and a plain reason. It prints counts only.
4. Check out the contributor's commit, install the verifier's parser.
5. `run.mjs --heldout-root "$RUNNER_TEMP/heldout" --harness-root "$RUNNER_TEMP/heldout" --heldout-status "$RUNNER_TEMP/heldout-status.json"`. With `--heldout-status`, a task that declares held-out tests gets `heldout_tests` = `fail`, with a plain summary, when the status file is missing, says the fetch failed (also a 404 `NO_BUNDLE`), names another commit, task or key, or when the stage could not run its tests. It is never `pass` and never `skipped` then. The platform turns that into its finding "The held-out tests did not run", which needs the administrator's ruling. A task that declares none is `skipped` as before, unless the platform did hand out tests for it, which is a `fail` too.

Why the key comes from the studio's copy: the fetch has to know whether the task declares held-out tests before any of the contributor's files are in place, and a contributor can blank or change the key in their own `task.json`. With the studio's copy the contributor's edit changes nothing the verifier does; it only adds a blocking finding. The sparse checkout of the contributor's `task.json` is a fallback for a task the platform holds no copy of, and such work is never accepted without a person.

Where the bundle never goes: into the workspace, into the contributor's checkout, into a container (the runner refuses to mount the held-out folder, `$RUNNER_TEMP` or any folder that holds them, and the Docker socket), into the job log, into an artifact or into the report. The report carries the titles and check names the author wrote for the contributor, as before.

The identity token in `check`: `id-token: write` puts two variables in the environment of every step of the job, `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. Only `fetch-heldout.mjs` uses them. `run.mjs` is started with `env -u` for both, so it and everything it starts never have them, and the container runner refuses every variable of the runner (`ACTIONS_*`, `GITHUB_*`, `RUNNER_*`, `INPUT_*`, `STATE_*`, `DOCKER_*`) in any case.

## What the owner has to decide or fill in

1. **Where the verifier lives and which tag this is.** Set `VERIFIER_REPOSITORY` and `VERIFIER_REF` in `verify.yml` in the commit the tag points at. A reusable workflow cannot read its own repository or ref from a context, so the file names them. The platform's `VERIFIER_WORKFLOW` and `VERIFIER_REFS` must name the same file and tag, and the package's `{{VERIFIER_ORG}}`, `{{VERIFIER_REPO}}`, `{{VERIFIER_REF}}` tokens must agree. Make the verifier repository public once `verifier/heldout/` holds samples only.
2. **The platform address.** Set `PLATFORM_URL` to the platform's origin. The platform builds both audiences from `VERIFIER_AUDIENCE`, or from its own origin when that is unset. Leave `VERIFIER_AUDIENCE` unset, or set it to exactly this origin.
3. **The held-out bundles.** For each task with held-out tests, pack its folder with `node verifier/scripts/pack-heldout.mjs` and upload the file on the task's page in the platform. Keep the folders in a private place (the suggestion: `heldout/<key>/` in the private handbook repository `raynxai-intern-projects`), never in the verifier repository. See `docs/authoring-heldout.md`.
4. **Pin the actions.** `actions/checkout`, `actions/setup-node`, `actions/upload-artifact` and `actions/download-artifact` are pinned to major tags (`@v4`). The full commit hashes could not be confirmed here. Replace each tag with the full commit hash of that release.
5. **The runtime images.** A task names its runtime in `task.json`: `"runtime": { "name": "go" }`, one of `node` (the default), `go` and `rust`. `lib/runtimes.mjs` maps each name to one official image (`node:20-bookworm-slim`, `golang:1.27-bookworm`, `rust:1.100-slim-bookworm`), and the workflow passes no image of its own. Pin each image by digest there once chosen. A task file cannot name any other image.
6. **The harness of a live infrastructure task.** `run.mjs --harness-root "$RUNNER_TEMP/heldout"` looks for the files of `infra.harness` under `<harness root>/<harness>/harness/`. So a live task's harness travels in its held-out bundle: set `infra.harness` to the task's held-out key, and put the files under `harness/` in that folder before packing it. The worked example keeps its prober under `examples/rolling-update/harness/`.
7. **task.json itself.** Upload each task's `task.json` on its page in the platform before the task opens (see "The studio's copy of task.json" above). Without it the verifier falls back to the contributor's own file and the platform sends the work to a person. `run.mjs --task-sha256 <hex>` still exists for running the verifier by hand; the workflow does not need it, because `--task-manifest` compares the whole file.

## Actions minutes

The caller runs in the contributor's own repository, so every run uses the contributor's own free Actions minutes (founder, 19 Dec 2026). A private repository draws on the account's monthly allowance (about 2,000 minutes a month on GitHub Free when this was written; GitHub may now state it as a dollar amount). The verifier repository is public, but that does not change who pays: a reusable workflow runs, and is billed, in the repository that calls it. To submit, the contributor pushes the commit that passed to a private repository in the studio's organisation, with Actions turned off there, so the studio's minutes are never used.

So the caller runs only on request:

- **A push** to `task/**` starts a run, but its `verify` job runs only when the head commit's message contains `[check]`. Otherwise the job is skipped by its job-level `if:`, which costs nothing.
- **"Run workflow"** (`workflow_dispatch`, or `gh workflow run qc.yml --ref task/<id>`) runs it on the chosen branch. The same `if:` requires the ref to be `refs/heads/task/...`, so a run started on `main` or another branch is skipped. If one ran anyway, its token's `ref` claim would not be `refs/heads/task/<id>` and the platform refuses both the held-out fetch and the report (`verify_claim_mismatch`, "branch").
- **Concurrency** stays one run per branch with `cancel-in-progress`. Runs that were asked for share the group `qc-<ref>-check`, so a newer one cancels an older one. A push without `[check]` gets a group of its own (its run id), so it never cancels a check that is running.

A run of this workflow takes a few minutes; the `timeout-minutes` of each job caps it. With no payment method on the account the spending limit stays at $0: when the minutes run out for the month, runs stop, nothing is charged, and the checks wait until the next month. A `workflow_dispatch` run carries the same OIDC claims as a push (repository, `ref`, `sha`, `job_workflow_ref`); only `event_name` differs, and neither the verifier nor the platform relies on it.

## Trying it locally

```sh
cd verifier && npm ci && cd ..
node verifier/run.mjs --repo <checkout> --task <checkout>/task.json --out /tmp/rx/report.json
```

Without `--sandbox docker` the contributor's commands run on your machine with a cleaned environment and no container. Do that only with code you trust. `--no-commands` and `--no-heldout` read without running anything. Locally `--heldout-root` defaults to `verifier/heldout`, which holds the samples; give it an unpacked bundle folder to try a real suite, and leave out `--heldout-status`.
