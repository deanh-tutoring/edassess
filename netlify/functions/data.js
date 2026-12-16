// EdAssess shared data store — Netlify Function backed by Netlify Blobs.
//
// v2 STORAGE MODEL (replaces the old single "state" blob)
// ─────────────────────────────────────────────────────────────────────────────
// The old design kept EVERY test, assignment and student submission in ONE blob and
// rewrote the whole thing on every request. That caused:
//   • lost updates  — two overlapping requests (e.g. a student's autosave and your Save)
//                     each read the old blob and the last writer silently erased the other
//   • oversize failures — requests/responses are capped at ~6 MB, and a single photo
//                     pasted into a test could push every save over the limit
//   • slow saves    — each save read + rewrote megabytes of unrelated data
//
// Now every record is its own blob, so writes can't collide across records:
//   v2/test/<id>                 { rev, updatedAt, snapTs, data }   one per test
//   v2/asg/<id>                  assignment
//   v2/sub/<assignmentId>/<id>   student submission
//   v2/subidx/<id>               → assignmentId (lookup by submission id)
//   v2/peer/<id>                 peer-review session
//   v2/img/<sha1>                { t, b }  images, stored once, served by URL
//   v2/hist/<testId>/<rev>       automatic snapshots of every test
//   v2/trash/test|asg/<id>       deleted items, recoverable
//   v2/meta                      migration marker
// The legacy "state" blob is NEVER modified or deleted — it stays as a permanent backup.
//
// Test writes carry the revision the client last saw ("baseRev"). If someone else saved
// in between, the server answers 409 + their copy instead of silently overwriting.

const { getStore } = require('@netlify/blobs');
const crypto = require('crypto');

const LEGACY_KEY = 'state';
const P = {
  test: 'v2/test/', asg: 'v2/asg/', sub: 'v2/sub/', subidx: 'v2/subidx/', peer: 'v2/peer/',
  img: 'v2/img/', hist: 'v2/hist/', trash: 'v2/trash/', meta: 'v2/meta',
  notif: 'v2/notif/', push: 'v2/push/', pushep: 'v2/pushep/',
};
const MAX_BODY = 5.5 * 1024 * 1024;       // stay under the platform's ~6 MB request cap
const RESP_BUDGET = 4.5 * 1024 * 1024;    // stay under the ~6 MB response cap (headroom for headers)
const SNAP_EVERY_MS = 3 * 60 * 1000;      // at most one automatic snapshot per test per 3 minutes…
const SNAP_KEEP = 60;                     // …keeping the most recent 60
const INLINE_IMG_MIN = 4000;              // data-URIs smaller than this stay inline
const MIGRATE_BUDGET_MS = +process.env.EA_MIGRATE_BUDGET_MS || 7000;   // one invocation migrates for at most this long, then resumes next call
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};
const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS };

function store() {
  return getStore({
    name: 'edassess-data',
    siteID: process.env.NETLIFY_SITE_ID,
    token: process.env.NETLIFY_BLOBS_TOKEN,
    consistency: 'strong',
  });
}
const getJ = (key) => store().get(key, { type: 'json' });
const putJ = (key, val) => store().setJSON(key, val);
const delK = (key) => store().delete(key);
async function listKeys(prefix) {
  const out = await store().list({ prefix });
  return (out.blobs || []).map((b) => b.key);
}
async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
function reply(statusCode, obj, extra) {
  return { statusCode, headers: { ...JSON_HEADERS, ...(extra || {}) }, body: JSON.stringify(obj) };
}
// Google Docs / Sheets / Slides / Forms / Drive links: recognised from the URL alone, so a teacher can also just paste one.
function googleInfo(u) {
  try {
    const x = new URL(u), h = x.hostname;
    if (h === 'docs.google.com') {
      const m = /^\/(document|spreadsheets|presentation|forms)\/d\/(?:e\/)?([\w-]{10,120})/.exec(x.pathname);
      return m ? { kind: m[1], id: m[2] } : null;
    }
    if (h === 'drive.google.com') {
      let m = /^\/file\/d\/([\w-]{10,120})/.exec(x.pathname); if (m) return { kind: 'file', id: m[1] };
      m = /^\/drive\/(?:u\/\d+\/)?folders\/([\w-]{10,120})/.exec(x.pathname); if (m) return { kind: 'folder', id: m[1] };
    }
  } catch (e) { /* not a URL */ }
  return null;
}

/* ── Google Drive access held for the class owner, so co-teachers can place files without waiting ──
   The owner approves once. Only a refresh token is kept (encrypted), never an email address. */
const gKey = () => crypto.createHash('sha256').update('gdrive:' + (process.env.EA_AUTH_SECRET || '')).digest();
const gEnc = (t) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', gKey(), iv), e = Buffer.concat([c.update(t, 'utf8'), c.final()]); return [iv, c.getAuthTag(), e].map((b) => b.toString('base64')).join('.'); };
const gDec = (t) => { const [iv, tag, e] = String(t).split('.').map((x) => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', gKey(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(e), d.final()]).toString('utf8'); };
async function gToken(form) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID || '', client_secret: process.env.GOOGLE_CLIENT_SECRET || '', ...form }) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error_description || j.error || 'Google refused the request.'); return j;
}
async function ownerDrive(c) {
  if (c.collab && c.collab.instantOff) return null;
  const rec = await getJ(U_PREFIX + ownerOf(c)); if (!rec || !rec.gRefresh) return null;
  try { const t = await gToken({ grant_type: 'refresh_token', refresh_token: gDec(rec.gRefresh) }); return t.access_token || null; } catch (e) { return null; }
}
async function dr(tok, path, opt) {
  const r = await fetch('https://www.googleapis.com/drive/v3/' + path, { ...(opt || {}), headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' } });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j.error && j.error.message) || ('Drive ' + r.status)); return j;
}
const bad = (msg, code = 400, more) => reply(code, { error: msg, ...(more || {}) });
const okId = (id) => typeof id === 'string' && ID_RE.test(id);
const okRev = (r) => /^\d{1,9}$/.test(String(r));
class MigrationPending extends Error {}

/* ── images: data-URIs are pulled out of records and stored once, by content hash ── */
const DATA_URI = /data:(image\/(?:png|jpe?g|gif|webp|svg\+xml)|application\/pdf);base64,([A-Za-z0-9+/=]+)/g;
async function externalizeImages(root) {
  const holders = [];
  (function walk(node) {
    if (Array.isArray(node)) {
      node.forEach((v, i) => { if (typeof v === 'string') { if (v.includes('data:image/') || v.includes('data:application/pdf')) holders.push([node, i]); } else if (v && typeof v === 'object') walk(v); });
    } else if (node && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (typeof v === 'string') { if (v.includes('data:image/') || v.includes('data:application/pdf')) holders.push([node, k]); }
        else if (v && typeof v === 'object') walk(v);
      }
    }
  })(root);
  let count = 0;
  const jobs = new Map();
  for (const [parent, key] of holders) {
    const str = parent[key];
    const next = str.replace(DATA_URI, (m, mime, b64) => {
      if (b64.length < INLINE_IMG_MIN) return m;
      const hash = crypto.createHash('sha1').update(b64).digest('hex');
      jobs.set(hash, { mime, b64 });
      count++;
      return '/.netlify/functions/data?img=' + hash;
    });
    if (next !== str) parent[key] = next;
  }
  await mapLimit([...jobs.entries()], 6, async ([hash, v]) => {
    const key = P.img + hash;
    if (!(await getJ(key))) await putJ(key, { t: v.mime, b: v.b64 });
  });
  return count;
}

/* ── migration: legacy single blob → per-record blobs (idempotent, resumable, non-destructive) ──
   Each invocation migrates for at most MIGRATE_BUDGET_MS, saves a progress cursor, and answers
   503 "retry" until done, so a function timeout can never corrupt or restart the work. */
let _migrated = false;
async function ensureMigrated() {
  if (_migrated) return;
  if (await getJ(P.meta)) { _migrated = true; return; }
  const legacy = await getJ(LEGACY_KEY);
  const deadline = Date.now() + MIGRATE_BUDGET_MS;
  const prog = (await getJ('v2/migrating')) || { tests: 0, assignments: 0, submissions: 0, peerSessions: 0 };
  const steps = [
    ['tests', async (t) => {
      if (!(await getJ(P.test + t.id))) {
        const data = JSON.parse(JSON.stringify(t));
        await externalizeImages(data);
        await putJ(P.test + t.id, { rev: 1, updatedAt: t.updatedAt || new Date().toISOString(), snapTs: 0, data });
      }
    }],
    ['assignments', async (a) => { if (!(await getJ(P.asg + a.id))) await putJ(P.asg + a.id, a); }],
    ['submissions', async (s) => {
      const aid = okId(s.assignmentId) ? s.assignmentId : '_';
      if (!(await getJ(P.sub + aid + '/' + s.id))) {
        const clean = JSON.parse(JSON.stringify(s));
        delete clean._orderedQuestions;          // old shuffle bookkeeping: a full copy of the test (with images) per student
        await externalizeImages(clean);
        await putJ(P.sub + aid + '/' + s.id, clean);
      }
      await putJ(P.subidx + s.id, aid);
    }],
    ['peerSessions', async (p) => { if (!(await getJ(P.peer + p.id))) await putJ(P.peer + p.id, p); }],
  ];
  if (legacy) {
    for (const [name, fn] of steps) {
      const list = Array.isArray(legacy[name]) ? legacy[name] : [];
      while (prog[name] < list.length) {
        const rec = list[prog[name]];
        if (rec && okId(rec.id)) await fn(rec);
        prog[name]++;
        if (Date.now() > deadline && prog[name] < list.length || (Date.now() > deadline && name !== 'peerSessions')) {
          await putJ('v2/migrating', prog);            // always made progress ≥ 1 item before yielding
          throw new MigrationPending('migrating');
        }
      }
    }
  }
  const counts = legacy ? { tests: (legacy.tests || []).length, assignments: (legacy.assignments || []).length, submissions: (legacy.submissions || []).length, peerSessions: (legacy.peerSessions || []).length } : { tests: 0, assignments: 0, submissions: 0, peerSessions: 0 };
  await putJ(P.meta, { migratedAt: new Date().toISOString(), from: legacy ? LEGACY_KEY : null, counts });
  await delK('v2/migrating');
  _migrated = true;
}

/* ── tests ── */
// grader-only rubric material must never reach a student's browser
const stripRub = (t) => { if (!t) return t; const o = JSON.parse(JSON.stringify(t)); const w = (n) => { if (Array.isArray(n)) n.forEach(w); else if (n && typeof n === 'object') { delete n.rubricGuide; delete n.rubricModel; delete n.rubricBank; Object.values(n).forEach(w); } }; w(o); return o; };
const unwrapTest = (rec) => (rec ? { ...rec.data, rev: rec.rev } : null);
async function snapshot(id, rec) {
  await putJ(`${P.hist}${id}/${String(rec.rev).padStart(8, '0')}`, {
    rev: rec.rev, ts: rec.updatedAt, title: rec.data.title || '', count: (rec.data.questions || []).length, data: rec.data,
  });
  const keys = (await listKeys(`${P.hist}${id}/`)).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - SNAP_KEEP))) await delK(k);
}
async function putTest(test, baseRev, force, user) {
  if (!test || !okId(test.id)) return bad('Test needs a valid id.');
  const cleaned = JSON.parse(JSON.stringify(test)); delete cleaned.rev;
  const externalized = await externalizeImages(cleaned);
  const key = P.test + test.id;
  const cur = await getJ(key);
  let role = 'owner';
  if (cur) {
    role = testRole(cur.data, user);
    if (!role) return bad('You do not have access to this test.', 403);
    if (role === 'view') return bad('This test is shared with you as view-only.', 403);
    cleaned.ownerId = ownerOf(cur.data);
    cleaned.sharedWith = cur.data.sharedWith || [];       // sharing only changes through the shareTest action
  } else {
    cleaned.ownerId = lc(user.username);
    cleaned.sharedWith = [];
  }
  cleaned.ownerName = undefined; delete cleaned.ownerName;
  if (!force) {
    if (cur && (baseRev === null || baseRev === undefined || cur.rev !== baseRev)) {
      return bad('This test was changed somewhere else since you opened it.', 409, { conflict: true, serverRev: cur.rev, server: unwrapTest(cur) });
    }
    if (!cur && baseRev !== null && baseRev !== undefined) {
      const trashed = await getJ(P.trash + 'test/' + test.id);
      return bad(trashed ? 'This test was deleted somewhere else.' : 'This test no longer exists on the server.', 409, { conflict: true, deleted: true, serverRev: null });
    }
  }
  const now = new Date().toISOString();
  const rev = (cur ? cur.rev : 0) + 1;
  let snapTs = cur ? cur.snapTs || 0 : 0;
  if (cur) {
    const shrank = (cleaned.questions || []).length < (cur.data.questions || []).length;
    if (shrank || Date.now() - snapTs > SNAP_EVERY_MS) { await snapshot(test.id, cur); snapTs = Date.now(); }
  }
  await putJ(key, { rev, updatedAt: now, snapTs, data: cleaned });
  return reply(200, { ok: true, rev, externalized, test: externalized ? { ...cleaned, rev } : undefined, serverTime: now });
}
async function deleteEntity(kind, id, user) {
  if (!okId(id)) return null;
  const key = (kind === 'test' ? P.test : P.asg) + id;
  const cur = await getJ(key);
  if (!cur) return null;
  const own = ownerOf(kind === 'test' ? cur.data : cur);
  if (own !== lc(user.username) && lc(user.username) !== ADMIN_USER) return bad('Only the owner can delete this.', 403);
  dropAsgCache();
  await putJ(`${P.trash}${kind}/${id}`, { deletedAt: new Date().toISOString(), rec: cur });
  if (kind === 'test') { try { await snapshot(id, cur); } catch (e) { /* trash copy already written */ } }
  await delK(key);
  return null;
}

/* ── reads ── */
async function readAll(prefix) {
  const keys = (await listKeys(prefix)).sort();
  return { keys, vals: await mapLimit(keys, 24, getJ) };
}
async function readCore(user) {
  const [t, a, p] = await Promise.all([readAll(P.test), readAll(P.asg), readAll(P.peer)]);
  const asgs = a.vals.filter(Boolean).filter((x) => asgRole(x, user));
  const viaAsg = new Set(asgs.map((x) => x.testId));
  const tests = t.vals.filter(Boolean).filter((r) => testRole(r.data, user) || viaAsg.has(r.data.id)).map(unwrapTest);
  const ids = new Set(tests.map((x) => x.id));
  const peers = p.vals.filter(Boolean).filter((x) => ownerOf(x) === lc(user.username) || (ids.has(x.testId) && asgs.some((g) => g.testId === x.testId)));
  const _cls = await classesForTeacher(user);
  const names = await namesFor(new Set([...tests.map((x) => ownerOf(x)), ...tests.flatMap((x) => (x.sharedWith || []).map((s) => s.u)), ...asgs.map(ownerOf), ...asgs.flatMap((x) => x.coTeachers || []), ...(_cls || []).flatMap((c) => [c.ownerId, ...(c.coTeachers || []), ...(c.materials || []).map((m) => m.by)])]));
  return { tests, assignments: asgs, peerSessions: peers, teachers: names, classes: _cls };
}
// Submissions come in pages that respect the response-size cap.
async function readSubsPage(prefix, after, keyOk) {
  const keys = (await listKeys(prefix)).sort().filter((k) => (!after || k > after) && (!keyOk || keyOk(k)));
  const out = [];
  let bytes = 0, last = null;
  for (let i = 0; i < keys.length; i += 12) {
    const chunk = keys.slice(i, i + 12);
    const vals = await Promise.all(chunk.map(getJ));
    for (let j = 0; j < chunk.length; j++) {
      const v = vals[j]; if (!v) continue;
      const sz = JSON.stringify(v).length;
      if (out.length && bytes + sz > RESP_BUDGET) return { submissions: out, next: last };
      out.push(v); bytes += sz; last = chunk[j];
    }
  }
  return { submissions: out, next: null };
}
async function readFull(user) {
  const core = await readCore(user);
  const ok = await subKeyFilter(user);
  const page = await readSubsPage(P.sub, null, ok);
  // teacher-written sample responses for peer review live outside any assignment
  const tids = new Set(core.tests.map((x) => x.id));
  const sk = await listKeys(P.sub + '_/');
  const samples = (await mapLimit(sk, 12, getJ)).filter((v) => v && v.sample && tids.has(v.testId));
  return { ...core, submissions: page.submissions.concat(samples), truncated: !!page.next };
}
async function subKeyFilter(user) {
  const ids = await myAsgIds(user);
  const me = lc(user.username);
  return (k) => { const aid = subAid(k); return ids.has(aid) || (aid === '_' && me === ADMIN_USER); };
}
async function canTouchSub(sub, user) {
  if (!sub) return false;
  if (okId(sub.assignmentId)) { const a = await getJ(P.asg + sub.assignmentId); return !!asgRole(a, user); }
  if (sub.sample && okId(sub.testId)) { const r = await getJ(P.test + sub.testId); return !!r && (testRole(r.data, user) || lc(user.username) === ADMIN_USER); }
  return lc(user.username) === ADMIN_USER;
}
// names the students may see: assignment/test owners, co-teachers, graders, commenters, op senders
async function teachersForStudent(asg, test, subs) {
  const set = new Set();
  if (asg) { set.add(ownerOf(asg)); (asg.coTeachers || []).forEach((x) => set.add(lc(x))); }
  if (test) set.add(ownerOf(test.data || test));
  for (const s of subs || []) {
    if (s.gradedBy) set.add(lc(s.gradedBy));
    Object.values(s.commentBy || {}).forEach((x) => set.add(lc(x)));
    (s.instructorOps || []).forEach((o) => { if (o.by) set.add(lc(o.by)); });
  }
  return namesFor(set);
}
async function findSub(id) {
  if (!okId(id)) return null;
  const aid = await getJ(P.subidx + id);
  if (aid) { const s = await getJ(P.sub + aid + '/' + id); if (s) return s; }
  for (const k of await listKeys(P.sub)) if (k.endsWith('/' + id)) return getJ(k);
  return null;
}

/* ── submissions / peer / assignments ── */
let _grp = null;
const grp = () => _grp || (_grp = require('./group.js')({ getJ, putJ, delK, listKeys, mapLimit, bad, reply, okId, lc, allClasses, ownerOf, P }));
async function upsertSubmission(sub, user, student) {
  if (!sub || !okId(sub.id)) return bad('Submission needs a valid id.');
  const aid = okId(sub.assignmentId) ? sub.assignmentId : '_';
  const clean = JSON.parse(JSON.stringify(sub));
  await externalizeImages(clean);
  const key = P.sub + aid + '/' + sub.id;
  const prev = await getJ(key);
  delete clean.gradedBy; delete clean.commentBy; delete clean.studentKey;
  if (clean.groupId && !user) {   // a group member's work is exactly what the group decided, filled in by the server
    if (!/^g_[A-Za-z0-9_-]{1,40}$/.test(String(clean.id))) return bad('Bad group submission id.');
    const gv = await grp().verify(clean, student); if (gv.err) return gv.err;
    clean.answers = gv.answers; clean.groupName = gv.groupName; clean.groupMembers = gv.members;
  }
  if (!user) { delete clean.graded; delete clean.gradedAt; if (prev && prev.graded) { clean.graded = true; clean.gradedAt = prev.gradedAt || null; } }
  if (!user) {
    const asg0 = okId(clean.assignmentId) ? await getJ(P.asg + clean.assignmentId) : null;
    if (student && student._ro) return bad('This is a preview. Open student view as a specific student to take or submit work.', 403);
    const deny = await accessCheckAssignment(asg0, student);
    if (deny) return deny;
    if (prev && prev.studentKey && (!student || student.key !== prev.studentKey)) return reply(403, { error: 'This submission belongs to another account.' });
    if (student && student._imp) clean.viaTeacher = student._imp;
    if (student) { clean.studentKey = student.key; if (asg0 && asg0.requireAccount) clean.studentName = student.name; }
  } else if (prev && prev.studentKey) clean.studentKey = prev.studentKey;
  else if (user && typeof sub.scanStudentKey === 'string' && sub.scanStudentKey.length < 80) { const sk = String(sub.scanStudentKey); if ((await allClasses()).some((c) => classRole(c, user) && (c.students || []).some((x) => x.key === sk))) clean.studentKey = sk; }
  delete clean.scanStudentKey;
  if (user) {
    if (!(await canTouchSub(clean, user)) && !(prev && (await canTouchSub(prev, user)))) return bad('You do not have access to this assignment.', 403);
    const me = lc(user.username);
    clean.gradedBy = me; clean.commentBy = { ...((prev && prev.commentBy) || {}) };
    const before = (prev && prev.comments) || {};
    for (const k of Object.keys(clean.comments || {})) if (clean.comments[k] !== before[k]) clean.commentBy[k] = me;
  } else if (prev) {
    if (prev.gradedBy) clean.gradedBy = prev.gradedBy;
    if (prev.commentBy) clean.commentBy = prev.commentBy;
  }
  // a request that was delayed in transit must not overwrite a newer one (two devices, retries…)
  if (prev && Number.isFinite(prev._v) && Number.isFinite(clean._v) && clean._v < prev._v) {
    return reply(200, { ok: true, stale: true, serverTime: new Date().toISOString() });
  }
  if (prev && Array.isArray(prev.instructorOps) && prev.instructorOps.length) {
    // `instructorOps` is owned by the server so a student's routine autosave can never erase
    // an instructor's pending "+5 minutes" / "end section".
    const have = new Set((clean.instructorOps || []).map((o) => o.id));
    clean.instructorOps = (clean.instructorOps || []).concat(prev.instructorOps.filter((o) => !have.has(o.id)));
  }
  await putJ(key, clean);
  if (user && clean.groupId && /^g_/.test(String(clean.id))) {   // one grade for the whole group: copy it to every member's copy
    const keep = new Set(['id', 'studentName', 'studentKey', 'startedAt', 'submittedAt', 'viaTeacher', '_v', 'answers']);
    for (const k of await listKeys(P.sub + aid + '/g_' + String(clean.groupId).replace(/[^A-Za-z0-9_-]/g, '') + '_')) {
      if (k === key) continue; const sib = await getJ(k); if (!sib) continue;
      const m2 = { ...sib }; for (const f of Object.keys(clean)) if (!keep.has(f)) m2[f] = clean[f];
      await putJ(k, m2);
    }
  }
  if (clean.studentKey) await putJ(SS_PREFIX + clean.studentKey + '/' + clean.id, { id: clean.id, aid, at: new Date().toISOString() });
  if (!prev) await putJ(P.subidx + sub.id, aid);
  return reply(200, { ok: true, serverTime: new Date().toISOString() });
}
async function deleteSubs(ids, user) {
  for (const id of ids) {
    if (!okId(id)) continue;
    if (!(await canTouchSub(await findSub(id), user))) return bad('You do not have access to delete that.', 403);
    const aid = await getJ(P.subidx + id);
    if (aid) await delK(P.sub + aid + '/' + id);
    else for (const k of await listKeys(P.sub)) if (k.endsWith('/' + id)) await delK(k);
    await delK(P.subidx + id);
  }
  return null;
}
async function putSimple(prefix, obj, user) {
  if (!obj || !okId(obj.id)) return bad('Record needs a valid id.');
  const clean = JSON.parse(JSON.stringify(obj));
  await externalizeImages(clean);
  const cur = await getJ(prefix + obj.id);
  if (prefix === P.asg) {
    if (!user) return AUTH_ERR();
    if (cur) {
      const r = asgRole(cur, user);
      if (!r) return bad('You do not have access to this assignment.', 403);
      clean.ownerId = ownerOf(cur);
      clean.coTeachers = cur.coTeachers || [];            // changes only through the setCoTeachers action
    } else {
      clean.ownerId = lc(user.username);
      clean.coTeachers = await cleanCoTeachers(clean.coTeachers, clean.ownerId);
      if (okId(clean.testId)) {
        const t = await getJ(P.test + clean.testId);
        if (!t || !testRole(t.data, user)) return bad('You do not have access to that test.', 403);
      }
    }
    {
      const mine = (await allClasses()).filter((c) => classRole(c, user)).map((c) => c.id);
      clean.classIds = (Array.isArray(clean.classIds) ? clean.classIds : []).filter((id) => mine.includes(id));
      clean.requireAccount = !!clean.requireAccount;
      clean.dueAt = clean.dueAt ? String(clean.dueAt).slice(0, 40) : null;
    }
    dropAsgCache();
  } else if (prefix === P.peer) {
    // students submit peer reviews through this too, so it is open — but ownership can never be changed
    if (cur) { if (cur.ownerId) clean.ownerId = cur.ownerId; else delete clean.ownerId; }
    else if (user) clean.ownerId = lc(user.username);
    else return AUTH_ERR();
  }
  await putJ(prefix + obj.id, clean);
  if (prefix === P.asg) {
    const before = new Set((cur && cur.classIds) || []);
    for (const cid of (clean.classIds || []).filter((id) => !before.has(id))) {
      const when = clean.dueAt ? ' Due ' + new Date(clean.dueAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + '.' : '';
      await notifyClass(cid, { title: 'New ' + (clean.survey ? 'survey' : 'assignment') + ': ' + String(clean.title || 'Assessment').slice(0, 60), body: 'Open EdAssess to get started.' + when, url: '/#/class/' + cid, tag: 'asg-' + clean.id });
    }
  }
  return reply(200, { ok: true, ...(prefix === P.asg ? { assignment: clean } : {}) });
}

/* ═══════════════ ACCOUNTS & ACCESS ═══════════════
   Secrets live ONLY in Netlify environment variables (never in the page or the repo):
     EA_AUTH_SECRET       long random string used to sign login tokens
     EA_ADMIN_PASSWORD    first password for the DeanH admin account (changed at first sign-in)
     EA_TEACHER_KEYWORD   keyword required to create a teacher account
     EA_ADMIN_RESET       optional; set/change this value to reset DeanH back to EA_ADMIN_PASSWORD
   Passwords are stored only as scrypt hashes.                                                     */
const U_PREFIX = 'v2/user/';
const ADMIN_USER = 'deanh';
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
const USER_RE = /^[A-Za-z0-9_.-]{3,30}$/;
const b64u = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const lc = (s) => String(s || '').trim().toLowerCase();
function secret() { return process.env.EA_AUTH_SECRET || ''; }
function signToken(u, ttl, extra) {
  const p = b64u(JSON.stringify({ u, exp: Date.now() + (ttl || TOKEN_TTL_MS), ...(extra || {}) }));
  return p + '.' + b64u(crypto.createHmac('sha256', secret()).update(p).digest());
}
function tokenMeta(tok) {   // payload of a valid token (used for teacher "student view" sessions)
  const u = readToken(tok); if (!u) return null;
  try { return JSON.parse(Buffer.from(tok.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); } catch (e) { return null; }
}
function readToken(tok) {
  if (!secret() || typeof tok !== 'string') return null;
  const [p, sig] = tok.split('.');
  if (!p || !sig) return null;
  const good = b64u(crypto.createHmac('sha256', secret()).update(p).digest());
  const a = Buffer.from(sig), b = Buffer.from(good);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const d = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); return d.exp > Date.now() ? d.u : null; } catch (e) { return null; }
}
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 64).toString('hex'); }
function sameStr(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const pubUser = (u) => ({ username: u.username, name: u.name, role: u.role, mustChange: !!u.mustChange });
async function setPassword(u, pw, mustChange) {
  u.salt = crypto.randomBytes(16).toString('hex'); u.hash = hashPw(pw, u.salt); u.mustChange = !!mustChange;
  u.fails = 0; u.lockUntil = 0; u.pwAt = new Date().toISOString();
  await putJ(U_PREFIX + lc(u.username), u);
}
async function ensureAdmin() {
  const pw = process.env.EA_ADMIN_PASSWORD;
  let u = await getJ(U_PREFIX + ADMIN_USER);
  if (!pw) return u;
  const mark = process.env.EA_ADMIN_RESET || '';
  if (!u) { u = { username: 'DeanH', name: 'Dean H', role: 'admin', createdAt: new Date().toISOString(), resetMark: mark }; await setPassword(u, pw, true); }
  else if (mark && u.resetMark !== mark) { u.resetMark = mark; await setPassword(u, pw, true); }
  return u;
}
async function userFromEvent(event) {
  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  const name = m && readToken(m[1]);
  if (!name || name.startsWith('s:')) return null;
  const u = await getJ(U_PREFIX + name);
  return u && !u.disabled ? u : null;
}
const AUTH_ERR = () => reply(401, { error: 'Please sign in.', auth: true });
async function namesFor(set) {
  const out = {};
  await mapLimit([...set].filter(Boolean), 8, async (k) => {
    const u = await getJ(U_PREFIX + lc(k));
    out[lc(k)] = u ? u.name : k;
  });
  return out;
}
async function authAction(body, user) {
  const a = body.action;
  if (a === 'login') {
    if (!secret()) return bad('Sign-in is not configured yet: the site owner must set EA_AUTH_SECRET.', 500);
    await ensureAdmin();
    const key = U_PREFIX + lc(body.username);
    const u = USER_RE.test(String(body.username || '')) ? await getJ(key) : null;
    if (!u) { hashPw(body.password || '', 'x'.repeat(16)); return bad('Wrong username or password.', 401); }
    if (u.lockUntil && u.lockUntil > Date.now()) return bad('Too many attempts. Wait a minute and try again.', 429);
    if (u.disabled || !sameStr(hashPw(body.password || '', u.salt), u.hash)) {
      u.fails = (u.fails || 0) + 1;
      if (u.fails >= 5) { u.fails = 0; u.lockUntil = Date.now() + 60000; }
      await putJ(key, u);
      return bad('Wrong username or password.', 401);
    }
    if (u.fails || u.lockUntil) { u.fails = 0; u.lockUntil = 0; await putJ(key, u); }
    return reply(200, { token: signToken(lc(u.username)), user: pubUser(u) });
  }
  if (a === 'signup') {
    if (!secret()) return bad('Sign-up is not configured yet: the site owner must set EA_AUTH_SECRET.', 500);
    const kw = process.env.EA_TEACHER_KEYWORD;
    if (!kw) return bad('Teacher sign-up is not configured yet.', 500);
    if (body.agree !== true) return bad('Please confirm you are 13 or older and agree to the Terms of Service and Privacy Policy.');
    if (!sameStr(lc(body.keyword), lc(kw))) return bad('That keyword is not right.', 403);
    const username = String(body.username || '').trim(), name = String(body.name || '').trim().slice(0, 60);
    if (!USER_RE.test(username)) return bad('Username: 3–30 letters, numbers, . _ -');
    if (!name) return bad('Enter the name students should see.');
    if (String(body.password || '').length < 8) return bad('Password needs at least 8 characters.');
    await ensureAdmin();
    if (await getJ(U_PREFIX + lc(username))) return bad('That username is taken.', 409);
    const u = { username, name, role: 'teacher', createdAt: new Date().toISOString(), termsAt: new Date().toISOString(), termsV: TERMS_V };
    await setPassword(u, body.password, false);
    return reply(200, { token: signToken(lc(username)), user: pubUser(u) });
  }
  if (!['me', 'changePassword', 'updateProfile', 'listTeachers', 'adminListUsers', 'adminResetPassword', 'adminSetDisabled'].includes(a)) return null;
  if (!user) return AUTH_ERR();
  if (a === 'me') return reply(200, { user: pubUser(user) });
  if (a === 'changePassword') {
    if (String(body.newPassword || '').length < 8) return bad('New password needs at least 8 characters.');
    if (!user.mustChange && !sameStr(hashPw(body.oldPassword || '', user.salt), user.hash)) return bad('Current password is wrong.', 403);   // after a reset the sign-in itself proved the temporary password
    await setPassword(user, body.newPassword, false);
    return reply(200, { ok: true, user: pubUser(user) });
  }
  if (a === 'updateProfile') {
    const name = String(body.name || '').trim().slice(0, 60);
    if (!name) return bad('Name is empty.');
    user.name = name; await putJ(U_PREFIX + lc(user.username), user);
    return reply(200, { ok: true, user: pubUser(user) });
  }
  if (a === 'listTeachers') {
    const keys = await listKeys(U_PREFIX);
    const us = (await mapLimit(keys, 12, getJ)).filter((u) => u && !u.disabled);
    return reply(200, { teachers: us.map((u) => ({ username: u.username, name: u.name })).sort((x, y) => x.name.localeCompare(y.name)) });
  }
  if (user.role === 'admin') {
    if (a === 'adminListUsers') {
      const us = (await mapLimit(await listKeys(U_PREFIX), 12, getJ)).filter(Boolean);
      return reply(200, { users: us.map((u) => ({ ...pubUser(u), disabled: !!u.disabled, createdAt: u.createdAt })) });
    }
    if (a === 'adminResetPassword' || a === 'adminSetDisabled') {
      const t = await getJ(U_PREFIX + lc(body.username));
      if (!t) return bad('No such user.', 404);
      if (a === 'adminSetDisabled') {
        if (lc(t.username) === ADMIN_USER) return bad('The admin account cannot be disabled.');
        t.disabled = !!body.disabled; await putJ(U_PREFIX + lc(t.username), t);
      } else {
        if (String(body.newPassword || '').length < 8) return bad('Password needs at least 8 characters.');
        await setPassword(t, body.newPassword, true);
      }
      return reply(200, { ok: true });
    }
  }
  return null;
}

/* ownership: records with no owner predate accounts and belong to the admin */
const ownerOf = (d) => lc((d && d.ownerId) || ADMIN_USER);
function testRole(data, user) {
  if (!user) return null;
  const me = lc(user.username);
  if (ownerOf(data) === me) return 'owner';
  const s = (data.sharedWith || []).find((x) => lc(x.u) === me);
  return s ? (s.role === 'edit' ? 'edit' : 'view') : null;
}
function asgRole(a, user) {
  if (!user || !a) return null;
  const me = lc(user.username);
  if (ownerOf(a) === me) return 'owner';
  return (a.coTeachers || []).map(lc).includes(me) ? 'edit' : null;
}
let _asgCache = { t: 0, vals: [] };
async function allAsgs() {
  if (Date.now() - _asgCache.t < 4000) return _asgCache.vals;
  const keys = await listKeys(P.asg);
  const vals = (await mapLimit(keys, 24, getJ)).filter(Boolean);
  _asgCache = { t: Date.now(), vals };
  return vals;
}
const dropAsgCache = () => { _asgCache = { t: 0, vals: [] }; };
async function myAsgIds(user) {
  return new Set((await allAsgs()).filter((a) => asgRole(a, user)).map((a) => a.id));
}
const subAid = (key) => key.slice(P.sub.length).split('/')[0];
async function cleanSharing(list, owner) {
  const seen = new Set(), out = [];
  for (const s of Array.isArray(list) ? list : []) {
    const u = lc(s && s.u);
    if (!u || u === lc(owner) || seen.has(u) || !USER_RE.test(u)) continue;
    if (!(await getJ(U_PREFIX + u))) continue;
    seen.add(u); out.push({ u, role: s.role === 'edit' ? 'edit' : 'view' });
  }
  return out;
}
async function cleanCoTeachers(list, owner) {
  return (await cleanSharing((Array.isArray(list) ? list : []).map((u) => ({ u })), owner)).map((s) => s.u);
}

/* ═══════════════ STUDENT ACCOUNTS & CLASSES ═══════════════
   A student account is just "First L" (first name + last initial) and a password.
   Teachers own classes; students join with a code or accept a teacher's invite by name.          */
const S_PREFIX = 'v2/stu/', C_PREFIX = 'v2/class/', SS_PREFIX = 'v2/stusub/', SID_PREFIX = 'v2/sid/', CNO_PREFIX = 'v2/cno/';
const capWord = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
function normStudentName(raw) {
  const m = /^([A-Za-z][A-Za-z'’-]{0,23})\s+([A-Za-z])\.?([2-9]?)$/.exec(String(raw || '').trim().replace(/\s+/g, ' '));
  if (!m) return null;
  const first = m[1].split('-').map(capWord).join('-');
  const name = `${first} ${m[2].toUpperCase()}${m[3]}`;
  return { name, key: name.toLowerCase().replace(/[’']/g, '').replace(/\s/g, '_') };
}
const NAME_HELP = 'Use your first name and last initial, like “Sam K”. If a classmate has the same name, add a number after your initial (Sam K2).';
const pubStudent = (s) => ({ key: s.key, name: s.name, mustChange: !!s.mustChange, role: 'student', sid: s.sid || null });
/* every student gets a permanent 6 digit ID for answer sheets; every class gets a 4 digit number */
async function newSid(key) { for (let i = 0; i < 60; i++) { const n = String(crypto.randomInt(100000, 1000000)); if (!(await getJ(SID_PREFIX + n))) { await putJ(SID_PREFIX + n, { key }); return n; } } throw new Error('Could not allocate a student ID'); }
async function ensureSid(s) {
  if (!s || s.preview || !s.key) return null; if (s.sid) return s.sid;
  const r = await getJ(S_PREFIX + s.key); if (!r) return null;
  if (!r.sid) { r.sid = await newSid(r.key); await putJ(S_PREFIX + r.key, r); }
  s.sid = r.sid; return r.sid;
}
async function setStudentPw(s, pw, mustChange) {
  s.salt = crypto.randomBytes(16).toString('hex'); s.hash = hashPw(pw, s.salt); s.mustChange = !!mustChange;
  s.fails = 0; s.lockUntil = 0; s.pwAt = new Date().toISOString();
  await putJ(S_PREFIX + s.key, s);
}
async function studentFromEvent(event) {
  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || '');
  const t = m && readToken(m[1]);
  if (!t || !t.startsWith('s:')) return null;
  const meta = tokenMeta(m[1]) || {};
  let s;
  if (meta.pv) s = { key: 'preview~' + meta.imp, name: 'Student view', preview: true, cid: meta.cid || null, owner: meta.imp };   // virtual, never stored
  else s = await getJ(S_PREFIX + t.slice(2));
  if (!s || s.disabled) return null;
  if (s.teacher) { const tu = await getJ(U_PREFIX + s.teacher); if (!tu || tu.disabled) return null; }   // a teacher's own student identity dies with the teacher account
  if (meta.imp) { s = { ...s }; Object.defineProperty(s, '_imp', { value: meta.imp }); Object.defineProperty(s, '_ro', { value: !!meta.pv }); }   // non-enumerable: never saved
  return s;
}
const STU_ERR = () => reply(401, { error: 'Please sign in to your student account.', needAccount: true });
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
async function newClassCode() {
  for (let i = 0; i < 30; i++) {
    let c = ''; for (let k = 0; k < 6; k++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    const taken = (await allClasses()).some((x) => x.joinCode === c) || (await allAsgs()).some((a) => String(a.code || '').toUpperCase() === c);
    if (!taken) return c;
  }
  throw new Error('code');
}
let _clsCache = { t: 0, vals: [] };
async function allClasses() {
  if (Date.now() - _clsCache.t < 2500) return _clsCache.vals;
  const vals = (await mapLimit(await listKeys(C_PREFIX), 24, getJ)).filter(Boolean);
  _clsCache = { t: Date.now(), vals };
  return vals;
}
const dropClsCache = () => { _clsCache = { t: 0, vals: [] }; };
async function saveClass(c) { await putJ(C_PREFIX + c.id, c); dropClsCache(); }
function classRole(c, user) {
  if (!user || !c) return null;
  const me = lc(user.username);
  if (ownerOf(c) === me) return 'owner';
  return (c.coTeachers || []).map(lc).includes(me) ? 'edit' : null;
}
const clsClean = (c) => ({ id: c.id, no: c.no || null, name: c.name, subject: c.subject || '', period: c.period || '', ownerId: ownerOf(c), coTeachers: c.coTeachers || [], joinCode: c.joinCode, archived: !!c.archived, createdAt: c.createdAt, students: c.students || [], invites: c.invites || [], announcements: c.announcements || [], materials: c.materials || [], topics: c.topics || [], groups: c.groups || [], topicAud: c.topicAud || {}, collab: c.collab || null, gb: c.gb || null });
async function classesForTeacher(user) {
  const mine = (await allClasses()).filter((c) => classRole(c, user));
  const out = [];
  for (const c of mine) {
    try { if (!c.no) { for (let i = 0; i < 60 && !c.no; i++) { const n = String(crypto.randomInt(1000, 10000)); if (!(await getJ(CNO_PREFIX + n))) { await putJ(CNO_PREFIX + n, { id: c.id }); c.no = n; await saveClass(c); } } } } catch (e) { /* optional */ }
    const x = clsClean(c);
    if (x.collab) { const orec = await getJ(U_PREFIX + ownerOf(c)).catch(() => null); x.collab = { ...x.collab, serverOn: !!(orec && orec.gRefresh) && !x.collab.instantOff }; }
    x.tform = c.tform ? (ownerOf(c) === lc(user.username) ? formPub(c.tform) : { on: true }) : null;
    x.students = await Promise.all((c.students || []).map(async (st) => { const r = { ...st }; try { if (st.key) { const rec = await getJ(S_PREFIX + st.key); if (rec) { if (!rec.sid) { rec.sid = await newSid(rec.key); await putJ(S_PREFIX + rec.key, rec); } r.sid = rec.sid; } } } catch (e) { /* optional */ } return r; }));
    x.invites = await Promise.all((c.invites || []).map(async (i) => ({ ...i, registered: !!(await getJ(S_PREFIX + i.key)) })));
    out.push(x);
  }
  return out;
}
/* ── peer review for student accounts ── */
function peerSafeSession(ps, subId) {
  // what a reviewee may see: their own completed, un-hidden reviews — never who wrote them
  const pairs = (ps.pairs || []).filter((p) => p.revieweeSubId === subId && p.status === 'completed' && !p.hiddenFromStudent)
    .map((p) => ({ id: p.id, revieweeSubId: p.revieweeSubId, status: 'completed', rubricScores: p.rubricScores || {}, rubricPicks: p.rubricPicks || {}, feedback: p.feedback || {}, hiddenFromStudent: false, completedAt: p.completedAt || null }));
  return pairs.length ? { id: ps.id, testId: ps.testId, essayKeys: ps.essayKeys || [], status: ps.status, pairs } : null;
}
async function peerSummary(s, subs) {
  const ids = new Set(subs.map((x) => x.id));
  const sessions = (await readAll(P.peer)).vals.filter(Boolean);
  const tasks = [], feedback = {};
  for (const ps of sessions) {
    const mine = (ps.pairs || []).filter((p) => ids.has(p.reviewerSubId) || (p.reviewerKey && p.reviewerKey === s.key));
    if (mine.length) {
      const done = mine.filter((p) => p.status === 'completed').length;
      if (ps.status === 'active' || done === mine.length) {
        const r = okId(ps.testId) ? await getJ(P.test + ps.testId) : null;
        tasks.push({ sessionId: ps.id, testId: ps.testId, title: (r && r.data && r.data.title) || 'Peer review', status: ps.status, total: mine.length, done, createdAt: ps.createdAt || null });
      }
    }
    for (const p of ps.pairs || []) if (ids.has(p.revieweeSubId) && p.status === 'completed' && !p.hiddenFromStudent) feedback[p.revieweeSubId] = (feedback[p.revieweeSubId] || 0) + 1;
  }
  return { tasks, feedback };
}
async function mySubIds(s) {
  const keys = await listKeys(SS_PREFIX + s.key + '/');
  return new Set((await mapLimit(keys, 12, getJ)).filter(Boolean).map((i) => i.id));
}
async function studentPeerTask(body, s) {
  const ps = okId(body.sessionId) ? await getJ(P.peer + body.sessionId) : null;
  if (!ps) return bad('That peer review no longer exists.', 404);
  const ids = await mySubIds(s);
  const mine = (ps.pairs || []).filter((p) => ids.has(p.reviewerSubId) || (p.reviewerKey && p.reviewerKey === s.key));
  if (!mine.length) return bad('You are not part of this peer review.', 403);
  const pending = mine.filter((p) => p.status !== 'completed');
  const pair = pending.find((p) => p.id === body.pairId) || pending[0] || null;
  const r = okId(ps.testId) ? await getJ(P.test + ps.testId) : null;
  const out = { ok: true, session: { id: ps.id, status: ps.status, essayKeys: ps.essayKeys || [] }, total: mine.length, done: mine.length - pending.length, test: r ? stripRub(unwrapTest(r)) : null, pair: null, answers: {} };
  if (pair && ps.status === 'active') {
    out.pair = { id: pair.id, rubricScores: pair.rubricScores || {}, rubricPicks: pair.rubricPicks || {}, feedback: pair.feedback || {} };
    const sub = await findSub(pair.revieweeSubId);
    for (const k of ps.essayKeys || []) if (sub && sub.answers && sub.answers[k] !== undefined) out.answers[k] = sub.answers[k];
  }
  return reply(200, out);
}
async function studentPeerSave(body, s) {
  const key = P.peer + String(body.sessionId || '');
  const ps = okId(body.sessionId) ? await getJ(key) : null;
  if (!ps) return bad('That peer review no longer exists.', 404);
  if (ps.status !== 'active') return bad('This peer review is closed.', 409);
  const ids = await mySubIds(s);
  const pair = (ps.pairs || []).find((p) => p.id === body.pairId && (ids.has(p.reviewerSubId) || (p.reviewerKey && p.reviewerKey === s.key)));
  if (!pair) return bad('That review is not assigned to you.', 403);
  if (pair.status === 'completed') return reply(200, { ok: true, already: true });
  const sc = body.rubricScores && typeof body.rubricScores === 'object' ? body.rubricScores : {};
  const fb = body.feedback && typeof body.feedback === 'object' ? body.feedback : {};
  const cs = {}, cf = {};
  for (const k of Object.keys(sc).slice(0, 50)) { cs[k] = {}; for (const ri of Object.keys(sc[k] || {}).slice(0, 30)) { const v = Number(sc[k][ri]); if (Number.isFinite(v) && v >= 0 && v <= 1000) cs[k][ri] = v; } }
  for (const k of Object.keys(fb).slice(0, 50)) cf[k] = String(fb[k] || '').slice(0, 4000);
  const pk = body.rubricPicks && typeof body.rubricPicks === 'object' ? body.rubricPicks : {}, cp = {};
  for (const k of Object.keys(pk).slice(0, 50)) { cp[k] = {}; for (const ri of Object.keys(pk[k] || {}).slice(0, 30)) { const v = String(pk[k][ri] || '').slice(0, 24); if (/^[A-Za-z0-9_-]+$/.test(v) && cs[k] && cs[k][ri] !== undefined) cp[k][ri] = v; } }
  pair.rubricScores = cs; pair.rubricPicks = cp; pair.feedback = cf;
  if (!pair.startedAt) pair.startedAt = new Date().toISOString();
  if (body.complete) { pair.status = 'completed'; pair.completedAt = new Date().toISOString(); }
  await putJ(key, ps);
  const mine = ps.pairs.filter((p) => ids.has(p.reviewerSubId) || (p.reviewerKey && p.reviewerKey === s.key));
  return reply(200, { ok: true, total: mine.length, done: mine.filter((p) => p.status === 'completed').length });
}
const TERMS_V = '2026-11-17';
const testMax = (t) => (t && t.kind === 'survey') ? 0 : ((t && t.questions) || []).reduce((a, q) => a + (q.bonus ? 0 : (Number.isFinite(parseFloat(q.points)) && parseFloat(q.points) >= 0 ? parseFloat(q.points) : 1)), 0);
async function studentHome(s) {
  try { await ensureSid(s); } catch (e) { /* the ID is a convenience, never block the home page */ }
  const classes = (await allClasses()).filter((c) => !c.archived || s.preview || (c.students || []).some((x) => x.key === s.key));
  const mine = s.preview ? classes.filter((c) => (ownerOf(c) === s.owner || (c.coTeachers || []).map(lc).includes(s.owner)) && (!s.cid || c.id === s.cid)) : classes.filter((c) => (c.students || []).some((x) => x.key === s.key));
  const invites = classes.filter((c) => !c.archived && (c.invites || []).some((i) => i.key === s.key));
  const ids = new Set(mine.map((c) => c.id));
  const asgAll = await allAsgs();
  const subKeys = await listKeys(SS_PREFIX + s.key + '/');
  const idx = (await mapLimit(subKeys, 12, getJ)).filter(Boolean);
  const subs = (await mapLimit(idx.map((i) => i.id), 12, findSub)).filter(Boolean);
  const wanted = new Map();
  asgAll.filter((a) => (a.classIds || []).some((id) => ids.has(id))).forEach((a) => wanted.set(a.id, a));
  for (const sub of subs) if (okId(sub.assignmentId) && !wanted.has(sub.assignmentId)) { const a = asgAll.find((x) => x.id === sub.assignmentId); if (a) wanted.set(a.id, a); }
  const tcache = {};
  const assignments = [];
  for (const a of wanted.values()) {
    if (!asgLive(a)) continue;
    if (!s.preview && !subs.some((x) => x.assignmentId === a.id) && !mine.some((c) => (a.classIds || []).includes(c.id) && visTo(c, a, s.key))) continue;
    if (!(a.testId in tcache)) { const r = okId(a.testId) ? await getJ(P.test + a.testId) : null; tcache[a.testId] = r ? r.data : null; }
    const t = tcache[a.testId];
    assignments.push({ id: a.id, title: a.title || (t && t.title) || 'Assessment', testId: a.testId, code: a.code, classIds: (a.classIds || []).filter((id) => ids.has(id)), requireAccount: !!a.requireAccount, dueAt: a.dueAt || null, opensAt: a.opensAt || null, closesAt: a.closesAt || null, closedAt: a.closedAt || null, timed: !!a.timed, maxMinutes: a.maxMinutes || null, releaseScores: !!a.releaseScores, survey: !!(a.survey || (t && t.kind === 'survey')), questions: ((t && t.questions) || []).length, maxPoints: testMax(t), satSubject: (t && t.satSubject) || null, sheet: !!(t && t.sheetCfg && t.sheetCfg.studentScan !== false), topic: String(a.topic || '').slice(0, 40), createdAt: a.createdAt || null, ownerId: ownerOf(a), coTeachers: a.coTeachers || [] });
  }
  const subOut = subs.map((x) => ({ id: x.id, assignmentId: x.assignmentId, status: x.status, score: x.score == null ? null : x.score, submittedAt: x.submittedAt || null, startedAt: x.startedAt || null, gradedBy: x.gradedBy || null, graded: !!x.graded, maxScore: x.maxScore > 0 ? x.maxScore : null, curved: x.curvedScore == null ? null : x.curvedScore }));
  const set = new Set();
  for (const c of [...mine, ...invites]) { set.add(ownerOf(c)); (c.coTeachers || []).forEach((u) => set.add(lc(u))); (c.materials || []).forEach((m) => m.by && set.add(lc(m.by))); }
  assignments.forEach((a) => set.add(a.ownerId));
  subs.forEach((x) => x.gradedBy && set.add(lc(x.gradedBy)));
  const strip = (c) => ({ id: c.id, name: c.name, subject: c.subject || '', period: c.period || '', ownerId: ownerOf(c), coTeachers: c.coTeachers || [], announcements: (c.announcements || []).slice(-15).reverse(), materials: (c.materials || []).filter(matLive).filter((m) => s.preview || visTo(c, m, s.key)).map((m) => m.pendingPlace ? { ...m, links: [], preparing: true } : m), studentFolderUrl: c.collab && c.collab.studentOpen && c.collab.studentFolderUrl ? c.collab.studentFolderUrl : '', gb: studentGb(c, s.key), topics: (c.topics || []).filter((t) => s.preview || !(c.topicAud && c.topicAud[t]) || visTo(c, { topic: t }, s.key)), joinedAt: ((c.students || []).find((x) => x.key === s.key) || {}).joinedAt || null, archived: !!c.archived, size: (c.students || []).length });
  const peer = await peerSummary(s, subs);
  return { peer, student: pubStudent(s), classes: mine.map(strip), invites: invites.map((c) => ({ id: c.id, name: c.name, ownerId: ownerOf(c), invitedAt: ((c.invites || []).find((i) => i.key === s.key) || {}).at || null })), assignments, submissions: subOut, teachers: await namesFor(set), serverTime: new Date().toISOString() };
}

/* ═══════════════ PUSH NOTIFICATIONS ═══════════════
   Web Push without payloads: the server sends an empty, VAPID-signed "tickle" to the browser's push service, and the
   service worker then asks /pushPending what to show. The VAPID key pair is derived from EA_AUTH_SECRET, so nothing
   secret is stored in the repository. A student's queue lives under notif/<studentKey>. */
let _vapid = null;
function vapid() {
  if (_vapid) return _vapid;
  const d = crypto.createHmac('sha256', secret() || 'edassess-unconfigured').update('vapid-v1').digest();
  const ecdh = crypto.createECDH('prime256v1'); ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: 'jwk' });
  _vapid = { pub: b64u(pub), key };
  return _vapid;
}
function vapidHeader(endpoint) {
  const v = vapid();
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: process.env.EA_PUSH_CONTACT || 'mailto:noreply@edassess.app' }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: v.key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + v.pub;
}
const epHash = (ep) => crypto.createHash('sha256').update(String(ep)).digest('hex').slice(0, 32);
async function tickle(rec) {
  try {
    const r = await fetch(rec.endpoint, { method: 'POST', headers: { Authorization: vapidHeader(rec.endpoint), TTL: '86400', Urgency: 'normal', 'Content-Length': '0' }, signal: AbortSignal.timeout(4000) });
    if (r.status === 404 || r.status === 410) { await delK(P.push + rec.key + '/' + rec.h); await delK(P.pushep + rec.h); }
  } catch (e) { /* offline subscribers simply miss the tickle; the queue is still there */ }
}
async function notifyStudents(keys, n) {
  const item = { id: crypto.randomBytes(5).toString('hex'), ts: Date.now(), title: String(n.title || 'EdAssess').slice(0, 90), body: String(n.body || '').slice(0, 160), url: String(n.url || '/').slice(0, 200), tag: n.tag || '' };
  await mapLimit(keys.slice(0, 400), 8, async (key) => {
    const q = (await getJ(P.notif + key)) || { items: [] };
    q.items = (q.items || []).concat(item).slice(-30);
    await putJ(P.notif + key, q);
    const subs = await listKeys(P.push + key + '/');
    await Promise.all((await mapLimit(subs, 4, getJ)).filter(Boolean).map(tickle));
  });
}
async function notifyClass(cid, n, exceptKey) {
  try {
    const c = await getJ(C_PREFIX + cid); if (!c) return;
    const keys = (c.students || []).map((s) => s.key).filter((k) => k && k !== exceptKey);
    if (keys.length) await Promise.race([notifyStudents(keys, { ...n, url: n.url || '/#/class/' + cid }), new Promise((r) => setTimeout(r, 3500))]);
  } catch (e) { /* never let a notification problem block a post */ }
}
async function pushAction(a, body, student) {
  if (a === 'pushKey') return reply(200, { ok: true, key: vapid().pub });
  if (a === 'pushPending') {
    const ep = String(body.endpoint || ''); if (!ep) return bad('No endpoint.');
    const h = epHash(ep), m = await getJ(P.pushep + h); if (!m) return reply(200, { ok: true, items: [] });
    const rec = await getJ(P.push + m.key + '/' + h); if (!rec) return reply(200, { ok: true, items: [] });
    const q = (await getJ(P.notif + m.key)) || { items: [] };
    const fresh = (q.items || []).filter((i) => i.ts > (rec.seen || 0)).slice(-4);
    if (fresh.length) { rec.seen = fresh[fresh.length - 1].ts; await putJ(P.push + m.key + '/' + h, rec); }
    return reply(200, { ok: true, items: fresh });
  }
  if (!student) return STU_ERR();
  if (a === 'pushSubscribe') {
    const ep = String((body.subscription && body.subscription.endpoint) || '');
    if (!/^https:\/\//.test(ep) || ep.length > 900) return bad('That subscription is not valid.');
    const h = epHash(ep);
    const old = await getJ(P.pushep + h); if (old && old.key !== student.key) await delK(P.push + old.key + '/' + h);
    await putJ(P.push + student.key + '/' + h, { key: student.key, endpoint: ep, h, seen: Date.now(), created: new Date().toISOString() });
    await putJ(P.pushep + h, { key: student.key });
    return reply(200, { ok: true });
  }
  if (a === 'pushUnsubscribe') { const h = epHash(body.endpoint || ''); await delK(P.push + student.key + '/' + h); await delK(P.pushep + h); return reply(200, { ok: true }); }
  if (a === 'studentNotifs') {
    const q = (await getJ(P.notif + student.key)) || { items: [] }, since = +body.since || 0;
    return reply(200, { ok: true, now: Date.now(), items: since ? (q.items || []).filter((i) => i.ts > since).slice(-5) : [] });
  }
  return null;
}

async function studentAction(body, student) {
  if (['pushKey', 'pushPending', 'pushSubscribe', 'pushUnsubscribe', 'studentNotifs'].includes(body.action)) return pushAction(body.action, body, student);
  const a = body.action;
  if (a === 'studentSignup' || a === 'studentLogin') {
    if (!secret()) return bad('Accounts are not configured yet: the site owner must set EA_AUTH_SECRET.', 500);
    const n = normStudentName(body.name);
    if (!n) return bad(NAME_HELP);
    const pw = String(body.password || '');
    if (a === 'studentSignup') {
      if (body.agree !== true) return bad('Please confirm you are 13 or older, or that a parent or guardian said it is OK, and agree to the Terms of Service.');
      if (pw.length < 6) return bad('Choose a password with at least 6 characters.');
      if (await getJ(S_PREFIX + n.key)) return bad('There is already an account named ' + n.name + '. Sign in instead — or, if you are a different student, add a number after your initial (for example ' + n.name.replace(/\d*$/, '') + '2).', 409);
      const s = { key: n.key, name: n.name, createdAt: new Date().toISOString(), termsAt: new Date().toISOString(), termsV: TERMS_V };
      s.sid = await newSid(n.key);
      await setStudentPw(s, pw, false);
      return reply(200, { token: signToken('s:' + s.key), student: pubStudent(s), created: true });
    }
    const s = await getJ(S_PREFIX + n.key);
    if (!s) { hashPw(pw, 'x'.repeat(16)); return bad('No account with that name yet. Tap “Create my account” to set one up.', 404); }
    if (s.lockUntil && s.lockUntil > Date.now()) return bad('Too many attempts. Wait a minute and try again.', 429);
    if (s.disabled || !sameStr(hashPw(pw, s.salt), s.hash)) {
      s.fails = (s.fails || 0) + 1;
      if (s.fails >= 5) { s.fails = 0; s.lockUntil = Date.now() + 60000; }
      await putJ(S_PREFIX + s.key, s);
      return bad('Wrong name or password. Forgot it? Ask your teacher to have the administrator reset it.', 401);
    }
    s.fails = 0; s.lockUntil = 0; s.lastLogin = new Date().toISOString();
    if (!s.sid) s.sid = await newSid(s.key);
    await putJ(S_PREFIX + s.key, s);
    return reply(200, { token: signToken('s:' + s.key), student: pubStudent(s) });
  }
  const SA = ['studentPeerTask', 'studentPeerSave', 'studentMe', 'studentChangePassword', 'joinClass', 'respondInvite', 'leaveClass'];
  if (!SA.includes(a)) return null;
  if (!student) return STU_ERR();
  if (student._imp && ['studentChangePassword', 'joinClass', 'respondInvite', 'leaveClass'].includes(a)) return bad('Not available in student view.', 403);
  if (student._ro && a === 'studentPeerSave') return bad('Preview only: pick a student to act as them.', 403);
  if (a === 'studentMe') return reply(200, await studentHome(student));
  if (a === 'studentPeerTask') return studentPeerTask(body, student);
  if (a === 'studentPeerSave') return studentPeerSave(body, student);
  if (a === 'studentChangePassword') {
    if (String(body.newPassword || '').length < 6) return bad('Choose a password with at least 6 characters.');
    if (!student.mustChange && !sameStr(hashPw(body.oldPassword || '', student.salt), student.hash)) return bad('Current password is wrong.', 403);
    await setStudentPw(student, body.newPassword, false);
    return reply(200, { ok: true, student: pubStudent(student) });
  }
  if (a === 'joinClass') {
    const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const c = (await allClasses()).find((x) => x.joinCode === code && !x.archived);
    if (!c) return bad('No class has that code. Check it with your teacher.', 404);
    c.students = c.students || [];
    if (!c.students.some((x) => x.key === student.key)) c.students.push({ key: student.key, name: student.name, joinedAt: new Date().toISOString() });
    c.invites = (c.invites || []).filter((i) => i.key !== student.key);
    await saveClass(c);
    return reply(200, { ok: true, classId: c.id, name: c.name });
  }
  const c = okId(body.classId) ? await getJ(C_PREFIX + body.classId) : null;
  if (!c) return bad('Class not found.', 404);
  if (a === 'respondInvite') {
    if (!(c.invites || []).some((i) => i.key === student.key)) return bad('That invitation is no longer there.', 404);
    c.invites = c.invites.filter((i) => i.key !== student.key);
    if (body.accept) { c.students = c.students || []; if (!c.students.some((x) => x.key === student.key)) c.students.push({ key: student.key, name: student.name, joinedAt: new Date().toISOString() }); }
    await saveClass(c);
    return reply(200, { ok: true });
  }
  if (a === 'leaveClass') { c.students = (c.students || []).filter((x) => x.key !== student.key); await saveClass(c); return reply(200, { ok: true }); }
  return null;
}
const sepFolders = (c) => !!(c.collab && c.collab.folderId && c.collab.studentFolderId && c.collab.folderId !== c.collab.studentFolderId);
const needsPlace = (c, links) => sepFolders(c) && (links || []).some((l) => { const g = googleInfo(l.url); return g && g.kind !== 'folder'; });
const audSet = (aud, c) => { const ks = new Set((aud && aud.keys) || []); for (const g of (c.groups || [])) if (((aud && aud.groups) || []).includes(g.id)) (g.keys || []).forEach((k) => ks.add(k)); return ks; };
const audOpen = (aud) => !aud || (!((aud.groups || []).length) && !((aud.keys || []).length));
const visTo = (c, item, key) => { for (const a of [c.topicAud && item.topic ? c.topicAud[item.topic] : null, item.aud]) if (!audOpen(a) && !audSet(a, c).has(key)) return false; return true; };
const cleanAud = (c, aud) => { if (!aud) return null; const gids = new Set((c.groups || []).map((g) => g.id)), keys = new Set((c.students || []).map((x) => x.key)); const o = { groups: [...new Set((aud.groups || []).map(String))].filter((g) => gids.has(g)).slice(0, 40), keys: [...new Set((aud.keys || []).map(String))].filter((k) => keys.has(k)).slice(0, 400) }; return audOpen(o) ? null : o; };
const matLive = (m) => !m.state || m.state === 'live' || (m.state === 'scheduled' && m.publishAt && new Date(m.publishAt) <= new Date());
const asgLive = (a) => !(a.draft === true || (a.publishAt && new Date(a.publishAt) > new Date()));
const gmailOk = (e) => /^[^\s@]{1,64}@[^\s@]{1,120}\.[A-Za-z]{2,}$/.test(e);
const cleanFile = (f) => {
  let u = String((f && f.url) || '').trim().slice(0, 600); try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return null; u = x.href; } catch (e) { return null; }
  const g = googleInfo(u); const kind = g ? g.kind : 'link';
  return { placedUrl: f && typeof f.placedUrl === 'string' && /^https:\/\//.test(f.placedUrl) ? f.placedUrl.slice(0, 600) : undefined, src: f && f.src === 'folder' ? 'folder' : 'link', where: f && f.where === 'students' ? 'students' : 'teachers', id: String((f && f.id) || '').replace(/[^\w-]/g, '').slice(0, 120) || crypto.randomBytes(6).toString('hex'), name: String((f && f.name) || '').trim().slice(0, 140) || 'Untitled', kind, url: u };
};

/* ───── Drive work done by the server with the class owner's one-time grant ─────
   Nobody has to be signed in. Co-teachers are never named or emailed: anything they add to the teacher folder is
   copied by the owner (so only the owner owns it) and their original is removed. Only the ownedByMe flag is read. */
const DFOLD = 'application/vnd.google-apps.folder', DSHORT = 'application/vnd.google-apps.shortcut';
const DMIME = { document: 'application/vnd.google-apps.document', presentation: 'application/vnd.google-apps.presentation', spreadsheets: 'application/vnd.google-apps.spreadsheet' };
const DNAME = { document: 'Untitled document', presentation: 'Untitled presentation', spreadsheets: 'Untitled spreadsheet' };
const dfq = (id) => encodeURIComponent("'" + id + "' in parents and trashed=false and mimeType!='" + DSHORT + "'");
const _tokMemo = new Map();
async function userTok(username) {
  if (!process.env.GOOGLE_CLIENT_SECRET) return null;
  const m = _tokMemo.get(username); if (m && m.exp > Date.now()) return m.tok;
  const rec = await getJ(U_PREFIX + username); if (!rec || !rec.gRefresh) return null;
  try { const t = await gToken({ grant_type: 'refresh_token', refresh_token: gDec(rec.gRefresh) }); if (t.access_token) _tokMemo.set(username, { tok: t.access_token, exp: Date.now() + 40 * 60 * 1000 }); return t.access_token || null; } catch (e) { _tokMemo.delete(username); return null; }
}
const ownerTok = (c) => userTok(ownerOf(c));
const uName = (u) => String((u && (u.name || u.username)) || '').trim().slice(0, 60);
async function ownerNameOf(c) { const r = await getJ(U_PREFIX + ownerOf(c)); return uName(r) || ownerOf(c); }
function mergeFolders(col, body, by, ownerName) {
  const map = new Map(); let ch = 0;
  for (const w of ['teachers', 'students']) {
    if (!body['ok_' + w]) continue;
    for (const f of (Array.isArray(body[w]) ? body[w] : []).slice(0, 200)) { const cf = cleanFile({ ...f, src: 'folder', where: w }); if (cf) map.set(cf.id, cf); }
  }
  const okAny = body.ok_teachers || body.ok_students;
  col.files = (col.files || []).filter((x) => {
    const m = map.get(x.id);
    if (m) { if (x.where !== m.where || x.name !== m.name || x.url !== m.url) ch++; x.where = m.where; x.name = m.name; x.url = m.url; x.src = 'folder'; map.delete(x.id); return true; }
    if (x.src === 'folder' && okAny && body['ok_' + x.where]) { ch++; return false; }   // gone from Drive
    return true;
  });
  col.creators = col.creators || {}; col.pendingBy = (col.pendingBy || []).filter((p) => Date.now() - p.at < 3600000);
  for (const m of map.values()) { const cr = col.creators[m.id] || (col.pendingBy.length ? col.pendingBy.shift().name : '') || ownerName || ''; col.files.push({ ...m, by, creator: cr, at: new Date().toISOString(), notes: [], pushedAt: null, moveTo: null }); ch++; }
  col.files = col.files.slice(-300);
  return ch;
}
async function dCloneInto(tok, f, dest, depth) {
  if (f.mimeType === DFOLD) {
    const nf = await dr(tok, 'files?fields=id', { method: 'POST', body: JSON.stringify({ name: f.name, mimeType: DFOLD, parents: [dest] }) });
    if (depth < 3) { const l = await dr(tok, 'files?q=' + dfq(f.id) + '&pageSize=100&fields=files(id,name,mimeType)'); for (const k of (l.files || [])) { try { await dCloneInto(tok, k, nf.id, depth + 1); } catch (e) { /* skip */ } } }
    return nf;
  }
  return dr(tok, 'files/' + f.id + '/copy?fields=id', { method: 'POST', body: JSON.stringify({ name: f.name, parents: [dest] }) });
}
async function adoptForeign(c, tok) {
  const col = c.collab || {}; if (!sepFolders(c) || !col.folderId) return 0;
  col.adoptMap = col.adoptMap || {}; let n = 0;
  const l = await dr(tok, 'files?q=' + dfq(col.folderId) + '&pageSize=100&fields=files(id,name,mimeType,ownedByMe,modifiedTime,owners(displayName))');
  col.creators = col.creators || {};
  for (const f of (l.files || [])) {
    if (f.ownedByMe !== false) continue;
    // let the co-teacher finish: a doc being built (extra tabs, pasted content) is copied only after it has been still for a while, so nothing is lost when the original is removed
    if (f.mimeType !== DFOLD && f.modifiedTime && Date.now() - Date.parse(f.modifiedTime) < 120000) continue;
    try {
      if (!col.adoptMap[f.id]) { const cp = await dCloneInto(tok, f, col.folderId, 0); col.adoptMap[f.id] = cp.id; const dn = f.owners && f.owners[0] && String(f.owners[0].displayName || '').trim().slice(0, 60); if (dn) col.creators[cp.id] = dn; }
      try { await dr(tok, 'files/' + f.id, { method: 'DELETE' }); } catch (e) { await dr(tok, 'files/' + f.id + '?removeParents=' + col.folderId + '&fields=id', { method: 'PATCH', body: '{}' }); }
      n++;
    } catch (e) { /* try again next sweep */ }
  }
  const ks = Object.keys(col.adoptMap); if (ks.length > 150) ks.slice(0, ks.length - 150).forEach((k) => delete col.adoptMap[k]);
  const kc = Object.keys(col.creators); if (kc.length > 300) kc.slice(0, kc.length - 300).forEach((k) => delete col.creators[k]);
  return n;
}
async function listFolder(tok, fid) {
  let all = [], pt = '';
  for (let i = 0; i < 5; i++) {
    const l = await dr(tok, 'files?q=' + dfq(fid) + '&pageSize=200&fields=nextPageToken,files(id,name,webViewLink)' + (pt ? '&pageToken=' + pt : ''));
    all = all.concat((l.files || []).filter((f) => f.webViewLink).map((f) => ({ id: f.id, name: f.name, url: f.webViewLink }))); pt = l.nextPageToken; if (!pt) break;
  }
  return all;
}
/* put a file where students can open it: move it when the owner owns it, otherwise make the owner's own copy */
async function placeForStudents(c, tok, url) {
  const col = c.collab || {}, gi = googleInfo(url); if (!gi || gi.kind === 'folder' || !col.studentFolderId) return null;
  const m = await dr(tok, 'files/' + gi.id + '?fields=id,name,ownedByMe,parents,webViewLink');
  if ((m.parents || []).includes(col.studentFolderId)) return url;
  if (m.ownedByMe) {
    const rm = (m.parents || []).filter((p) => p !== col.studentFolderId).join(',');
    await dr(tok, 'files/' + gi.id + '?addParents=' + col.studentFolderId + (rm ? '&removeParents=' + rm : '') + '&fields=id', { method: 'PATCH', body: '{}' });
    return url;
  }
  const cp = await dr(tok, 'files/' + gi.id + '/copy?fields=id,webViewLink', { method: 'POST', body: JSON.stringify({ name: m.name, parents: [col.studentFolderId] }) });
  return cp.webViewLink;
}
async function placeMaterial(c, m, tok) {
  if (!sepFolders(c) || !m.pendingPlace || !matLive(m)) return false;
  let ok = true; const links = [];
  for (const l of (m.links || [])) {
    const gi = googleInfo(l.url);
    if (!gi || gi.kind === 'folder') { links.push(l); continue; }
    try { const u = await placeForStudents(c, tok, l.url); links.push(u ? { ...l, url: u } : l); if (!u) ok = false; } catch (e) { links.push(l); ok = false; }
  }
  m.links = links; if (ok) m.pendingPlace = false;
  return ok;
}

/* ───── Google Form for co-teachers who do not use EdAssess ─────
   The owner turns it on once. The form lets anyone holding its link (with the teacher key filled in) post a material
   or move existing teacher-folder files to the student folder. The server reads the responses with the owner's grant. */
async function fapi(tok, path, opt) {
  const r = await fetch('https://forms.googleapis.com/v1/' + path, { ...(opt || {}), headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('Forms ' + r.status)); e.status = r.status; throw e; }
  return j;
}
const fq = (title, q, extra) => ({ createItem: { item: { title, ...(extra || {}), questionItem: { question: q } }, location: { index: 0 } } });
function formChoices(c) {
  const col = c.collab || {}, seen = {}, map = {};
  const fl = (col.files || []).filter((f) => f.where === 'teachers' && f.src === 'folder').slice(-100);
  const opts = fl.map((f) => { let n = String(f.name || 'Untitled').replace(/\s+/g, ' ').trim().slice(0, 90) || 'Untitled'; seen[n] = (seen[n] || 0) + 1; if (seen[n] > 1) n += ' (' + seen[n] + ')'; map[n] = f.id; return n; });
  if (!opts.length) opts.push('(no files in Teacher collaboration yet)');
  return { opts, map };
}
async function formBuild(c, tok, key) {
  const col = c.collab, ch = formChoices(c);
  const f = await fapi(tok, 'forms', { method: 'POST', body: JSON.stringify({ info: { title: c.name + ': teacher form', documentTitle: c.name + ': teacher form' } }) });
  const T = (title, required, para, desc) => ({ item: { title, ...(desc ? { description: desc } : {}), questionItem: { question: { required: !!required, textQuestion: { paragraph: !!para } } } } });
  const items = [
    T('Teacher key', true, false, 'Already filled in if you opened the link from your class owner.'),
    T('Your name', true, false, 'Shown to students as the person who posted.'),
    { item: { title: 'What would you like to do?', questionItem: { question: { required: true, choiceQuestion: { type: 'RADIO', options: [{ value: 'Post a material' }, { value: 'Move existing files to the student folder' }] } } } } },
    { item: { title: 'Existing files in Teacher collaboration', description: 'Choose the files to attach to your post or to move. Leave empty if none.', questionItem: { question: { required: false, choiceQuestion: { type: 'CHECKBOX', options: ch.opts.map((value) => ({ value })) } } } } },
    T('Material title', false, false, 'Only needed when posting a material.'),
    T('Details', false, true, 'Optional message for students.'),
    T('Topic', false, false, 'Optional. Matches a classwork topic.'),
    T('Links, one per line', false, true, 'Optional web links to include.')
  ];
  const reqs = [{ updateFormInfo: { info: { description: formDesc(c) }, updateMask: 'description' } }]
    .concat(items.map((it, i) => ({ createItem: { item: it.item, location: { index: i } } })));
  const u = await fapi(tok, 'forms/' + f.formId + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: reqs, includeFormInResponse: true }) });
  const its = (u.form && u.form.items) || [];
  const q = (i) => its[i] && its[i].questionItem && its[i].questionItem.question && its[i].questionItem.question.questionId;
  const g = await fapi(tok, 'forms/' + f.formId);
  c.tform = { id: f.formId, url: g.responderUri || f.responderUri, key, qids: { key: q(0), name: q(1), act: q(2), files: q(3), title: q(4), body: q(5), topic: q(6), links: q(7) }, sig: ch.opts.join('|'), map: ch.map, done: {}, since: new Date().toISOString() };
  c.tform.link = formLink(c.tform); return c.tform;
}
const formLink = (fm) => fm && fm.url ? fm.url + (fm.url.includes('?') ? '&' : '?') + 'usp=pp_url&entry.' + parseInt(fm.qids.key, 16) + '=' + encodeURIComponent(fm.key) : '';
const formPub = (fm) => fm ? { on: true, link: formLink(fm), key: fm.key, img: !!(fm.imgId && fm.imgSig && !fm.imgErr), imgErr: fm.imgErr || '', upload: !!fm.upSeen, edit: 'https://docs.google.com/forms/d/' + fm.id + '/edit' } : null;
async function formRefreshChoices(c, tok) {
  const fm = c.tform; if (!fm || !fm.id) return false;
  const ch = formChoices(c), sig = ch.opts.join('|'); fm.map = ch.map; if (sig === fm.sig) return false;
  const g = await fapi(tok, 'forms/' + fm.id);
  const idx = (g.items || []).findIndex((it) => it.questionItem && it.questionItem.question && it.questionItem.question.questionId === fm.qids.files);
  if (idx < 0) return false;
  await fapi(tok, 'forms/' + fm.id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ updateItem: { item: { itemId: g.items[idx].itemId, title: g.items[idx].title, description: g.items[idx].description, questionItem: { question: { questionId: fm.qids.files, required: false, choiceQuestion: { type: 'CHECKBOX', options: ch.opts.map((value) => ({ value })) } } } }, location: { index: idx }, updateMask: 'questionItem.question.choiceQuestion.options' } }] }) });
  fm.sig = sig; return true;
}
async function formProcess(c, tok) {
  const fm = c.tform; if (!fm || !fm.id || !sepFolders(c)) return 0;
  const j = await fapi(tok, 'forms/' + fm.id + '/responses?pageSize=100&filter=' + encodeURIComponent('timestamp >= ' + fm.since));
  let n = 0; const col = c.collab;
  for (const r of (j.responses || [])) {
    if (fm.done[r.responseId]) continue; fm.done[r.responseId] = 1; n++;
    const ans = (id) => { const a = r.answers && r.answers[id]; return a && a.textAnswers ? (a.textAnswers.answers || []).map((x) => String(x.value || '')) : []; };
    const one = (id) => (ans(id)[0] || '').trim();
    if (one(fm.qids.key) !== fm.key) continue;                                   // wrong or missing teacher key: ignored
    // files uploaded through the form: Google puts them in the form owner's Drive named "original - Uploader Name.ext"; move them into the teacher folder, keep the name as the creator, drop it from the file name
    col.creators = col.creators || {};
    for (const qa of Object.values(r.answers || {})) {
      for (const up of ((qa.fileUploadAnswers && qa.fileUploadAnswers.answers) || []).slice(0, 10)) {
        try {
          const m = await dr(tok, 'files/' + up.fileId + '?fields=id,name,parents'); const nm = String(m.name || up.fileName || 'Upload');
          const dot = nm.lastIndexOf('.'), ext = dot > 0 && nm.length - dot <= 8 ? nm.slice(dot) : '', base = ext ? nm.slice(0, dot) : nm, cut = base.lastIndexOf(' - ');
          const who = (cut > 0 ? base.slice(cut + 3) : '').trim().slice(0, 60) || one(fm.qids.name).slice(0, 60), clean = ((cut > 0 ? base.slice(0, cut) : base).trim() || 'Upload') + ext;
          const rm = (m.parents || []).filter((p) => p !== col.folderId).join(',');
          await dr(tok, 'files/' + m.id + '?addParents=' + col.folderId + (rm ? '&removeParents=' + rm : '') + '&fields=id', { method: 'PATCH', body: JSON.stringify({ name: clean }) });
          if (who) col.creators[m.id] = who; fm.upSeen = 1; n++;
        } catch (e) { /* the file stays in the form's upload folder */ }
      }
    }
    const picked = ans(fm.qids.files).map((l) => (fm.map || {})[l]).filter(Boolean).map((id) => (col.files || []).find((f) => f.id === id)).filter(Boolean);
    if (/^Move/i.test(one(fm.qids.act))) {
      for (const f of picked) { try { const u = await placeForStudents(c, tok, f.url); if (u) { f.where = 'students'; f.moveTo = null; if (u !== f.url) f.placedUrl = u; } } catch (e) { /* skip */ } }
      continue;
    }
    const title = one(fm.qids.title).slice(0, 120) || (picked[0] && picked[0].name) || ''; if (!title) continue;
    const links = [];
    for (const f of picked) links.push({ url: f.url, label: f.name, ...(f.kind !== 'link' && f.kind !== 'folder' ? { embed: true } : {}) });
    for (let u of ans(fm.qids.links).join('\n').split(/\s+/).slice(0, 10)) {
      if (!u) continue; if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      try { const x = new URL(u); if (!/^https?:$/.test(x.protocol) || !x.hostname.includes('.')) continue; links.push({ url: x.href, label: '' }); } catch (e) { /* skip */ }
    }
    const topic = one(fm.qids.topic).slice(0, 40); if (topic) { c.topics = c.topics || []; if (!c.topics.includes(topic)) c.topics.push(topic); }
    c.materials = c.materials || [];
    const m = { id: crypto.randomBytes(6).toString('hex'), title, body: one(fm.qids.body).slice(0, 4000), topic, links, state: 'live', publishAt: null, pendingPlace: needsPlace(c, links), byName: one(fm.qids.name).slice(0, 60) || 'A co-teacher', at: new Date().toISOString() };
    c.materials.push(m); c.materials = c.materials.slice(-100);
    try { await placeMaterial(c, m, tok); } catch (e) { /* the sweep retries */ }
    try { await notifyClass(c.id, { title: c.name + ': new material', body: title, tag: 'mat-' + c.id }); } catch (e) { /* ignore */ }
  }
  const ks = Object.keys(fm.done); if (ks.length > 300) ks.slice(0, ks.length - 300).forEach((k) => delete fm.done[k]);
  return n;
}

/* ───── Picture of the classwork page, shown at the top of the teacher form ─────
   Drawn on the server as an SVG and turned into a PNG. The address contains a key that only the server can make,
   so only the form (and people who hold the form) can open it. Google Forms fetches the picture when it is set. */
const cwKey = (id) => crypto.createHmac('sha256', secret()).update('cwprev:' + id).digest('hex').slice(0, 24);
const xe = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])).replace(/[\u0000-\u001f]/g, ' ');
const clip = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
async function cwGroups(c) {
  const rows = [];
  (c.materials || []).filter(matLive).forEach((m) => rows.push({ k: 'm', t: m.title, topic: m.topic || '', at: m.at }));
  try { (await allAsgs()).filter((a) => (a.classIds || []).includes(c.id) && asgLive(a)).forEach((a) => rows.push({ k: 'a', t: a.title || 'Assessment', topic: a.topic || '', at: a.createdAt })); } catch (e) { /* materials only */ }
  rows.sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')));
  const order = ['', ...(c.topics || [])], g = new Map(order.map((t) => [t, []]));
  rows.forEach((r) => { if (!g.has(r.topic)) g.set(r.topic, []); g.get(r.topic).push(r); });
  return [...g.entries()].filter(([, v]) => v.length || false).map(([topic, items]) => ({ topic, items }));
}
const cwSig = (c, groups) => crypto.createHash('sha1').update(JSON.stringify([c.name, groups.map((g) => [g.topic, g.items.map((i) => i.k + i.t)])])).digest('hex').slice(0, 12);
function cwSvg(c, groups) {
  const W = 880, pad = 28; let y = 0, body = '', shown = 0, more = 0; const MAX = 14;
  y = 96; body += '<text x="' + pad + '" y="' + (y + 6) + '" font-size="15" font-weight="600" fill="#5a6b62">CLASSWORK</text>'; y += 30;
  if (!groups.length) { body += '<rect x="' + pad + '" y="' + y + '" width="' + (W - pad * 2) + '" height="70" rx="12" fill="#fff" stroke="#d7e3dc" stroke-dasharray="6 5"/><text x="' + W / 2 + '" y="' + (y + 41) + '" text-anchor="middle" font-size="16" fill="#5a6b62">Nothing posted yet. Your first post will appear here.</text>'; y += 90; }
  for (const g of groups) {
    if (shown >= MAX) { more += g.items.length; continue; }
    body += '<text x="' + pad + '" y="' + (y + 18) + '" font-size="20" font-weight="600" fill="#0e1d16">' + xe(clip(g.topic || 'No topic', 50)) + '</text><rect x="' + pad + '" y="' + (y + 28) + '" width="' + (W - pad * 2) + '" height="2" fill="#0B8F47"/>'; y += 44;
    for (const it of g.items) {
      if (shown >= MAX) { more++; continue; } shown++;
      const icon = it.k === 'a' ? '<circle cx="' + (pad + 30) + '" cy="' + (y + 26) + '" r="16" fill="#0B8F47"/><path d="M' + (pad + 22) + ' ' + (y + 26) + ' l6 6 l11 -12" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' : '<circle cx="' + (pad + 30) + '" cy="' + (y + 26) + '" r="16" fill="#3d5a80"/><rect x="' + (pad + 23) + '" y="' + (y + 19) + '" width="14" height="2.5" fill="#fff"/><rect x="' + (pad + 23) + '" y="' + (y + 25) + '" width="14" height="2.5" fill="#fff"/><rect x="' + (pad + 23) + '" y="' + (y + 31) + '" width="9" height="2.5" fill="#fff"/>';
      body += '<rect x="' + pad + '" y="' + y + '" width="' + (W - pad * 2) + '" height="52" rx="12" fill="#fff" stroke="#d7e3dc"/>' + icon + '<text x="' + (pad + 62) + '" y="' + (y + 32) + '" font-size="17" fill="#14231c">' + xe(clip(it.t, 62)) + '</text><text x="' + (W - pad - 16) + '" y="' + (y + 32) + '" text-anchor="end" font-size="14" fill="#5a6b62">' + (it.k === 'a' ? 'Assignment' : 'Material') + '</text>'; y += 62;
    }
    y += 10;
  }
  if (more) { body += '<text x="' + pad + '" y="' + (y + 12) + '" font-size="15" fill="#5a6b62">+ ' + more + ' more on the classwork page</text>'; y += 34; }
  y += 8; const H = y + 14;
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '"><rect width="' + W + '" height="' + H + '" fill="#f3f8f5"/><rect width="' + W + '" height="72" fill="#0B8F47"/><text x="' + pad + '" y="45" font-size="26" font-weight="600" fill="#fff">' + xe(clip(c.name, 46)) + '</text><text x="' + (W - pad) + '" y="44" text-anchor="end" font-size="15" fill="#d9f3e4">Preview of the classwork page</text>' + body + '</svg>';
}
/* The picture engine ships inside the repo (netlify/functions/vendor), so no install step is needed on deploy. */
let _resvg = null;
function loadResvg(path, fs) {
  if (_resvg) return _resvg;
  const roots = [__dirname, path.join(process.env.LAMBDA_TASK_ROOT || '/var/task', 'netlify', 'functions'), path.join(process.cwd(), 'netlify', 'functions')];
  const file = 'resvg-linux-x64-gnu.node';
  for (const r of roots) {
    const p = path.join(r, 'vendor', file);
    try {
      if (!fs.existsSync(p)) continue;
      const m = { exports: {} }; process.dlopen(m, p);
      _resvg = class extends m.exports.Resvg { constructor(svg, opt) { super(svg, JSON.stringify(opt)); } };
      return _resvg;
    } catch (e) { /* try the next place */ }
  }
  try { _resvg = require('@resvg/resvg-js').Resvg; return _resvg; } catch (e) { /* fall through */ }
  throw new Error('the picture engine was not deployed');
}
async function cwPng(c) {
  const path = require('path'), fs = require('fs');
  const Resvg = loadResvg(path, fs);
  const svg = cwSvg(c, await cwGroups(c));
  const dirs = [path.join(__dirname, 'fonts'), path.join(process.env.LAMBDA_TASK_ROOT || '/var/task', 'netlify', 'functions', 'fonts'), path.join(process.cwd(), 'netlify', 'functions', 'fonts'), path.join(__dirname, 'netlify', 'functions', 'fonts')];
  const dir = dirs.find((d) => { try { return fs.existsSync(path.join(d, 'Inter-Regular.otf')); } catch (e) { return false; } });
  if (!dir) throw new Error('font files were not deployed');
  const r = new Resvg(svg, { font: { loadSystemFonts: false, fontFiles: [path.join(dir, 'Inter-Regular.otf'), path.join(dir, 'Inter-SemiBold.otf')], defaultFontFamily: 'Inter' }, fitTo: { mode: 'width', value: 880 } });
  return r.render().asPng();
}
async function cwPreview(id, key) {
  if (!okId(id) || !key || String(key) !== cwKey(id)) return null;
  const c = await getJ(C_PREFIX + id); if (!c) return null;
  return cwPng(c);
}
exports.cwPreview = cwPreview;
const FOLDER_URL = (id) => 'https://drive.google.com/drive/folders/' + id;
function formDesc(c) {
  const col = c.collab || {};
  return 'Post to ' + c.name + ' or move files to the student folder. Nothing here needs an EdAssess account.\n\nTeacher folder (open to edit): ' + FOLDER_URL(col.folderId) + '\nStudent folder (view only): ' + FOLDER_URL(col.studentFolderId);
}
/* keep the form's description (with both folder links) and the classwork picture current */
async function formExtras(c, tok) {
  const fm = c.tform; if (!fm || !fm.id) return false; let ch = false;
  const col = c.collab || {}; if (!col.folderId || !col.studentFolderId) return false;
  const desc = formDesc(c);
  if (fm.descSig !== desc) { await fapi(tok, 'forms/' + fm.id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ updateFormInfo: { info: { description: desc }, updateMask: 'description' } }] }) }); fm.descSig = desc; ch = true; }
  const base = (fm.base || process.env.URL || '').replace(/\/$/, '');
  if (!/^https:\/\//.test(base)) { if (fm.imgErr !== 'site address unknown') { fm.imgErr = 'site address unknown'; ch = true; } return ch; }
  const sig = cwSig(c, await cwGroups(c)); if (fm.imgSig === sig && !fm.imgErr) return ch;
  try {
    await cwPng(c);                                                              // make sure the picture engine works here
    const uri = base + '/.netlify/functions/classwork-preview?c=' + encodeURIComponent(c.id) + '&t=' + cwKey(c.id) + '&v=' + sig;
    const img = { image: { sourceUri: uri, altText: 'Preview of the classwork page for ' + c.name } };
    const title = 'Current classwork page', description = 'This is how the classwork page looks right now. Your post will appear here.';
    let g = await fapi(tok, 'forms/' + fm.id), idx = fm.imgId ? (g.items || []).findIndex((it) => it.itemId === fm.imgId) : -1;
    if (idx < 0) {
      const u = await fapi(tok, 'forms/' + fm.id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ createItem: { item: { title, description, imageItem: img }, location: { index: 0 } } }] }) });
      fm.imgId = u.replies && u.replies[0] && u.replies[0].createItem && u.replies[0].createItem.itemId;
    } else {
      await fapi(tok, 'forms/' + fm.id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ updateItem: { item: { itemId: fm.imgId, title, description, imageItem: img }, location: { index: idx }, updateMask: 'title,description,imageItem' } }] }) });
    }
    fm.imgSig = sig; fm.imgErr = ''; return true;
  } catch (e) { const m = String(e && e.message || e).slice(0, 160); if (fm.imgErr !== m) { fm.imgErr = m; ch = true; } return ch; }
}

/* ───── Everything below runs on the server, so it happens with every app closed ───── */
const T_NAME = 'Teacher collaboration', S_NAME = 'Student files', ONE_NAME = 'Class files';
const dpost = (tok, path, o) => dr(tok, path, { method: 'POST', body: JSON.stringify(o) });
async function driveAlive(tok, id) {
  try { const f = await dr(tok, 'files/' + id + '?fields=id,trashed'); return !f.trashed; } catch (e) { return !/not found|notfound/i.test(String(e.message)); }
}
async function findFolder(tok, parent, name) {
  const q = encodeURIComponent("'" + parent + "' in parents and trashed=false and mimeType='" + DFOLD + "' and name='" + name.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'");
  const l = await dr(tok, 'files?q=' + q + '&fields=files(id)&pageSize=1'); return l.files && l.files[0] && l.files[0].id;
}
/* EdAssess / Class name inside somebody's Drive. Used for the owner's folders and for co-teachers' shortcuts. */
async function containerFor(tok, c, storedId) {
  if (storedId && (await driveAlive(tok, storedId))) return storedId;
  const root = (await findFolder(tok, 'root', 'EdAssess')) || (await dpost(tok, 'files?fields=id', { name: 'EdAssess', mimeType: DFOLD })).id;
  return (await findFolder(tok, root, c.name)) || (await dpost(tok, 'files?fields=id', { name: c.name, mimeType: DFOLD, parents: [root] })).id;
}
async function mkLinkFolder(tok, parent, name, role) {
  const f = await dpost(tok, 'files?fields=id', { name, mimeType: DFOLD, parents: [parent] });
  if (role) await dpost(tok, 'files/' + f.id + '/permissions', { type: 'anyone', role, allowFileDiscovery: false });
  return f.id;
}
/* the class folders were deleted or trashed: build them again, exactly as the owner's browser used to */
async function rebuildFolders(c, tok) {
  const col = c.collab; if (!col.folderId && !col.studentFolderId) return 0;
  const one = col.folderId && col.folderId === col.studentFolderId;
  const okT = col.folderId ? await driveAlive(tok, col.folderId) : false, okS = col.studentFolderId ? await driveAlive(tok, col.studentFolderId) : false;
  if (one ? okS : (okT && okS)) return 0;
  const cont = col.containerId = await containerFor(tok, c, col.containerId);
  const url = (id) => 'https://drive.google.com/drive/folders/' + id;
  if (one) { const id = await mkLinkFolder(tok, cont, ONE_NAME, 'reader'); col.folderId = col.studentFolderId = id; col.folderUrl = col.studentFolderUrl = url(id); }
  else {
    if (!okS) { col.studentFolderId = await mkLinkFolder(tok, cont, S_NAME, col.studentOpen === false ? null : 'reader'); col.studentFolderUrl = url(col.studentFolderId); }
    if (!okT) { col.folderId = await mkLinkFolder(tok, cont, T_NAME, 'writer'); col.folderUrl = url(col.folderId); }
  }
  col.shortcuts = {};
  return 1;
}
/* a co-teacher who connected Google once gets shortcuts to both folders in their own Drive, without opening EdAssess */
async function coShortcuts(c) {
  const col = c.collab; let n = 0; if (!col.folderId || !col.studentFolderId) return 0;
  col.shortcuts = col.shortcuts || {};
  for (const u of (c.coTeachers || []).map(lc)) {
    if (col.shortcuts[u]) continue;
    const tok = await userTok(u); if (!tok) continue;
    try {
      const cont = await containerFor(tok, c, null), one = col.folderId === col.studentFolderId;
      const q = encodeURIComponent("'" + cont + "' in parents and trashed=false and mimeType='" + DSHORT + "'");
      const l = await dr(tok, 'files?q=' + q + '&fields=files(id,name,shortcutDetails)&pageSize=100');
      const want = [[col.folderId, one ? ONE_NAME : T_NAME], [col.studentFolderId, one ? ONE_NAME : S_NAME]], have = new Set();
      for (const f of (l.files || [])) { const t = f.shortcutDetails && f.shortcutDetails.targetId; if (want.some((w) => w[0] === t) && !have.has(t)) have.add(t); else if ([T_NAME, S_NAME, ONE_NAME].includes(f.name)) { try { await dr(tok, 'files/' + f.id, { method: 'DELETE' }); } catch (e) { /* leave it */ } } }
      for (const [id, name] of want) if (!have.has(id)) await dpost(tok, 'files?fields=id', { name, mimeType: DSHORT, parents: [cont], shortcutDetails: { targetId: id } });
      col.shortcuts[u] = true; n++;
    } catch (e) { /* try again later */ }
  }
  return n;
}
/* queued "move this file" requests are carried out by the server, so the owner does not need to be online */
async function runQueuedMoves(c, tok) {
  const col = c.collab; if (col.instantOff) return 0; let n = 0;
  for (const f of (col.files || []).filter((x) => x.moveTo && x.moveTo !== x.where).slice(0, 10)) {
    const to = f.moveTo, dest = to === 'students' ? col.studentFolderId : col.folderId, other = to === 'students' ? col.folderId : col.studentFolderId, gi = googleInfo(f.url);
    if (!dest || !gi) continue;
    try {
      let ps = []; try { ps = (await dr(tok, 'files/' + gi.id + '?fields=parents')).parents || []; } catch (e) { /* hidden */ }
      try {
        const rm = (ps.length ? ps.filter((x) => x !== dest) : (other ? [other] : [])).join(',');
        if (!(ps.length === 1 && ps[0] === dest)) await dr(tok, 'files/' + gi.id + '?addParents=' + dest + (rm ? '&removeParents=' + rm : '') + '&fields=id', { method: 'PATCH', body: '{}' });
        f.where = to; f.moveTo = null;
      } catch (e) {
        const cp = await dpost(tok, 'files/' + gi.id + '/copy?fields=id,name,webViewLink', { name: f.name, parents: [dest] });
        f.moveTo = null; f.placedUrl = cp.webViewLink;
        const cf = cleanFile({ id: cp.id, name: cp.name, url: cp.webViewLink, src: 'folder', where: to });
        if (cf && !col.files.some((x) => x.id === cf.id)) col.files.push({ ...cf, by: f.moveBy || ownerOf(c), creator: f.creator || '', at: new Date().toISOString(), notes: [], pushedAt: null, moveTo: null });
      }
      n++;
    } catch (e) { /* retry next minute */ }
  }
  return n;
}
/* linked files that were moved to the Drive trash drop off the list (never on "not found": that can just mean no access) */
async function pruneTrashed(c, tok) {
  const col = c.collab, cand = (col.files || []).filter((f) => f.src !== 'folder' && googleInfo(f.url) && googleInfo(f.url).kind !== 'folder');
  if (!cand.length) return 0;
  const start = (col.pruneAt || 0) % cand.length, batch = [];
  for (let i = 0; i < Math.min(12, cand.length); i++) batch.push(cand[(start + i) % cand.length]);
  col.pruneAt = (start + batch.length) % Math.max(1, cand.length);
  const dead = new Set();
  for (const f of batch) { try { const x = await dr(tok, 'files/' + googleInfo(f.url).id + '?fields=id,trashed'); if (x.trashed) dead.add(f.id); } catch (e) { /* keep */ } }
  if (dead.size) col.files = col.files.filter((f) => !dead.has(f.id));
  return dead.size;
}
/* scheduled material reaches students at its time: it goes live and they are notified, no browser needed */
async function goLive(c) {
  let n = 0;
  for (const m of (c.materials || [])) {
    if (m.state === 'scheduled' && m.publishAt && new Date(m.publishAt) <= new Date()) {
      m.state = 'live'; m.at = new Date().toISOString(); n++;
      try { await notifyClass(c.id, { title: c.name + ': new material', body: m.title, tag: 'mat-' + c.id }); } catch (e) { /* ignore */ }
    }
  }
  if (n) await saveClass(c);
  return n;
}
async function notifyScheduledAssignments() {
  let n = 0; const now = Date.now();
  for (const a of await allAsgs()) {
    if (a.draft || !a.publishAt || a.liveNotified) continue;
    const t = new Date(a.publishAt).getTime(); if (isNaN(t) || t > now || now - t > 36 * 3600 * 1000) continue;
    a.liveNotified = true; await putJ(P.asg + a.id, a); n++;
    const when = a.dueAt ? ' Due ' + new Date(a.dueAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + '.' : '';
    for (const cid of (a.classIds || [])) { try { await notifyClass(cid, { title: 'New ' + (a.survey ? 'survey' : 'assignment') + ': ' + String(a.title || 'Assessment').slice(0, 60), body: 'Open EdAssess to get started.' + when, url: '/#/class/' + cid, tag: 'asg-' + a.id }); } catch (e) { /* ignore */ } }
  }
  if (n) dropAsgCache();
  return n;
}
const swInflight = new Set();
/* one pass for one class: take ownership of co-teacher files, refresh the file list, place live materials for students */
async function driveSweep(c, light) {
  if (!c.collab || (!c.collab.folderId && !c.collab.studentFolderId) || swInflight.has(c.id)) return null;
  swInflight.add(c.id);
  try {
    const tok = await ownerTok(c); if (!tok) return null;
    const col = c.collab; let ch = 0;
    try { ch += await rebuildFolders(c, tok); } catch (e) { /* retry */ }
    const sep2 = sepFolders(c);
    if (sep2) {
      try { ch += await adoptForeign(c, tok); } catch (e) { /* retry */ }
      try { ch += await runQueuedMoves(c, tok); } catch (e) { /* retry */ }
    }
    const p = { ok_teachers: false, ok_students: false };
    if (sep2) { try { p.teachers = await listFolder(tok, col.folderId); p.ok_teachers = true; } catch (e) { /* keep list */ } }
    try { p.students = await listFolder(tok, col.studentFolderId || col.folderId); p.ok_students = true; } catch (e) { /* keep list */ }
    ch += mergeFolders(col, p, ownerOf(c), await ownerNameOf(c));
    try { ch += await pruneTrashed(c, tok); } catch (e) { /* retry */ }
    if (c.tform && sep2) {
      try { if (await formRefreshChoices(c, tok)) ch++; } catch (e) { /* retry */ }
      try { if (await formExtras(c, tok)) ch++; } catch (e) { /* retry */ }
      try { ch += await formProcess(c, tok); } catch (e) { /* retry */ }
    }
    if (sep2) for (const m of (c.materials || []).filter((x) => x.pendingPlace && matLive(x))) { try { if (await placeMaterial(c, m, tok)) ch++; } catch (e) { /* retry */ } }
    if (!light) { try { ch += await coShortcuts(c); } catch (e) { /* retry */ } }
    col.sweptAt = Date.now();
    if (ch || light) await saveClass(c);
    return ch;
  } finally { swInflight.delete(c.id); }
}
/* classes with co-teachers, a form, queued moves or scheduled posts are looked at every minute; quiet ones every 10 minutes */
const heavyClass = (c) => { const col = c.collab || {}; return !!(col.ext || c.tform || (c.coTeachers || []).length || (c.materials || []).some((m) => m.pendingPlace || m.state === 'scheduled') || (col.files || []).some((f) => f.moveTo && f.moveTo !== f.where)); };
async function sweepAll() {
  const keys = await listKeys(C_PREFIX); const t0 = Date.now();
  await mapLimit(keys, 4, async (k) => {
    if (Date.now() - t0 > 25000) return;
    const c = await getJ(k); if (!c) return;
    try { await goLive(c); } catch (e) { /* next minute */ }
    const col = c.collab; if (!col || (!col.folderId && !col.studentFolderId)) return;
    const heavy = heavyClass(c); if (!heavy && Date.now() - (col.sweptAt || 0) < 10 * 60 * 1000) return;
    try { await driveSweep(c, !heavy); } catch (e) { /* next minute */ }
  });
  try { await notifyScheduledAssignments(); } catch (e) { /* next minute */ }
}

/* ── gradebook: categories, weights, manual and linked items, scores per student ── */
function cleanGb(g, c) {
  if (!g || typeof g !== 'object') return null;
  const str = (x, n) => String(x == null ? '' : x).slice(0, n);
  const num = (x, d) => { const v = Number(x); return Number.isFinite(v) ? v : d; };
  const cats = (Array.isArray(g.cats) ? g.cats : []).slice(0, 30).map((k) => ({ id: str(k.id, 24), name: str(k.name, 40) || 'Category', weight: Math.max(0, Math.min(1000, num(k.weight, 0))), drop: Math.max(0, Math.min(20, Math.floor(num(k.drop, 0)))) })).filter((k) => k.id);
  const catIds = new Set(cats.map((k) => k.id));
  const items = (Array.isArray(g.items) ? g.items : []).slice(0, 500).map((i) => ({ id: str(i.id, 24), name: str(i.name, 80) || 'Assignment', cat: catIds.has(i.cat) ? i.cat : (cats[0] ? cats[0].id : ''), pts: Math.max(0, Math.min(100000, num(i.pts, 0))), w: Math.max(0, Math.min(100, num(i.w, 1))), date: str(i.date, 10), aid: str(i.aid, 40), ec: !!i.ec, draft: !!i.draft, curve: i.curve !== false })).filter((i) => i.id);
  const iid = new Set(items.map((i) => i.id)), keys = new Set((c.students || []).map((x) => x.key));
  const scores = {};
  if (g.scores && typeof g.scores === 'object') for (const id of Object.keys(g.scores)) {
    if (!iid.has(id) || !g.scores[id] || typeof g.scores[id] !== 'object') continue;
    const row = {};
    for (const k of Object.keys(g.scores[id])) { if (!keys.has(k)) continue; const v = g.scores[id][k]; if (v === 'M' || v === 'X') row[k] = v; else if (typeof v === 'number' && Number.isFinite(v)) row[k] = Math.max(-100000, Math.min(100000, v)); }
    if (Object.keys(row).length) scores[id] = row;
  }
  const scale = (Array.isArray(g.scale) ? g.scale : []).slice(0, 15).map((x) => ({ grade: str(x.grade, 4), min: Math.max(0, Math.min(1000, num(x.min, 0))) })).filter((x) => x.grade);
  const auto = {}, comments = {};
  if (g.auto && typeof g.auto === 'object') for (const id of Object.keys(g.auto)) { if (!iid.has(id) || !g.auto[id] || typeof g.auto[id] !== 'object') continue; const row = {}; for (const k of Object.keys(g.auto[id])) if (keys.has(k) && g.auto[id][k] === true) row[k] = true; if (Object.keys(row).length) auto[id] = row; }
  if (g.comments && typeof g.comments === 'object') for (const id of Object.keys(g.comments)) { if (!iid.has(id) || !g.comments[id] || typeof g.comments[id] !== 'object') continue; const row = {}; for (const k of Object.keys(g.comments[id])) { const t = str(g.comments[id][k], 400).trim(); if (keys.has(k) && t) row[k] = t; } if (Object.keys(row).length) comments[id] = row; }
  return { v: 1, auto, comments, mode: g.mode === 'points' ? 'points' : 'weighted', cats, items, scores, scale, share: g.share !== false };
}
function studentGb(c, key) {
  const g = c.gb; if (!g || g.share === false) return null;
  const items = (g.items || []).filter((i) => !i.draft);
  const scores = {}; for (const i of items) { const v = g.scores && g.scores[i.id] && g.scores[i.id][key]; if (v !== undefined) scores[i.id] = v; }
  const comments = {}; for (const i of items) { const t = g.comments && g.comments[i.id] && g.comments[i.id][key]; if (t) comments[i.id] = t; }
  return { mode: g.mode, cats: g.cats, items, scale: g.scale, scores, comments };
}
async function classAction(body, user) {
  const a = body.action;
  const CA = ['collabForm', 'collabAdopt', 'collabCreate', 'collabUploadStart', 'collabUploadDone', 'collabInstant', 'setGroups', 'setAudience', 'setAsgTopic', 'materialPlaced', 'collabSync', 'collabMoveRequest', 'publishMaterial', 'collabSetup', 'collabAdd', 'collabNote', 'collabNoteDelete', 'collabRemove', 'collabPush', 'shareTestsToClass', 'createClass', 'updateClass', 'deleteClass', 'setClassCoTeachers', 'inviteStudents', 'cancelInvite', 'removeStudent', 'regenClassCode', 'postAnnouncement', 'deleteAnnouncement', 'postMaterial', 'deleteMaterial', 'setClasswork', 'saveGradebook', 'listClasses', 'adminListStudents', 'adminResetStudentPassword', 'adminSetStudentDisabled', 'impersonateStudent'];
  if (!CA.includes(a)) return null;
  if (!user) return AUTH_ERR();
  if (a === 'listClasses') return reply(200, { classes: await classesForTeacher(user) });
  if (a.startsWith('admin')) {
    if (user.role !== 'admin') return bad('Admin only.', 403);
    if (a === 'adminListStudents') {
      const ss = (await mapLimit(await listKeys(S_PREFIX), 12, getJ)).filter((x) => x && !x.teacher);
      const cls = await allClasses();
      const out = [];
      for (const s of ss) {
        const mine = cls.filter((c) => (c.students || []).some((x) => x.key === s.key));
        const n = (await listKeys(SS_PREFIX + s.key + '/')).length;
        out.push({ key: s.key, name: s.name, createdAt: s.createdAt, lastLogin: s.lastLogin || null, disabled: !!s.disabled, mustChange: !!s.mustChange, submissions: n, classes: mine.map((c) => ({ id: c.id, name: c.name, teacher: ownerOf(c) })) });
      }
      const names = await namesFor(new Set(out.flatMap((s) => s.classes.map((c) => c.teacher))));
      out.forEach((s) => s.classes.forEach((c) => { c.teacherName = names[c.teacher] || c.teacher; }));
      return reply(200, { students: out.sort((x, y) => x.name.localeCompare(y.name)) });
    }
    const s = await getJ(S_PREFIX + String(body.key || ''));
    if (!s) return bad('No such student.', 404);
    if (a === 'adminSetStudentDisabled') { s.disabled = !!body.disabled; await putJ(S_PREFIX + s.key, s); return reply(200, { ok: true }); }
    if (String(body.newPassword || '').length < 6) return bad('Password needs at least 6 characters.');
    await setStudentPw(s, body.newPassword, true);
    return reply(200, { ok: true });
  }
  if (a === 'createClass') {
    const name = String(body.name || '').trim().slice(0, 60);
    if (!name) return bad('Give the class a name.');
    const c = { id: crypto.randomBytes(8).toString('hex'), name, subject: String(body.subject || '').trim().slice(0, 40), period: String(body.period || '').trim().slice(0, 20), ownerId: lc(user.username), coTeachers: [], joinCode: await newClassCode(), students: [], invites: [], announcements: [], createdAt: new Date().toISOString() };
    await saveClass(c);
    return reply(200, { ok: true, class: clsClean(c) });
  }
  const c = okId(body.id || body.classId) ? await getJ(C_PREFIX + (body.id || body.classId)) : null;
  const role = classRole(c, user);
  if (!c || !role) return bad('Class not found.', 404);
  if ((a === 'deleteClass' || a === 'setClassCoTeachers') && role !== 'owner') return bad('Only the class owner can do that.', 403);
  if (a === 'impersonateStudent') {
    if (!secret()) return bad('Accounts are not configured yet.', 500);
    const TTL = 2 * 3600 * 1000, me = lc(user.username);
    if (!body.studentKey) return reply(200, { ok: true, preview: true, token: signToken('s:preview~' + me, TTL, { imp: me, pv: 1, cid: c.id }), student: { key: 'preview~' + me, name: 'Student view', role: 'student' }, className: c.name });
    const st = (c.students || []).find((x) => x.key === String(body.studentKey));
    const rec = st && (await getJ(S_PREFIX + st.key));
    if (!rec) return bad('That student is not in this class.', 404);
    return reply(200, { ok: true, token: signToken('s:' + rec.key, TTL, { imp: me }), student: pubStudent(rec), className: c.name });
  }
  if (a === 'deleteClass') { await delK(C_PREFIX + c.id); dropClsCache(); return reply(200, { ok: true }); }
  if (a === 'setClassCoTeachers') { c.coTeachers = await cleanCoTeachers(body.coTeachers, ownerOf(c)); await saveClass(c); return reply(200, { ok: true, coTeachers: c.coTeachers }); }
  if (a === 'updateClass') {
    if (body.name !== undefined) { const n = String(body.name).trim().slice(0, 60); if (n) c.name = n; }
    if (body.subject !== undefined) c.subject = String(body.subject).trim().slice(0, 40);
    if (body.period !== undefined) c.period = String(body.period).trim().slice(0, 20);
    if (body.archived !== undefined) c.archived = !!body.archived;
    await saveClass(c); return reply(200, { ok: true, class: clsClean(c) });
  }
  if (a === 'saveGradebook') {
    const g = cleanGb(body.gb, c);
    if (!g) return bad('That gradebook could not be read.');
    if (JSON.stringify(g).length > 900000) return bad('The gradebook is too large to save.');
    c.gb = g; await saveClass(c); return reply(200, { ok: true });
  }
  if (a === 'regenClassCode') { c.joinCode = await newClassCode(); await saveClass(c); return reply(200, { ok: true, joinCode: c.joinCode }); }
  if (a === 'inviteStudents') {
    const res = { invited: [], already: [], bad: [] };
    c.students = c.students || []; c.invites = c.invites || [];
    for (const raw of Array.isArray(body.names) ? body.names.slice(0, 80) : []) {
      let n = normStudentName(raw);
      if (!n && /^@[A-Za-z0-9._-]{2,40}$/.test(String(raw).trim())) {   // invite a teacher to join as a student
        const tu = await getJ(U_PREFIX + lc(String(raw).trim().slice(1)));
        if (tu && !tu.disabled) n = { key: 't~' + lc(tu.username), name: tu.name || tu.username };
      }
      if (!n) { if (String(raw).trim()) res.bad.push(String(raw).trim()); continue; }
      if (c.students.some((x) => x.key === n.key) || c.invites.some((i) => i.key === n.key)) { res.already.push(n.name); continue; }
      c.invites.push({ key: n.key, name: n.name, at: new Date().toISOString(), by: lc(user.username) });
      res.invited.push(n.name);
    }
    await saveClass(c);
    return reply(200, { ok: true, ...res });
  }
  if (a === 'cancelInvite') { c.invites = (c.invites || []).filter((i) => i.key !== body.key); await saveClass(c); return reply(200, { ok: true }); }
  if (a === 'removeStudent') { c.students = (c.students || []).filter((x) => x.key !== body.key); await saveClass(c); return reply(200, { ok: true }); }
  if (a === 'postAnnouncement') {
    const text = String(body.text || '').trim().slice(0, 1000);
    if (!text) return bad('Write something first.');
    c.announcements = c.announcements || [];
    c.announcements.push({ id: crypto.randomBytes(6).toString('hex'), text, by: lc(user.username), at: new Date().toISOString() });
    c.announcements = c.announcements.slice(-40);
    await saveClass(c); await notifyClass(c.id, { title: c.name + ': new announcement', body: text, tag: 'ann-' + c.id });
    return reply(200, { ok: true });
  }
  if (a === 'publishMaterial') {
    const m = (c.materials || []).find((x) => x.id === body.matId); if (!m) return bad('Material not found.', 404);
    m.state = 'live'; m.publishAt = null; m.at = new Date().toISOString(); await saveClass(c);
    if (m.pendingPlace) { try { const tok = await ownerTok(c); if (tok && (await placeMaterial(c, m, tok))) await saveClass(c); } catch (e) { /* the sweep retries */ } }
    await notifyClass(c.id, { title: c.name + ': new material', body: m.title, tag: 'mat-' + c.id }); return reply(200, { ok: true });
  }
  if (a === 'materialPlaced') {
    const m = (c.materials || []).find((x) => x.id === body.matId); if (!m) return bad('Material not found.', 404);
    const re = body.relink && typeof body.relink === 'object' ? body.relink : {};
    m.links = (m.links || []).map((l) => (re[l.url] ? { ...l, url: String(re[l.url]).slice(0, 600) } : l));
    m.pendingPlace = false; await saveClass(c); return reply(200, { ok: true });
  }
  if (a === 'collabSetup') {
    const col = c.collab = c.collab || { files: [], shortcuts: {} };
    const gid = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 120);
    if (ownerOf(c) === lc(user.username)) {
      if (body.folderId) { col.folderId = gid(body.folderId); col.folderUrl = 'https://drive.google.com/drive/folders/' + col.folderId; }
      if (body.solo === true) { col.folderId = col.studentFolderId = gid(body.studentFolderId || body.folderId); col.folderUrl = col.studentFolderUrl = 'https://drive.google.com/drive/folders/' + col.folderId; col.studentOpen = true; }
      else if (body.studentFolderId) { col.studentFolderId = gid(body.studentFolderId); col.studentFolderUrl = 'https://drive.google.com/drive/folders/' + col.studentFolderId; col.studentOpen = true; }
    }
    if (typeof body.studentOpen === 'boolean') col.studentOpen = body.studentOpen;
    if (body.ext === true && ownerOf(c) === lc(user.username)) col.ext = true;
    if (body.shortcut === true) col.shortcuts[lc(user.username)] = true;
    await saveClass(c); return reply(200, { ok: true, collab: col });
  }
  if (a === 'collabSync') {
    const col = c.collab = c.collab || { files: [], shortcuts: {} };
    const ch = mergeFolders(col, body, lc(user.username), await ownerNameOf(c));
    await saveClass(c); return reply(200, { ok: true, changed: ch, collab: col });
  }
  if (a === 'collabForm') {
    if (role !== 'owner') return bad('Only the class owner can manage the teacher form.', 403);
    const col = c.collab = c.collab || { files: [], shortcuts: {} };
    if (body.on === false) { delete c.tform; await saveClass(c); return reply(200, { ok: true, form: null }); }
    if (!sepFolders(c)) return bad('Create the co-teacher link first so the class has teacher and student folders.');
    const tok = await ownerTok(c); if (!tok) return bad('Sign in with Google once first.');
    try {
      if (c.tform && body.rotate) { c.tform.key = crypto.randomBytes(5).toString('hex'); c.tform.link = formLink(c.tform); }
      else if (!c.tform) { await formBuild(c, tok, crypto.randomBytes(5).toString('hex')); if (/^https:\/\/[\w.-]{1,120}$/.test(String(body.origin || ''))) c.tform.base = body.origin; try { await formExtras(c, tok); } catch (e) { /* the sweep retries */ } }
    } catch (e) {
      if (e.status === 403 || e.status === 401) return reply(200, { ok: false, needScope: true, error: 'Google needs your permission to create forms. Choose Allow forms and try again.' });
      return bad('Google Forms said: ' + e.message);
    }
    await saveClass(c); return reply(200, { ok: true, form: formPub(c.tform) });
  }
  if (a === 'collabAdopt') {
    if (!c.collab || !sepFolders(c)) return reply(200, { ok: true, collab: c.collab || null, changed: 0 });
    if (c.tform && !c.tform.base && /^https:\/\/[\w.-]{1,120}$/.test(String(body.origin || ''))) { c.tform.base = body.origin; await saveClass(c); }
    let ch = 0; try { ch = (await driveSweep(c)) || 0; } catch (e) { /* ignore */ }
    return reply(200, { ok: true, changed: ch, collab: c.collab, form: c.tform && (lc(user.username) === ownerOf(c)) ? formPub(c.tform) : undefined });
  }
  if (a === 'collabCreate') {
    const kind = DMIME[body.kind] ? body.kind : null; if (!kind) return bad('Choose Doc, Slides or Sheet.');
    const col = c.collab || {}; if (!col.folderId) return bad('The class folders are not set up yet. The class owner needs to open the Files tab once.');
    const tok = await ownerTok(c); if (!tok) return bad('The class owner needs to sign in to Google once in EdAssess before files can be created.');
    const name = String(body.name || '').trim().slice(0, 120) || DNAME[kind];
    let f; try { f = await dr(tok, 'files?fields=id,name,webViewLink', { method: 'POST', body: JSON.stringify({ name, mimeType: DMIME[kind], parents: [col.folderId] }) }); } catch (e) { return bad('Google Drive said: ' + e.message); }
    const cf = cleanFile({ id: f.id, name: f.name, url: f.webViewLink, src: 'folder', where: 'teachers' });
    c.collab.files = c.collab.files || []; if (cf && !c.collab.files.some((x) => x.id === cf.id)) c.collab.files.push({ ...cf, by: lc(user.username), creator: uName(user), at: new Date().toISOString(), notes: [], pushedAt: null, moveTo: null });
    await saveClass(c); return reply(200, { ok: true, url: f.webViewLink, collab: c.collab });
  }
  if (a === 'collabUploadStart') {
    const col = c.collab || {}; if (!col.folderId) return bad('The class folders are not set up yet. The class owner needs to open the Files tab once.');
    const size = parseInt(body.size, 10) || 0; if (size < 1 || size > 200 * 1024 * 1024) return bad('Files up to 200 MB can be uploaded.');
    const tok = await ownerTok(c); if (!tok) return bad('The class owner needs to sign in to Google once in EdAssess before files can be uploaded.');
    const name = String(body.name || 'Upload').replace(/[\/\x00-\x1f]/g, ' ').trim().slice(0, 150) || 'Upload', mime = /^[\w.+-]+\/[\w.+-]+$/.test(String(body.mime || '')) ? body.mime : 'application/octet-stream';
    const origin = /^https?:\/\/[\w.:-]{1,120}$/.test(String(body.origin || '')) ? body.origin : '';
    const r = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size), ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify({ name, parents: [col.folderId] }) });
    const loc = r.headers.get('location'); if (!r.ok || !loc) return bad('Google Drive would not start the upload.');
    c.collab.pendingBy = (c.collab.pendingBy || []).slice(-9); c.collab.pendingBy.push({ name: uName(user), at: Date.now() }); await saveClass(c);
    return reply(200, { ok: true, uploadUrl: loc });
  }
  if (a === 'collabUploadDone') {
    const col = c.collab || {}; const tok = await ownerTok(c); if (!tok) return bad('The class owner needs to sign in to Google once.');
    let ch = 0; try { ch = (await driveSweep(c)) || 0; } catch (e) { /* ignore */ }
    return reply(200, { ok: true, changed: ch, collab: c.collab });
  }
  if (a === 'collabMoveRequest') {
    const col = c.collab || {}, f = (col.files || []).find((x) => x.id === body.fileId); if (!f) return bad('File not found.', 404);
    const to = body.to === 'students' ? 'students' : body.to === 'teachers' ? 'teachers' : null; if (!to) return bad('Choose where to move it.');
    const dest = to === 'students' ? col.studentFolderId : col.folderId, other = to === 'students' ? col.folderId : col.studentFolderId;
    const tok = dest ? await ownerDrive(c) : null, gi = googleInfo(f.url);
    if (tok && gi) {
      try {
        let how = 'moved', ps = [];
        try { ps = (await dr(tok, 'files/' + gi.id + '?fields=parents')).parents || []; } catch (e) { /* parents hidden */ }
        try {
          const rm = (ps.length ? ps.filter((x) => x !== dest) : (other ? [other] : [])).join(',');
          if (!(ps.length === 1 && ps[0] === dest)) await dr(tok, 'files/' + gi.id + '?addParents=' + dest + (rm ? '&removeParents=' + rm : '') + '&fields=id', { method: 'PATCH', body: '{}' });
          f.where = to; f.moveTo = null;
        } catch (e) {
          const cp = await dr(tok, 'files/' + gi.id + '/copy?fields=id,name,webViewLink', { method: 'POST', body: JSON.stringify({ name: f.name, parents: [dest] }) });
          f.moveTo = null; how = 'copied'; f.placedUrl = cp.webViewLink;
          const cf = cleanFile({ id: cp.id, name: cp.name, url: cp.webViewLink, src: 'folder', where: to });
          if (cf && !col.files.some((x) => x.id === cf.id)) col.files.push({ ...cf, by: lc(user.username), creator: uName(user), at: new Date().toISOString(), notes: [], pushedAt: null, moveTo: null });
        }
        await saveClass(c); return reply(200, { ok: true, done: true, how, url: how === 'copied' ? f.placedUrl : f.url, collab: c.collab });
      } catch (e) { /* fall through to the queue */ }
    }
    f.moveTo = to; f.moveBy = lc(user.username);
    await saveClass(c); return reply(200, { ok: true, done: false, collab: c.collab });
  }
  if (a === 'collabAdd') {
    const col = c.collab = c.collab || { files: [], shortcuts: {} };
    let added = 0;
    for (const f of (Array.isArray(body.files) ? body.files : []).slice(0, 25)) {
      const cf = cleanFile(f); if (!cf) continue;
      const ex = col.files.find((x) => x.id === cf.id || x.url === cf.url);
      if (ex) { if (f && f.where) { ex.where = cf.where; ex.moveTo = null; } if (cf.placedUrl) ex.placedUrl = cf.placedUrl; continue; }
      col.files.push({ ...cf, by: lc(user.username), creator: uName(user), at: new Date().toISOString(), notes: [], pushedAt: null, moveTo: null }); added++;
    }
    col.files = col.files.slice(-300); await saveClass(c); return reply(200, { ok: true, added, collab: col });
  }
  if (a === 'collabNote') {
    const f = ((c.collab || {}).files || []).find((x) => x.id === body.fileId); if (!f) return bad('File not found.', 404);
    const text = String(body.text || '').trim().slice(0, 1000); if (!text) return bad('Write a note first.');
    f.notes = f.notes || []; f.notes.push({ id: crypto.randomBytes(5).toString('hex'), by: lc(user.username), byName: uName(user), at: new Date().toISOString(), text }); f.notes = f.notes.slice(-50);
    await saveClass(c); return reply(200, { ok: true, collab: c.collab });
  }
  if (a === 'collabNoteDelete') {
    const f = ((c.collab || {}).files || []).find((x) => x.id === body.fileId); if (!f) return bad('File not found.', 404);
    f.notes = (f.notes || []).filter((n) => !(n.id === body.noteId && (n.by === lc(user.username) || ownerOf(c) === lc(user.username))));
    await saveClass(c); return reply(200, { ok: true, collab: c.collab });
  }
  if (a === 'collabRemove') {
    if (c.collab) c.collab.files = (c.collab.files || []).filter((x) => x.id !== body.fileId);
    await saveClass(c); return reply(200, { ok: true, collab: c.collab });
  }
  if (a === 'collabPush') {
    const f = ((c.collab || {}).files || []).find((x) => x.id === body.fileId); if (!f) return bad('File not found.', 404);
    let state = body.state === 'draft' ? 'draft' : body.state === 'scheduled' ? 'scheduled' : 'live', publishAt = null;
    if (state === 'scheduled') { const d = new Date(body.publishAt); if (isNaN(d)) return bad('Pick a valid date and time to publish.'); publishAt = d.toISOString(); }
    const topic = String(body.topic || '').trim().slice(0, 40);
    if (topic) { c.topics = c.topics || []; if (!c.topics.includes(topic)) c.topics.push(topic); }
    c.materials = c.materials || [];
    c.materials.push({ id: crypto.randomBytes(6).toString('hex'), title: f.name, body: '', topic, links: [{ url: f.url, label: f.name, ...(f.kind !== 'link' && f.kind !== 'folder' ? { embed: true } : {}) }], state, publishAt, pendingPlace: needsPlace(c, [{ url: f.url }]) && f.where !== 'students', by: lc(user.username), at: new Date().toISOString(), fromCollab: f.id });
    f.pushedAt = new Date().toISOString(); await saveClass(c);
    { const m2 = c.materials[c.materials.length - 1]; if (m2 && m2.pendingPlace && matLive(m2)) { try { const tok = await ownerTok(c); if (tok && (await placeMaterial(c, m2, tok))) await saveClass(c); } catch (e) { /* the sweep retries */ } } }
    if (state === 'live') await notifyClass(c.id, { title: c.name + ': new material', body: f.name, tag: 'mat-' + c.id });
    return reply(200, { ok: true, collab: c.collab });
  }
  if (a === 'shareTestsToClass') {
    const team = [ownerOf(c), ...(c.coTeachers || []).map(lc)].filter((u) => u !== lc(user.username));
    let n = 0;
    for (const id of (Array.isArray(body.testIds) ? body.testIds : []).slice(0, 50)) {
      if (!okId(id)) continue; const cur = await getJ(P.test + id); if (!cur || ownerOf(cur.data) !== lc(user.username)) continue;
      cur.data.sharedWith = cur.data.sharedWith || [];
      for (const u of team) { const e = cur.data.sharedWith.find((x) => lc(x.u) === u); if (e) e.role = 'edit'; else cur.data.sharedWith.push({ u, role: 'edit' }); }
      await putJ(P.test + id, cur); n++;
    }
    return reply(200, { ok: true, shared: n, with: team });
  }
  if (a === 'postMaterial') {
    const title = String(body.title || '').trim().slice(0, 120);
    if (!title) return bad('Give the material a title.');
    const links = [];
    for (const l of (Array.isArray(body.links) ? body.links : []).slice(0, 10)) {
      let u = String((l && l.url) || '').trim().slice(0, 600);
      if (!u) continue;
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      try { const x = new URL(u); if (!/^https?:$/.test(x.protocol) || !x.hostname.includes('.')) continue; u = x.href; } catch (e) { continue; }
      const g = googleInfo(u);
      links.push({ url: u, label: String((l && l.label) || '').trim().slice(0, 120), ...(g && l && l.embed === true ? { embed: true } : {}) });
    }
    c.materials = c.materials || [];
    let state = body.state === 'draft' ? 'draft' : body.state === 'scheduled' ? 'scheduled' : 'live', publishAt = null;
    if (state === 'scheduled') { const d = new Date(body.publishAt); if (isNaN(d)) return bad('Pick a valid date and time to publish.'); publishAt = d.toISOString(); }
    const base = { title, body: String(body.body || '').trim().slice(0, 4000), topic: String(body.topic || '').trim().slice(0, 40), links, state, publishAt, pendingPlace: needsPlace(c, links) };
    const old = body.matId ? c.materials.find((m) => m.id === body.matId) : null;
    if (old) Object.assign(old, base, { editedAt: new Date().toISOString() });
    else { if (base.topic) { c.topics = c.topics || []; if (!c.topics.includes(base.topic)) c.topics.push(base.topic); } c.materials.push({ id: crypto.randomBytes(6).toString('hex'), ...base, by: lc(user.username), at: new Date().toISOString() }); c.materials = c.materials.slice(-100); }
    await saveClass(c);
    { const m2 = old || c.materials[c.materials.length - 1]; if (m2 && m2.pendingPlace && matLive(m2)) { try { const tok = await ownerTok(c); if (tok && (await placeMaterial(c, m2, tok))) await saveClass(c); } catch (e) { /* the sweep retries */ } } }
    if (!old && state === 'live') await notifyClass(c.id, { title: c.name + ': new material', body: title, tag: 'mat-' + c.id });
    return reply(200, { ok: true });
  }
  if (a === 'collabInstant') {
    if (role !== 'owner') return bad('Only the class owner can change this.', 403);
    c.collab = c.collab || {}; if (body.on) delete c.collab.instantOff; else c.collab.instantOff = true; await saveClass(c);
    return reply(200, { ok: true, instantOff: !!c.collab.instantOff });
  }
  if (a === 'setGroups') {
    const out = [];
    for (const g of (Array.isArray(body.groups) ? body.groups : []).slice(0, 30)) { const name = String((g && g.name) || '').trim().slice(0, 40); if (!name) continue; const have = new Set((c.students || []).map((x) => x.key)); out.push({ id: okId(g.id) ? g.id : crypto.randomBytes(5).toString('hex'), name, keys: [...new Set((g.keys || []).map(String))].filter((k) => have.has(k)) }); }
    c.groups = out; await saveClass(c); return reply(200, { ok: true, groups: out });
  }
  if (a === 'setAudience') {
    const aud = cleanAud(c, body.aud);
    if (body.kind === 'topic') { const t = String(body.itemId || '').slice(0, 40); c.topicAud = c.topicAud || {}; if (aud) c.topicAud[t] = aud; else delete c.topicAud[t]; }
    else if (body.kind === 'mat') { const m = (c.materials || []).find((x) => x.id === body.itemId); if (!m) return bad('Material not found.', 404); if (aud) m.aud = aud; else delete m.aud; }
    else return bad('Unknown item.');
    await saveClass(c); return reply(200, { ok: true, aud });
  }
  if (a === 'setAsgTopic') {
    const as = okId(body.asgId) ? await getJ(P.asg + body.asgId) : null; if (!as || !(as.classIds || []).includes(c.id) || !asgRole(as, user)) return bad('Assignment not found.', 404);
    const t = String(body.topic || '').trim().slice(0, 40); as.topic = t; await putJ(P.asg + as.id, as); dropAsgCache();
    if (t) { c.topics = c.topics || []; if (!c.topics.includes(t)) c.topics.push(t); await saveClass(c); }
    return reply(200, { ok: true });
  }
  if (a === 'setClasswork') {
    const names = [];
    for (const t of (Array.isArray(body.topics) ? body.topics : []).slice(0, 30)) { const n = String(t || '').trim().slice(0, 40); if (n && !names.includes(n)) names.push(n); }
    const byId = new Map((c.materials || []).map((m) => [m.id, m]));
    const next = [];
    for (const it of (Array.isArray(body.materials) ? body.materials : []).slice(0, 200)) {
      const m = it && byId.get(it.id); if (!m) continue; byId.delete(it.id);
      const t = String((it && it.topic) || '').trim().slice(0, 40); m.topic = t;
      if (t && !names.includes(t) && names.length < 30) names.push(t);
      next.push(m);
    }
    for (const m of byId.values()) next.push(m);
    c.materials = next; c.topics = names;
    await saveClass(c); return reply(200, { ok: true });
  }
  if (a === 'deleteMaterial') { c.materials = (c.materials || []).filter((x) => x.id !== body.matId); await saveClass(c); return reply(200, { ok: true }); }
  if (a === 'deleteAnnouncement') { c.announcements = (c.announcements || []).filter((x) => x.id !== body.annId); await saveClass(c); return reply(200, { ok: true }); }
  return null;
}
async function accessCheckAssignment(asg, student) {
  // returns an error reply when this assignment needs an account the caller doesn't have
  if (asg && !asgLive(asg)) return reply(403, { error: 'This assignment is not available yet.' });
  if (asg && (asg.classIds || []).length && !(student && student.preview)) {
    const cls = (await allClasses()).filter((c) => asg.classIds.includes(c.id));
    if (cls.some((c) => !audOpen(asg.aud) || (c.topicAud && asg.topic && !audOpen(c.topicAud[asg.topic])))) {
      if (!student) return STU_ERR();
      if (!cls.some((c) => (c.students || []).some((x) => x.key === student.key) && visTo(c, asg, student.key))) return reply(403, { error: 'This assignment is not shared with you.', notInClass: true });
    }
  }
  if (!asg || !asg.requireAccount) return null;
  if (!student) return STU_ERR();
  if ((asg.classIds || []).length) {
    const cls = await allClasses();
    const ok = cls.some((c) => asg.classIds.includes(c.id) && (c.students || []).some((x) => x.key === student.key));
    if (!ok) return reply(403, { error: 'This assessment is for a class you are not in yet.', notInClass: true });
  }
  return null;
}


/* ── GET ── */
async function handleGet(q, user, student) {
  if (q.img) {
    // images are public by content hash, so serve them first: no auth, no migration wait, and a strong read so a just-saved picture is never missing
    if (!/^[a-f0-9]{40}$/.test(q.img)) return bad('Bad image id.', 400);
    let rec = null;
    for (let n = 0; n < 3 && !rec; n++) {
      try { rec = await store().get(P.img + q.img, { type: 'json', consistency: 'strong' }); } catch (e) { rec = null; }
      if (!rec && n < 2) await new Promise((r) => setTimeout(r, 250));
    }
    if (!rec) return { statusCode: 404, headers: { 'Cache-Control': 'no-store', ...CORS_HEADERS }, body: 'Not found' };
    const isPdf = rec.t === 'application/pdf';
    return {
      statusCode: 200, isBase64Encoded: true, body: rec.b,
      headers: { 'Content-Type': rec.t, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
        ...(isPdf ? { 'Content-Disposition': 'inline' } : {}), ...CORS_HEADERS },
    };
  }
  await ensureMigrated();
  if (q.gcfg) {
    // public values only: these identify the app to Google's picker, they are not secrets
    return reply(200, { ok: true, clientId: process.env.GOOGLE_CLIENT_ID || '', apiKey: process.env.GOOGLE_API_KEY || '', appId: process.env.GOOGLE_APP_ID || '' });
  }
  if (q.code) {
    // short join code -> assignment id (students type the code on the main page)
    const c = String(q.code).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length < 4 || c.length > 10) return bad('Bad code.');
    const keys = await listKeys(P.asg);
    const vals = await mapLimit(keys, 24, getJ);
    const a = vals.find((v) => v && String(v.code || '').toUpperCase() === c);
    if (a) return reply(200, { id: a.id });
    const cl = (await allClasses()).find((x) => x.joinCode === c && !x.archived);
    return cl ? reply(200, { classCode: true, name: cl.name, teacher: (await namesFor(new Set([ownerOf(cl)])))[ownerOf(cl)] }) : bad('Not found', 404);
  }
  if (q.part === 'student') { if (!student) return STU_ERR(); return reply(200, await studentHome(student)); }
  if (q.part === 'classes' && user) return reply(200, { classes: await classesForTeacher(user) });
  if (q.peer) {
    // student peer-review page: only the session, its test and the submissions it covers
    if (!okId(q.peer)) return bad('Bad id.');
    const ps = await getJ(P.peer + q.peer);
    if (!ps) return reply(200, { tests: [], assignments: [], submissions: [], peerSessions: [], scoped: 'peer' });
    const test = okId(ps.testId) ? await getJ(P.test + ps.testId) : null;
    const subs = (await mapLimit((ps.includedSubmissionIds || []).filter(okId), 12, findSub)).filter(Boolean);
    return reply(200, { tests: test ? [stripRub(unwrapTest(test))] : [], assignments: [], submissions: subs, peerSessions: [ps], teachers: await teachersForStudent(null, test, subs), scoped: 'peer' });
  }
  if (!user && !q.sub && !q.exam && !q.results) return AUTH_ERR();
  if (q.test) {
    if (!okId(q.test)) return bad('Bad id.');
    const rec = await getJ(P.test + q.test);
    if (rec && !testRole(rec.data, user)) return bad('Not found', 404);
    return rec ? reply(200, { test: unwrapTest(rec) }) : bad('Not found', 404);
  }
  if (q.sub) {
    const sub = await findSub(q.sub);
    if (!sub) return bad('Not found', 404);
    const out = { submission: sub, serverTime: new Date().toISOString() };
    out.teachers = await teachersForStudent(okId(sub.assignmentId) ? await getJ(P.asg + sub.assignmentId) : null, null, [sub]);
    if (q.testId && okId(q.testId)) {
      const rec = await getJ(P.test + q.testId);
      if (rec && String(rec.rev) !== String(q.testRev)) out.test = stripRub(unwrapTest(rec));
      if (rec) out.testRev = rec.rev;
    }
    return reply(200, out);
  }
  if (q.asg) {
    // lightweight read of just the assignment record (used to confirm a save without downloading every submission)
    if (!user) return AUTH_ERR();
    if (!okId(q.asg)) return bad('Bad id.');
    const one = await getJ(P.asg + q.asg);
    return reply(200, { assignments: one ? [one] : [] });
  }
  if (q.exam) {
    if (!okId(q.exam)) return bad('Bad id.');
    const asg = await getJ(P.asg + q.exam);
    const deny = (user ? null : await accessCheckAssignment(asg, student));
    if (deny) return deny;
    const test = asg && okId(asg.testId) ? await getJ(P.test + asg.testId) : null;
    const page = asg ? await readSubsPage(P.sub + q.exam + '/', null) : { submissions: [], next: null };
    if (asg && asg.requireAccount) page.submissions = page.submissions.filter((x) => x.studentKey === student.key);
    return reply(200, { tests: test ? [stripRub(unwrapTest(test))] : [], assignments: asg ? [asg] : [], submissions: page.submissions, peerSessions: [], teachers: await teachersForStudent(asg, test, page.submissions), scoped: 'exam', truncated: !!page.next });
  }
  if (q.results) {
    const sub = await findSub(q.results);
    if (!sub) return reply(200, { tests: [], assignments: [], submissions: [], peerSessions: [], scoped: 'results' });
    const asg = okId(sub.assignmentId) ? await getJ(P.asg + sub.assignmentId) : null;
    const tid = asg ? asg.testId : sub.testId;
    const test = okId(tid) ? await getJ(P.test + tid) : null;
    const peers = (await readAll(P.peer)).vals.filter(Boolean).map((ps) => peerSafeSession(ps, sub.id)).filter(Boolean);
    return reply(200, { tests: test ? [stripRub(unwrapTest(test))] : [], assignments: asg ? [asg] : [], submissions: [sub], peerSessions: peers, teachers: await teachersForStudent(asg, test, [sub]), scoped: 'results' });
  }
  if (q.part === 'core') return reply(200, { ...(await readCore(user)), serverTime: new Date().toISOString() });
  if (q.part === 'subs') {
    if (q.assignment && okId(q.assignment)) {
      if (!asgRole(await getJ(P.asg + q.assignment), user)) return bad('No access.', 403);
      return reply(200, await readSubsPage(P.sub + q.assignment + '/', q.after || null));
    }
    return reply(200, await readSubsPage(P.sub, q.after || null, await subKeyFilter(user)));
  }
  if (q.history) {
    if (!okId(q.id)) return bad('Pass ?id=<testId>.');
    { const cur = await getJ(P.test + q.id); if (cur && !testRole(cur.data, user)) return bad('No access.', 403); }
    const keys = (await listKeys(`${P.hist}${q.id}/`)).sort().reverse();
    const recs = await mapLimit(keys, 12, getJ);
    return reply(200, { versions: recs.filter(Boolean).map((r) => ({ index: r.rev, rev: r.rev, ts: r.ts, count: r.count, title: r.title })) });
  }
  if (q.historyItem) {
    if (!okId(q.id) || !okRev(q.rev)) return bad('Bad request.');
    { const cur = await getJ(P.test + q.id); if (cur && !testRole(cur.data, user)) return bad('No access.', 403); }
    const rec = await getJ(`${P.hist}${q.id}/${String(q.rev).padStart(8, '0')}`);
    return rec ? reply(200, { test: rec.data, rev: rec.rev, ts: rec.ts }) : bad('Version has aged out.', 404);
  }
  if (q.trash) {
    const kind = q.trash === 'assignments' ? 'asg' : 'test';
    const keys = await listKeys(`${P.trash}${kind}/`);
    const recs = await mapLimit(keys, 12, getJ);
    return reply(200, { items: recs.filter(Boolean).filter((r) => ownerOf(r.rec.data || r.rec) === lc(user.username)).map((r) => {
      const d = r.rec.data || r.rec;
      return { id: d.id, title: d.title || '', count: (d.questions || []).length, deletedAt: r.deletedAt };
    }).sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1)) });
  }
  return reply(200, { ...(await readFull(user)), serverTime: new Date().toISOString() });
}


/* ── POST ── */
// Old cached pages verify a save by comparing the `state` echoed in the reply with what they sent.
// Echo exactly the records we just wrote (small), never the whole database.
function legacyReply(echo) { return reply(200, { ok: true, state: echo || {} }); }
async function handlePost(body, user, student) {
  await ensureMigrated();
  const au = await authAction(body, user);
  if (au) return au;
  if (body.action === 'teacherStudentSession') {
    if (!user) return AUTH_ERR();
    const me = lc(user.username), key = 't~' + me;
    let rec = await getJ(S_PREFIX + key);
    if (!rec) { rec = { key, name: user.name || user.username, teacher: me, createdAt: new Date().toISOString() }; await putJ(S_PREFIX + key, rec); }
    else if (rec.name !== (user.name || user.username)) { rec.name = user.name || user.username; await putJ(S_PREFIX + key, rec); }
    return reply(200, { ok: true, token: signToken('s:' + key, 12 * 3600 * 1000, { self: 1 }), student: pubStudent(rec) });
  }
  const sa = await studentAction(body, student);
  if (sa) return sa;
  const ca = await classAction(body, user);
  if (ca) return ca;
  const ga = await grp().action(body, user, student);
  if (ga) return ga;
  const PUBLIC = ['upsertSubmission', 'putImage', 'upsertPeerSession', 'putPeerSession'];
  const publicOp = body.action === 'instructorOp' && body.op && body.op.type === 'upload';
  if (!user && !PUBLIC.includes(body.action) && !publicOp) return AUTH_ERR();
  switch (body.action) {
    case 'gdConnect': {
      if (!process.env.GOOGLE_CLIENT_SECRET) return bad('Add GOOGLE_CLIENT_SECRET on the site to turn this on.');
      let t; try { t = await gToken({ grant_type: 'authorization_code', code: String(body.code || ''), redirect_uri: 'postmessage' }); } catch (e) { return bad(e.message); }
      if (!t.refresh_token) return bad('Google did not return long-term access. Remove EdAssess from your Google account permissions and try again.');
      const r = await getJ(U_PREFIX + lc(user.username)); if (!r) return bad('Account not found.', 404); r.gRefresh = gEnc(t.refresh_token); await putJ(U_PREFIX + lc(user.username), r);
      return reply(200, { ok: true });
    }
    case 'gdToken': {
      const r = await getJ(U_PREFIX + lc(user.username)); if (!r || !r.gRefresh || !process.env.GOOGLE_CLIENT_SECRET) return reply(200, { ok: false });
      try { const t = await gToken({ grant_type: 'refresh_token', refresh_token: gDec(r.gRefresh) }); return reply(200, { ok: true, token: t.access_token, expires_in: t.expires_in || 3000 }); }
      catch (e) { delete r.gRefresh; await putJ(U_PREFIX + lc(user.username), r); return reply(200, { ok: false }); }
    }
    case 'tourState': { const r = await getJ(U_PREFIX + lc(user.username)) || {}; return reply(200, { ok: true, v: r.tourV || 0, classId: r.tourClass || null }); }
    case 'tourSet': { const r = await getJ(U_PREFIX + lc(user.username)); if (!r) return bad('Account not found.', 404); if (body.v !== undefined) r.tourV = Math.max(0, Math.min(99, parseInt(body.v, 10) || 0)); if (body.classId !== undefined) r.tourClass = okId(body.classId) ? body.classId : null; await putJ(U_PREFIX + lc(user.username), r); return reply(200, { ok: true }); }
    case 'gdDisconnect': { const r = await getJ(U_PREFIX + lc(user.username)); if (r && r.gRefresh) { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(gDec(r.gRefresh)), { method: 'POST' }); } catch (e) {} delete r.gRefresh; await putJ(U_PREFIX + lc(user.username), r); } return reply(200, { ok: true }); }
    case 'forgetGoogleEmail': { const r = await getJ(U_PREFIX + lc(user.username)); if (r && r.gEmail) { delete r.gEmail; await putJ(U_PREFIX + lc(user.username), r); } return reply(200, { ok: true }); }
    case 'putTest': return putTest(body.test, body.baseRev, !!body.force, user);
    case 'putAssignment': return putSimple(P.asg, body.assignment, user);
    case 'putPeerSession':
    case 'upsertPeerSession': return putSimple(P.peer, body.peerSession, user);
    case 'upsertSubmission': return upsertSubmission(body.submission, user, student);
    case 'putImage': {
      const m = /^data:(image\/(?:png|jpe?g|gif|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(body.dataUrl || '');
      if (!m) return bad('Not a supported image or PDF.');
      const hash = crypto.createHash('sha1').update(m[2]).digest('hex');
      if (!(await getJ(P.img + hash))) await putJ(P.img + hash, { t: m[1], b: m[2] });
      return reply(200, { ok: true, url: '/.netlify/functions/data?img=' + hash });
    }
    case 'shareTest': {
      const cur = okId(body.id) ? await getJ(P.test + body.id) : null;
      if (!cur || ownerOf(cur.data) !== lc(user.username)) return bad('Only the owner can share this test.', 403);
      cur.data.ownerId = ownerOf(cur.data);
      cur.data.sharedWith = await cleanSharing(body.sharedWith, cur.data.ownerId);
      await putJ(P.test + body.id, cur);
      return reply(200, { ok: true, rev: cur.rev, sharedWith: cur.data.sharedWith });
    }
    case 'setCoTeachers': {
      const cur = okId(body.id) ? await getJ(P.asg + body.id) : null;
      if (!cur || ownerOf(cur) !== lc(user.username)) return bad('Only the owner can change co-teachers.', 403);
      cur.ownerId = ownerOf(cur);
      cur.coTeachers = await cleanCoTeachers(body.coTeachers, cur.ownerId);
      await putJ(P.asg + body.id, cur); dropAsgCache();
      return reply(200, { ok: true, coTeachers: cur.coTeachers });
    }
    case 'deleteTest': return (await deleteEntity('test', body.id, user)) || reply(200, { ok: true });
    case 'deleteAssignment': return (await deleteEntity('asg', body.id, user)) || reply(200, { ok: true });
    case 'deleteSubmission': return (await deleteSubs([body.id], user)) || reply(200, { ok: true });
    case 'deleteSubmissions': return (await deleteSubs(Array.isArray(body.ids) ? body.ids : [], user)) || reply(200, { ok: true });
    case 'deletePeerSession': {
      const ps = okId(body.id) ? await getJ(P.peer + body.id) : null;
      if (ps && ownerOf(ps) !== lc(user.username)) return bad('Only the owner can delete this.', 403);
      if (ps) await delK(P.peer + body.id);
      return reply(200, { ok: true });
    }
    case 'restoreTestVersion': {
      if (!okId(body.id) || !okRev(body.rev)) return bad('Bad request.');
      const hist = await getJ(`${P.hist}${body.id}/${String(body.rev).padStart(8, '0')}`);
      if (!hist) return bad('That version has aged out.', 404);
      const cur = await getJ(P.test + body.id);
      if (cur) { const r = testRole(cur.data, user); if (r !== 'owner' && r !== 'edit') return bad('No edit access.', 403); }
      if (cur) await snapshot(body.id, cur);               // today's version goes to history first → restoring is always undoable
      const rev = (cur ? cur.rev : 0) + 1;
      await putJ(P.test + body.id, { rev, updatedAt: new Date().toISOString(), snapTs: Date.now(), data: { ...hist.data, ownerId: ownerOf(cur ? cur.data : hist.data), sharedWith: cur ? cur.data.sharedWith || [] : [] } });
      return reply(200, { ok: true, rev, test: { ...hist.data, rev } });
    }
    case 'restoreTrash': {
      if (!okId(body.id)) return bad('Bad request.');
      const kind = body.kind === 'assignments' ? 'asg' : 'test';
      const tr = await getJ(`${P.trash}${kind}/${body.id}`);
      if (!tr) return bad('Not found in trash.', 404);
      if (ownerOf(tr.rec.data || tr.rec) !== lc(user.username)) return bad('Not yours to restore.', 403);
      if (kind === 'test') {
        const cur = await getJ(P.test + body.id);
        const rev = (cur ? cur.rev : tr.rec.rev || 0) + 1;
        await putJ(P.test + body.id, { rev, updatedAt: new Date().toISOString(), snapTs: 0, data: tr.rec.data });
        await delK(`${P.trash}test/${body.id}`);
        return reply(200, { ok: true, test: { ...tr.rec.data, rev } });
      }
      await putJ(P.asg + body.id, tr.rec); await delK(`${P.trash}asg/${body.id}`);
      return reply(200, { ok: true, assignment: tr.rec });
    }
    // ── legacy bulk actions, kept so older cached pages keep working — but now NON-destructive ──
    case 'saveTests': {
      const list = Array.isArray(body.tests) ? body.tests : [];
      if (!list.length) {
        const have = (await listKeys(P.test)).length;
        if (have) return bad('Refusing to overwrite existing tests with an empty list.', 409, { currentCount: have });
      }
      for (const t of list) {
        if (!t || !okId(t.id)) continue;
        const cur = await getJ(P.test + t.id);
        await putTest(t, cur ? cur.rev : null, true, user);       // upsert only — never deletes tests that aren't in the list
      }
      return legacyReply({ tests: list });
    }
    case 'saveAssignments': {
      const list = Array.isArray(body.assignments) ? body.assignments : [];
      for (const a of list) if (a && okId(a.id)) await putSimple(P.asg, a, user);
      return legacyReply({ assignments: list });
    }
    case 'syncSubs': {
      // Incremental refresh for the live monitor: one list call (record fingerprints), then only the
      // records whose fingerprint differs from what the client already has.
      const prefix = body.assignment && okId(body.assignment) ? P.sub + body.assignment + '/' : P.sub;
      let keyOk = null;
      if (body.assignment && okId(body.assignment)) { if (!asgRole(await getJ(P.asg + body.assignment), user)) return bad('No access.', 403); }
      else keyOk = await subKeyFilter(user);
      const known = body.known && typeof body.known === 'object' ? body.known : {};
      const listing = ((await store().list({ prefix })).blobs || []).filter((b) => !keyOk || keyOk(b.key));
      const changed = listing.filter((b) => known[b.key] !== b.etag).sort((a, b) => (a.key < b.key ? -1 : 1));
      const subs = [], etags = {};
      let bytes = 0, more = false;
      for (let i = 0; i < changed.length; i += 12) {
        const chunk = changed.slice(i, i + 12);
        const vals = await Promise.all(chunk.map((b) => getJ(b.key)));
        for (let j = 0; j < chunk.length; j++) {
          if (!vals[j]) continue;
          const sz = JSON.stringify(vals[j]).length;
          if (subs.length && bytes + sz > RESP_BUDGET) { more = true; break; }
          subs.push(vals[j]); etags[chunk[j].key] = chunk[j].etag; bytes += sz;
        }
        if (more) break;
      }
      return reply(200, { ok: true, submissions: subs, etags, keys: listing.map((b) => b.key), more });
    }
    case 'instructorOp': {
      // Instructor → live student channel (sectioned tests): add time to a section, or end it.
      const op = body.op || {};
      const sub = await findSub(body.submissionId);
      if (!sub) return bad('Submission not found', 404);
      if (op.type !== 'upload' && !(await canTouchSub(sub, user))) return bad('You do not have access to this assignment.', 403);
      const OPS = ['addTime', 'endSection', 'pause', 'resume', 'announce', 'upload', 'sched', 'closeExam'];
      if (!OPS.includes(op.type)) return bad('Unknown op type');
      const clean = {
        id: 'op_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        type: op.type, sectionId: typeof op.sectionId === 'string' ? op.sectionId : null, at: new Date().toISOString(),
      };
      if (user && op.type !== 'upload') clean.by = lc(user.username);
      if (op.type === 'addTime') {
        const secs = Number(op.secs);
        if (!(secs > 0 && secs <= 7200)) return bad('secs must be between 1 and 7200');
        clean.secs = Math.round(secs);
      } else if (op.type === 'announce') {
        const text = String(op.text || '').trim().slice(0, 600);
        if (!text) return bad('Announcement is empty');
        clean.text = text; clean.reply = !!op.reply;
      } else if (op.type === 'sched') {
        if (op.closesAt === null || op.closesAt === undefined || op.closesAt === '') clean.closesAt = null;
        else if (Number.isFinite(Date.parse(op.closesAt))) clean.closesAt = new Date(op.closesAt).toISOString();
        else return bad('Bad closesAt');
      } else if (op.type === 'upload') {
        // sent from a student's phone: only accept a photo that was stored through putImage
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(op.key || ''))) return bad('Bad upload key');
        if (!/^\/\.netlify\/functions\/data\?img=[a-f0-9]{40}$/.test(String(op.url || ''))) return bad('Bad upload url');
        clean.key = String(op.key); clean.url = String(op.url);
      }
      const aid = okId(sub.assignmentId) ? sub.assignmentId : '_';
      const fresh = (await getJ(P.sub + aid + '/' + sub.id)) || sub;
      fresh.instructorOps = (fresh.instructorOps || []).concat(clean);
      await putJ(P.sub + aid + '/' + sub.id, fresh);
      return reply(200, { ok: true });
    }
    default:
      return bad('Unknown action: ' + body.action);
  }
}

exports.sweepAll = sweepAll;
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  try {
    if (event.httpMethod === 'GET' && event.queryStringParameters && event.queryStringParameters.img) return await handleGet(event.queryStringParameters, null, null);
    const user = await userFromEvent(event);
    const student = await studentFromEvent(event);
    if (event.httpMethod === 'GET') return await handleGet(event.queryStringParameters || {}, user, student);
    if (event.httpMethod === 'POST') {
      if ((event.body || '').length > MAX_BODY) return bad('That save is too large (over 5.5 MB). Remove or shrink large images and try again.', 413);
      let body;
      try { body = JSON.parse(event.body || '{}'); } catch (e) { return bad('Invalid JSON body'); }
      return await handlePost(body, user, student);
    }
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  } catch (err) {
    if (err instanceof MigrationPending) {
      return reply(503, { error: 'Upgrading your data store — this takes a moment. Retrying automatically…', migrating: true }, { 'Retry-After': '3' });
    }
    return reply(500, { error: err.message || 'Server error' });
  }
};
