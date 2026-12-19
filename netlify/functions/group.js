'use strict';
/* Group tests: rooms, phases, picks, chat, shared written answers and voice signalling.
   State lives in small blobs so that two people never write the same blob at once:
     v2/grp/<aid>/meta                 teacher-controlled: groups and the phase clock
     v2/grp/<aid>/<gid>/m/<member>     written only by that member: picks, presence
     v2/grp/<aid>/<gid>/r              the shared written answers (written by whoever holds the pen)
     v2/grp/<aid>/<gid>/c/<time-id>    one chat message each
     v2/grp/<aid>/<gid>/s/<to>/<id>    one voice signal each (deleted when read)                */
const crypto = require('crypto');

module.exports = function make(h) {
  const { getJ, putJ, delK, listKeys, mapLimit, bad, reply, okId, lc, allClasses, ownerOf, P } = h;
  const G = 'v2/grp/';
  const now = () => Date.now();
  const rid = () => crypto.randomBytes(4).toString('hex');
  const mh = (k) => crypto.createHash('sha1').update(String(k)).digest('hex').slice(0, 12);
  const PEN_MS = 25000;               // the pen frees itself after this long without a keystroke
  const DEFAULT_PHASES = [{ k: 'solo', min: 10 }, { k: 'group', min: 20 }];
  const clip = (s, n) => String(s == null ? '' : s).slice(0, n);

  const cfgOf = (asg) => {
    const g = (asg && asg.group) || {};
    const ph = (Array.isArray(g.phases) && g.phases.length ? g.phases : DEFAULT_PHASES).slice(0, 8)
      .map((p) => ({ k: p.k === 'solo' ? 'solo' : 'group', min: Math.max(1, Math.min(240, Math.round(+p.min || 5))) }));
    return { on: !!g.on, size: Math.max(2, Math.min(8, Math.round(+g.size || 3))), mode: g.mode === 'assigned' ? 'assigned' : 'random', phases: ph, chat: g.chat !== false, voice: g.voice !== false };
  };
  async function load(aid) {
    if (!okId(aid)) return null;
    const asg = await getJ(P.asg + aid); if (!asg || !cfgOf(asg).on) return null;
    return asg;
  }
  async function roster(asg, m) {
    const out = new Map(Object.entries((m && m.joined) || {}));
    for (const c of await allClasses()) if ((asg.classIds || []).includes(c.id)) for (const s of c.students || []) out.set(s.key, s.name);
    return out;
  }
  const metaKey = (aid) => G + aid + '/meta';
  async function getMeta(aid, asg) {
    let m = await getJ(metaKey(aid));
    if (!m) m = { aid, groups: [], joined: {}, started: 0, idx: 0, phaseStart: 0, extra: 0, paused: 0, pausedAt: 0, ended: 0, formed: 0, phases: cfgOf(asg).phases };
    m.joined = m.joined || {};
    return m;
  }
  /* the clock: derived from the stored start, so every poll agrees and nobody has to run a timer */
  function tick(m, t) {
    let ch = false;
    while (m.started && !m.ended && !m.paused) {
      const ph = m.phases[m.idx]; if (!ph) { m.ended = t; ch = true; break; }
      const end = m.phaseStart + ph.min * 60000 + (m.extra || 0);
      if (t < end) break;
      m.idx++; m.phaseStart = end; m.extra = 0; ch = true;
      if (m.idx >= m.phases.length) { m.ended = end; }
    }
    return ch;
  }
  function phaseInfo(m, t) {
    if (!m.started) return { state: 'lobby' };
    if (m.ended) return { state: 'ended' };
    const ph = m.phases[m.idx]; const end = m.phaseStart + ph.min * 60000 + (m.extra || 0);
    const ref = m.paused ? m.pausedAt : t;
    return { state: m.paused ? 'paused' : 'running', kind: ph.k, idx: m.idx, total: m.phases.length, left: Math.max(0, end - ref), min: ph.min, after: m.phases.slice(m.idx + 1).reduce((n, x) => n + x.min * 60000, 0) };
  }
  const groupOf = (m, key) => (m.groups || []).find((g) => g.members.some((x) => x.key === key));
  function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  function formRandom(m, ros, size) {
    const people = shuffle([...ros.entries()].map(([key, name]) => ({ key, name })));
    const n = people.length, gc = Math.max(1, Math.ceil(n / size));
    m.groups = Array.from({ length: gc }, (_, i) => ({ id: 'g' + (i + 1), name: 'Group ' + (i + 1), members: [] }));
    people.forEach((p, i) => m.groups[i % gc].members.push(p));
    m.formed = now();
  }
  function placeLate(m, key, name, size, mode) {
    if (groupOf(m, key)) return;
    if (mode === 'assigned') return;
    let g = (m.groups || []).filter((x) => x.members.length < size).sort((a, b) => a.members.length - b.members.length)[0];
    if (!g) { m.groups = m.groups || []; g = { id: 'g' + (m.groups.length + 1), name: 'Group ' + (m.groups.length + 1), members: [] }; m.groups.push(g); }
    g.members.push({ key, name });
  }

  /* who is asking */
  async function who(body, user, student) {
    const asg = await load(body.aid); if (!asg) return { err: bad('This is not a group test.', 404) };
    if (user) {
      const me = lc(user.username);
      const ok = ownerOf(asg) === me || (asg.coTeachers || []).map(lc).includes(me) || (await allClasses()).some((c) => (asg.classIds || []).includes(c.id) && (ownerOf(c) === me || (c.coTeachers || []).map(lc).includes(me)));
      if (!ok) return { err: bad('No access.', 403) };
      return { asg, teacher: true, me: { key: 't~' + me, name: user.name || user.username } };
    }
    const ros = await roster(asg);
    if (student && !(student._ro || student.preview) && ros.has(student.key)) return { asg, teacher: false, me: { key: student.key, name: ros.get(student.key) || student.name }, ros };
    if (student && (student._ro || student.preview)) return { err: bad('Preview only: pick a student to act as them.', 403) };
    // no account needed unless the teacher asked for one: a name and a private id kept in the browser are enough
    if (asg.requireAccount === true) return { err: reply(401, { error: 'Please sign in to your student account.', needAccount: true }) };
    const gk = String(body.gk || ''), gn = clip(body.gn, 40).trim();
    if (!/^[A-Za-z0-9]{8,32}$/.test(gk) || !gn) return { err: reply(401, { error: 'Enter your name to join.', needName: true }) };
    return { asg, teacher: false, guest: true, me: { key: 'g~' + gk, name: gn }, ros };
  }
  async function myGroup(aid, w, m) {
    if (w.teacher) return null;
    const cfg = cfgOf(w.asg);
    if (w.guest && m.joined[w.me.key] !== w.me.name) { m.joined[w.me.key] = w.me.name; await putJ(metaKey(aid), m); }
    if (!m.groups.length && cfg.mode === 'random' && !m.formed && w.ros.size && !w.guest) { formRandom(m, new Map([...w.ros, ...Object.entries(m.joined)]), cfg.size); await putJ(metaKey(aid), m); }
    let g = groupOf(m, w.me.key);
    if (!g && cfg.mode === 'random' && m.formed) { placeLate(m, w.me.key, w.me.name, cfg.size, cfg.mode); await putJ(metaKey(aid), m); g = groupOf(m, w.me.key); }
    return g || null;
  }

  const base = (aid, gid) => G + aid + '/' + gid + '/';
  async function members(aid, g) {
    const rows = await mapLimit(g.members, 8, async (x) => ({ x, m: await getJ(base(aid, g.id) + 'm/' + mh(x.key)) }));
    return rows.map(({ x, m }) => ({ key: x.key, name: x.name, picks: (m && m.picks) || {}, at: (m && m.at) || 0, muted: m ? !!m.muted : true, voice: !!(m && m.voice && now() - m.at < 12000), ready: !!(m && m.ready), typing: !!(m && m.typing && now() - (m.typeAt || 0) < 4000) }));
  }
  const online = (x) => now() - x.at < 12000;
  async function chatSince(aid, gid, since, limit) {
    const keys = (await listKeys(base(aid, gid) + 'c/')).sort();
    const sel = since ? keys.filter((k) => k.split('/c/')[1] > since) : keys.slice(-(limit || 60));
    const rows = (await mapLimit(sel.slice(-100), 12, getJ)).filter(Boolean);
    return rows;
  }
  async function takeSignals(aid, gid, me) {
    const pre = base(aid, gid) + 's/' + mh(me) + '/';
    const keys = (await listKeys(pre)).sort(); if (!keys.length) return [];
    const rows = await mapLimit(keys.slice(0, 40), 10, async (k) => { const v = await getJ(k); await delK(k); return v; });
    return rows.filter((v) => v && now() - v.at < 60000);
  }
  async function questionsOf(asg) {
    const r = await getJ(P.test + asg.testId); const t = r && (r.data || r); const out = [];
    ((t && t.questions) || []).forEach((q, idx) => {
      if (q.type === 'passage') (q.subQuestions || []).forEach((sq, si) => out.push({ key: 'p' + idx + '_s' + si, type: sq.type }));
      else out.push({ key: String(idx), type: q.type });
    });
    return out;
  }
  const isText = (ty) => ty === 'short' || ty === 'essay';

  /* the group's answer to each question: the most common pick (ties go to the pick made first), or the shared text */
  function finalOf(qs, ms, resp) {
    const ans = {}, info = {};
    for (const q of qs) {
      if (isText(q.type)) { const r = resp && resp[q.key]; if (r && r.text && r.text.trim()) ans[q.key] = r.text; continue; }
      const tally = new Map();
      for (const m of ms) { const p = m.picks[q.key]; if (!p || p.v === undefined || p.v === null) continue; const id = JSON.stringify(p.v); const e = tally.get(id) || { v: p.v, n: 0, at: Infinity, who: [] }; e.n++; e.at = Math.min(e.at, p.at || 0); e.who.push(m.key); tally.set(id, e); }
      const best = [...tally.values()].sort((a, b) => b.n - a.n || a.at - b.at);
      if (best.length) { ans[q.key] = best[0].v; info[q.key] = { n: best[0].n, tie: best.length > 1 && best[1].n === best[0].n }; }
    }
    return { answers: ans, info };
  }

  async function resp(aid, gid) { return (await getJ(base(aid, gid) + 'r')) || { q: {} }; }
  const publicResp = (r, qs) => {
    const out = {}; for (const q of qs) if (isText(q.type)) { const x = r.q[q.key] || { text: '', rev: 0 }; out[q.key] = { text: x.text || '', rev: x.rev || 0, by: x.by || '', byName: x.byName || '', pen: x.pen && now() - x.pen.at < PEN_MS ? { key: x.pen.key, name: x.pen.name, req: (x.pen.req || []).slice(0, 6) } : null, hist: (x.hist || []).slice(-25).map((e) => ({ id: e.id, at: e.at, name: e.name, n: (e.text || '').length, note: e.note || '' })) }; }
    return out;
  };

  /* ───── student actions ───── */
  async function poll(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now();
    if (tick(m, t)) await putJ(metaKey(aid), m);
    const cfg = cfgOf(w.asg), g = await myGroup(aid, w, m);
    const out = { ok: true, t, phase: phaseInfo(m, t), cfg: { size: cfg.size, mode: cfg.mode, chat: cfg.chat, voice: cfg.voice }, me: w.me };
    if (!g) { out.group = null; out.waiting = true; return reply(200, out); }
    const qs = await questionsOf(w.asg), mine = base(aid, g.id) + 'm/' + mh(w.me.key);
    let mm = (await getJ(mine)) || { key: w.me.key, picks: {} };
    const up = body.my || {};
    mm.at = t; if (typeof up.muted === 'boolean') mm.muted = up.muted; if (typeof up.voice === 'boolean') mm.voice = up.voice;
    if (typeof up.typing === 'boolean') { mm.typing = up.typing; if (up.typing) mm.typeAt = t; }
    await putJ(mine, mm);
    const pen = typeof body.holdPen === 'string' && qs.some((q) => q.key === body.holdPen) ? body.holdPen : '';
    let r = await resp(aid, g.id);
    if (pen && r.q[pen] && r.q[pen].pen && r.q[pen].pen.key === w.me.key) { r.q[pen].pen.at = t; await putJ(base(aid, g.id) + 'r', r); }
    const ms = await members(aid, g), ph = out.phase, solo = ph.kind === 'solo' && ph.state === 'running';
    out.group = { id: g.id, name: g.name };
    out.members = ms.map((x) => ({ key: x.key, name: x.name, online: online(x), muted: x.muted, voice: x.voice, ready: x.ready, typing: x.typing,
      // other people's picks stay hidden during independent time
      picks: x.key === w.me.key || !solo ? x.picks : undefined, answered: Object.keys(x.picks).length }));
    out.resp = publicResp(r, qs);
    const fin = finalOf(qs, ms, r.q); out.info = fin.info;
    if (cfg.chat) { out.chat = await chatSince(aid, g.id, body.chatSince || '', 60); }
    out.signals = cfg.voice ? await takeSignals(aid, g.id, w.me.key) : [];
    return reply(200, out);
  }
  async function pick(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err; if (w.teacher) return bad('Teachers cannot answer.');
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now(); tick(m, t);
    const ph = phaseInfo(m, t); if (ph.state !== 'running') return bad(ph.state === 'ended' ? 'The test has ended.' : ph.state === 'paused' ? 'The test is paused.' : 'The test has not started yet.');
    const g = groupOf(m, w.me.key); if (!g) return bad('You are not in a group yet.');
    const qs = await questionsOf(w.asg), q = qs.find((x) => x.key === body.key); if (!q) return bad('Unknown question.');
    const key = base(aid, g.id) + 'm/' + mh(w.me.key); const mm = (await getJ(key)) || { key: w.me.key, picks: {} };
    mm.picks = mm.picks || {}; mm.at = t;
    if (body.v === null || body.v === undefined) delete mm.picks[q.key];
    else { const v = isText(q.type) ? clip(body.v, 20000) : (Array.isArray(body.v) ? body.v.map((n) => Math.max(0, Math.min(25, parseInt(n, 10) || 0))).slice(0, 10) : Math.max(0, Math.min(25, parseInt(body.v, 10) || 0))); mm.picks[q.key] = { v, at: t }; }
    await putJ(key, mm); return reply(200, { ok: true });
  }
  async function ready(body, user, student) {
    const w = await who(body, user, student); if (w.err || w.teacher) return w.err || bad('Students only.');
    const m = await getMeta(body.aid, w.asg), g = groupOf(m, w.me.key); if (!g) return bad('No group.');
    const key = base(body.aid, g.id) + 'm/' + mh(w.me.key); const mm = (await getJ(key)) || { key: w.me.key, picks: {} }; mm.ready = !!body.v; mm.at = now(); await putJ(key, mm);
    return reply(200, { ok: true });
  }
  async function chat(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    if (!cfgOf(w.asg).chat) return bad('Chat is off for this test.');
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now(); tick(m, t);
    let g = w.teacher ? (m.groups || []).find((x) => x.id === body.gid) : groupOf(m, w.me.key); if (!g) return bad('No group.');
    const ph = phaseInfo(m, t);
    if (!w.teacher && ph.state === 'running' && ph.kind === 'solo') return bad('Chat opens when group time starts.');
    if (!w.teacher && ph.state === 'ended') return bad('The test has ended.');
    const text = clip(body.text, 500).trim(); if (!text) return bad('Say something first.');
    const key = base(aid, g.id) + 'm/' + mh(w.me.key);
    if (!w.teacher) { const mm = (await getJ(key)) || { key: w.me.key, picks: {} }; if (t - (mm.lastChat || 0) < 400) return bad('Slow down a little.'); mm.lastChat = t; mm.at = t; await putJ(key, mm); }
    const id = String(t).padStart(13, '0') + '-' + rid();
    await putJ(base(aid, g.id) + 'c/' + id, { id, at: t, key: w.me.key, name: w.me.name, text, teacher: !!w.teacher });
    return reply(200, { ok: true });
  }
  async function pen(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now(); tick(m, t);
    const g = w.teacher ? (m.groups || []).find((x) => x.id === body.gid) : groupOf(m, w.me.key); if (!g) return bad('No group.');
    const ph = phaseInfo(m, t); if (!w.teacher && !(ph.state === 'running' && ph.kind === 'group')) return bad('The shared answer opens during group time.');
    const qs = await questionsOf(w.asg); const q = qs.find((x) => x.key === body.key && isText(x.type)); if (!q) return bad('Unknown question.');
    const r = await resp(aid, g.id), x = r.q[q.key] = r.q[q.key] || { text: '', rev: 0, hist: [] };
    const cur = x.pen && t - x.pen.at < PEN_MS ? x.pen : null, me = w.me.key;
    const names = new Map((g.members || []).map((u) => [u.key, u.name]));
    if (body.op === 'take') {
      if (cur && cur.key !== me && !w.teacher) { cur.req = Array.from(new Set([...(cur.req || []), me])).slice(0, 6); x.pen = cur; await putJ(base(aid, g.id) + 'r', r); return reply(200, { ok: true, busy: true, holder: cur.name }); }
      x.pen = { key: me, name: w.me.name, at: t, req: [] };
    } else if (body.op === 'release') { if (cur && (cur.key === me || w.teacher)) x.pen = null; }
    else if (body.op === 'pass') {
      if (!(cur && (cur.key === me || w.teacher)) && cur) return bad('Only the person holding the pen can pass it.');
      const to = String(body.to || ''); if (!names.has(to)) return bad('Pick someone in your group.');
      x.pen = { key: to, name: names.get(to), at: t, req: [] };
    }
    await putJ(base(aid, g.id) + 'r', r); return reply(200, { ok: true });
  }
  async function text(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now(); tick(m, t);
    const g = w.teacher ? (m.groups || []).find((x) => x.id === body.gid) : groupOf(m, w.me.key); if (!g) return bad('No group.');
    const ph = phaseInfo(m, t); if (!w.teacher && !(ph.state === 'running' && ph.kind === 'group')) return bad('The shared answer opens during group time.');
    const qs = await questionsOf(w.asg); const q = qs.find((x) => x.key === body.key && isText(x.type)); if (!q) return bad('Unknown question.');
    const r = await resp(aid, g.id), x = r.q[q.key] = r.q[q.key] || { text: '', rev: 0, hist: [] };
    const holder = x.pen && t - x.pen.at < PEN_MS ? x.pen : null;
    if (!holder || (holder.key !== w.me.key && !w.teacher)) return reply(409, { error: 'You do not have the pen right now.', pen: holder ? { key: holder.key, name: holder.name } : null, text: x.text, rev: x.rev });
    const next = clip(body.text, 20000), old = x.text || '';
    // someone wiping most of the answer must confirm, and the old text is always kept
    if (old.length > 120 && next.length < old.length * 0.5 && body.confirm !== true) return reply(200, { ok: false, needConfirm: true, from: old.length, to: next.length });
    x.hist = x.hist || [];
    const last = x.hist[x.hist.length - 1];
    if (old && (!last || last.by !== x.by || t - last.at > 30000 || next.length < old.length * 0.5)) x.hist.push({ id: rid(), at: t, by: x.by || '', name: x.byName || '', text: old, note: next.length < old.length * 0.5 ? 'before a large deletion' : '' });
    x.hist = x.hist.slice(-40);
    x.text = next; x.rev = (x.rev || 0) + 1; x.by = w.me.key; x.byName = w.me.name; x.pen.at = t;
    await putJ(base(aid, g.id) + 'r', r); return reply(200, { ok: true, rev: x.rev });
  }
  async function restore(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now(); tick(m, t);
    const g = w.teacher ? (m.groups || []).find((x) => x.id === body.gid) : groupOf(m, w.me.key); if (!g) return bad('No group.');
    const r = await resp(aid, g.id), x = r.q[body.key]; const e = x && (x.hist || []).find((h) => h.id === body.hid); if (!e) return bad('That version is gone.');
    const holder = x.pen && t - x.pen.at < PEN_MS ? x.pen : null;
    if (holder && holder.key !== w.me.key && !w.teacher) return bad('Someone else has the pen. Ask them to pass it or wait a moment.');
    x.hist.push({ id: rid(), at: t, by: x.by || '', name: x.byName || '', text: x.text || '', note: 'before a restore' }); x.hist = x.hist.slice(-40);
    x.text = e.text; x.rev = (x.rev || 0) + 1; x.by = w.me.key; x.byName = w.me.name;
    await putJ(base(aid, g.id) + 'r', r); return reply(200, { ok: true });
  }
  async function version(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    const m = await getMeta(body.aid, w.asg); const g = w.teacher ? (m.groups || []).find((x) => x.id === body.gid) : groupOf(m, w.me.key); if (!g) return bad('No group.');
    const r = await resp(body.aid, g.id), x = r.q[body.key]; const e = x && (x.hist || []).find((h) => h.id === body.hid);
    return e ? reply(200, { ok: true, text: e.text, name: e.name, at: e.at }) : bad('That version is gone.');
  }
  async function signal(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    const m = await getMeta(body.aid, w.asg); const g = w.teacher ? (m.groups || []).find((x) => x.id === body.gid) : groupOf(m, w.me.key); if (!g) return bad('No group.');
    const to = String(body.to || ''); if (!g.members.some((x) => x.key === to) && !to.startsWith('t~')) return bad('Not in your group.');
    const data = JSON.stringify(body.data || {}); if (data.length > 12000) return bad('Too large.');
    const id = String(now()).padStart(13, '0') + '-' + rid();
    await putJ(base(body.aid, g.id) + 's/' + mh(to) + '/' + id, { id, at: now(), from: w.me.key, data: JSON.parse(data) });
    return reply(200, { ok: true });
  }
  async function final(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now(); tick(m, t);
    const ph = phaseInfo(m, t); if (ph.state !== 'ended' && !(w.teacher && body.force)) return bad('The test is still running.');
    const qs = await questionsOf(w.asg), out = [];
    const gs = w.teacher ? (m.groups || []) : [groupOf(m, w.me.key)].filter(Boolean);
    for (const g of gs) {
      const ms = await members(aid, g), r = await resp(aid, g.id), f = finalOf(qs, ms, r.q);
      out.push({ gid: g.id, name: g.name, members: g.members, answers: f.answers, picks: Object.fromEntries(ms.map((x) => [x.key, x.picks])), startedAt: m.started });
    }
    return reply(200, { ok: true, groups: out, ended: ph.state === 'ended' });
  }

  /* ───── teacher actions ───── */
  async function monitor(body, user) {
    const w = await who(body, user, null); if (w.err) return w.err; if (!w.teacher) return bad('Teachers only.', 403);
    const aid = body.aid, m = await getMeta(aid, w.asg), t = now(); if (tick(m, t)) await putJ(metaKey(aid), m);
    const cfg = cfgOf(w.asg), ros = await roster(w.asg, m);
    if (!m.groups.length && cfg.mode === 'random' && !m.formed && body.autoform) { formRandom(m, ros, cfg.size); await putJ(metaKey(aid), m); }
    const qs = await questionsOf(w.asg), gs = [];
    for (const g of m.groups) {
      const ms = await members(aid, g), r = await resp(aid, g.id), fin = finalOf(qs, ms, r.q);
      gs.push({ id: g.id, name: g.name, members: ms.map((x) => ({ key: x.key, name: x.name, online: online(x), muted: x.muted, voice: x.voice, ready: x.ready, answered: Object.keys(x.picks).length, picks: x.picks })),
        resp: publicResp(r, qs), info: fin.info, chat: await chatSince(aid, g.id, body.chatSince && body.chatSince[g.id] || '', 40) });
    }
    const placed = new Set(m.groups.flatMap((g) => g.members.map((x) => x.key)));
    const signals = body.listen && /^[A-Za-z0-9_-]{1,40}$/.test(String(body.listen)) ? await takeSignals(aid, body.listen, w.me.key) : [];
    return reply(200, { ok: true, t, signals, phase: phaseInfo(m, t), cfg, formed: !!m.formed, groups: gs, unplaced: [...ros.entries()].filter(([k]) => !placed.has(k)).map(([key, name]) => ({ key, name })), qs: qs.map((q) => q.key), me: w.me });
  }
  async function ctl(body, user) {
    const w = await who(body, user, null); if (w.err) return w.err; if (!w.teacher) return bad('Teachers only.', 403);
    const aid = body.aid, m = await getMeta(aid, w.asg), cfg = cfgOf(w.asg), t = now(); tick(m, t);
    m.phases = m.started ? m.phases : cfg.phases;
    switch (body.op) {
      case 'reset': await wipe(aid); return reply(200, { ok: true });
      case 'form': { const ros = await roster(w.asg, m); const sz = Math.max(2, Math.min(8, Math.round(+body.size || cfg.size))); formRandom(m, ros, sz); break; }
      case 'setGroups': {
        const ros = await roster(w.asg, m); const seen = new Set(); const gs = [];
        for (const g of (Array.isArray(body.groups) ? body.groups : []).slice(0, 60)) {
          const mem = (g.keys || []).filter((k) => ros.has(k) && !seen.has(k)).slice(0, 12); mem.forEach((k) => seen.add(k));
          if (mem.length) gs.push({ id: 'g' + (gs.length + 1), name: clip(g.name, 30) || 'Group ' + (gs.length + 1), members: mem.map((key) => ({ key, name: ros.get(key) })) });
        }
        m.groups = gs; m.formed = t; break;
      }
      case 'rename': { const g = m.groups.find((x) => x.id === body.gid); if (g) g.name = clip(body.name, 30) || g.name; break; }
      case 'start': if (!m.groups.length && cfg.mode === 'random') formRandom(m, await roster(w.asg, m), cfg.size); if (!m.groups.length) return bad('Form the groups first.'); if (!m.started) { m.started = t; m.idx = 0; m.phaseStart = t; m.extra = 0; m.phases = cfg.phases; } break;
      case 'next': if (m.started && !m.ended) { m.idx++; m.phaseStart = t; m.extra = 0; m.paused = 0; if (m.idx >= m.phases.length) m.ended = t; } break;
      case 'extend': if (m.started && !m.ended) m.extra = (m.extra || 0) + Math.max(1, Math.min(60, Math.round(+body.min || 2))) * 60000; break;
      case 'pause': if (m.started && !m.ended && !m.paused) { m.paused = 1; m.pausedAt = t; } break;
      case 'resume': if (m.paused) { const d = t - m.pausedAt; m.phaseStart += d; m.paused = 0; } break;
      case 'end': if (m.started) m.ended = t; break;
      case 'reopen': if (m.ended) { m.ended = 0; m.idx = Math.max(0, m.phases.length - 1); m.phaseStart = t; m.extra = 0; } break;
      default: return bad('Unknown action.');
    }
    await putJ(metaKey(aid), m); return reply(200, { ok: true, phase: phaseInfo(m, now()) });
  }
  async function delChat(body, user) {
    const w = await who(body, user, null); if (w.err) return w.err; if (!w.teacher) return bad('Teachers only.', 403);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(body.gid)) || !/^[0-9]{13}-[a-f0-9]{8}$/.test(String(body.id))) return bad('Bad request.');
    await delK(base(body.aid, body.gid) + 'c/' + body.id); return reply(200, { ok: true });
  }
  async function wipe(aid) { for (const k of await listKeys(G + aid + '/')) await delK(k); }

  /* a member's submission must carry exactly what the group decided; the server fills it in */
  async function verify(sub, student) {
    const gkey = student ? student.key : (/^[A-Za-z0-9]{8,32}$/.test(String(sub.guestKey || '')) ? 'g~' + sub.guestKey : '');
    const asg = await load(sub.assignmentId); if (!asg) return { err: bad('This is not a group test.', 404) };
    if (!gkey) return { err: reply(401, { error: 'Please sign in to your student account.', needAccount: true }) };
    const m = await getMeta(asg.id || sub.assignmentId, asg); tick(m, now());
    if (phaseInfo(m, now()).state !== 'ended') return { err: bad('The group test is still running.') };
    const g = groupOf(m, gkey); if (!g || g.id !== sub.groupId) return { err: bad('You are not in that group.', 403) };
    const qs = await questionsOf(asg), ms = await members(sub.assignmentId, g), r = await resp(sub.assignmentId, g.id);
    return { answers: finalOf(qs, ms, r.q).answers, groupName: g.name, members: g.members.map((x) => x.name) };
  }
  /* relay (TURN) servers so audio works on school and other strict networks. Set one of these in Netlify:
       EA_TURN_URLS (comma list), EA_TURN_USER, EA_TURN_CRED            any TURN server
       CF_TURN_KEY_ID + CF_TURN_API_TOKEN                               Cloudflare Realtime TURN (free tier)
       METERED_DOMAIN + METERED_API_KEY                                 Metered TURN                       */
  let iceCache = null;
  async function ice(body, user, student) {
    const w = await who(body, user, student); if (w.err) return w.err;
    if (iceCache && iceCache.until > now()) return reply(200, { ok: true, iceServers: iceCache.list, relay: iceCache.relay, why: iceCache.why });
    const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] }];
    let relay = false, why = '';
    const env = process.env;
    try {
      if (env.EA_TURN_URLS) { list.push({ urls: env.EA_TURN_URLS.split(',').map((x) => x.trim()).filter(Boolean), username: env.EA_TURN_USER || '', credential: env.EA_TURN_CRED || '' }); relay = true; }
      else if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
        const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(env.CF_TURN_KEY_ID) + '/credentials/generate', { method: 'POST', headers: { authorization: 'Bearer ' + env.CF_TURN_API_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 43200 }) });
        const j = await r.json(); if (j && j.iceServers) { list.push(...[].concat(j.iceServers)); relay = true; }
      } else if (env.METERED_DOMAIN && env.METERED_API_KEY) {
        let dom = String(env.METERED_DOMAIN).trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
        if (dom && !dom.includes('.')) dom += '.metered.live';
        const r = await fetch('https://' + dom + '/api/v1/turn/credentials?apiKey=' + encodeURIComponent(String(env.METERED_API_KEY).trim()));
        const j = await r.json().catch(() => null);
        if (Array.isArray(j) && j.length) { list.push(...j); relay = true; }
        else why = 'Metered answered ' + r.status + (j && j.message ? ': ' + String(j.message).slice(0, 80) : '') + '. Check METERED_DOMAIN and METERED_API_KEY.';
      } else if (env.METERED_DOMAIN || env.METERED_API_KEY) why = 'Both METERED_DOMAIN and METERED_API_KEY are needed.';
    } catch (e) { why = 'Could not reach the relay service: ' + String(e && e.message || e).slice(0, 80); }
    if (!relay) list.push({ urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turn:openrelay.metered.ca:443?transport=tcp', 'turns:openrelay.metered.ca:443?transport=tcp'], username: 'openrelayproject', credential: 'openrelayproject' });
    iceCache = { until: now() + (relay ? 3600 : 60) * 1000, list, relay, why };
    return reply(200, { ok: true, iceServers: list, relay, why });
  }
  const ACTIONS = { grpPoll: poll, grpPick: pick, grpReady: ready, grpChat: chat, grpPen: pen, grpText: text, grpRestore: restore, grpVersion: version, grpSignal: signal, grpIce: ice, grpFinal: final, grpMonitor: monitor, grpCtl: ctl, grpDelChat: delChat };
  async function action(body, user, student) {
    const fn = ACTIONS[body.action]; if (!fn) return null;
    return fn(body, user, student);
  }
  return { action, wipe, cfgOf, finalOf, verify };
};
