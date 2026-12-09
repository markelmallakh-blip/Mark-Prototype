// Production: the whole app on Cloudflare.
//   APP host      → the app (static files) + /api (Durable Object below)
//   PREVIEW host  → masked previews (server/core/proxy.ts)
// Both hosts must be the same site (e.g. *.markelmallakh.workers.dev) so the preview cookie works in Safari.
import { DurableObject } from 'cloudflare:workers';
import BRIDGE from '../server/bridge.js';
import { handleApi, lookupTarget } from '../server/core/api.ts';
import { randomId } from '../server/core/crypto.ts';
import { Hub } from '../server/core/hub.ts';
import { handleProxy } from '../server/core/proxy.ts';
import { generateVapidKeys, type PushSubscriptionRecord, type VapidKeys } from '../server/core/push.ts';
import type { Core, Data, Project, ProxyTarget, StoredComment } from '../server/core/types.ts';

export interface Env {
  STORE: DurableObjectNamespace<AppStore>;
  ASSETS: Fetcher;
  PREVIEW_ORIGIN: string;
  /** Set with `wrangler secret put ADMIN_PASSWORD`. */
  ADMIN_PASSWORD?: string;
  /** Local `wrangler dev` only (`--var ALLOW_NO_PASSWORD:1`): skip admin sign-in. Never set in production. */
  ALLOW_NO_PASSWORD?: string;
  /** "Sign in with Google" OAuth client ID (public). */
  GOOGLE_CLIENT_ID?: string;
  /** Comma-separated Google emails allowed into the admin area. */
  ADMIN_EMAILS?: string;
}

const store = (env: Env) => env.STORE.get(env.STORE.idFromName('main'));

// Preview requests (every asset of every page) look up their project; cache briefly per isolate.
const targets = new Map<string, { at: number; target: ProxyTarget | null }>();
async function lookup(env: Env, value: string) {
  const hit = targets.get(value);
  if (hit && Date.now() - hit.at < 15_000) return hit.target;
  const r = await store(env).fetch(`https://store/__lookup?v=${encodeURIComponent(value)}`);
  const target = (await r.json()) as ProxyTarget | null;
  targets.set(value, { at: Date.now(), target });
  return target;
}

const emailList = (s?: string) => (s ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const previewHost = new URL(env.PREVIEW_ORIGIN).host;
    if (url.host === previewHost || req.headers.get('host') === previewHost) {
      return handleProxy(req, { lookup: (v) => lookup(env, v), bridge: () => BRIDGE, origin: env.PREVIEW_ORIGIN });
    }
    if (url.pathname.startsWith('/api/')) return store(env).fetch(req);
    const asset = await env.ASSETS.fetch(req);
    // App routes like /prototype/abc or /p/token are client-side: serve the app shell.
    if (asset.status === 404 && req.method === 'GET' && !/\.[a-z0-9]+$/i.test(url.pathname)) {
      return env.ASSETS.fetch(new Request(new URL('/', url), req));
    }
    return asset;
  },
} satisfies ExportedHandler<Env>;

/**
 * All projects and comments live in one Durable Object: a single consistent copy that also
 * holds the live-update streams. Projects are one key; each project's comments are their own key.
 */
export class AppStore extends DurableObject<Env> {
  private core!: Core;
  private hub = new Hub();
  /** When this instance started: shows whether a deploy restarted it. */
  private started = new Date().toISOString();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const storage = ctx.storage;
      let secret = await storage.get<string>('secret');
      if (!secret) {
        secret = randomId(32);
        await storage.put('secret', secret);
      }
      let vapid = await storage.get<VapidKeys>('vapid');
      if (!vapid) {
        vapid = await generateVapidKeys();
        await storage.put('vapid', vapid);
      }
      // Projects saved before comments existed have no comment counter yet.
      const projects = ((await storage.get<Project[]>('projects')) ?? []).map((p) => ({ ...p, nextNumber: p.nextNumber ?? 1 }));
      const byProject = await storage.get<StoredComment[]>(projects.map((p) => `c:${p.id}`));
      const push = (await storage.get<PushSubscriptionRecord[]>('push')) ?? [];
      const data: Data = { projects, comments: [...byProject.values()].flat(), push };

      this.core = {
        data,
        secret,
        adminPassword: env.ADMIN_PASSWORD ?? '',
        requirePassword: env.ALLOW_NO_PASSWORD !== '1',
        googleClientId: env.GOOGLE_CLIENT_ID ?? '',
        adminEmails: emailList(env.ADMIN_EMAILS),
        vapid,
        background: (task) => ctx.waitUntil(task.catch((err) => console.error(err))),
        proxyOrigin: () => env.PREVIEW_ORIGIN,
        persist: async (projectId) => {
          await storage.put('projects', this.core.data.projects);
          await storage.put('push', this.core.data.push);
          const ids = projectId ? [projectId] : this.core.data.projects.map((p) => p.id);
          for (const id of ids) {
            const cs = this.core.data.comments.filter((c) => c.projectId === id);
            if (cs.length || this.core.data.projects.some((p) => p.id === id)) await storage.put(`c:${id}`, cs);
            else await storage.delete(`c:${id}`);
          }
          targets.clear();
        },
      };
    });
  }

  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === '/__lookup') {
      return Response.json(await lookupTarget(this.core, url.searchParams.get('v') ?? ''));
    }
    const res = await handleApi(req, this.core, this.hub);
    res.headers.set('x-store-started', this.started);
    return res;
  }
}
