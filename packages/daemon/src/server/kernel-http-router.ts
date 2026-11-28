import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Disposer, PluginRouteAuthMode } from '@harnessmate/plugin-api';

export interface KernelHttpRouteOptions {
  auth?: PluginRouteAuthMode;
}

export type KernelHttpRouteHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
  params: Record<string, string>,
) => Promise<unknown> | unknown;

interface CompiledRoute {
  ownerInstanceId: string;
  method: string;
  pattern: string;
  auth: PluginRouteAuthMode;
  segments: string[];
  hasWildcard: boolean;
  handler: KernelHttpRouteHandler;
}

function normalizePath(raw: string): string {
  const clean = raw.split('?')[0] ?? '/';
  if (clean.length > 1 && clean.endsWith('/')) return clean.slice(0, -1);
  return clean || '/';
}

function matchSegments(
  route: CompiledRoute,
  reqSegments: string[],
): Record<string, string> | null {
  const { segments, hasWildcard } = route;
  if (!hasWildcard && segments.length !== reqSegments.length) return null;
  if (hasWildcard && reqSegments.length < segments.length - 1) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '*') {
      params['*'] = reqSegments.slice(i).map(decodeURIComponent).join('/');
      return params;
    }
    const actual = reqSegments[i];
    if (actual === undefined) return null;
    if (seg.startsWith(':')) {
      try {
        params[seg.slice(1)] = decodeURIComponent(actual);
      } catch {
        params[seg.slice(1)] = actual;
      }
    } else if (seg !== actual) {
      return null;
    }
  }
  return params;
}

/**
 * Minimal kernel HTTP route registry for revocable plugin-owned routes.
 * Every route is bound to an owning plugin instance and automatically removed
 * when the plugin is disabled or unloaded.
 */
export class KernelHttpRouter {
  private readonly routesByMethod = new Map<string, CompiledRoute[]>();

  register(
    ownerInstanceId: string,
    method: string,
    pattern: string,
    handler: KernelHttpRouteHandler,
    opts?: KernelHttpRouteOptions,
  ): Disposer {
    const upperMethod = method.toUpperCase();
    const normalized = normalizePath(pattern);
    const segments = normalized.split('/').filter(Boolean);
    const hasWildcard = segments.includes('*');
    const entry: CompiledRoute = {
      ownerInstanceId,
      method: upperMethod,
      pattern: normalized,
      auth: opts?.auth ?? 'authenticated',
      segments,
      hasWildcard,
      handler,
    };
    const bucket = this.routesByMethod.get(upperMethod) ?? [];
    // Insert static routes ahead of parameterized/wildcard routes for deterministic precedence
    bucket.push(entry);
    bucket.sort((a, b) => {
      if (a.hasWildcard !== b.hasWildcard) return a.hasWildcard ? 1 : -1;
      const aParams = a.segments.filter((s) => s.startsWith(':')).length;
      const bParams = b.segments.filter((s) => s.startsWith(':')).length;
      if (aParams !== bParams) return aParams - bParams;
      return b.segments.length - a.segments.length;
    });
    this.routesByMethod.set(upperMethod, bucket);

    return () => {
      const current = this.routesByMethod.get(upperMethod);
      if (!current) return;
      const idx = current.indexOf(entry);
      if (idx >= 0) current.splice(idx, 1);
      if (current.length === 0) this.routesByMethod.delete(upperMethod);
    };
  }

  match(
    method: string,
    url: string,
  ): { route: CompiledRoute; params: Record<string, string> } | null {
    const upperMethod = method.toUpperCase();
    const normalized = normalizePath(url);
    const reqSegments = normalized.split('/').filter(Boolean);
    const candidates = [
      ...(this.routesByMethod.get(upperMethod) ?? []),
      ...(this.routesByMethod.get('ALL') ?? []),
    ];
    for (const route of candidates) {
      const params = matchSegments(route, reqSegments);
      if (params) return { route, params };
    }
    return null;
  }

  listRoutes(): Array<{ ownerInstanceId: string; method: string; pattern: string; auth: PluginRouteAuthMode }> {
    const out: Array<{ ownerInstanceId: string; method: string; pattern: string; auth: PluginRouteAuthMode }> = [];
    for (const list of this.routesByMethod.values()) {
      for (const r of list) {
        out.push({ ownerInstanceId: r.ownerInstanceId, method: r.method, pattern: r.pattern, auth: r.auth });
      }
    }
    return out;
  }
}

export interface DynamicFastifyRouteRegistrar {
  registerRoute(
    method: string,
    pattern: string,
    handler: KernelHttpRouteHandler,
    opts?: KernelHttpRouteOptions,
  ): Disposer;
}

/**
 * Adapts a plugin's revocable `ctx.http` registrar to the subset of `FastifyInstance`
 * used by legacy route registration helpers (`get`, `post`, `put`, `patch`, `delete`, `route`).
 * Every route registered through this adapter is automatically unregistered when the
 * owning plugin is disabled or unloaded.
 */
export function createDynamicFastifyAdapter(
  http: DynamicFastifyRouteRegistrar,
  defaultAuth: PluginRouteAuthMode = 'authenticated',
): import('fastify').FastifyInstance {
  const wrap = (
    method: string,
    url: string,
    optsOrHandler: unknown,
    maybeHandler?: unknown,
  ) => {
    const handler = (typeof optsOrHandler === 'function' ? optsOrHandler : maybeHandler) as (
      req: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<unknown> | unknown;
    const opts =
      typeof optsOrHandler === 'object' && optsOrHandler !== null
        ? (optsOrHandler as { auth?: PluginRouteAuthMode })
        : undefined;
    http.registerRoute(
      method,
      url,
      async (req, reply, params) => {
        (req as unknown as { params: Record<string, string> }).params = params;
        return handler(req, reply);
      },
      { auth: opts?.auth ?? defaultAuth },
    );
  };

  const adapter = {
    get: (url: string, a: unknown, b?: unknown) => {
      wrap('GET', url, a, b);
      return adapter;
    },
    post: (url: string, a: unknown, b?: unknown) => {
      wrap('POST', url, a, b);
      return adapter;
    },
    put: (url: string, a: unknown, b?: unknown) => {
      wrap('PUT', url, a, b);
      return adapter;
    },
    patch: (url: string, a: unknown, b?: unknown) => {
      wrap('PATCH', url, a, b);
      return adapter;
    },
    delete: (url: string, a: unknown, b?: unknown) => {
      wrap('DELETE', url, a, b);
      return adapter;
    },
    all: (url: string, a: unknown, b?: unknown) => {
      wrap('ALL', url, a, b);
      return adapter;
    },
    route: (opts: {
      method: string | string[];
      url: string;
      handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> | unknown;
      auth?: PluginRouteAuthMode;
    }) => {
      const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
      for (const m of methods) {
        wrap(m, opts.url, { auth: opts.auth }, opts.handler);
      }
      return adapter;
    },
  };
  return adapter as unknown as import('fastify').FastifyInstance;
}
