# Worked example: zero-downtime rolling update

This folder is a complete infrastructure task, written to show how the verifier judges a deliverable that is a Dockerfile and Kubernetes manifests without connecting to any company service.

| Path | What it is |
| --- | --- |
| `PROBLEM.md` | The task as the contributor reads it. |
| `task.json` | A rendered sample of the task settings. The `infra` section is the plan of the live check; `qcProfile` tunes the code rules. |
| `harness/prober.yaml` | Company-owned. The verifier applies it from its own folder. The contributor never ships it. |
| `solution/` | A full answer: the service, the image, the Deployment and the Service. |
| `weak/` | A weaker Deployment (strategy `Recreate`, no readiness probe). Use it with the `Dockerfile` and `app/` of `solution/`. |

## What the task asks

Release a new version of a small web service without a single failed request. The four criteria are in `PROBLEM.md`.

## How the submission is judged

Two stages, both inside the free CI runner.

**Static.** The infrastructure rules read the Dockerfile and the manifests: image tag, user, resources, probes, namespace, rollout strategy and more. These always run.

**Live.** The plan in `task.json` is carried out by `verifier/lib/infra-live.mjs`:

1. Build the image from the contributor's `Dockerfile` and give it a second tag, `rx-rolling:1.0.1`.
2. Create a throwaway kind cluster, load both tags into it, create the namespace, apply the contributor's `k8s/` folder.
3. Apply the prober from `harness/`. It asks `http://web:8080/` five times a second and prints `OK` or `FAIL`.
4. Wait until the Deployment and the prober are ready.
5. **Control.** Watch for 15 seconds with nothing changing. The prober must show at least 20 `OK` lines and no `FAIL` line. If this does not hold, the harness cannot tell a fault from noise, so the run is reported as "could not judge" and nobody is blamed.
6. **Action.** `kubectl set image` moves the Deployment to the second tag. This is the only step that changes anything.
7. **Assertions.** Read-only commands with expected answers:

| Id | Criterion | What is read | Expected |
| --- | --- | --- | --- |
| A1 | C1 | the readiness probe path of the Deployment | `/readyz` |
| A2 | C2 | the strategy type | `RollingUpdate` |
| A3 | C2 | `maxUnavailable` | `0` |
| A4 | C3 | `kubectl rollout status` after the action | exit code 0 |
| A5 | C3 | the image of the container after the action | `rx-rolling:1.0.1` |
| A6 | C4 | the number of `FAIL` lines in the prober's log | `0` |
| A7 | C3 | the rollout history | a second revision |
| A8 | C3 | the number of available pods | at least 2 |

8. Delete the cluster. This happens after a failure and after a timeout too.

A criterion passes only when every assertion mapped to it passes.

With `weak/`, the static rules report the missing readiness probe and the `Recreate` strategy, and the live stage fails A1, A2, A3 and A6. The tests show this with a scripted fake runner that answers from a small model of a cluster, written for the tests from how Kubernetes is documented to behave. Nothing in this repository has been run against a real Docker or a real cluster, so the model is a statement of what we expect, not a measurement.

## What a contributor runs locally

The same steps work on any machine with Docker, kind and kubectl. None of it needs the studio.

```sh
docker build -t rx-rolling:1.0.0 .
docker tag rx-rolling:1.0.0 rx-rolling:1.0.1

kind create cluster --name rx-try
kind load docker-image rx-rolling:1.0.0 rx-rolling:1.0.1 --name rx-try
kubectl create namespace rx-rolling
kubectl apply -n rx-rolling -f k8s/
kubectl -n rx-rolling rollout status deploy/web

# In a second terminal, keep asking the Service while you release:
kubectl -n rx-rolling run probe --image=busybox:1.36.1 --restart=Never -- \
  sh -c 'while true; do wget -q -T 1 -O /dev/null http://web:8080/ && echo OK || echo FAIL; sleep 0.2; done'

# Release, wait, then count the failures. The answer you want is 0.
kubectl -n rx-rolling set image deploy/web web=rx-rolling:1.0.1
kubectl -n rx-rolling rollout status deploy/web
kubectl -n rx-rolling logs probe | grep -c FAIL

kind delete cluster --name rx-try
```

To try the service alone:

```sh
PORT=8080 node app/server.mjs
curl -i http://127.0.0.1:8080/readyz
```

## Why the solution loses no request

- `maxUnavailable: 0` with `maxSurge: 1`: a new pod is added first, and an old pod is only stopped once the new one is ready.
- The readiness probe on `/readyz`: the Service sends no request to a pod until the service inside it says it can answer.
- The drain window in `app/server.mjs`: after SIGTERM the service keeps answering for five seconds, which covers the moment in which the cluster is still removing the pod from the Service.
- `terminationGracePeriodSeconds: 30`: longer than the drain window, so the pod is not killed in the middle of it.
