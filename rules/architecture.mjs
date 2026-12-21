// Architecture rules: each part of the code does one job, and the parts depend on each other in one direction.
// Layers come from the task's qcProfile.layout, or from common folder and file names when it has none.

import { codeLineCount, decoratorName, decorators, dotted, findAll, functionName, hasDecorator, isFunctionLike, lineOf, methodName, reactComponents, ts, walk } from '../lib/ast.mjs';
import { dataAccess, dataImportTest, requestHandlers } from '../lib/detect.mjs';
import { defineRule } from '../lib/engine.mjs';
import { LAYER_RANK } from '../lib/project.mjs';

const controllerDataAccess = defineRule({
  id: 'architecture.controller-data-access',
  category: 'architecture',
  severity: 'major',
  blocking: true,
  title: 'A controller talks to the database directly',
  why: 'A controller should read the request and send the answer. When it also runs queries, the same query gets copied into other controllers and cannot be tested without starting a server.',
  fix: 'Move the query into a service or repository function, and call that function from the controller.',
  langs: ['js'],
  doesNotCatch: 'Queries hidden behind a helper the controller imports, files outside the declared controller folders, and query libraries it does not know by name.',
  examples: {
    bad: {
      files: {
        'src/orders/orders.controller.ts': `import { db } from '../db';

export async function listOrders(req, res) {
  const rows = await db.query('SELECT id, total FROM orders WHERE user_id = $1', [req.user.id]);
  res.json(rows);
}
`,
      },
    },
    good: {
      files: {
        'src/orders/orders.controller.ts': `import { listOrdersForUser } from './orders.service';

export async function listOrders(req, res) {
  res.json(await listOrdersForUser(req.user.id));
}
`,
      },
    },
  },
  check(ctx) {
    if (ctx.file.layer !== 'controllers') return;
    for (const hit of dataAccess(ctx.sf, { importedFromData: dataImportTest(ctx.project, ctx.file) })) {
      ctx.report({ node: hit.node, title: `This controller runs a ${hit.what} itself` });
    }
  },
});

const componentDataAccess = defineRule({
  id: 'architecture.component-data-access',
  category: 'architecture',
  severity: 'major',
  blocking: true,
  title: 'A React component talks to the database directly',
  why: 'A component draws the screen. A query inside it runs again on every render path that reaches it, and the database details leak into the interface code.',
  fix: 'Put the query behind an API route or a data function, and let the component call that.',
  langs: ['js'],
  doesNotCatch: 'Calls to your own HTTP API with fetch, which are fine in a component, and server components that receive data as props.',
  examples: {
    bad: {
      files: {
        'src/components/UserList.tsx': `import { pool } from '../db';

export function UserList({ users }) {
  async function reload() {
    const result = await pool.query('SELECT id, name FROM users ORDER BY name');
    return result.rows;
  }
  return <ul onClick={reload}>{users.map((u) => <li key={u.id}>{u.name}</li>)}</ul>;
}
`,
      },
    },
    good: {
      files: {
        'src/components/UserList.tsx': `export function UserList({ users, onReload }) {
  return <ul onClick={onReload}>{users.map((u) => <li key={u.id}>{u.name}</li>)}</ul>;
}
`,
      },
    },
  },
  check(ctx) {
    if (ctx.file.layer === 'controllers' || ctx.file.layer === 'data' || ctx.file.layer === 'services') return;
    const components = reactComponents(ctx.sf);
    if (components.length === 0) return;
    const hits = dataAccess(ctx.sf, { importedFromData: dataImportTest(ctx.project, ctx.file) });
    for (const hit of hits) {
      const owner = components.find((c) => hit.node.getStart(ctx.sf) >= c.fn.getStart(ctx.sf) && hit.node.getEnd() <= c.fn.getEnd());
      if (owner) ctx.report({ node: hit.node, title: `The component ${owner.name} runs a ${hit.what} itself` });
    }
    // fetch() straight at a database port or a hosted database's REST address
    walk(ctx.sf, (node) => {
      if (!ts.isCallExpression(node) || dotted(node.expression) !== 'fetch') return;
      const first = node.arguments[0];
      const url = first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first) ? first.text : ts.isTemplateExpression(first) ? first.head.text : '');
      if (url && /:(5432|3306|27017|6379|9200|8529)(\/|$)|\.supabase\.co\/rest\/|firestore\.googleapis\.com|\/_search\b/.test(url)) {
        const owner = components.find((c) => node.getStart(ctx.sf) >= c.fn.getStart(ctx.sf) && node.getEnd() <= c.fn.getEnd());
        if (owner) ctx.report({ node, title: `The component ${owner.name} calls a database service directly` });
      }
    });
  },
});

const fatController = defineRule({
  id: 'architecture.fat-controller',
  category: 'architecture',
  severity: 'minor',
  blocking: false,
  title: 'A request handler holds too much logic',
  why: 'Rules about the business that live inside a handler cannot be reused or tested without a fake request. Long handlers are also where mistakes hide.',
  fix: 'Keep the handler to three steps: read the input, call a service function, send the answer. Move the rest into the service.',
  langs: ['js'],
  options: { maxLines: 40 },
  doesNotCatch: 'Short handlers that still decide business rules, and logic placed in a helper inside the same controller file.',
  examples: {
    bad: {
      profile: { rules: { 'architecture.fat-controller': { options: { maxLines: 8 } } } },
      files: {
        'src/routes/checkout.js': `export function checkout(req, res) {
  let total = 0;
  for (const item of req.body.items) {
    if (item.quantity <= 0) {
      continue;
    }
    total += item.price * item.quantity;
  }
  if (req.body.coupon === 'WELCOME') {
    total = total * 0.9;
  }
  if (total > 500) {
    total = total - 25;
  }
  res.json({ total });
}
`,
      },
    },
    good: {
      profile: { rules: { 'architecture.fat-controller': { options: { maxLines: 8 } } } },
      files: {
        'src/routes/checkout.js': `import { priceBasket } from '../services/pricing.js';

export function checkout(req, res) {
  res.json({ total: priceBasket(req.body.items, req.body.coupon) });
}
`,
      },
    },
  },
  check(ctx) {
    if (ctx.file.layer !== 'controllers') return;
    for (const handler of requestHandlers(ctx.sf, ctx.file.path)) {
      const lines = codeLineCount(ctx.sf, handler.fn.body);
      if (lines > ctx.options.maxLines) {
        ctx.report({
          node: handler.fn,
          line: lineOf(ctx.sf, handler.fn),
          evidence: handler.fn.getText(ctx.sf).split('\n')[0],
          title: `The handler ${handler.name} is ${lines} lines long (limit ${ctx.options.maxLines})`,
        });
      }
    }
  },
});

const upwardImport = defineRule({
  id: 'architecture.upward-import',
  category: 'architecture',
  severity: 'major',
  blocking: true,
  title: 'A lower layer imports from a higher layer',
  why: 'Services and data code must work without knowing who calls them. Once a service imports a controller or a screen, neither can change or be tested alone.',
  fix: 'Move the shared piece down into the service or a shared module, or pass what the service needs as an argument.',
  langs: ['js'],
  doesNotCatch: 'Imports of types only, and files that sit outside every declared layer.',
  examples: {
    bad: {
      files: {
        'src/services/report.service.ts': `import { formatRow } from '../controllers/report.controller';

export function buildReport(rows) {
  return rows.map(formatRow);
}
`,
        'src/controllers/report.controller.ts': `export function formatRow(row) {
  return row.join(',');
}
`,
      },
    },
    good: {
      files: {
        'src/services/report.service.ts': `import { formatRow } from './format';

export function buildReport(rows) {
  return rows.map(formatRow);
}
`,
        'src/services/format.ts': `export function formatRow(row) {
  return row.join(',');
}
`,
      },
    },
  },
  check(ctx) {
    const from = ctx.file.layer;
    if (!from || !(from in LAYER_RANK)) return;
    for (const item of ctx.project.imports.get(ctx.file.path) ?? []) {
      if (!item.target || item.typeOnly) continue;
      const target = ctx.project.file(item.target);
      const to = target?.layer;
      if (!to || target.isTest) continue;
      if (LAYER_RANK[to] > LAYER_RANK[from]) {
        ctx.report({
          line: item.line,
          title: `A ${singular(from)} file imports from the ${to} layer`,
          why: `This file is in the ${from} layer and ${item.target} is in the ${to} layer, which sits above it. ${ctx.rule.why}`,
        });
      }
    }
  },
});

function singular(layer) {
  return { controllers: 'controller', services: 'service', data: 'data access', ui: 'interface' }[layer] ?? layer;
}

const circularImports = defineRule({
  id: 'architecture.circular-imports',
  category: 'architecture',
  severity: 'major',
  blocking: false,
  title: 'Files in different layers import each other in a circle',
  why: 'When two layers need each other, the order in which files load decides what works, and a value can be undefined the first time it is used.',
  fix: 'Decide which layer is lower, and move the piece both sides need into it or into a shared module.',
  scope: 'project',
  doesNotCatch: 'Circles that stay inside one layer or one folder, and circles made only of type imports.',
  examples: {
    bad: {
      files: {
        'src/services/cart.service.js': `import { CartView } from '../components/CartView.jsx';

export function cartTotal(items) {
  return items.reduce((sum, i) => sum + i.price, 0) + CartView.shipping;
}
`,
        'src/components/CartView.jsx': `import { cartTotal } from '../services/cart.service.js';

export function CartView({ items }) {
  return <p>{cartTotal(items)}</p>;
}
CartView.shipping = 5;
`,
      },
    },
    good: {
      files: {
        'src/services/cart.service.js': `export const SHIPPING = 5;

export function cartTotal(items) {
  return items.reduce((sum, i) => sum + i.price, 0) + SHIPPING;
}
`,
        'src/components/CartView.jsx': `import { cartTotal } from '../services/cart.service.js';

export function CartView({ items }) {
  return <p>{cartTotal(items)}</p>;
}
`,
      },
    },
  },
  check(ctx) {
    const graph = new Map();
    for (const [from, list] of ctx.project.imports) {
      const file = ctx.project.file(from);
      if (file.isTest || file.isPackageFile) continue;
      graph.set(from, list.filter((i) => i.target && !i.typeOnly && !i.dynamic && i.target !== from));
    }
    const reported = new Set();
    for (const cycle of cycles(graph)) {
      const layers = new Set(cycle.map((p) => ctx.project.file(p)?.layer).filter(Boolean));
      if (layers.size < 2) continue;
      if (!cycle.some((p) => ctx.project.isChanged(p))) continue;
      const key = [...cycle].sort().join('|');
      if (reported.has(key)) continue;
      reported.add(key);
      const first = [...cycle].sort()[0];
      const start = cycle.indexOf(first);
      const ordered = [...cycle.slice(start), ...cycle.slice(0, start)];
      const edge = graph.get(ordered[0]).find((i) => i.target === ordered[1 % ordered.length]);
      ctx.report({
        file: ordered[0],
        line: edge?.line ?? 1,
        title: `Import circle across layers: ${[...ordered, ordered[0]].join(' -> ')}`,
      });
    }
  },
});

/** Simple cycles found by depth-first search, one per back edge. Deterministic for sorted input. */
function cycles(graph) {
  const found = [];
  const state = new Map();
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const edge of graph.get(node) ?? []) {
      const next = edge.target;
      if (!graph.has(next)) continue;
      if (state.get(next) === 1) found.push(stack.slice(stack.indexOf(next)));
      else if (!state.has(next)) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of [...graph.keys()].sort()) if (!state.has(node)) visit(node);
  return found;
}

const HTTP_TYPES = /^(Request|Response|NextFunction|FastifyRequest|FastifyReply|IncomingMessage|ServerResponse|NextApiRequest|NextApiResponse|NextRequest|Context)$/;

const httpObjectsInService = defineRule({
  id: 'architecture.http-objects-in-service',
  category: 'architecture',
  severity: 'major',
  blocking: false,
  title: 'A service receives the request or response object',
  why: 'A service that reads req or writes res only works inside a web request. It cannot be called from a job, a script or a test without building a fake request.',
  fix: 'In the controller, take the values the service needs out of the request and pass those. Let the service return a result and let the controller send it.',
  langs: ['js'],
  doesNotCatch: 'Request data passed on under another name, such as a whole body object handed to the service.',
  examples: {
    bad: {
      files: {
        'src/services/profile.service.ts': `export async function updateProfile(req, res) {
  const name = req.body.name.trim();
  res.status(200).json({ name });
}
`,
      },
    },
    good: {
      files: {
        'src/services/profile.service.ts': `export async function updateProfile(userId: string, name: string) {
  return { userId, name: name.trim() };
}
`,
      },
    },
    more: [
      {
        name: 'a controller hands req to a service',
        expect: 1,
        files: {
          'src/controllers/profile.controller.ts': `import { profileService } from '../services/profile.service';

export async function update(req, res) {
  res.json(await profileService.update(req));
}
`,
          'src/services/profile.service.ts': 'export const profileService = { update: (input) => input };\n',
        },
      },
    ],
  },
  check(ctx) {
    if (ctx.file.layer === 'services') {
      walk(ctx.sf, (node) => {
        if (!isFunctionLike(node)) return;
        for (const p of node.parameters) {
          const name = ts.isIdentifier(p.name) ? p.name.text : '';
          const type = p.type && ts.isTypeReferenceNode(p.type) ? dotted(p.type.typeName).split('.').pop() : '';
          const httpType = HTTP_TYPES.test(type) && type !== 'Context';
          const byName = /^(req|res)$/.test(name) || (/^(request|response|reply)$/.test(name) && usesHttpMembers(node, name));
          // Request and Response are also the names of the fetch types, so ask for a sign of HTTP handling.
          const byType = httpType && (!/^(Request|Response)$/.test(type) || /^(req|res|request|response)$/.test(name) || usesHttpMembers(node, name));
          if (byName || byType) {
            ctx.report({ node: p, line: lineOf(ctx.sf, p), title: `The service function ${functionName(node) || '(anonymous)'} takes the HTTP ${/res|reply/i.test(name) ? 'response' : 'request'} object` });
          }
        }
      });
    }
    if (ctx.file.layer === 'controllers') {
      walk(ctx.sf, (node) => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        const receiver = dotted(node.expression.expression).split('.').pop() ?? '';
        if (!/service$/i.test(receiver)) return;
        for (const arg of node.arguments) {
          if (ts.isIdentifier(arg) && /^(req|res|request|response|reply)$/.test(arg.text)) {
            ctx.report({ node, title: `The whole ${/res|reply/.test(arg.text) ? 'response' : 'request'} object is passed to ${receiver}.${methodName(node)}()` });
          }
        }
      });
    }
  },
});

function usesHttpMembers(fn, name) {
  if (!name || !fn.body) return false;
  return findAll(fn.body, (n) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name
    && /^(body|params|query|headers|cookies|status|json|send|sendStatus|redirect|setHeader|ip|method|url|originalUrl)$/.test(n.name.text)).length > 0;
}

const DATA_TYPES = /^(Repository|MongoRepository|TreeRepository|EntityManager|DataSource|Connection|PrismaClient|PrismaService|Model|Knex|Pool|Sequelize|MikroORM|EntityRepository)$/;

const nestControllerRepository = defineRule({
  id: 'architecture.nest-controller-repository',
  category: 'architecture',
  severity: 'major',
  blocking: true,
  title: 'A NestJS controller injects a repository or database client',
  why: 'With the repository inside the controller, the queries and the business rules end up in the class that should only map routes. Nothing else can reuse them.',
  fix: 'Inject a service into the controller, and inject the repository into that service.',
  langs: ['js'],
  doesNotCatch: 'A database client reached through a provider whose name gives no hint, such as a custom token.',
  examples: {
    bad: {
      files: {
        'src/users/users.controller.ts': `import { Controller, Get } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from './user.entity';

@Controller('users')
export class UsersController {
  constructor(@InjectRepository(User) private readonly users: Repository<User>) {}

  @Get()
  list() {
    return this.users.find();
  }
}
`,
      },
    },
    good: {
      files: {
        'src/users/users.controller.ts': `import { Controller, Get } from '@nestjs/common';
import { UsersService } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  list() {
    return this.usersService.list();
  }
}
`,
      },
    },
  },
  check(ctx) {
    walk(ctx.sf, (node) => {
      if (!ts.isClassDeclaration(node) || !hasDecorator(node, 'Controller')) return;
      const ctor = node.members.find(ts.isConstructorDeclaration);
      for (const p of ctor?.parameters ?? []) {
        const injected = decorators(p).map(decoratorName);
        const type = p.type && ts.isTypeReferenceNode(p.type) ? dotted(p.type.typeName).split('.').pop() : '';
        if (injected.some((d) => /^(InjectRepository|InjectModel|InjectDataSource|InjectEntityManager|InjectConnection)$/.test(d)) || DATA_TYPES.test(type) || /Repository$/.test(type)) {
          ctx.report({ node: p, title: `The controller ${node.name?.text ?? ''} injects ${type || 'a repository'} directly` });
        }
      }
    });
  },
});

const nestProviderNotExported = defineRule({
  id: 'architecture.nest-provider-not-exported',
  category: 'architecture',
  severity: 'major',
  blocking: true,
  title: 'A NestJS provider is used from another module that does not export it',
  why: 'NestJS only shares a provider with other modules when its own module exports it. Without the export the application fails to start, or a second copy of the provider gets created with its own state.',
  fix: 'Add the provider to the exports of the module that owns it, and import that module where the provider is needed. Do not list the same provider in two modules.',
  scope: 'project',
  doesNotCatch: 'Providers registered with custom tokens, dynamic modules built by a function, and modules marked @Global.',
  examples: {
    bad: {
      files: {
        'src/billing/billing.module.ts': `import { Module } from '@nestjs/common';
import { BillingService } from './billing.service';

@Module({ providers: [BillingService] })
export class BillingModule {}
`,
        'src/billing/billing.service.ts': `import { Injectable } from '@nestjs/common';

@Injectable()
export class BillingService {}
`,
        'src/orders/orders.module.ts': `import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { OrdersService } from './orders.service';

@Module({ imports: [BillingModule], providers: [OrdersService] })
export class OrdersModule {}
`,
        'src/orders/orders.service.ts': `import { Injectable } from '@nestjs/common';
import { BillingService } from '../billing/billing.service';

@Injectable()
export class OrdersService {
  constructor(private readonly billing: BillingService) {}
}
`,
      },
    },
    good: {
      files: {
        'src/billing/billing.module.ts': `import { Module } from '@nestjs/common';
import { BillingService } from './billing.service';

@Module({ providers: [BillingService], exports: [BillingService] })
export class BillingModule {}
`,
        'src/billing/billing.service.ts': `import { Injectable } from '@nestjs/common';

@Injectable()
export class BillingService {}
`,
        'src/orders/orders.module.ts': `import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { OrdersService } from './orders.service';

@Module({ imports: [BillingModule], providers: [OrdersService] })
export class OrdersModule {}
`,
        'src/orders/orders.service.ts': `import { Injectable } from '@nestjs/common';
import { BillingService } from '../billing/billing.service';

@Injectable()
export class OrdersService {
  constructor(private readonly billing: BillingService) {}
}
`,
      },
    },
  },
  check(ctx) {
    // 1. Read every @Module({...}) in the project.
    const modules = [];
    const consumers = [];
    for (const file of ctx.project.sourceFiles((f) => f.lang === 'js' && !f.isTest && f.ast && /@(Module|Injectable|Controller)\b/.test(f.text))) {
      walk(file.ast, (node) => {
        if (!ts.isClassDeclaration(node) || !node.name) return;
        const moduleDecorator = decorators(node).find((d) => decoratorName(d) === 'Module');
        if (moduleDecorator && ts.isCallExpression(moduleDecorator.expression)) {
          const arg = moduleDecorator.expression.arguments[0];
          const list = (key) => {
            const prop = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === key) : null;
            if (!prop || !ts.isArrayLiteralExpression(prop.initializer)) return { names: [], known: !prop };
            return { names: prop.initializer.elements.filter(ts.isIdentifier).map((e) => e.text), known: prop.initializer.elements.every(ts.isIdentifier) };
          };
          modules.push({ name: node.name.text, file, node, decorator: moduleDecorator, isGlobal: hasDecorator(node, 'Global'), providers: list('providers'), exports: list('exports'), imports: list('imports'), controllers: list('controllers') });
        }
        if (hasDecorator(node, 'Injectable') || hasDecorator(node, 'Controller')) {
          const ctor = node.members.find(ts.isConstructorDeclaration);
          const needs = [];
          for (const p of ctor?.parameters ?? []) {
            if (decorators(p).some((d) => /^(Inject|Optional)/.test(decoratorName(d)))) continue;
            if (p.type && ts.isTypeReferenceNode(p.type) && ts.isIdentifier(p.type.typeName) && !p.type.typeArguments) needs.push({ type: p.type.typeName.text, node: p });
          }
          if (needs.length) consumers.push({ name: node.name.text, file, needs });
        }
      });
    }
    if (modules.length < 2) return;
    const ownerOf = (provider) => modules.filter((m) => m.providers.names.includes(provider));
    const homeOf = (cls) => modules.filter((m) => m.providers.names.includes(cls) || m.controllers.names.includes(cls));

    for (const consumer of consumers) {
      for (const home of homeOf(consumer.name)) {
        for (const need of consumer.needs) {
          if (home.providers.names.includes(need.type)) {
            const others = ownerOf(need.type).filter((m) => m !== home);
            if (others.length && ctx.project.isChanged(home.file.path)) {
              ctx.report({
                file: home.file.path, sf: home.file.ast, node: home.decorator,
                title: `${need.type} is listed as a provider in both ${home.name} and ${others[0].name}`,
                why: `Each module that lists ${need.type} gets its own copy, so the two copies do not share state. ${ctx.rule.why}`,
              });
            }
            continue;
          }
          const owners = ownerOf(need.type);
          if (owners.length !== 1) continue;
          const owner = owners[0];
          if (owner.isGlobal && owner.exports.names.includes(need.type)) continue;
          if (!owner.exports.known || !home.imports.known) continue;
          if (owner.exports.names.includes(need.type) && (home.imports.names.includes(owner.name) || owner.isGlobal)) continue;
          // The provider might arrive through a module that re-exports the owner: allow one hop.
          const viaReexport = home.imports.names.some((name) => modules.find((m) => m.name === name)?.exports.names.includes(owner.name));
          if (viaReexport && owner.exports.names.includes(need.type)) continue;
          if (!ctx.project.isChanged(consumer.file.path) && !ctx.project.isChanged(owner.file.path)) continue;
          const missingExport = !owner.exports.names.includes(need.type);
          ctx.report({
            file: consumer.file.path, sf: consumer.file.ast, node: need.node,
            title: missingExport
              ? `${consumer.name} injects ${need.type}, but ${owner.name} does not export it`
              : `${consumer.name} injects ${need.type}, but ${home.name} does not import ${owner.name}`,
            fix: missingExport
              ? `Add ${need.type} to the exports of ${owner.name} in ${owner.file.path}.`
              : `Add ${owner.name} to the imports of ${home.name} in ${home.file.path}.`,
          });
        }
      }
    }
  },
});

export default [controllerDataAccess, componentDataAccess, fatController, upwardImport, circularImports, httpObjectsInService, nestControllerRepository, nestProviderNotExported];
