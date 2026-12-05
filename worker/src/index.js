// Perfume Wardrobe: accounts and sync for the shareable edition.
// Serves the app from static assets and a small JSON API under /api/.
// Passwords never reach the server: the app stretches them with PBKDF2 on the phone and sends the result,
// which is salted and hashed again here.

const DAY = 864e5;
const SESSION_DAYS = 400;
const FREE = { d1Bytes: 5e9, r2Bytes: 10e9, d1WritesPerDay: 1e5, requestsPerDay: 1e5 };

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization',
  'access-control-max-age': '86400',
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors } });
const err = (msg, status = 400) => json({ error: msg }, status);

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const rand = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; };
const sha = async s => b64(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const eq = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const normEmail = e => String(e || '').trim().toLowerCase();
const okEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 200;
const okKey = k => typeof k === 'string' && k.length >= 20 && k.length <= 200;

async function setting(env, k, d) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE user_id='__app' AND k=?").bind(k).first();
  return r ? JSON.parse(r.v) : d;
}
async function setSetting(env, k, v) {
  await env.DB.prepare("INSERT INTO kv(user_id,k,v,updated) VALUES('__app',?,?,?) ON CONFLICT(user_id,k) DO UPDATE SET v=excluded.v,updated=excluded.updated").bind(k, JSON.stringify(v), Date.now()).run();
}

async function newSession(env, uid) {
  const token = hex(rand(32)), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(token,user_id,created,expires) VALUES(?,?,?,?)').bind(await sha(token), uid, now, now + SESSION_DAYS * DAY).run();
  return token;
}
async function auth(req, env) {
  const h = req.headers.get('authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!/^[0-9a-f]{64}$/.test(t)) return null;
  const now = Date.now();
  const r = await env.DB.prepare('SELECT u.id,u.email,u.is_admin,u.created,u.last_seen FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?').bind(await sha(t), now).first();
  if (!r) return null;
  if (now - r.last_seen > 36e5) await env.DB.prepare('UPDATE users SET last_seen=? WHERE id=?').bind(now, r.id).run();
  return r;
}

async function signup(req, env) {
  const b = await req.json().catch(() => ({}));
  const email = normEmail(b.email);
  if (!okEmail(email)) return err('Enter a valid email address.');
  if (!okKey(b.auth) || !okKey(b.rec)) return err('Bad request.');
  const open = await setting(env, 'signups_open', true);
  if (!open) return err('New sign-ups are closed at the moment. Ask the person who shared the app.', 403);
  const max = await setting(env, 'max_users', parseInt(env.MAX_USERS || '150', 10));
  const { n } = await env.DB.prepare('SELECT COUNT(*) n FROM users').first();
  if (n >= max) return err('This app has reached its user limit. Ask the person who shared it.', 403);
  if (await env.DB.prepare('SELECT 1 FROM users WHERE email=?').bind(email).first()) return err('That email already has an account. Sign in instead.', 409);
  const id = hex(rand(12)), salt = b64(rand(16)), now = Date.now();
  await env.DB.prepare('INSERT INTO users(id,email,auth,rec,salt,is_admin,created,last_seen) VALUES(?,?,?,?,?,?,?,?)')
    .bind(id, email, await sha(salt + b.auth), await sha(salt + b.rec), salt, n === 0 ? 1 : 0, now, now).run();
  return json({ token: await newSession(env, id), user: { email, admin: n === 0 } });
}

async function login(req, env) {
  const b = await req.json().catch(() => ({}));
  const email = normEmail(b.email), now = Date.now();
  const u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
  const bad = 'Email or password is wrong.';
  if (!u || !okKey(b.auth)) return err(bad, 401);
  if (u.locked_until > now) return err('Too many tries. Wait 15 minutes, or reset your password with your recovery code.', 429);
  if (!eq(await sha(u.salt + b.auth), u.auth)) {
    const f = u.fails + 1;
    await env.DB.prepare('UPDATE users SET fails=?,locked_until=? WHERE id=?').bind(f >= 8 ? 0 : f, f >= 8 ? now + 15 * 6e4 : 0, u.id).run();
    return err(bad, 401);
  }
  await env.DB.prepare('UPDATE users SET fails=0,locked_until=0,last_seen=? WHERE id=?').bind(now, u.id).run();
  return json({ token: await newSession(env, u.id), user: { email, admin: !!u.is_admin } });
}

async function recover(req, env) {
  const b = await req.json().catch(() => ({}));
  const email = normEmail(b.email), now = Date.now();
  const u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
  const bad = 'That recovery code doesn\'t match this email.';
  if (!u || !okKey(b.rec) || !okKey(b.auth) || !okKey(b.newRec)) return err(bad, 401);
  if (u.locked_until > now) return err('Too many tries. Wait 15 minutes.', 429);
  if (!eq(await sha(u.salt + b.rec), u.rec)) {
    const f = u.fails + 1;
    await env.DB.prepare('UPDATE users SET fails=?,locked_until=? WHERE id=?').bind(f >= 8 ? 0 : f, f >= 8 ? now + 15 * 6e4 : 0, u.id).run();
    return err(bad, 401);
  }
  const salt = b64(rand(16));
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET auth=?,rec=?,salt=?,fails=0,locked_until=0,last_seen=? WHERE id=?').bind(await sha(salt + b.auth), await sha(salt + b.newRec), salt, now, u.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(u.id),
    env.DB.prepare("DELETE FROM kv WHERE user_id=? AND k='pwp_aienc'").bind(u.id),
  ]);
  return json({ token: await newSession(env, u.id), user: { email, admin: !!u.is_admin } });
}

async function deleteUser(env, uid) {
  let cursor;
  do {
    const l = await env.IMG.list({ prefix: 'u/' + uid + '/', cursor });
    if (l.objects.length) await env.IMG.delete(l.objects.map(o => o.key));
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM kv WHERE user_id=?').bind(uid),
    env.DB.prepare('DELETE FROM bottles WHERE user_id=?').bind(uid),
    env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(uid),
    env.DB.prepare('DELETE FROM users WHERE id=?').bind(uid),
  ]);
}

async function pull(req, env, u) {
  const since = Math.max(0, parseInt(new URL(req.url).searchParams.get('since') || '0', 10) || 0);
  const now = Date.now();
  const kv = await env.DB.prepare('SELECT k,v,updated FROM kv WHERE user_id=? AND updated>?').bind(u.id, since).all();
  const bt = await env.DB.prepare('SELECT id,data,img_hash,updated,deleted FROM bottles WHERE user_id=? AND updated>?').bind(u.id, since).all();
  return json({ now, kv: kv.results, bottles: bt.results });
}

const MAX_V = 900000, MAX_IMG = 1500000;
async function push(req, env, u) {
  const b = await req.json().catch(() => null);
  if (!b) return err('Bad request.');
  const now = Date.now(), stmts = [];
  for (const it of (Array.isArray(b.kv) ? b.kv : []).slice(0, 200)) {
    if (typeof it.k !== 'string' || it.k.length > 80 || it.k.startsWith('__')) continue;
    const v = it.v == null ? null : String(it.v);
    if (v && v.length > MAX_V) continue;
    const t = Math.min(now, Number(it.updated) || now);
    stmts.push(env.DB.prepare('INSERT INTO kv(user_id,k,v,updated) VALUES(?,?,?,?) ON CONFLICT(user_id,k) DO UPDATE SET v=excluded.v,updated=excluded.updated WHERE excluded.updated>kv.updated').bind(u.id, it.k, v, t));
  }
  for (const it of (Array.isArray(b.bottles) ? b.bottles : []).slice(0, 60)) {
    if (typeof it.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(it.id)) continue;
    const t = Math.min(now, Number(it.updated) || now);
    const cur = await env.DB.prepare('SELECT updated,img_hash FROM bottles WHERE user_id=? AND id=?').bind(u.id, it.id).first();
    if (cur && cur.updated >= t) continue;
    const key = 'u/' + u.id + '/' + it.id;
    if (it.deleted) {
      await env.IMG.delete(key);
      stmts.push(env.DB.prepare('INSERT INTO bottles(user_id,id,data,img_hash,img_size,updated,deleted) VALUES(?,?,NULL,NULL,0,?,1) ON CONFLICT(user_id,id) DO UPDATE SET data=NULL,img_hash=NULL,img_size=0,updated=excluded.updated,deleted=1').bind(u.id, it.id, t));
      continue;
    }
    const data = typeof it.data === 'string' ? it.data : JSON.stringify(it.data || {});
    if (data.length > MAX_V) continue;
    let size = 0, hash = it.img_hash || null;
    if (typeof it.img === 'string' && it.img.startsWith('data:image/')) {
      if (it.img.length > MAX_IMG) continue;
      await env.IMG.put(key, it.img, { httpMetadata: { contentType: 'text/plain' } });
      size = it.img.length;
    } else if (cur && cur.img_hash === hash) {
      const r = await env.DB.prepare('SELECT img_size FROM bottles WHERE user_id=? AND id=?').bind(u.id, it.id).first();
      size = r ? r.img_size : 0;
    }
    stmts.push(env.DB.prepare('INSERT INTO bottles(user_id,id,data,img_hash,img_size,updated,deleted) VALUES(?,?,?,?,?,?,0) ON CONFLICT(user_id,id) DO UPDATE SET data=excluded.data,img_hash=excluded.img_hash,img_size=excluded.img_size,updated=excluded.updated,deleted=0').bind(u.id, it.id, data, hash, size, t));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ now, saved: stmts.length });
}

async function img(env, u, id) {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) return err('Not found', 404);
  const o = await env.IMG.get('u/' + u.id + '/' + id);
  if (!o) return err('Not found', 404);
  return new Response(o.body, { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store', ...cors } });
}

async function adminUsers(env) {
  const users = await env.DB.prepare(`SELECT u.id,u.email,u.is_admin,u.created,u.last_seen,
      (SELECT COUNT(*) FROM bottles b WHERE b.user_id=u.id AND b.deleted=0) bottles,
      (SELECT COALESCE(SUM(img_size),0) FROM bottles b WHERE b.user_id=u.id) img_bytes,
      (SELECT COALESCE(SUM(LENGTH(v)),0) FROM kv k WHERE k.user_id=u.id) + (SELECT COALESCE(SUM(LENGTH(data)),0) FROM bottles b WHERE b.user_id=u.id) data_bytes
    FROM users u ORDER BY u.created DESC`).all();
  const max = await setting(env, 'max_users', parseInt(env.MAX_USERS || '150', 10));
  const open = await setting(env, 'signups_open', true);
  const day = Date.now() - DAY, week = Date.now() - 7 * DAY;
  const L = users.results;
  return json({
    users: L, max_users: max, signups_open: open,
    totals: {
      users: L.length, active_week: L.filter(x => x.last_seen > week).length, new_today: L.filter(x => x.created > day).length,
      bottles: L.reduce((a, x) => a + x.bottles, 0), img_bytes: L.reduce((a, x) => a + x.img_bytes, 0), data_bytes: L.reduce((a, x) => a + x.data_bytes, 0),
    },
    free: FREE,
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (!p.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      if (p === '/api/signup' && req.method === 'POST') return await signup(req, env);
      if (p === '/api/login' && req.method === 'POST') return await login(req, env);
      if (p === '/api/recover' && req.method === 'POST') return await recover(req, env);
      if (p === '/api/status') return json({ ok: true, signups_open: await setting(env, 'signups_open', true) });
      const u = await auth(req, env);
      if (!u) return err('Please sign in again.', 401);
      if (p === '/api/me' && req.method === 'GET') return json({ email: u.email, admin: !!u.is_admin, created: u.created });
      if (p === '/api/me' && req.method === 'DELETE') { await deleteUser(env, u.id); return json({ ok: true }); }
      if (p === '/api/logout' && req.method === 'POST') {
        const t = (req.headers.get('authorization') || '').slice(7);
        await env.DB.prepare('DELETE FROM sessions WHERE token=?').bind(await sha(t)).run();
        return json({ ok: true });
      }
      if (p === '/api/sync' && req.method === 'GET') return await pull(req, env, u);
      if (p === '/api/sync' && req.method === 'POST') return await push(req, env, u);
      if (p.startsWith('/api/img/') && req.method === 'GET') return await img(env, u, decodeURIComponent(p.slice(9)));
      if (p.startsWith('/api/admin/')) {
        if (!u.is_admin) return err('Not allowed.', 403);
        if (p === '/api/admin/users' && req.method === 'GET') return await adminUsers(env);
        if (p === '/api/admin/settings' && req.method === 'POST') {
          const b = await req.json().catch(() => ({}));
          if (b.max_users != null) await setSetting(env, 'max_users', Math.max(1, Math.min(100000, parseInt(b.max_users, 10) || 1)));
          if (b.signups_open != null) await setSetting(env, 'signups_open', !!b.signups_open);
          return await adminUsers(env);
        }
        const m = p.match(/^\/api\/admin\/users\/([0-9a-f]{24})$/);
        if (m && req.method === 'DELETE') {
          if (m[1] === u.id) return err('You can\'t delete your own admin account here.');
          await deleteUser(env, m[1]);
          return await adminUsers(env);
        }
      }
      return err('Not found', 404);
    } catch (e) {
      return err('Server error: ' + (e && e.message || e), 500);
    }
  },
};
