// Turns what a client sent into values the rest of the code can trust, or says what is wrong.

/** Thrown when the client sent something the service cannot use. The message is shown to the client. */
export class InputError extends Error {}

const WHOLE_FROM_ONE = /^[1-9]\d{0,8}$/;
const MAX_NAME_LENGTH = 200;

function readWholeNumber(searchParams, name, fallback) {
  const values = searchParams.getAll(name);
  if (values.length === 0) return fallback;
  if (values.length > 1) throw new InputError(`${name} was given more than once. Send it one time.`);
  if (!WHOLE_FROM_ONE.test(values[0])) throw new InputError(`${name} must be a whole number from 1 upward.`);
  return Number(values[0]);
}

/**
 * @param {URLSearchParams} searchParams
 * @param {{ defaultPageSize: number, maxPageSize: number }} config
 * @returns {{ page: number, pageSize: number }}
 */
export function parsePageQuery(searchParams, config) {
  const page = readWholeNumber(searchParams, 'page', 1);
  const pageSize = readWholeNumber(searchParams, 'pageSize', config.defaultPageSize);
  if (pageSize > config.maxPageSize) throw new InputError(`pageSize must be ${config.maxPageSize} or less.`);
  return { page, pageSize };
}

/**
 * @param {string} body the request body as text
 * @returns {{ name: string }}
 */
export function parseNewItem(body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new InputError('The body must be JSON.');
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new InputError('The body must be a JSON object.');
  if (typeof data.name !== 'string' || data.name.trim() === '') throw new InputError('name is required and must be text.');
  const name = data.name.trim();
  if (name.length > MAX_NAME_LENGTH) throw new InputError(`name must be ${MAX_NAME_LENGTH} characters or fewer.`);
  return { name };
}
