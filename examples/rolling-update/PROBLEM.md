# RX-207: Zero-downtime rolling update with readiness probes

## The problem

A small web service runs as three pods behind a Kubernetes Service. Every time a new version goes out, users see errors for a few seconds. Two things cause this. The old pods are stopped before the new ones can answer, and the Service sends requests to new pods that are still starting.

## What was measured before the task was written

- A probe that asks the Service five times a second saw 30 to 60 failed requests during each release.
- The Deployment had no readiness probe and used the `Recreate` strategy.

## What to build

Make a release of this service lose no request.

1. A `Dockerfile` that builds the service in `app/` into the image `rx-rolling:1.0.0`. The container listens on port 8080 and does not run as root.
2. `k8s/deployment.yaml`: a Deployment named `web` in the namespace `rx-rolling`, with three replicas of that image.
3. `k8s/service.yaml`: a Service named `web` in the same namespace, on port 8080.
4. Whatever the service itself needs so that a pod that is told to stop finishes the requests it already has.

## Acceptance criteria

- **C1** The Deployment named web has a readiness probe that asks GET /readyz.
- **C2** The Deployment replaces its pods with a rolling update that never takes a ready pod away before its replacement is ready (maxUnavailable 0).
- **C3** A rollout to a new image tag completes and leaves at least two pods available.
- **C4** No request to the Service named web fails while the rollout runs.

## Rules the change may not break

- The names are fixed: namespace `rx-rolling`, Deployment `web`, container `web`, Service `web`, port 8080, image `rx-rolling:1.0.0`. The checks look for exactly these.
- No privileged containers, no host paths, no host network. A submission that asks for access to the host machine is not started at all.
- Every container has resource requests and limits and runs as a user that is not root.
- The image tag is never `latest`.

## Out of scope

- Ingress, TLS and autoscaling.
- A registry. The verifier loads the image it builds straight into its test cluster.

## Start here

- `app/server.mjs` is the service. Read how it answers `/healthz` and `/readyz`, and what it does when it receives SIGTERM.
- `README.md` in this folder shows how to run the same check on your own machine.

## How this is checked

When you push, the studio's verifier reads your files against its infrastructure rules. Then it builds your image inside the CI runner, starts a throwaway cluster there, applies your manifests, and starts a prober that asks the Service five times a second. It first watches for a quiet period to make sure the prober sees no failure when nothing changes. Then it rolls the Deployment to a second image tag and reads the result. Nothing in this run connects to any service of the studio, and everything is deleted afterwards.
