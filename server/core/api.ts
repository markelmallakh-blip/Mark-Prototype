import type { Anchor, CommentThread, Device, ProjectAdmin, ProjectPublic, Role } from '../../shared/types.ts';
import { checkPreviewKey, isAdmin, issueAdminToken, previewKeyFor } from './auth.ts';
import { randomId, safeEqual, sha256Hex } from './crypto.ts';
import { verifyGoogleIdToken } from './google.ts';
import { sendPush, type PushMessage } from './push.ts';
import type { Hub } from './hub.ts';
import type { Core, Project, ProxyTarget, StoredComment } from './types.ts';

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

/** Share tokens are 144 random bits: unguessable, and they carry nothing about the site. */
const newShareToken = () => randomId(18);

const now = () => new Date().toISOString();
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isDevice = (v: unknown): v is Device => v === 'desktop' || v === 'mobile';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

/** Normalises what the admin typed and follows redirects so the proxy targets the final origin. */
async function resolveTarget(input: unknown) {
  let s = str(input, 2000);
  if (!s) throw new HttpError(400, 'Add the website link for this prototype');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new HttpError(400, 'That website link doesn’t look valid');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'Use an http or https link');

  let final = url;
  let reachable = false;
  try {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { 'user-agent': UA } });
    final = new URL(r.url);
    reachable = r.ok;
    await r.body?.cancel();
  } catch {
    // Site may be down right now; keep the link as typed.
  }
  return { url: url.toString(), targetOrigin: final.origin, startPath: final.pathname + final.search, reachable };
}

function toThread(c: StoredComment): CommentThread {
  const { projectId: _p, secretHash: _s, replies, ...rest } = c;
  return { ...rest, replies: replies.map(({ secretHash: _h, ...r }) => r) };
}

function readAnchor(v: unknown): Anchor {
  const a = (v ?? {}) as Record<string, unknown>;
  const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : undefined);
  const x = num(a.x);
  const y = num(a.y);
  if (x === undefined || y === undefined) throw new HttpError(400, 'Missing comment position');
  const anchor: Anchor = { x, y, vw: num(a.vw) ?? 0 };
  const selector = str(a.selector, 1200);
  if (selector && num(a.ox) !== undefined && num(a.oy) !== undefined) {
    anchor.selector = selector;
    anchor.ox = num(a.ox);
    anchor.oy = num(a.oy);
  }
  const w = num(a.w);
  const h = num(a.h);
  if (w !== undefined && h !== undefined && w > 0 && h > 0) {
    anchor.w = Math.min(w, 20000);
    anchor.h = Math.min(h, 50000);
  }
  return anchor;
}

/** Share access: public link switched on, or an admin (bearer token or preview key). */
export async function shareAccess(core: Core, token: string, req: Request | null, key?: unknown) {
  const p = core.data.projects.find((x) => x.shareToken === token);
  if (!p) return null;
  if (p.shareEnabled) return p;
  if (req && (await isAdmin(core, req))) return p;
  return (await checkPreviewKey(core, token, key)) ? p : null;
}

/**
 * Preview-proxy lookup. The cookie value is `<shareToken>` or `<shareToken>~<previewKey>`
 * (admins previewing a prototype whose public link is off).
 */
export async function lookupTarget(core: Core, value: string): Promise<ProxyTarget | null> {
  const [token, key] = value.split('~');
  const p = await shareAccess(core, token, null, key);
  return p ? { targetOrigin: p.targetOrigin, startPath: p.startPath } : null;
}

/** VAPID contact: the app's own https origin (push services reject anything but https: or mailto:). */
const pushSubject = (req: Request) => {
  const origin = new URL(req.url).origin;
  return origin.startsWith('https:') ? origin : 'https://localhost';
};

/** Handles every /api/* request. */
export async function handleApi(req: Request, core: Core, hub: Hub): Promise<Response> {
  try {
    return await route(req, core, hub);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    console.error(err);
    return json({ error: 'Something went wrong' }, 500);
  }
}

async function route(req: Request, core: Core, hub: Hub): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  const method = req.method;
  const { data } = core;
  let body: Record<string, unknown> = {};
  if (method !== 'GET' && method !== 'HEAD' && (req.headers.get('content-type') ?? '').includes('json')) {
    body = ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  }
  const m = (re: RegExp) => re.exec(path);
  let r: RegExpExecArray | null;

  const admin = () => isAdmin(core, req);
  const requireAdmin = async () => {
    if (!(await admin())) throw new HttpError(401, 'Admin sign-in required');
  };

  const counts = (projectId: string) => {
    const cs = data.comments.filter((c) => c.projectId === projectId);
    return { openComments: cs.filter((c) => !c.resolved).length, totalComments: cs.length };
  };

  const toAdmin = async (p: Project): Promise<ProjectAdmin> => {
    const { nextNumber: _n, ...rest } = p;
    return { ...rest, lockDevice: !!p.lockDevice, notify: p.notify !== false, ...counts(p.id), previewKey: await previewKeyFor(core, p.shareToken) };
  };
  const threads = (projectId: string) => data.comments.filter((c) => c.projectId === projectId).map(toThread);
  const toPublic = (p: Project): ProjectPublic => ({ name: p.name, device: p.device, lockDevice: !!p.lockDevice });
  const findProject = (id: string) => {
    const p = data.projects.find((x) => x.id === id);
    if (!p) throw new HttpError(404, 'Prototype not found');
    return p;
  };
  const share = async (token: string) => {
    const p = await shareAccess(core, token, req, req.headers.get('x-preview-key') ?? url.searchParams.get('k'));
    if (!p) throw new HttpError(404, 'This prototype link isn’t available');
    return p;
  };
  const findComment = (p: Project, id: string) => {
    const c = data.comments.find((x) => x.projectId === p.id && x.id === id);
    if (!c) throw new HttpError(404, 'Comment not found');
    return c;
  };
  const author = async () => {
    const name = str(body.author, 60);
    const authorId = str(body.authorId, 64);
    const secret = str(body.secret, 128);
    if (!name) throw new HttpError(400, 'Add your name so the team knows who commented');
    if (!authorId || secret.length < 16) throw new HttpError(400, 'Missing commenter identity');
    const role: Role = (await admin()) ? 'team' : 'guest';
    return { author: name, authorId, secretHash: await sha256Hex(secret), role };
  };
  const canModify = async (secretHash: string) => {
    const secret = str(body.secret ?? req.headers.get('x-comment-secret'), 128);
    return (await admin()) || (!!secret && safeEqual(await sha256Hex(secret), secretHash));
  };
  const changed = async (p: Project) => {
    p.updatedAt = now();
    await core.persist(p.id);
    hub.send(p.id, `event: comments\ndata: ${JSON.stringify(threads(p.id))}\n\n`);
  };

  /** Notify the admin's devices in the background; comments posted by the team itself don't ring. */
  const ping = (p: Project, who: { author: string; role: Role }, msg: Omit<PushMessage, 'url'>) => {
    if (p.notify === false || who.role === 'team' || !data.push.length) return;
    core.background(
      sendPush(data.push, { ...msg, url: `/prototype/${p.id}` }, core.vapid, pushSubject(req)).then(async (gone) => {
        if (!gone.length) return;
        data.push = data.push.filter((s) => !gone.includes(s.endpoint));
        await core.persist();
      }),
    );
  };

  // --- Notifications (admin devices) ------------------------------------------------

  if (path === '/push/key') {
    await requireAdmin();
    return json({ publicKey: core.vapid.publicKey });
  }
  if (path === '/push/subscribe' && method === 'POST') {
    await requireAdmin();
    const keys = (body.keys ?? {}) as Record<string, unknown>;
    const endpoint = str(body.endpoint, 1000);
    const p256dh = str(keys.p256dh, 200);
    const auth = str(keys.auth, 100);
    if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) throw new HttpError(400, 'That notification subscription isn’t valid');
    data.push = data.push.filter((s) => s.endpoint !== endpoint);
    data.push.push({ endpoint, p256dh, auth, createdAt: now() });
    await core.persist();
    return json({ ok: true });
  }
  if (path === '/push/unsubscribe' && method === 'POST') {
    // The endpoint itself is an unguessable capability: no admin check, so signing out can still clean up.
    const endpoint = str(body.endpoint, 1000);
    data.push = data.push.filter((s) => s.endpoint !== endpoint);
    await core.persist();
    return json({ ok: true });
  }
  if (path === '/push/test' && method === 'POST') {
    await requireAdmin();
    const endpoint = str(body.endpoint, 1000);
    const subs = data.push.filter((s) => s.endpoint === endpoint);
    if (!subs.length) throw new HttpError(404, 'Notifications aren’t on for this browser');
    const msg = { title: 'Notifications are on', body: 'You’ll get one like this for every new comment.', url: '/prototype', tag: 'test' };
    await sendPush(subs, msg, core.vapid, pushSubject(req));
    return json({ ok: true });
  }

  // --- Session ---------------------------------------------------------------

  if (path === '/config') {
    return json({
      proxyOrigin: core.proxyOrigin(req),
      authRequired: !!core.adminPassword || core.requirePassword || !!core.googleClientId,
      googleClientId: core.googleClientId || undefined,
    });
  }
  if (path === '/admin/google' && method === 'POST') {
    if (!core.googleClientId) throw new HttpError(404, 'Google sign-in isn’t set up');
    const email = await verifyGoogleIdToken(str(body.credential, 4000), core.googleClientId);
    if (!email) throw new HttpError(401, 'Google sign-in didn’t go through. Try again.');
    if (!core.adminEmails.includes(email)) throw new HttpError(403, `${email} doesn’t have access to this workspace`);
    return json({ token: await issueAdminToken(core) });
  }
  if (path === '/admin/login' && method === 'POST') {
    if (core.googleClientId) throw new HttpError(403, 'Sign in with Google');
    if (!core.adminPassword && core.requirePassword) throw new HttpError(503, 'Admin password isn’t set up yet');
    const pw = str(body.password, 200);
    if (core.adminPassword && !safeEqual(pw, core.adminPassword)) throw new HttpError(401, 'That password isn’t right');
    return json({ token: await issueAdminToken(core) });
  }
  if (path === '/admin/me') {
    await requireAdmin();
    return json({ ok: true });
  }

  // --- Projects (admin only: the only responses that include the URL) ------------

  if (path === '/projects' && method === 'GET') {
    await requireAdmin();
    const list = [...data.projects].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return json(await Promise.all(list.map(toAdmin)));
  }
  if (path === '/projects' && method === 'POST') {
    await requireAdmin();
    const name = str(body.name, 120);
    if (!name) throw new HttpError(400, 'Give the prototype a name');
    const target = await resolveTarget(body.url);
    const p: Project = {
      id: randomId(6),
      name,
      url: target.url,
      targetOrigin: target.targetOrigin,
      startPath: target.startPath,
      device: isDevice(body.device) ? body.device : 'desktop',
      shareToken: newShareToken(),
      shareEnabled: true,
      lockDevice: body.lockDevice === true,
      createdAt: now(),
      updatedAt: now(),
      nextNumber: 1,
    };
    data.projects.push(p);
    await core.persist(p.id);
    return json({ ...(await toAdmin(p)), reachable: target.reachable }, 201);
  }
  if ((r = m(/^\/projects\/([^/]+)$/))) {
    await requireAdmin();
    const p = findProject(r[1]);
    if (method === 'GET') return json(await toAdmin(p));
    if (method === 'PATCH') {
      if (body.name !== undefined) {
        const name = str(body.name, 120);
        if (!name) throw new HttpError(400, 'Give the prototype a name');
        p.name = name;
      }
      if (isDevice(body.device)) p.device = body.device;
      if (typeof body.shareEnabled === 'boolean') p.shareEnabled = body.shareEnabled;
      if (typeof body.lockDevice === 'boolean') p.lockDevice = body.lockDevice;
      if (typeof body.notify === 'boolean') p.notify = body.notify;
      let reachable: boolean | undefined;
      if (body.url !== undefined && str(body.url, 2000) !== p.url) {
        const t = await resolveTarget(body.url);
        Object.assign(p, { url: t.url, targetOrigin: t.targetOrigin, startPath: t.startPath });
        reachable = t.reachable;
      }
      p.updatedAt = now();
      await core.persist(p.id);
      return json({ ...(await toAdmin(p)), reachable });
    }
    if (method === 'DELETE') {
      data.projects.splice(data.projects.indexOf(p), 1);
      data.comments = data.comments.filter((c) => c.projectId !== p.id);
      await core.persist(p.id);
      return json({ ok: true });
    }
  }
  if ((r = m(/^\/projects\/([^/]+)\/rotate-link$/)) && method === 'POST') {
    await requireAdmin();
    const p = findProject(r[1]);
    p.shareToken = newShareToken();
    p.updatedAt = now();
    await core.persist(p.id);
    return json(await toAdmin(p));
  }

  // --- Share (anyone holding the link) ---------------------------------------------

  if ((r = m(/^\/share\/([^/]+)$/))) return json(toPublic(await share(r[1])));

  if ((r = m(/^\/share\/([^/]+)\/favicon$/))) {
    const p = await share(r[1]);
    const icon = await favicon(p);
    if (!icon) throw new HttpError(404, 'No icon');
    return new Response(icon.body, { headers: { 'content-type': icon.type, 'cache-control': 'private, max-age=3600' } });
  }

  if ((r = m(/^\/share\/([^/]+)\/stream$/))) {
    const p = await share(r[1]);
    const stream = hub.open(p.id, `event: comments\ndata: ${JSON.stringify(threads(p.id))}\n\n`);
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  }

  if ((r = m(/^\/share\/([^/]+)\/comments$/))) {
    const p = await share(r[1]);
    if (method === 'GET') return json(threads(p.id));
    const text = str(body.text, 4000);
    if (!text) throw new HttpError(400, 'Write a comment first');
    const c: StoredComment = {
      id: randomId(8),
      projectId: p.id,
      number: p.nextNumber++,
      path: str(body.path, 600) || '/',
      pageTitle: str(body.pageTitle, 200),
      device: isDevice(body.device) && (!p.lockDevice || (await admin())) ? body.device : p.device,
      anchor: readAnchor(body.anchor),
      ...(await author()),
      text,
      createdAt: now(),
      resolved: false,
      resolvedBy: null,
      replies: [],
    };
    data.comments.push(c);
    await changed(p);
    ping(p, c, { title: `${c.author} commented on ${p.name}`, body: `#${c.number} · ${c.text}`, tag: `c-${c.id}` });
    return json(toThread(c), 201);
  }

  if ((r = m(/^\/share\/([^/]+)\/comments\/([^/]+)\/replies$/)) && method === 'POST') {
    const p = await share(r[1]);
    const c = findComment(p, r[2]);
    const text = str(body.text, 4000);
    if (!text) throw new HttpError(400, 'Write a reply first');
    const reply = { id: randomId(8), ...(await author()), text, createdAt: now() };
    c.replies.push(reply);
    await changed(p);
    ping(p, reply, { title: `${reply.author} replied on ${p.name}`, body: `#${c.number} · ${text}`, tag: `c-${c.id}` });
    return json(toThread(c), 201);
  }

  if ((r = m(/^\/share\/([^/]+)\/comments\/([^/]+)\/replies\/([^/]+)$/)) && method === 'DELETE') {
    const p = await share(r[1]);
    const c = findComment(p, r[2]);
    const reply = c.replies.find((x) => x.id === r![3]);
    if (!reply) throw new HttpError(404, 'Reply not found');
    if (!(await canModify(reply.secretHash))) throw new HttpError(403, 'Only the author or the team can delete this');
    c.replies.splice(c.replies.indexOf(reply), 1);
    await changed(p);
    return json(toThread(c));
  }

  if ((r = m(/^\/share\/([^/]+)\/comments\/([^/]+)$/))) {
    const p = await share(r[1]);
    const c = findComment(p, r[2]);
    if (method === 'PATCH') {
      if (typeof body.resolved === 'boolean') {
        if (!(await admin())) throw new HttpError(403, 'Only the team can resolve comments');
        c.resolved = body.resolved;
        c.resolvedBy = c.resolved ? str(body.by, 60) || null : null;
      }
      // Moving a pin (e.g. after the page layout changed): anyone with access to the prototype.
      if (body.anchor !== undefined) c.anchor = readAnchor(body.anchor);
      await changed(p);
      return json(toThread(c));
    }
    if (method === 'DELETE') {
      if (!(await canModify(c.secretHash))) throw new HttpError(403, 'Only the author or the team can delete this');
      data.comments.splice(data.comments.indexOf(c), 1);
      await changed(p);
      return json({ ok: true });
    }
  }

  throw new HttpError(404, 'Not found');
}

// --- Favicon (fetched server-side so the site's host never reaches the browser) ---

const iconCache = new Map<string, { at: number; icon: { type: string; body: ArrayBuffer } | null }>();

async function favicon(p: Project) {
  const key = p.targetOrigin + p.startPath;
  const hit = iconCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.icon;

  let icon: { type: string; body: ArrayBuffer } | null = null;
  try {
    const home = await fetch(key, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': UA } });
    const html = (await home.text()).slice(0, 200_000);
    const tags = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]).filter((t) => /rel=["']?[^"'>]*icon/i.test(t));
    const pick = tags.find((t) => /apple-touch-icon/i.test(t)) ?? tags.find((t) => /\.(png|svg)/i.test(t)) ?? tags[0];
    const href = pick && /href=["']([^"']+)["']/i.exec(pick)?.[1];
    const candidates = [href ? new URL(href, home.url) : null, new URL('/favicon.ico', p.targetOrigin)];
    for (const u of candidates) {
      if (!u) continue;
      const r = await fetch(u, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': UA } });
      const type = r.headers.get('content-type') ?? '';
      if (r.ok && type.startsWith('image/')) {
        icon = { type, body: await r.arrayBuffer() };
        break;
      }
    }
  } catch {
    // leave icon null
  }
  iconCache.set(key, { at: Date.now(), icon });
  return icon;
}
