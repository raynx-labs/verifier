// The only file that talks to the inventory service. The rest of the code sees two functions:
//
//   await inventory.listPage({ offset, limit })  ->  { items, total }
//   await inventory.insert({ name })             ->  the new item { id, name, createdAt }

/** Thrown when the inventory service cannot be reached or does not give a usable answer. */
export class UpstreamError extends Error {}

const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json' });

/**
 * @param {{ baseUrl: string, timeoutMs: number, fetchFn?: typeof fetch }} options
 * `fetchFn` can be replaced in a test.
 */
export function createInventoryClient({ baseUrl, timeoutMs, fetchFn = fetch }) {
  async function call(path, init) {
    let response;
    try {
      response = await fetchFn(new URL(path, baseUrl), { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new UpstreamError('The inventory service could not be reached in time.', { cause: error });
    }
    if (!response.ok) throw new UpstreamError(`The inventory service answered with status ${response.status}.`);
    try {
      return await response.json();
    } catch (error) {
      throw new UpstreamError('The inventory service sent an answer that is not JSON.', { cause: error });
    }
  }

  return {
    async listPage({ offset, limit }) {
      const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
      const data = await call(`/inventory?${query}`, { method: 'GET' });
      if (!Array.isArray(data?.items) || !Number.isInteger(data.total)) throw new UpstreamError('The inventory service sent a page without items or a total.');
      return { items: data.items, total: data.total };
    },

    async insert({ name }) {
      const data = await call('/inventory', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ name }) });
      if (!data?.item) throw new UpstreamError('The inventory service did not send the new item back.');
      return data.item;
    },
  };
}
