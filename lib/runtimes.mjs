// The runtimes a task can name in task.json ("runtime": { "name": "go" }), and the container image
// each one runs in. The list is fixed here, in the verifier: a task chooses a name, never an image,
// so nothing in a task file can make the verifier run the contributor's code in an image of its own.
//
// Every image is an official public image with the whole toolchain in it, so nothing is installed
// during a run and the commands run without the network. Go modules and Rust crates are not
// downloaded: a task's code uses the standard library, or keeps what it needs in the repository
// (vendor/ for Go). GOPROXY=off and CARGO_NET_OFFLINE make a missing dependency fail at once.
//
// The build cache of Go lives in .rx-cache/ at the top of the scratch copy, so the commands and the
// held-out checks of one run share it (each command is its own container). The scratch copy never
// holds the repository's own .rx-cache/ (sandbox.mjs, NEVER_COPIED): nothing pushed can seed it.
//
// OWNER: pin each image by digest once chosen, as for the Node image (docs/workflow.md).

/** The folder, at the top of the scratch copy, that holds build caches and the binaries the checks build. */
export const CACHE_FOLDER = '.rx-cache';

export const RUNTIMES = Object.freeze({
  node: Object.freeze({
    name: 'node',
    label: 'Node.js 20',
    image: 'node:20-bookworm-slim',
    env: Object.freeze({}),
    containerEnv: Object.freeze({}),
  }),
  go: Object.freeze({
    name: 'go',
    label: 'Go 1.27',
    image: 'golang:1.27-bookworm',
    // GOTOOLCHAIN=local: a go line in go.mod never makes Go fetch another toolchain.
    env: Object.freeze({ GOTOOLCHAIN: 'local', GOPROXY: 'off' }),
    containerEnv: Object.freeze({ GOCACHE: `/work/${CACHE_FOLDER}/go-build` }),
  }),
  rust: Object.freeze({
    name: 'rust',
    label: 'Rust 1.100',
    image: 'rust:1.100-slim-bookworm',
    env: Object.freeze({ CARGO_NET_OFFLINE: 'true', CARGO_TERM_COLOR: 'never' }),
    containerEnv: Object.freeze({}),
  }),
});

export const DEFAULT_RUNTIME = 'node';
export const RUNTIME_NAMES = Object.freeze(Object.keys(RUNTIMES));
/** Every image the verifier may run a contributor's code in. */
export const RUNTIME_IMAGES = Object.freeze(RUNTIME_NAMES.map((name) => RUNTIMES[name].image));

export class RuntimeError extends Error {}

/**
 * The runtime of a task: its `runtime.name`, Node when it names none. `runtime.image` is read only
 * to stay compatible with older task files: it may be empty or the image of the named runtime, and
 * a known image alone names its runtime. Anything else is a mistake in the task file.
 *
 * @param {object} task the task.json the verifier works from
 * @returns {{ name: string, label: string, image: string, env: Record<string,string>, containerEnv: Record<string,string> }}
 * @throws {RuntimeError}
 */
export function runtimeOf(task) {
  const runtime = task?.runtime;
  if (runtime !== undefined && runtime !== null && (typeof runtime !== 'object' || Array.isArray(runtime))) throw new RuntimeError('runtime must be an object such as { "name": "go" }.');
  const name = runtime?.name;
  const image = runtime?.image;
  if (name !== undefined && name !== '' && (typeof name !== 'string' || !Object.hasOwn(RUNTIMES, name))) throw new RuntimeError(`runtime.name must be one of ${RUNTIME_NAMES.join(', ')}.`);
  if (image !== undefined && image !== '' && (typeof image !== 'string' || !RUNTIME_IMAGES.includes(image))) throw new RuntimeError(`runtime.image names an image the verifier does not run code in. Name the runtime instead: ${RUNTIME_NAMES.join(', ')}.`);
  const chosen = name || (image ? RUNTIME_NAMES.find((n) => RUNTIMES[n].image === image) : DEFAULT_RUNTIME);
  if (image && RUNTIMES[chosen].image !== image) throw new RuntimeError(`runtime.image is not the image of the runtime "${chosen}". Leave runtime.image out.`);
  return RUNTIMES[chosen];
}
