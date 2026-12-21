// Settings. Every limit the task calls configurable is read here and nowhere else.

const DEFAULTS = Object.freeze({
  port: 3000,
  defaultPageSize: 20,
  maxPageSize: 100,
  cacheTtlMs: 30_000,
  maxCachedPages: 500,
  upstreamTimeoutMs: 5_000,
});

const DEFAULT_UPSTREAM_URL = 'http://127.0.0.1:4000';

/** The name of the environment variable behind each setting. */
const VARIABLES = Object.freeze({
  port: 'PORT',
  defaultPageSize: 'PAGE_SIZE_DEFAULT',
  maxPageSize: 'PAGE_SIZE_MAX',
  cacheTtlMs: 'CACHE_TTL_MS',
  maxCachedPages: 'CACHE_MAX_PAGES',
  upstreamTimeoutMs: 'UPSTREAM_TIMEOUT_MS',
});

function isWholeFromOne(value) {
  return Number.isInteger(value) && value >= 1;
}

/**
 * Fills in the defaults and refuses a setting that cannot work.
 * @param {Partial<typeof DEFAULTS> & { upstreamUrl?: string }} [config]
 */
export function withDefaults(config = {}) {
  const settings = { ...DEFAULTS, upstreamUrl: config.upstreamUrl ?? DEFAULT_UPSTREAM_URL };
  for (const key of Object.keys(DEFAULTS)) {
    if (config[key] === undefined) continue;
    if (!isWholeFromOne(config[key])) throw new Error(`The setting ${key} must be a whole number from 1 upward.`);
    settings[key] = config[key];
  }
  if (settings.defaultPageSize > settings.maxPageSize) throw new Error('The setting defaultPageSize must not be larger than maxPageSize.');
  if (!URL.canParse(settings.upstreamUrl)) throw new Error('The setting upstreamUrl must be a full address, for example http://127.0.0.1:4000.');
  return Object.freeze(settings);
}

/**
 * Reads the settings from environment variables. A variable that is missing or empty means the default.
 * @param {Record<string, string | undefined>} environment
 */
export function fromEnvironment(environment) {
  const config = {};
  for (const [key, name] of Object.entries(VARIABLES)) {
    const text = environment[name];
    if (text === undefined || text === '') continue;
    config[key] = Number(text);
  }
  if (environment.UPSTREAM_URL) config.upstreamUrl = environment.UPSTREAM_URL;
  return withDefaults(config);
}
