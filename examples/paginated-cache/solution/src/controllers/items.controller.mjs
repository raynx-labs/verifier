// Reads the request, calls the service, shapes the answer. No rules about items live here.

import { json } from '../http.mjs';
import { parseNewItem, parsePageQuery } from '../validation.mjs';

/**
 * @param {{ service: { listPage: Function, addItem: Function }, config: { defaultPageSize: number, maxPageSize: number } }} dependencies
 */
export function createItemsController({ service, config }) {
  return {
    async list(searchParams) {
      const query = parsePageQuery(searchParams, config);
      const { page, fromCache } = await service.listPage(query);
      return json(200, page, { 'x-cache': fromCache ? 'hit' : 'miss' });
    },

    async create(body) {
      const item = await service.addItem(parseNewItem(body));
      return json(201, { item });
    },
  };
}
