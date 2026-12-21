// What the service can do with items: read one page, add one item. It knows nothing about HTTP.

async function readPage(inventory, page, pageSize) {
  const { items, total } = await inventory.listPage({ offset: (page - 1) * pageSize, limit: pageSize });
  return { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
}

/**
 * @param {{ inventory: { listPage: Function, insert: Function }, cache: { get: Function, clear: Function } }} dependencies
 */
export function createItemsService({ inventory, cache }) {
  return {
    /** @returns {Promise<{ page: object, fromCache: boolean }>} */
    async listPage({ page, pageSize }) {
      const { value, hit } = await cache.get(`${page}:${pageSize}`, () => readPage(inventory, page, pageSize));
      return { page: value, fromCache: hit };
    },

    /** Adds an item. Every cached page may now be out of date, so all of them are dropped. */
    async addItem({ name }) {
      const item = await inventory.insert({ name });
      cache.clear();
      return item;
    },
  };
}
