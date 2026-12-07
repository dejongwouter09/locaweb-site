// Révisions (locaweb.ch/revision) : connexion, journal d'activité de l'élève, progression, statistiques.
// Les données sont gardées dans le même Upstash Redis que le jeu, sous des clés « revision:… » sans expiration.
import { createHash } from 'node:crypto';
import { credentials, fail } from '../lib/relay.js';

// Comptes fixes : le mot de passe ne peut pas être changé depuis le site. Seule l'empreinte est stockée ici.
const USERS = {
  mikael: { role: 'student', display: 'Mikael', courses: ['de', 'en'], hash: '8219bc3083b87e57c41206024d6e876f00fe36db5a08f005c7e54a9360ff3556' },
  elin: { role: 'student', display: 'Elin', courses: ['math'], dailyMin: 20, hash: '8219bc3083b87e57c41206024d6e876f00fe36db5a08f005c7e54a9360ff3556' },
  wouter: { role: 'teacher', display: 'Wouter', hash: 'c2462cbfe702fa2cdceb6d8279634226bd6c0ed69078e65bd6cac9e019fe848f' },
};
const STUDENTS = Object.keys(USERS).filter((k) => USERS[k].role === 'student');
// Mikael était le seul élève au début : son journal garde l'ancienne clé « events ».
const eventsKey = (user) => (user === 'mikael' ? 'events' : `events:${user}`);
// Orthographes acceptées pour le prénom (sans accents ni majuscules).
const ALIASES = { mikael: 'mikael', michael: 'mikael', mickael: 'mikael', mikail: 'mikael', elin: 'elin', eline: 'elin', wouter: 'wouter' };
const MAX_EVENTS = 50000;

const hash = (pw) => createHash('sha256').update('revision-locaweb:' + String(pw)).digest('hex');
const err = (msg, status) => Object.assign(new Error(msg), { status });

function auth(body) {
  const raw = String(body.name || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const user = ALIASES[raw];
  const u = user && USERS[user];
  if (!u || hash(String(body.pw || '').trim()) !== u.hash) throw err('Mauvais prénom ou mot de passe', 401);
  return { user, ...u };
}

// Plusieurs bases peuvent être liées au projet (une ancienne supprimée, une nouvelle) : on essaie chaque paire
// URL + jeton trouvée dans l'environnement et on garde la première qui répond.
let WORKING = null;
function candidates() {
  const out = [];
  for (const [k, v] of Object.entries(process.env)) {
    const m = k.match(/^(.*?)(KV_REST_API_URL|REDIS_REST_URL)$/);
    if (!m || !v || !v.trim().startsWith('https://')) continue;
    const t = process.env[m[1] + m[2].replace('URL', 'TOKEN')];
    if (t) out.push({ url: v.trim(), token: t.trim(), name: k });
  }
  const c = credentials();
  if (c.url && c.token && !out.some((o) => o.url === c.url)) out.push({ url: c.url, token: c.token, name: 'relay' });
  return out;
}
async function send(cred, cmds) {
  const res = await fetch(cred.url.replace(/\/$/, '') + '/pipeline', {
    method: 'POST', headers: { Authorization: `Bearer ${cred.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds), signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(data) || data.some((d) => d.error)) throw err('Base de données indisponible', 502);
  return data.map((d) => d.result);
}
async function pipeline(commands) {
  const list = candidates();
  if (!list.length) throw err('Base de données non configurée', 503);
  const base = `revision:${process.env.VERCEL_ENV || 'dev'}:`;
  const cmds = commands.map(([c, key, ...rest]) => [c, base + key, ...rest.map(String)]);
  if (WORKING) { try { return await send(WORKING, cmds); } catch (e) { WORKING = null; } }
  let last;
  for (const c of list) { try { const r = await send(c, cmds); WORKING = c; return r; } catch (e) { last = e; } }
  throw last;
}

function json(res, obj) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      // Diagnostic sans données personnelles : la base répond-elle, et combien d'événements par élève ?
      const list = candidates();
      const out = { configured: list.length > 0, candidates: list.map((c) => c.name), env: process.env.VERCEL_ENV || 'dev', vars: Object.keys(process.env).filter((k) => /REDIS|KV_/.test(k)) };
      try { const r = await pipeline(STUDENTS.flatMap((u) => [['LLEN', eventsKey(u)], ['EXISTS', `progress:${u}`]]));
        out.storage = 'ok'; out.using = WORKING && WORKING.name; out.students = Object.fromEntries(STUDENTS.map((u, i) => [u, { events: r[2 * i], progressSaved: !!r[2 * i + 1] }])); }
      catch (e) { out.storage = 'error: ' + e.message; out.cause = e.cause ? String(e.cause.code || e.cause.message || e.cause) : null;
      }
      return json(res, out);
    }
    if (req.method !== 'POST') throw err('POST attendu', 405);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const me = auth(body);

    if (body.action === 'login') {
      // La connexion ne dépend pas de la base : si elle ne répond pas, on entre quand même (sans progression enregistrée).
      let progress = null, storage = true;
      try { const [prog] = await pipeline([['GET', `progress:${me.user}`]]); progress = prog ? JSON.parse(prog) : null; }
      catch (e) { storage = false; console.error('revision login storage', e.message); }
      return json(res, { user: me.user, role: me.role, display: me.display, courses: me.courses || null, dailyMin: me.dailyMin || 0, progress, storage });
    }

    if (body.action === 'save') {
      const text = JSON.stringify(body.progress || {});
      if (text.length > 200_000) throw err('Progression trop grande', 400);
      await pipeline([['SET', `progress:${me.user}`, text]]);
      res.statusCode = 204;
      return res.end();
    }

    if (body.action === 'log') {
      // Seule l'activité de l'élève est enregistrée ; celle du prof ne fausse pas les statistiques.
      const events = Array.isArray(body.events) ? body.events.slice(0, 500) : [];
      if (me.role === 'student' && events.length) {
        const rows = events.map((e) => JSON.stringify({ ...e, user: me.user, at: Date.now() })).filter((t) => t.length < 4000);
        const key = eventsKey(me.user);
        await pipeline([['RPUSH', key, ...rows], ['LTRIM', key, -MAX_EVENTS, -1]]);
      }
      res.statusCode = 204;
      return res.end();
    }

    if (body.action === 'stats') {
      if (me.role !== 'teacher') throw err('Réservé au prof', 403);
      const who = STUDENTS.includes(body.student) ? body.student : STUDENTS[0];
      const [rows, prog] = await pipeline([['LRANGE', eventsKey(who), 0, -1], ['GET', `progress:${who}`]]);
      return json(res, {
        student: USERS[who].display, studentId: who,
        students: STUDENTS.map((id) => ({ id, display: USERS[id].display })),
        events: (rows || []).map((r) => JSON.parse(r)), progress: prog ? JSON.parse(prog) : null,
      });
    }

    throw err('Action inconnue', 400);
  } catch (e) {
    fail(res, e);
  }
}
