// Builds the parts and sends each request to the right one. It knows nothing about sockets:
//
//   const app = createApp({ inventory, clock, config });
//   const answer = await app.handle({ method: 'GET', url: '/items?page=2', body: '' });
//   answer  ->  { status, headers, body }

import { createItemsController } from './controllers/items.controller.mjs';
import { errorAnswer, json } from './http.mjs';
import { UpstreamError } from './inventory-client.mjs';
import { createItemsService } from './services/items.service.mjs';
import { createPageCache } from './services/page-cache.mjs';
import { InputError } from './validation.mjs';

const ITEMS_PATH = '/items';
const HEALTH_PATH = '/healthz';
// A request URL has no host. The parser needs one, and it is never used for anything else.
const PARSE_BASE = 'http://app.invalid';

/**
 * @param {{ inventory: { listPage: Function, insert: Function }, clock: { now: () => number },
 *           config: { defaultPageSize: number, maxPageSize: number, cacheTtlMs: number, maxCachedPages: number },
 *           logger?: { error: Function } }} dependencies
 */
export function createApp({ inventory, clock, config, logger = console }) {
  const cache = createPageCache({ clock, ttlMs: config.cacheTtlMs, maxEntries: config.maxCachedPages });
  const service = createItemsService({ inventory, cache });
  const controller = createItemsController({ service, config });

  const routes = new Map([
    ['GET', ({ searchParams }) => controller.list(searchParams)],
    ['POST', ({ body }) => controller.create(body)],
  ]);

  return {
    async handle({ method, url, body = '' }) {
      const { pathname, searchParams } = new URL(url, PARSE_BASE);
      if (pathname === HEALTH_PATH) return json(200, { status: 'ok' });
      if (pathname !== ITEMS_PATH) return errorAnswer(404, 'There is nothing at this address.');
      const route = routes.get(method);
      if (!route) return errorAnswer(405, `${method} is not supported here. Use GET or POST.`);
      try {
        return await route({ searchParams, body });
      } catch (error) {
        if (error instanceof InputError) return errorAnswer(400, error.message);
        if (error instanceof UpstreamError) {
          logger.error('The inventory service failed:', error.message);
          return errorAnswer(502, 'The inventory service did not answer. Try again.');
        }
        logger.error('The request could not be completed:', error);
        return errorAnswer(500, 'The request could not be completed. Try again.');
      }
    },
  };
}
