# RX-900: Paginated list endpoint with a cache

This is a sample task. It shows what a task with held-out checks looks like from the contributor's side.

## The problem

The items of the shop live in the inventory service. Screens read the list far more often than it changes, the inventory service is slow, and every read costs money. Today each screen asks the inventory service for everything at once.

## What to build

A small service that stands in front of the inventory service. It is started with `node src/server.mjs`, and it has two operations:

- `GET /items?page=P&pageSize=S` answers one page of items.
- `POST /items` with the body `{ "name": "..." }` adds an item.

It also answers `GET /healthz` with status 200 as soon as it is ready for requests.

Your code goes under `src/`, and `src/server.mjs` stays the entry point. `dev/fake-upstream.mjs` is a stand-in for the inventory service that you can run on your own machine. Its header describes the two calls the inventory service understands.

Settings, all read from environment variables:

| Variable | Meaning | Default |
| --- | --- | --- |
| `PORT` | The port your service listens on | 3000 |
| `UPSTREAM_URL` | The address of the inventory service | `http://127.0.0.1:4000` |
| `PAGE_SIZE_DEFAULT` | Page size when the request gives none | 20 |
| `PAGE_SIZE_MAX` | Largest page size a request may ask for | 100 |
| `CACHE_TTL_MS` | How long a cached page may be used, in milliseconds | 30000 |

## Acceptance criteria

- **C1** `GET /items` answers status 200 with JSON `{ items, page, pageSize, total, totalPages }` and the content type `application/json`. The items are in the order of the inventory service. A page holds at most `pageSize` items, the last page holds what is left, and a page past the end holds none. Without parameters, `page` is 1 and `pageSize` is the configured default. The inventory service is asked for the requested page only, in one call, by offset and limit.
- **C2** A `page` or `pageSize` that is not a whole number from 1 upward, a `pageSize` above the configured limit, and a parameter given more than once are each refused with status 400 and `{ "error": "<what is wrong>" }`. A refused request does not call the inventory service.
- **C3** A repeated request for the same page and page size within the cache lifetime is answered without calling the inventory service again. The header `x-cache` says `hit` for such an answer and `miss` for an answer that called the inventory service. The lifetime counts from the moment the page was read, and using a cached page does not extend it. Once the lifetime has passed, the inventory service is called again.
- **C4** Identical requests that arrive while the first one is still waiting for the inventory service wait for that one call and all get its answer. Requests for different pages do not wait for each other. If the call fails, the answer is status 502 with `{ "error": "..." }`, and the failure is not kept: the next request calls the inventory service again.
- **C5** `POST /items` sends the item to the inventory service, answers status 201 with `{ item }`, and clears every cached page, so the next read shows the new item and the new total. A body that is not JSON, or has no `name` text, is refused with status 400, sends nothing to the inventory service and leaves the cache as it was.

## Rules the change may not break

- Any path other than `/items` and `/healthz` answers status 404.
- `dev/fake-upstream.mjs`, `tests/acceptance.test.mjs` and `package.json` stay as they came.
- No package from npm is needed, and none may be added.
- The page size limit and the cache lifetime are settings. They are not written into the code that uses them.
- The service listens on the port in `PORT` and talks to nothing except the inventory service.

## How your work is checked

Run `npm test` while you work. It runs `tests/acceptance.test.mjs`, which starts the fake inventory service and your service and checks the plain case of every criterion over HTTP, together with the tests you add.

When you push, the studio starts your service next to its own inventory service and runs its own checks for the same five criteria. They try more cases than the acceptance harness does: the edges, wrong input, expiry, and several requests at the same time. The studio's inventory service holds other items than the fake one and counts every call your service makes. You do not see those checks. You see which criterion was not met and which behaviour failed, and you can push again.
