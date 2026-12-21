# Worked example: a paginated list endpoint with a cache

This folder is one complete small task, made to show how black-box held-out checks work. Nothing here is sent to a contributor as it is; the platform would build a task package from it.

| Path | What it is | Who sees it |
| --- | --- | --- |
| `PROBLEM.md` | The problem and the five acceptance criteria, C1 to C5 | The contributor |
| `task.json` | The task settings: commands, criteria, the runtime image, the `heldout` key, the `qcProfile` | The contributor, as a protected file |
| `starter/` | What the contributor starts from: a `src/server.mjs` that answers `/healthz` only, the fake inventory service `dev/fake-upstream.mjs` and the public acceptance harness `tests/acceptance.test.mjs` | The contributor |
| `solution/` | A complete reference answer with its own unit tests | Maintainers only |
| `weak/` | An answer that passes the public harness and misses three criteria | Maintainers only |
| `../../heldout/sample-paginated-cache/` | The held-out checks, their manifest and the studio's own inventory service | Maintainers only |

## How the pieces run

The contributor's service is a process of its own. It reads items from an inventory service whose address it gets in `UPSTREAM_URL`.

| | On the contributor's machine | When the studio checks a push |
| --- | --- | --- |
| The service | `node src/server.mjs` | The same command, in a container with no network and only a copy of the submission |
| The inventory service | `dev/fake-upstream.mjs`, part of the task | `harness/upstream.mjs` from the held-out folder, in a container of its own |
| The checks | `tests/acceptance.test.mjs`, over HTTP | The check files of the held-out folder, inside the verifier, over HTTP |

The studio's inventory service counts every call, can be told to answer slowly or to fail, and gives its counters only to the verifier. That is how a check sees caching from outside: the second request for a page must not raise the count.

## What it shows

The public harness checks the plain case of each criterion. Both `solution/` and `weak/` pass it. The held-out checks go further, and only `solution/` passes them:

| Criterion | Public harness | Held-out checks add | `weak/` |
| --- | --- | --- | --- |
| C1 pages | First page, one middle page | Last partial page, a page past the end, an empty inventory, the default size taken from the settings, the offset and limit sent to the inventory service | passes |
| C2 wrong input | A page that is not a number | 0, negative, decimal, empty, size 0, size above the configured limit, a parameter given twice, and that the inventory service is left alone | fails |
| C3 cache | Second read says `hit` | No second call inside the lifetime, a key per page and size, a new call after the lifetime, and a lifetime that use does not extend | passes |
| C4 same time | Two requests both answer | 20 requests cause exactly one call, different pages do not wait, a failed call answers 502 and is not kept | fails |
| C5 write | A new item shows in a list not read before | A page cached before the write, every cached page cleared, a refused write changes nothing | fails |

The service runs in another process, so the checks for C3 use real time. The manifest gives the service a cache lifetime of 800 milliseconds. A check that waits for the lifetime to pass sleeps for the lifetime and a wide margin more. A check that must stay inside the lifetime measures how long its requests took, and repeats itself with a fresh page when the machine was too slow for the result to mean anything. The checks for C4 judge counts kept by the inventory service, never a duration.

## Try it

From the repository root, with Node 20 or newer:

```sh
# the public harness, as a contributor runs it
(cd verifier/examples/paginated-cache/solution && npm test)
(cd verifier/examples/paginated-cache/weak && npm test)

# the held-out stage and the whole example, as the tests run them
node --test tests/verifier-heldout.test.mjs
```

`verifier/docs/authoring-heldout.md` explains how to write held-out checks for a new task.
