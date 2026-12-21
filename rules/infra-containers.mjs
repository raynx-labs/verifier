// Infrastructure rules for Dockerfiles, Compose files and shell scripts.
// Everything here reads text. Nothing is built, started or run.

import { defineRule } from '../lib/engine.mjs';
import { parseImage } from '../lib/k8s.mjs';
import { tryParseYaml, yentries, yentry, yget, yitems } from '../lib/yaml.mjs';
import { fitTitle } from './infra-cluster-ci.mjs';

/** defineRule, with every per-finding title kept to one line. */
function rule(spec) {
  return defineRule({
    ...spec,
    check(ctx) {
      return spec.check({ ...ctx, report: (finding) => ctx.report(typeof finding.title === 'string' ? { ...finding, title: fitTitle(finding.title) } : finding) });
    },
  });
}

const clip = (text, max = 40) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

// ---------------------------------------------------------------------------------------------
// Reading a Dockerfile

/**
 * The instructions of a Dockerfile, with continuation lines joined and comments dropped.
 * @returns {{ op: string, args: string, line: number, endLine: number, stage: number }[]}
 */
export function dockerInstructions(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let stage = -1;
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (current === null) {
      if (/^\s*(#|$)/.test(raw)) continue;
      const m = /^\s*([A-Za-z]+)\s*(.*)$/.exec(raw);
      if (!m) continue;
      current = { op: m[1].toUpperCase(), args: m[2], line: i + 1, endLine: i + 1 };
    } else {
      if (/^\s*#/.test(raw)) continue;
      current.args += ` ${raw.trim()}`;
      current.endLine = i + 1;
    }
    if (/\\\s*$/.test(current.args)) {
      current.args = current.args.replace(/\s*\\\s*$/, '');
      continue;
    }
    if (current.op === 'FROM') stage++;
    current.args = current.args.trim();
    out.push({ ...current, stage: Math.max(0, stage) });
    current = null;
  }
  if (current) out.push({ ...current, args: current.args.trim(), stage: Math.max(0, stage) });
  return out;
}

/** FROM args: the image and the stage name, flags such as --platform removed. */
function fromParts(args) {
  const words = args.split(/\s+/).filter((w) => !w.startsWith('--'));
  const as = words.findIndex((w) => w.toLowerCase() === 'as');
  return { image: words[0] ?? '', name: as !== -1 ? (words[as + 1] ?? '').toLowerCase() : '' };
}

/** Sources of a COPY or ADD, flags removed. JSON form is read too. */
function copySources(args) {
  const rest = args.replace(/^(?:--[\w-]+(?:=\S+)?\s+)+/, '');
  let words;
  if (rest.startsWith('[')) {
    try {
      words = JSON.parse(rest);
    } catch {
      return [];
    }
  } else words = rest.split(/\s+/);
  return words.slice(0, -1);
}

const SECRET_NAME = /(?:^|_)(?:PASS|PASSWORD|PASSWD|PWD|SECRET|TOKEN|API_?KEY|APIKEY|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_?SECRET|AUTH)(?:_|$)/i;
const NOT_A_SECRET = /(?:_FILE|_PATH|_DIR|_URL|_URI|_HOST|_PORT|_TTL|_EXPIRY|_EXPIRES(?:_IN)?|_LENGTH|_HEADER|_NAME|_ID|_ENABLED|_REQUIRED)$/i;
/** True for a variable name that holds a secret and a value written out in the file. */
function secretAssignment(key, value) {
  if (!SECRET_NAME.test(key) || NOT_A_SECRET.test(key)) return false;
  const v = String(value ?? '').trim().replace(/^["']|["']$/g, '');
  if (v === '' || v.startsWith('$') || /^<[^>]*>$/.test(v) || /^(?:true|false|null|none)$/i.test(v)) return false;
  return true;
}

/** KEY=value pairs of an ENV or ARG line. "ENV KEY value" is the old one-pair form. */
function assignments(op, args) {
  const pairs = [];
  if (op === 'ENV' && !/^\S+=/.test(args)) {
    const m = /^(\S+)\s+(.*)$/.exec(args);
    if (m) pairs.push([m[1], m[2]]);
    return pairs;
  }
  for (const m of args.matchAll(/([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|'[^']*'|\S*)/g)) pairs.push([m[1], m[2]]);
  return pairs;
}

const DOCKERFILE = `FROM node:20.11-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
USER node
EXPOSE 8080
CMD ["node", "src/server.mjs"]
`;
const IGNORE = 'node_modules\n.git\n.env\n';

// ---------------------------------------------------------------------------------------------
// Dockerfile rules

const dockerfileRunsAsRoot = rule({
  id: 'infra.dockerfile-runs-as-root',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'The image runs its program as the root user',
  why: 'Without a USER line the container starts as root. A flaw in the program then gives an attacker full control of the container and an easier path to the machine it runs on.',
  fix: 'Add a USER line after the last install step, for example USER node in a Node image, or create a user with adduser and switch to it.',
  langs: ['dockerfile'],
  doesNotCatch: 'Images whose base already runs as another user (scratch, distroless nonroot images), and a user chosen at run time by Compose or Kubernetes.',
  examples: {
    bad: { files: { Dockerfile: DOCKERFILE.replace('USER node\n', ''), '.dockerignore': IGNORE } },
    good: { files: { Dockerfile: DOCKERFILE, '.dockerignore': IGNORE } },
    more: [
      { name: 'switches back to root at the end', expect: 1, files: { Dockerfile: `${DOCKERFILE}USER root\n` } },
      { name: 'a build stage as root and a final stage with a user', expect: 0, files: { Dockerfile: `FROM node:20.11 AS build\nRUN npm ci\n${DOCKERFILE}` } },
      { name: 'a distroless nonroot base', expect: 0, files: { Dockerfile: 'FROM gcr.io/distroless/nodejs20-debian12:nonroot\nCOPY app /app\nCMD ["/app/server.js"]\n' } },
      { name: 'a numeric user', expect: 0, files: { Dockerfile: DOCKERFILE.replace('USER node', 'USER 10001:10001') } },
    ],
  },
  check(ctx) {
    const steps = dockerInstructions(ctx.file.text);
    const froms = steps.filter((s) => s.op === 'FROM');
    if (froms.length === 0) return;
    const last = froms[froms.length - 1];
    const base = fromParts(last.args).image.toLowerCase();
    if (base === 'scratch' || /nonroot|rootless/.test(base)) return;
    const users = steps.filter((s) => s.op === 'USER' && s.stage === last.stage);
    const final = users[users.length - 1];
    if (!final) {
      ctx.report({ line: last.line, evidence: `FROM ${last.args}`, title: 'The final stage of this image has no USER line, so it runs as root' });
      return;
    }
    const who = final.args.split(':')[0].trim().toLowerCase();
    if (who === 'root' || who === '0') ctx.report({ line: final.line, evidence: `USER ${final.args}`, title: 'The image switches to the root user in its final stage' });
  },
});

const dockerfileUnpinnedBase = rule({
  id: 'infra.dockerfile-unpinned-base',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'A base image has no fixed version',
  why: 'With no tag, or the tag latest, each build takes whatever was published last. The same Dockerfile then builds a different image next week, and a working build can break without any change of yours.',
  fix: 'Name the version in the FROM line, for example node:20.11-bookworm-slim, or pin the image by its digest.',
  langs: ['dockerfile'],
  doesNotCatch: 'Tags that move, such as node:20 or alpine:3, and images named through a build argument.',
  examples: {
    bad: { files: { Dockerfile: DOCKERFILE.replace('node:20.11-bookworm-slim', 'node:latest') } },
    good: { files: { Dockerfile: DOCKERFILE } },
    more: [
      { name: 'no tag at all', expect: 1, files: { Dockerfile: DOCKERFILE.replace('node:20.11-bookworm-slim', 'node') } },
      { name: 'a stage built earlier in the file', expect: 0, files: { Dockerfile: 'FROM node:20.11 AS deps\nRUN npm ci\nFROM deps\nCMD ["node", "x.js"]\n' } },
      { name: 'scratch', expect: 0, files: { Dockerfile: 'FROM golang:1.22 AS build\nRUN go build -o /app\nFROM scratch\nCOPY --from=build /app /app\n' } },
      { name: 'from a build argument', expect: 0, files: { Dockerfile: 'ARG BASE=node:20.11\nFROM ${BASE}\n' } },
      { name: 'pinned by digest', expect: 0, files: { Dockerfile: `FROM node@sha256:${'ab12'.repeat(16)}\n` } },
    ],
  },
  check(ctx) {
    const stages = new Set();
    for (const step of dockerInstructions(ctx.file.text)) {
      if (step.op !== 'FROM') continue;
      const { image, name } = fromParts(step.args);
      const parsed = parseImage(image);
      const lower = image.toLowerCase();
      const earlierStage = stages.has(lower);
      if (name) stages.add(name);
      if (!parsed || parsed.templated || image.includes('$') || parsed.digest || lower === 'scratch' || earlierStage) continue;
      if (parsed.tag !== '' && parsed.tag !== 'latest') continue;
      ctx.report({ line: step.line, evidence: `FROM ${step.args}`, title: parsed.tag === 'latest' ? `The base image ${clip(parsed.name)} uses the tag latest` : `The base image ${clip(parsed.name)} has no tag` });
    }
  },
});

const dockerfileSecretInImage = rule({
  id: 'infra.dockerfile-secret-in-image',
  category: 'infra',
  severity: 'major',
  blocking: true,
  title: 'A password or key is written into the image',
  why: 'ENV and ARG values are stored in the image and shown by docker history and docker inspect. Anyone who can pull the image can read the secret, and it stays in every copy of it.',
  fix: 'Remove the value from the Dockerfile. Pass it when the container starts (an environment variable or a mounted secret), or use a build secret with RUN --mount=type=secret.',
  langs: ['dockerfile'],
  doesNotCatch: 'Secrets inside RUN commands or copied files (the secret scan reads those), and values that come from a variable.',
  examples: {
    bad: { files: { Dockerfile: DOCKERFILE.replace('WORKDIR /app\n', 'WORKDIR /app\nENV DB_PASSWORD=hunter2-prod\n') } },
    good: { files: { Dockerfile: DOCKERFILE.replace('WORKDIR /app\n', 'WORKDIR /app\nENV DB_PASSWORD_FILE=/run/secrets/db_password\nARG NPM_TOKEN\n') } },
    more: [
      { name: 'an ARG with a default value', expect: 1, files: { Dockerfile: 'FROM node:20.11\nARG API_KEY=sk_live_example_123\n' } },
      { name: 'the old ENV form', expect: 1, files: { Dockerfile: 'FROM node:20.11\nENV JWT_SECRET supersecretvalue\n' } },
      { name: 'a value taken from a build argument', expect: 0, files: { Dockerfile: 'FROM node:20.11\nARG TOKEN\nENV SERVICE_TOKEN=$TOKEN\n' } },
      { name: 'a token lifetime is not a secret', expect: 0, files: { Dockerfile: 'FROM node:20.11\nENV TOKEN_TTL=3600 SESSION_SECRET_FILE=/run/secrets/s\n' } },
    ],
  },
  check(ctx) {
    for (const step of dockerInstructions(ctx.file.text)) {
      if (step.op !== 'ENV' && step.op !== 'ARG') continue;
      for (const [key, value] of assignments(step.op, step.args)) {
        if (!secretAssignment(key, value)) continue;
        // The value is never quoted in the report: only its name.
        ctx.report({ line: step.line, endLine: step.endLine, evidence: `${step.op} ${key}=...`, title: `${step.op} ${clip(key)} puts a secret value into the image` });
      }
    }
  },
});

const dockerfileNoDockerignore = rule({
  id: 'infra.dockerfile-no-dockerignore',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'The whole folder is copied into the image and there is no .dockerignore',
  why: 'COPY . copies everything in the build folder, including .env files, the .git folder and node_modules. Secrets end up inside the image and the build gets slow and large.',
  fix: 'Add a .dockerignore next to the Dockerfile that leaves out .git, .env files, node_modules and build output, or copy only the folders the image needs.',
  langs: ['dockerfile'],
  doesNotCatch: 'A build whose context is another folder than the one the Dockerfile is in, as set in Compose or on the command line.',
  examples: {
    bad: { files: { Dockerfile: DOCKERFILE.replace('COPY src ./src', 'COPY . .') } },
    good: { files: { Dockerfile: DOCKERFILE.replace('COPY src ./src', 'COPY . .'), '.dockerignore': IGNORE } },
    more: [
      { name: 'only named folders are copied', expect: 0, files: { Dockerfile: DOCKERFILE } },
      { name: 'a Dockerfile in a sub folder with its own ignore file', expect: 0, files: { 'api/Dockerfile': 'FROM node:20.11\nCOPY . /app\n', 'api/.dockerignore': IGNORE } },
      { name: 'an ignore file named after the Dockerfile', expect: 0, files: { 'docker/api.Dockerfile': 'FROM node:20.11\nCOPY . /app\n', 'docker/api.Dockerfile.dockerignore': IGNORE } },
    ],
  },
  check(ctx) {
    const dir = ctx.file.path.includes('/') ? ctx.file.path.slice(0, ctx.file.path.lastIndexOf('/') + 1) : '';
    if (ctx.project.has(`${dir}.dockerignore`) || ctx.project.has(`${ctx.file.path}.dockerignore`) || ctx.project.has('.dockerignore')) return;
    const step = dockerInstructions(ctx.file.text).find((s) => (s.op === 'COPY' || s.op === 'ADD') && !/--from=/.test(s.args) && copySources(s.args).some((src) => src === '.' || src === './' || src === './.'));
    if (step) ctx.report({ line: step.line, evidence: `${step.op} ${step.args}`, title: 'This COPY takes the whole build folder, and no .dockerignore leaves anything out' });
  },
});

const dockerfileAddUrl = rule({
  id: 'infra.dockerfile-add-url',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'A file is downloaded with ADD and nothing checks what arrived',
  why: 'ADD with a web address fetches whatever the server returns at build time. If the file changes or the download is tampered with, the image changes without anyone noticing.',
  fix: 'Add --checksum=sha256:<hash> to the ADD line, or download with curl in a RUN step and compare the hash before using the file.',
  langs: ['dockerfile'],
  doesNotCatch: 'Downloads in RUN steps, and ADD of a Git repository at a fixed commit.',
  examples: {
    bad: { files: { Dockerfile: 'FROM node:20.11\nADD https://example.org/tool.tar.gz /opt/\nUSER node\n' } },
    good: { files: { Dockerfile: `FROM node:20.11\nADD --checksum=sha256:${'ab12'.repeat(16)} https://example.org/tool.tar.gz /opt/\nUSER node\n` } },
  },
  check(ctx) {
    for (const step of dockerInstructions(ctx.file.text)) {
      if (step.op !== 'ADD' || /--checksum=/.test(step.args)) continue;
      if (copySources(step.args).some((src) => /^https?:\/\//i.test(src))) ctx.report({ line: step.line, evidence: `ADD ${step.args}`, title: 'ADD downloads a file without a checksum' });
    }
  },
});

const INSTALL = /\b(?:npm\s+(?:ci|install|i)\b|yarn(?:\s+install)?\s*(?:$|&&|--)|pnpm\s+(?:install|i)\b|pip3?\s+install\s+(?:[^&|;]*\s)?-r\b|poetry\s+install\b|bundle\s+install\b|go\s+mod\s+download\b)/;
const MANIFEST = /(?:^|\/)(?:package(?:-lock)?\.json|package\*\.json|yarn\.lock|pnpm-lock\.yaml|requirements[\w.-]*\.txt|pyproject\.toml|poetry\.lock|Gemfile(?:\.lock)?|go\.(?:mod|sum))$/;

const dockerfileCopyBeforeInstall = rule({
  id: 'infra.dockerfile-copy-before-install',
  category: 'infra',
  severity: 'suggestion',
  blocking: false,
  title: 'All the code is copied before the dependencies are installed',
  why: 'Docker reuses a step only when nothing it depends on changed. With the whole folder copied first, any edit to any file reinstalls every dependency on the next build.',
  fix: 'Copy the dependency files first (package.json and package-lock.json, or requirements.txt), run the install, and copy the rest of the code after that.',
  langs: ['dockerfile'],
  doesNotCatch: 'Installs in another stage than the copy, and package managers not listed here.',
  examples: {
    bad: { files: { Dockerfile: 'FROM node:20.11\nWORKDIR /app\nCOPY . .\nRUN npm ci\nUSER node\n', '.dockerignore': IGNORE } },
    good: { files: { Dockerfile: DOCKERFILE } },
    more: [
      { name: 'the dependency files come first, then everything', expect: 0, files: { Dockerfile: 'FROM python:3.12.1\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY . .\n' } },
      { name: 'pip after copying everything', expect: 1, files: { Dockerfile: 'FROM python:3.12.1\nCOPY . .\nRUN pip install --no-cache-dir -r requirements.txt\n' } },
    ],
  },
  check(ctx) {
    const steps = dockerInstructions(ctx.file.text);
    const seen = new Map();
    for (const step of steps) {
      const state = seen.get(step.stage) ?? { manifest: false, all: null };
      seen.set(step.stage, state);
      if (step.op === 'COPY' && !/--from=/.test(step.args)) {
        const sources = copySources(step.args);
        if (sources.some((s) => MANIFEST.test(s))) state.manifest = true;
        if (!state.all && sources.some((s) => s === '.' || s === './')) state.all = step;
      }
      if (step.op === 'RUN' && INSTALL.test(step.args) && state.all && !state.manifest) {
        ctx.report({ line: state.all.line, endLine: step.endLine, evidence: `${state.all.op} ${state.all.args} ... RUN ${step.args}`, title: 'Dependencies are installed after the whole folder is copied' });
        state.manifest = true;
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// Compose

function composeServices(file) {
  const docs = tryParseYaml(file.text);
  if (!docs) return [];
  const out = [];
  for (const doc of docs) for (const entry of yentries(yget(doc, 'services'))) out.push({ name: entry.key, line: entry.line, node: entry.value });
  return out;
}

const scalarText = (node) => (node?.kind === 'scalar' ? String(node.value ?? '') : '');

const COMPOSE = `services:
  api:
    build: .
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DATABASE_URL: postgres://app:\${DB_PASSWORD}@db:5432/app
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16.2
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "app"]
      interval: 5s
`;

const composeHostAccess = rule({
  id: 'infra.compose-host-access',
  category: 'infra',
  severity: 'major',
  blocking: true,
  title: 'A Compose service is given control of the host machine',
  why: 'privileged mode, the host network or process list, and a mount of the Docker socket each let the container act as the machine it runs on. A flaw in that service becomes a flaw in the whole machine.',
  fix: 'Remove the setting. If the service needs one ability, add that single capability with cap_add, and talk to other services over the Compose network.',
  langs: ['compose'],
  doesNotCatch: 'Capabilities other than ALL, SYS_ADMIN and NET_ADMIN, and bind mounts of ordinary project folders.',
  examples: {
    bad: { files: { 'compose.yaml': COMPOSE.replace('    build: .\n', '    build: .\n    privileged: true\n') } },
    good: { files: { 'compose.yaml': COMPOSE } },
    more: [
      { name: 'the Docker socket is mounted', expect: 1, files: { 'compose.yaml': COMPOSE.replace('    build: .\n', '    build: .\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n') } },
      { name: 'the host network', expect: 1, files: { 'docker-compose.yml': COMPOSE.replace('    build: .\n', '    build: .\n    network_mode: host\n') } },
      { name: 'SYS_ADMIN capability', expect: 1, files: { 'compose.yaml': COMPOSE.replace('    build: .\n', '    build: .\n    cap_add: [SYS_ADMIN]\n') } },
      { name: 'a project folder mounted', expect: 0, files: { 'compose.yaml': COMPOSE.replace('    build: .\n', '    build: .\n    volumes:\n      - ./data:/data\n') } },
    ],
  },
  check(ctx) {
    for (const service of composeServices(ctx.file)) {
      const say = (entry, what) => ctx.report({ line: entry.line, evidence: `${service.name}: ${entry.key}: ${scalarText(entry.value) || yitems(entry.value).map(scalarText).join(', ')}`, title: `The service ${clip(service.name)} ${what}` });
      for (const entry of yentries(service.node)) {
        const value = scalarText(entry.value);
        if (entry.key === 'privileged' && /^true$/i.test(value)) say(entry, 'runs in privileged mode');
        else if (entry.key === 'network_mode' && value === 'host') say(entry, 'uses the host network');
        else if ((entry.key === 'pid' || entry.key === 'ipc' || entry.key === 'userns_mode') && value === 'host') say(entry, `shares the host ${entry.key === 'pid' ? 'process list' : entry.key}`);
        else if (entry.key === 'cap_add' && yitems(entry.value).some((i) => /^(?:CAP_)?(?:ALL|SYS_ADMIN|NET_ADMIN)$/i.test(scalarText(i)))) say(entry, 'is given a capability that controls the host');
        else if (entry.key === 'volumes') {
          for (const item of yitems(entry.value)) {
            const source = item.kind === 'map' ? scalarText(yget(item, 'source')) : scalarText(item).split(':')[0];
            if (/^\/var\/run\/docker\.sock$|^\/run\/docker\.sock$|^\/$|^\/(?:etc|proc|sys|root)(?:\/|$)/.test(source)) {
              const what = source === '/' ? 'the whole host disk' : source.includes('docker.sock') ? 'the Docker socket' : `the host folder ${source}`;
              ctx.report({ line: item.line, evidence: `${service.name}: ${scalarText(item) || source}`, title: `The service ${clip(service.name)} mounts ${what}` });
            }
          }
        }
      }
    }
  },
});

const composeSecretInEnvironment = rule({
  id: 'infra.compose-secret-in-environment',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'A password is written out in the Compose file',
  why: 'The Compose file is committed, so every reader of the repository has the password. The same value tends to be reused when the file is copied to a real server.',
  fix: 'Write the value as a variable, for example POSTGRES_PASSWORD: ${DB_PASSWORD}, and keep the real value in a .env file that Git ignores, with a .env.example that shows the names.',
  langs: ['compose'],
  doesNotCatch: 'Passwords inside connection strings, and values in env_file files (the secret scan reads those).',
  examples: {
    bad: { files: { 'compose.yaml': COMPOSE.replace('POSTGRES_PASSWORD: ${DB_PASSWORD}', 'POSTGRES_PASSWORD: supersecret') } },
    good: { files: { 'compose.yaml': COMPOSE } },
    more: [
      { name: 'the list form', expect: 1, files: { 'compose.yaml': 'services:\n  api:\n    image: shop/api:1.2.0\n    environment:\n      - JWT_SECRET=abc123def456\n' } },
      { name: 'a variable with a default', expect: 0, files: { 'compose.yaml': 'services:\n  api:\n    image: shop/api:1.2.0\n    environment:\n      - JWT_SECRET=${JWT_SECRET:-}\n' } },
      { name: 'a name that is not a secret', expect: 0, files: { 'compose.yaml': 'services:\n  api:\n    image: shop/api:1.2.0\n    environment:\n      TOKEN_TTL: "3600"\n      POSTGRES_PASSWORD_FILE: /run/secrets/db\n' } },
    ],
  },
  check(ctx) {
    for (const service of composeServices(ctx.file)) {
      const env = yget(service.node, 'environment');
      const pairs = env?.kind === 'map'
        ? yentries(env).map((e) => ({ key: e.key, value: scalarText(e.value), line: e.line }))
        : yitems(env).map((i) => {
          const text = scalarText(i);
          const at = text.indexOf('=');
          return { key: at === -1 ? text : text.slice(0, at), value: at === -1 ? '' : text.slice(at + 1), line: i.line };
        });
      for (const pair of pairs) {
        if (!secretAssignment(pair.key, pair.value)) continue;
        ctx.report({ line: pair.line, evidence: `${service.name}: ${pair.key}=...`, title: `The service ${clip(service.name)} has ${clip(pair.key)} written out in the file` });
      }
    }
  },
});

const composeUnpinnedImage = rule({
  id: 'infra.compose-unpinned-image',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'A Compose service uses an image with no fixed version',
  why: 'With no tag, or the tag latest, each machine pulls whatever was published last. The setup that works for you today can start a different database version for the next person.',
  fix: 'Write the version after the image name, for example postgres:16.2 or redis:7.2.4.',
  langs: ['compose'],
  doesNotCatch: 'Tags that move, such as postgres:16, and images named through a variable.',
  examples: {
    bad: { files: { 'compose.yaml': COMPOSE.replace('postgres:16.2', 'postgres') } },
    good: { files: { 'compose.yaml': COMPOSE } },
    more: [
      { name: 'latest', expect: 1, files: { 'compose.yaml': COMPOSE.replace('postgres:16.2', 'postgres:latest') } },
      { name: 'from a variable', expect: 0, files: { 'compose.yaml': COMPOSE.replace('postgres:16.2', 'postgres:${PG_VERSION}') } },
      { name: 'an image built here and named', expect: 0, files: { 'compose.yaml': 'services:\n  api:\n    build: .\n    image: shop-api\n' } },
    ],
  },
  check(ctx) {
    for (const service of composeServices(ctx.file)) {
      if (yentry(service.node, 'build')) continue;
      const entry = yentry(service.node, 'image');
      const image = parseImage(scalarText(entry?.value));
      if (!image || image.templated || image.digest || (image.tag !== '' && image.tag !== 'latest')) continue;
      ctx.report({ line: entry.line, evidence: `${service.name}: image: ${scalarText(entry.value)}`, title: `The service ${clip(service.name)} uses ${image.tag === 'latest' ? 'the tag latest' : 'an image with no tag'}` });
    }
  },
});

const composeHealthyWithoutHealthcheck = rule({
  id: 'infra.compose-healthy-without-healthcheck',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A service waits for another one to be healthy, and that one has no health check',
  why: 'condition: service_healthy waits for a health check to pass. Without a health check on the other service, Compose cannot start the stack, or starts it before the dependency is ready.',
  fix: 'Add a healthcheck block to the service that is waited for, for example pg_isready for Postgres or redis-cli ping for Redis.',
  langs: ['compose'],
  doesNotCatch: 'Published images that define a HEALTHCHECK of their own, which few do. When the service is built here, its Dockerfile is read for one.',
  examples: {
    bad: { files: { 'compose.yaml': COMPOSE.replace(/ {4}healthcheck:\n.*\n.*\n/, '') } },
    good: { files: { 'compose.yaml': COMPOSE } },
    more: [
      { name: 'the waited service is built from a Dockerfile with a HEALTHCHECK', expect: 0, files: { 'compose.yaml': 'services:\n  api:\n    image: shop/api:1.0.0\n    depends_on:\n      worker:\n        condition: service_healthy\n  worker:\n    build: ./worker\n', 'worker/Dockerfile': 'FROM node:20.11\nHEALTHCHECK CMD node health.js\nUSER node\n' } },
      { name: 'only waits for the start', expect: 0, files: { 'compose.yaml': 'services:\n  api:\n    image: shop/api:1.0.0\n    depends_on:\n      db:\n        condition: service_started\n  db:\n    image: postgres:16.2\n' } },
    ],
  },
  check(ctx) {
    const services = composeServices(ctx.file);
    const byName = new Map(services.map((s) => [s.name, s]));
    const dir = ctx.file.path.includes('/') ? ctx.file.path.slice(0, ctx.file.path.lastIndexOf('/') + 1) : '';
    const hasOwnCheck = (service) => {
      if (yentry(service.node, 'healthcheck')) return true;
      const build = yget(service.node, 'build');
      if (!build) return false;
      const context = (build.kind === 'scalar' ? scalarText(build) : scalarText(yget(build, 'context')) || '.').replace(/^\.\/?/, '').replace(/\/$/, '');
      const dockerfile = build.kind === 'map' && scalarText(yget(build, 'dockerfile')) ? scalarText(yget(build, 'dockerfile')) : 'Dockerfile';
      const path = `${dir}${context ? `${context}/` : ''}${dockerfile}`;
      const text = ctx.project.read(path);
      // A Dockerfile that is not in the repository cannot be read: give it the benefit of the doubt.
      return text === null || /^\s*HEALTHCHECK\s+(?!NONE)/im.test(text);
    };
    for (const service of services) {
      for (const entry of yentries(yget(service.node, 'depends_on'))) {
        if (scalarText(yget(entry.value, 'condition')) !== 'service_healthy') continue;
        const target = byName.get(entry.key);
        if (!target || hasOwnCheck(target)) continue;
        ctx.report({ line: entry.line, evidence: `${service.name}: depends_on: ${entry.key}: condition: service_healthy`, title: `${clip(service.name)} waits for ${clip(entry.key)} to be healthy, and ${clip(entry.key)} has no health check` });
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// Shell

/** Lines of a shell script with comments and blank lines removed, keeping line numbers. */
function shellLines(text) {
  return String(text).split(/\r?\n/).map((raw, i) => ({ line: i + 1, raw, code: raw.replace(/(^|\s)#.*$/, '').trim() })).filter((l) => l.code !== '');
}

const ERREXIT = /^\s*set\s+(?:-[a-zA-Z]*e[a-zA-Z]*\b|.*-o\s+errexit\b)/m;
const NOUNSET = /^\s*set\s+(?:-[a-zA-Z]*u[a-zA-Z]*\b|.*-o\s+nounset\b)/m;
const MANUAL_ERRORS = /\|\|\s*(?:exit|return)\b|\$\?/;
const shebangHas = (text, letter) => new RegExp(`^#!.*\\s-[a-zA-Z]*${letter}`).test(String(text).split('\n')[0]);

const shellNoErrorExit = rule({
  id: 'infra.shell-no-error-exit',
  category: 'infra',
  severity: 'minor',
  blocking: false,
  title: 'The script keeps going after a command fails',
  why: 'A shell script runs the next line even when the one before failed. A failed build or download is then followed by steps that act on missing files, and the script can still end with success.',
  fix: 'Put set -euo pipefail near the top of the script (set -eu for plain sh), and handle the commands that may fail on purpose with || true.',
  langs: ['shell'],
  doesNotCatch: 'Scripts of two commands or fewer, and scripts that handle failures themselves anywhere (|| exit, || return or a check of $?), even when some steps are left unchecked.',
  examples: {
    bad: { files: { 'scripts/deploy.sh': '#!/bin/bash\nnpm ci\nnpm run build\ncp -r dist /srv/app\n' } },
    good: { files: { 'scripts/deploy.sh': '#!/bin/bash\nset -euo pipefail\nnpm ci\nnpm run build\ncp -r dist /srv/app\n' } },
    more: [
      { name: 'errexit in the shebang', expect: 0, files: { 'run.sh': '#!/bin/sh -e\nnpm ci\nnpm test\nnpm run build\n' } },
      { name: 'set -o errexit', expect: 0, files: { 'run.sh': '#!/bin/bash\nset -o errexit\nnpm ci\nnpm test\nnpm run build\n' } },
      { name: 'a script that handles failures itself', expect: 0, files: { '.githooks/pre-push': '#!/bin/sh\nnpm run lint || exit 1\nnpm test || exit 1\nnode qc/check.mjs\n' } },
      { name: 'a two line script', expect: 0, files: { 'run.sh': '#!/bin/sh\nexec node server.js\n' } },
    ],
  },
  check(ctx) {
    const text = ctx.file.text;
    if (shebangHas(text, 'e') || ERREXIT.test(text) || MANUAL_ERRORS.test(text)) return;
    const commands = shellLines(text).filter((l) => !l.raw.startsWith('#!') && !/^(?:then|else|fi|do|done|esac|\{|\}|;;|[\w-]+\s*\(\)\s*\{?)$/.test(l.code));
    if (commands.length < 3) return;
    ctx.report({ line: commands[0].line, evidence: commands[0].raw, title: 'This script has no set -e, so it carries on after a failed command' });
  },
});

const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:ba|z|da|k)?sh\b/;

const shellPipeToShell = rule({
  id: 'infra.shell-pipe-to-shell',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A script downloaded from the internet is run without being checked',
  why: 'curl piped into sh runs whatever the server sends at that moment. If the address is taken over or the download is cut short, the build or the machine runs someone else\'s commands.',
  fix: 'Download the script to a file, compare its SHA-256 with a value you wrote down, and run it only when they match. Better still, install the tool from a package with a fixed version.',
  langs: ['shell', 'dockerfile'],
  doesNotCatch: 'Downloads that are saved and checked before they run, and the same pattern inside workflow files.',
  examples: {
    bad: { files: { 'scripts/setup.sh': '#!/bin/sh\nset -eu\ncurl -fsSL https://get.example.dev/install.sh | sh\n' } },
    good: { files: { 'scripts/setup.sh': '#!/bin/sh\nset -eu\ncurl -fsSLo install.sh https://get.example.dev/install.sh\necho "ab12  install.sh" | sha256sum -c -\nsh install.sh\n' } },
    more: [
      { name: 'in a Dockerfile', expect: 1, files: { Dockerfile: 'FROM debian:12.5\nRUN curl -sL https://deb.example.dev/setup | bash -\nUSER app\n' } },
      { name: 'with sudo', expect: 1, files: { 'install.sh': '#!/bin/sh\nset -e\nwget -qO- https://example.dev/i | sudo -E bash\n' } },
    ],
  },
  check(ctx) {
    if (ctx.file.lang === 'dockerfile') {
      for (const step of dockerInstructions(ctx.file.text)) if (step.op === 'RUN' && PIPE_TO_SHELL.test(step.args)) ctx.report({ line: step.line, endLine: step.endLine, evidence: `RUN ${step.args}`, title: 'A RUN step pipes a download straight into a shell' });
      return;
    }
    for (const l of shellLines(ctx.file.text)) if (PIPE_TO_SHELL.test(l.code)) ctx.report({ line: l.line, evidence: l.raw, title: 'A download is piped straight into a shell' });
  },
});

const RM_VAR = /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+|--recursive\s+)(?:-\S+\s+)*"?\$\{?([A-Za-z_]\w*|[1-9])\}?"?\//;

const shellUnguardedRm = rule({
  id: 'infra.shell-unguarded-rm',
  category: 'infra',
  severity: 'major',
  blocking: false,
  title: 'A recursive delete starts with a variable that may be empty',
  why: 'If the variable is empty, rm -rf "$DIR/" becomes rm -rf "/", and the script deletes from the root of the disk. A missing argument or a typing mistake in the name is enough.',
  fix: 'Write ${DIR:?} instead of $DIR in the rm command, so the script stops when the variable is empty, or add set -u near the top.',
  langs: ['shell'],
  doesNotCatch: 'Variables the script sets itself before the delete, and deletes inside functions whose arguments are checked elsewhere.',
  examples: {
    bad: { files: { 'scripts/clean.sh': '#!/bin/bash\nset -e\nrm -rf "$BUILD_DIR/"*\n' } },
    good: { files: { 'scripts/clean.sh': '#!/bin/bash\nset -e\nrm -rf "${BUILD_DIR:?}/"*\n' } },
    more: [
      { name: 'set -u is on', expect: 0, files: { 'clean.sh': '#!/bin/bash\nset -euo pipefail\nrm -rf "$BUILD_DIR/cache"\n' } },
      { name: 'the variable is set in the script', expect: 0, files: { 'clean.sh': '#!/bin/sh\nset -e\nOUT=$(mktemp -d)\nrm -rf "$OUT/"\n' } },
      { name: 'a positional argument', expect: 1, files: { 'clean.sh': '#!/bin/sh\nset -e\nrm -rf $1/*\n' } },
    ],
  },
  check(ctx) {
    const text = ctx.file.text;
    if (shebangHas(text, 'u') || NOUNSET.test(text)) return;
    for (const l of shellLines(text)) {
      const m = RM_VAR.exec(l.code);
      if (!m) continue;
      const name = m[1];
      if (!/^[1-9]$/.test(name) && new RegExp(`(?:^|[\\s;&(]|\\b(?:local|export|readonly|declare)\\s+)${name}=`, 'm').test(text)) continue;
      ctx.report({ line: l.line, evidence: l.raw, title: `rm -rf starts with $${name}, which deletes from the root of the disk if it is empty` });
    }
  },
});

export default [
  dockerfileRunsAsRoot, dockerfileUnpinnedBase, dockerfileSecretInImage, dockerfileNoDockerignore, dockerfileAddUrl, dockerfileCopyBeforeInstall,
  composeHostAccess, composeSecretInEnvironment, composeUnpinnedImage, composeHealthyWithoutHealthcheck,
  shellNoErrorExit, shellPipeToShell, shellUnguardedRm,
];
