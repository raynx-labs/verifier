# The live stage for infrastructure tasks

Some tasks are not a program. The deliverable is a Dockerfile, a Compose file, a set of Kubernetes manifests or a pipeline. Reading those files tells us a lot, and the infrastructure rules do that on every submission. But a file can look right and still not work. The live stage starts the contributor's system for real, reads its state, and deletes it again.

**Status of this code.** The driver is `verifier/lib/infra-live.mjs`. Everything it does goes through one injectable runner, and its tests use a scripted fake runner. It has not been run against a real Docker engine or a real cluster yet. The first real run belongs in the CI workflow, on a sample task, before any contributor depends on it. The places where a tool's flags could not be checked here are listed at the end.

## What runs where

- Everything runs inside the CI runner of the contributor's repository, which is a free, throwaway virtual machine.
- Nothing connects to any company service. The contributor's pipeline, image and cluster never see our systems, and we never deploy their work anywhere real.
- The only network use is pulling public images (the base image of the contributor's Dockerfile, the kind node image, the prober's `busybox`).
- The stage never runs a script from the contributor's repository. It runs `docker build` on their Dockerfile, `docker compose up` on their Compose file, or `kubectl apply` on their manifests, plus the commands of the task's plan, which the company writes.

## The order of work

1. **Plan check.** The plan in `task.json` is validated. A plan with a mistake is our problem: the result is `neutral`, and nothing is started.
2. **Safety.** If any file that would be started asks for access to the host machine, nothing is started and no command is run. The result is `fail` with a blocking finding that names the file and line. See "Why some files are refused".
3. **Preflight.** `docker version`, and for the mode in use `docker compose version`, or `kind version` and `kubectl version --client`. A missing tool is our problem: `neutral`.
4. **Build.** `docker build -t <tag> -f <dockerfile> <context>`, or `docker compose build` when a Compose plan has no image section. A build that fails or runs out of time is the contributor's: `fail`.
5. **Start.**
   - image mode: `docker run -d` with no capabilities, no new privileges, a memory limit and a process limit, and ports opened on 127.0.0.1 only. Without `image.run` the image is only inspected.
   - compose mode: `docker compose -p <project> -f <file> up -d --wait`. `--wait` returns when the services are running and healthy.
   - kind mode: `kind create cluster`, `kind load docker-image`, `kubectl create namespace`, `kubectl apply -n <namespace> -f <each manifest path>`.
6. **Harness.** The company's own objects for this task, such as a prober, are applied from the verifier's folder. They are never read from the contributor's checkout.
7. **Ready.** The plan's `ready` steps, for example `kubectl rollout status`. A system that never becomes ready is the contributor's: `fail`. A step marked `"harness": true` watches one of our objects, so its failure is `neutral`.
8. **Control.** Before anything is changed, the control must hold on the untouched system. See below.
9. **Actions and assertions.** Each action runs, then the assertions tied to it with `after`, in the order they are written. Assertions with no `after` run once all actions are done.
10. **Teardown.** Always, also after a failure, a timeout or an error in the harness: `docker rm -f`, `docker compose down -v --remove-orphans`, or `kind delete cluster`. A teardown that fails is listed in the stages and never changes the verdict.

### The four results

| Status | Meaning | Who has to act |
| --- | --- | --- |
| `pass` | The control held and every assertion held. | Nobody. |
| `fail` | The build, the start, readiness or at least one assertion did not hold, or the run was refused. | The contributor. |
| `neutral` | The run could not judge the work: a tool was missing, the plan was wrong, the control did not hold, an action could not be carried out, or the time budget ran out. | The studio. |
| `skipped` | The task has no `infra` plan. | Nobody. |

A `neutral` result produces no finding. We do not blame a contributor for our runner.

## The control run

An assertion such as "the prober saw no failed request" only means something if the prober sees no failed request when nothing is happening. The control proves that first. It is one or more read-only checks that must hold on the system before any action touches it.

If the control does not hold, the harness cannot tell a fault from noise. The result is `neutral`, no assertion is judged, and the summary says so.

A control step may wait first (`settleSeconds`) so that there is a quiet period to look at.

## The plan

The plan is the `infra` object of `task.json`. The company writes it. The contributor can read it, which is fine: it describes what will be read, and the files are still theirs to get right.

```json
{
  "mode": "kind",
  "harness": "rolling-update",
  "image": { "context": ".", "dockerfile": "Dockerfile", "tag": "rx-rolling:1.0.0", "extraTags": ["rx-rolling:1.0.1"] },
  "kind": {
    "clusterName": "rx-verify", "manifests": ["k8s/"], "namespace": "rx-rolling",
    "loadImage": true, "nodeImage": "", "harnessManifests": ["prober.yaml"]
  },
  "ready": [ { "run": "kubectl -n $NAMESPACE rollout status deploy/web --timeout=120s", "timeoutSeconds": 150 } ],
  "control": { "title": "No probe fails while nothing is changed", "settleSeconds": 15,
               "run": "kubectl -n $NAMESPACE logs deploy/rx-prober --tail=-1 | grep -cx FAIL", "expect": { "stdout": "0" } },
  "actions": [ { "id": "roll", "title": "Roll to the next tag", "run": "kubectl -n $NAMESPACE set image deploy/web web=rx-rolling:1.0.1" } ],
  "assertions": [
    { "id": "A1", "criterion": "C4", "title": "No request failed while the rollout ran", "after": "roll",
      "run": "kubectl -n $NAMESPACE logs deploy/rx-prober --tail=-1 | grep -cx FAIL", "expect": { "stdout": "0" } }
  ],
  "timeouts": { "buildSeconds": 600, "upSeconds": 300, "totalSeconds": 1200 }
}
```

| Key | Meaning |
| --- | --- |
| `mode` | `image`, `compose` or `kind`. |
| `harness` | Short name of the company's folder with harness files for this task. The caller turns it into a path and passes it to the driver as `harnessDir`. |
| `image.context`, `image.dockerfile` | Paths inside the checkout. Defaults: `.` and `Dockerfile`. |
| `image.tag` | `name:tag`. Never `latest`: a cluster would try to pull it. |
| `image.extraTags` | More tags for the same built image, for example a "next version" to roll to. |
| `image.run` | image mode only: `{ "name": "rx-app", "ports": ["127.0.0.1:18080:8080"], "env": { "PORT": "8080" } }`. |
| `compose.file`, `compose.project` | The contributor's Compose file and the project name to start it under. |
| `compose.harnessFiles` | Company Compose files added with extra `-f` options, for example a prober service. |
| `kind.clusterName`, `kind.namespace` | Names of the throwaway cluster and of the namespace the manifests go to. |
| `kind.manifests` | Files or folders of the checkout, applied in order. |
| `kind.loadImage` | Load the built image and its extra tags into the cluster. |
| `kind.nodeImage` | Optional node image, to fix the Kubernetes version. |
| `kind.harnessManifests` | File names inside the harness folder, applied after the contributor's manifests. |
| `kind.allowKinds` | Kinds the stage normally holds back that this task needs, for example `["Role", "RoleBinding"]`. See "Why some files are refused". |
| `ready[]` | `{ run, timeoutSeconds, title, harness }`. Read-only commands that must exit with 0. |
| `control` | One step or a list: `{ title, run, expect, settleSeconds, timeoutSeconds }`. |
| `actions[]` | `{ id, title, run, timeoutSeconds }`. The only steps that may change the system. |
| `assertions[]` | `{ id, criterion, title, run, expect, after, settleSeconds, timeoutSeconds }`. |
| `timeouts` | `buildSeconds` (600), `upSeconds` (300), `totalSeconds` (1200). |

### Expectations

| Key | Holds when |
| --- | --- |
| `exitCode` | the command exits with this code |
| `stdout` | the output, with spaces at both ends removed, is exactly this text |
| `matches` | the output, with spaces and line breaks at both ends removed, matches this regular expression (multi-line mode, so `^` matches at the start of any line) |
| `atLeast`, `atMost` | the output is a number within the bound |

Prefer `stdout` with a count to `matches` when one wrong line among several must fail the check: in multi-line mode a pattern is satisfied by any one line.

Only the keys that are written are checked. An expectation with no keys at all means "exit code 0". This matters for `grep -c`: it prints `0` and exits with 1 when nothing matches, so `{ "stdout": "0" }` is the right way to ask for "no matching line".

### Variables

`$IMAGE` (the image tag), `$NAMESPACE`, `$CLUSTER` and `$PROJECT` are replaced before a command runs. Nothing else is. There is no shell, so there is no other expansion, and a plan that names any other variable is refused. Inside single quotes nothing is replaced, as in a shell.

### No shell, and one pipe

A plan command is split into a program and its arguments by the driver. No shell ever sees it. That is why `;`, `&&`, `||`, backticks, `$(`, `<`, `>` and `&` are refused outside quotes: they would not do what the author expects, and refusing them keeps a plan to one command per step.

One pipe is allowed in a read-only command, into `grep`, `wc`, `head`, `tail`, `sort`, `uniq`, `jq`, `awk` or `cut`. The driver runs the first command, and only if it exits with 0 does it hand its output to the filter. This is deliberate. In a shell, `kubectl logs ... | grep -c FAIL` prints `0` when `kubectl` itself fails, which would read as "no failures". Here a failed read is a failed check.

Filters may only read what the first command printed: no file arguments, no output files, no `awk` or `jq` features that run commands, read the environment or write.

## The allow-lists

**Read-only commands** (ready steps, the control, assertions):

- `kubectl get | describe | logs | rollout status | rollout history | wait | top | auth can-i | version`
- `docker inspect | ps | images | logs | compose ps | compose logs | compose config | compose top`
- `curl`, with GET or HEAD only. Its options are an allow-list of their own: `-f -s -S -I -i -L -v -N -4 -6` and their long forms, `-H`, `-m`, `--connect-timeout`, `-w`, `-A`, `--retry` and its companions, and `-o /dev/null`. Anything that sends data, writes or reads a file, re-routes the request (`--resolve`, `--connect-to`, a proxy, a socket) or turns certificate checks off is refused.
- `wget -qO-` or `wget --spider`, with `-q`, `-S`, `-T` and `-t` only

**Actions:**

- `kubectl apply | set | rollout restart | rollout undo | scale | delete pod | patch | annotate | label`
- `docker compose up | restart | stop | kill | start | pause | unpause`
- `docker kill | restart | stop | start`

**Refused everywhere:**

- `sudo`
- any address that is not `localhost`, `127.0.0.1`, or a service name inside the cluster or stack (a single name such as `web`, or a name ending in `.svc` or `.cluster.local`)
- any file path that is absolute or contains `..`
- `kubectl` options that point at another cluster or identity (`--kubeconfig`, `--server`, `--context`, `--token`, `--as` and similar)
- commands that would never finish (`--watch`, `logs -f`)
- in an action, any argument that names host access (`privileged`, `hostPath`, `hostNetwork`, `hostPID`, a runtime socket, added capabilities), so a patch cannot add what the files were checked for
- control characters

### Why assertions are read-only

An assertion that can change the system can make itself true. If "check that three pods run" were allowed to run `kubectl scale`, it would pass on any submission. Keeping every check to reading, and putting the few state changes into named actions that a reviewer can see in one list, means a result says something about the contributor's files and nothing else.

It also keeps the plan safe to write. An author cannot delete, exec into or patch something by accident in a step that was meant to look.

## Why some files are refused

A kind node is a container with wide rights on the runner. A pod that is privileged, mounts a host path, or shares the host's network or process space can leave the node and reach the runner itself. A Compose service with the same settings, a bind mount of a host folder, or a build context outside the checkout can do the same more directly.

So the stage refuses before anything starts. The static rules pass their list of such places to the driver (`dangerous`), and the driver looks again on its own (`scanForHostAccess`), so that a caller who forgets the argument still cannot start an unsafe system. The driver looks at every file the plan would hand over: the Compose file, the manifests, and any file an action applies later. It also refuses a manifest or Compose file that is a link leading out of the checkout.

In kind mode the driver also holds back kinds of object that hand out rights over the cluster or reach the node: `ClusterRole`, `ClusterRoleBinding`, `Role`, `RoleBinding`, `PersistentVolume`, webhook configurations, admission policies, `APIService`, `CertificateSigningRequest`, `CSIDriver`, `RuntimeClass` and `Node`. The reason is that `kubectl apply` runs as the cluster's administrator. A manifest could give the contributor's own pod the right to create pods, and that pod could then create a privileged one while it runs, which no reading of the files would show. A task that is about access rules lists the kinds it needs in `kind.allowKinds`, and should keep to the namespaced ones (`Role`, `RoleBinding`).

The refusal is a `fail` with the blocking finding `infra.live-run-refused`. A task that truly needs host access cannot use this stage.

## The environment of every command

`PATH`, `HOME`, `KUBECONFIG` (a file in a scratch folder outside the checkout) and `DOCKER_HOST` if it is set. Nothing else. Tokens and CI secrets never reach `docker`, `kind`, `kubectl` or anything they start. As a second guard, any value of a secret-looking variable of the outer environment is replaced by `[hidden]` in every detail text.

Details shown to the contributor are cut to 300 characters.

## Limits

- **The free runner is small.** About two processor cores and a few gigabytes of memory, shared by the cluster, the contributor's pods and the prober. Keep replica counts and resource requests low, and keep `totalSeconds` under the job's own timeout.
- **Time.** Creating a kind cluster takes about a minute, and pulling images takes more on a cold runner. A plan with a 15 second control and one rollout fits in a few minutes. A run that exceeds `totalSeconds` is `neutral`, not `fail`.
- **Public registries.** Base images, the node image and `busybox` are pulled from public registries, which limit how often an address may pull. A pull that is refused shows up as a build or start problem. If that becomes frequent, pin `kind.nodeImage` and cache images in the workflow.
- **One pod's log.** `kubectl logs deploy/<name>` reads one pod of a Deployment. Give a prober exactly one replica.
- **Timing checks are noisy.** "No failed request" is a strong, stable claim. "Under 40 milliseconds" is not, on a shared runner. Prefer counts and states to durations.
- **What a determined contributor could still do.** A pod inside the cluster can reach the internet, so it could send its own data out. It holds nothing of ours: no token, no held-out test, no company address. The refusal of host access is what keeps it away from the runner.
- **The driver's own look reads text.** It finds the plain spellings of host access and of the held-back kinds. YAML written to hide a key (escapes, anchors, a value on the next line) can get past it. The static rules read the files with a YAML reader and are the first guard. The sturdy third guard is the cluster's own pod security admission set to `baseline` for every namespace, which needs a kind cluster configuration file. That is not built yet, because it could not be tried here, and it should be added with the first real run.
- **The plan is trusted.** The checks on a plan catch an author's mistake and make a tampered plan much less useful, but they are not a reason to take the plan from a place a contributor can write to. The caller should read `infra` from the company's copy of the task, not from the `task.json` of the submitted branch.
- **Not a sandbox for the build.** `docker build` runs the contributor's Dockerfile steps inside the build container, with network. They cannot see the runner's files or environment from there.

## Writing a plan for a new task

1. **Fix the names in the problem statement.** Namespace, Deployment, Service, container, port, image tag. The plan can only read what it can name.
2. **Write the assertions first, one or more per criterion.** Each is one read-only command and one expected answer. Give it a title the contributor will understand, because the title is shown in the finding: "No request to the Service failed while the rollout ran", not "A6".
3. **Decide the actions.** Usually zero or one: a rollout, a restart, stopping a container. Tie the assertions that depend on it with `after`.
4. **Write the control.** Take the assertion that could be noisy and ask for it on the untouched system.
5. **Put harness objects in the task's harness folder** in the verifier repository, never in the task package.
6. **Validate.** `validateInfraPlan(plan)` returns every problem in plain words. Add the task's `task.json` to a test the way `tests/verifier-infra-live.test.mjs` does for the example.
7. **Write a full solution and a weak one,** and script a fake runner for both. Then run the plan once for real in CI on the solution before the task goes out.

### A Compose example

A task "the API waits for its database and does not publish the database port":

```json
{
  "mode": "compose",
  "compose": { "file": "compose.yaml", "project": "rxverify" },
  "ready": [ { "run": "docker compose -p $PROJECT -f compose.yaml ps --status running --quiet api", "timeoutSeconds": 30 } ],
  "control": { "title": "The API answers its health address", "run": "curl -fsS http://127.0.0.1:18080/healthz", "expect": { "matches": "ok" } },
  "actions": [ { "id": "restart-db", "title": "Restart the database", "run": "docker compose -p $PROJECT -f compose.yaml restart db", "timeoutSeconds": 90 } ],
  "assertions": [
    { "id": "A1", "criterion": "C1", "title": "The database port is not published on the host",
      "run": "docker compose -p $PROJECT -f compose.yaml ps --format json db | jq '[.Publishers[]? | select(.PublishedPort != 0)] | length'",
      "expect": { "stdout": "0" } },
    { "id": "A2", "criterion": "C2", "title": "The API answers again after the database restarts", "after": "restart-db", "settleSeconds": 10,
      "run": "curl -fsS http://127.0.0.1:18080/healthz", "expect": { "matches": "ok" } }
  ]
}
```

The exact output of `docker compose ps --format json` differs between Compose versions, so check an assertion like A1 on the runner's version before relying on it.

## The findings

| Rule | When | Severity |
| --- | --- | --- |
| `infra.live-assertion-failed` | one per assertion that did not hold, at the main manifest, Compose file or Dockerfile | major, blocking |
| `infra.live-run-refused` | one per place that asks for host access, at that file and line | major, blocking |

Both are produced from the same result, either by `infraFindings(result, plan)` or by the two rules in `verifier/rules/infra-live.mjs`, which read the result from `artifacts.infraLive`. Use one of the two paths, not both.

The result also carries `criteria` (`[{ criterion, status, detail }]`), which belongs with the held-out results in the report: a criterion passes only when every assertion mapped to it passes.

## What could not be checked here

No Docker, kind or kubectl command was run while this was written. These are written from knowledge of the tools and need one real run:

- `docker compose up -d --wait` (needs Compose v2.1.1 or newer) and `docker compose down -v --remove-orphans`.
- `kind create cluster --name <n> --kubeconfig <file> --wait 120s [--image <node image>]`, `kind load docker-image <tag> <tag> --name <n>`, `kind delete cluster --name <n> --kubeconfig <file>`.
- `kubectl version --client`, `kubectl create namespace`, `kubectl apply -n <ns> -f <path>`.
- `docker run` with `--cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 512m`.
- That `kubectl logs deploy/<name> --tail=-1` returns the whole log of the prober pod.
- That `busybox:1.36.1` accepts `sleep 0.2` and `wget -q -T 1 -O /dev/null`.
- That the base image tag in the example's Dockerfile, `node:20.18.1-alpine3.20`, exists.
- That the example solution really loses no request on a two-core runner. The design is the standard one; the number is unmeasured.
