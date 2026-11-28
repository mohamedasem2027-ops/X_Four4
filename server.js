// موقع فحص يوزرات واتساب — سيرفر Express فوق نفس المحرك (waChecker / waHunter / subs)
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import config from './config.js';
import wa from './waChecker.js';
import hunter from './waHunter.js';
import subs from './subs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACC_FILE = path.join(__dirname, 'data', 'accounts.json');
let accounts = {};
try { accounts = JSON.parse(fs.readFileSync(ACC_FILE, 'utf-8')); } catch { /* أول تشغيل */ }
const saveAccounts = () => {
    fs.mkdirSync(path.dirname(ACC_FILE), { recursive: true });
    fs.writeFileSync(ACC_FILE + '.tmp', JSON.stringify(accounts));
    fs.renameSync(ACC_FILE + '.tmp', ACC_FILE);
};

/* ---------- رسائل التواصل مع المطوّر ---------- */
const MSG_FILE = path.join(__dirname, 'data', 'messages.json');
let messages = [];
try { messages = JSON.parse(fs.readFileSync(MSG_FILE, 'utf-8')); } catch { /* أول تشغيل */ }
const saveMessages = () => {
    fs.mkdirSync(path.dirname(MSG_FILE), { recursive: true });
    fs.writeFileSync(MSG_FILE + '.tmp', JSON.stringify(messages));
    fs.renameSync(MSG_FILE + '.tmp', MSG_FILE);
};

/* ---------- المصادقة ---------- */
const sign = (p) => crypto.createHmac('sha256', config.sessionSecret).update(p).digest('base64url');
const makeToken = (id) => { const p = Buffer.from(JSON.stringify({ id, exp: Date.now() + 30 * 864e5 })).toString('base64url'); return `${p}.${sign(p)}`; };
function readToken(t) {
    try {
        const [p, s] = String(t).split('.');
        const ok = s && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(sign(p)));
        const d = ok && JSON.parse(Buffer.from(p, 'base64url').toString());
        return d && d.exp > Date.now() ? d.id : null;
    } catch { return null; }
}
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => ({ salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') });
const cookie = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]));
const attempts = new Map();
const tooMany = (ip) => { const a = (attempts.get(ip) || []).filter((t) => Date.now() - t < 15 * 60e3); attempts.set(ip, a); return a.length >= 10; };

const isAdmin = (id) => !!accounts[id]?.admin;
const canUse = (id) => isAdmin(id) || subs.isActive(id);
const view = (id) => ({
    id, username: accounts[id].username, admin: isAdmin(id), active: canUse(id),
    remainingMs: isAdmin(id) ? null : subs.remaining(id), maxNumbers: wa.MAX_NUMBERS
});

/* ---------- البث الحي (SSE) ---------- */
const clients = new Map(); // userId -> Set(res)
const emit = (id, type, data = {}) => {
    for (const res of clients.get(id) || []) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
};
const summary = (j) => ({ total: j.queue.length, index: j.index, available: j.available, taken: j.taken, errors: j.errors });
const lastPause = new Map();


/* ---------- حساب المطوّر: بيتنشأ/يتحدّث تلقائياً من ADMIN_USERNAME + ADMIN_PASSWORD ---------- */
(function ensureAdmin() {
    const username = config.adminUsername;
    let id = Object.keys(accounts).find((k) => accounts[k].username === username);
    if (!id && config.adminPassword) {
        id = crypto.randomBytes(6).toString('hex');
        accounts[id] = { username, ...hashPw(config.adminPassword), admin: true, createdAt: Date.now() };
        console.log(`👑 اتعمل حساب المطوّر: ${username}`);
    } else if (id) {
        accounts[id].admin = true; accounts[id].banned = false;
        if (config.adminPassword && !crypto.timingSafeEqual(Buffer.from(hashPw(config.adminPassword, accounts[id].salt).hash), Buffer.from(accounts[id].hash))) Object.assign(accounts[id], hashPw(config.adminPassword));
    } else console.warn('⚠️ ADMIN_PASSWORD مش متظبط — اعمل ADMIN_PASSWORD في .env عشان يتنشأ حساب المطوّر.');
    if (id) saveAccounts();
})();
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

const app = express();
app.set('trust proxy', 1);

/* ---------- GitHub Pages / دومين تاني ----------
   CORS_ORIGINS = عنوان الواجهة مفصول بفاصلة، مثال: https://mohamedasem2027-ops.github.io
   لو متظبط، الكوكي بتبقى SameSite=None; Secure عشان تتبعت بين الدومينين (لازم HTTPS) */
const CORS_ORIGINS = String(process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
const CROSS_SITE = CORS_ORIGINS.length > 0;
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && CORS_ORIGINS.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
        res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});
app.use(express.json({ limit: '3mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const auth = (req, res, next) => {
    const id = readToken(cookie(req).sid);
    if (!id || !accounts[id]) return res.status(401).json({ error: 'سجّل الدخول أولاً' });
    if (accounts[id].banned) return res.status(403).json({ error: 'حسابك موقوف. تواصل مع الدعم.' });
    req.uid = id; next();
};
const paid = (req, res, next) => (canUse(req.uid) ? next() : res.status(402).json({ error: 'محتاج اشتراك — فعّل كود من تبويب الاشتراك' }));
const admin = (req, res, next) => (isAdmin(req.uid) ? next() : res.status(403).json({ error: 'للأدمن فقط' }));
const cookieFlags = () => (CROSS_SITE ? 'SameSite=None; Secure' : 'SameSite=Lax' + (process.env.NODE_ENV === 'production' ? '; Secure' : ''));
const setCookie = (res, id) => res.setHeader('Set-Cookie', `sid=${makeToken(id)}; HttpOnly; ${cookieFlags()}; Path=/; Max-Age=${30 * 86400}`);

app.post('/api/register', (req, res) => {
    const ip = req.ip; if (tooMany(ip)) return res.status(429).json({ error: 'محاولات كتير، استنى شوية' });
    attempts.get(ip).push(Date.now());
    const username = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!/^[a-z0-9_]{5,20}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم لازم يكون 5 حروف على الأقل (إنجليزي/أرقام/_)' });
    if (password.length < 8) return res.status(400).json({ error: 'كلمة السر 8 خانات على الأقل' });
    if (Object.values(accounts).some((a) => a.username === username)) return res.status(409).json({ error: 'الاسم مستخدم' });
    const id = crypto.randomBytes(6).toString('hex');
    accounts[id] = { username, ...hashPw(password), admin: false, createdAt: Date.now() };
    saveAccounts(); setCookie(res, id); res.json(view(id));
});
app.post('/api/login', (req, res) => {
    const ip = req.ip; if (tooMany(ip)) return res.status(429).json({ error: 'محاولات كتير، استنى شوية' });
    const username = String(req.body.username || '').trim().toLowerCase();
    const [id, a] = Object.entries(accounts).find(([, x]) => x.username === username) || [];
    const ok = a && crypto.timingSafeEqual(Buffer.from(hashPw(String(req.body.password || ''), a.salt).hash), Buffer.from(a.hash));
    if (!ok) { attempts.get(ip).push(Date.now()); return res.status(401).json({ error: 'بيانات غلط' }); }
    if (a.banned) return res.status(403).json({ error: 'حسابك موقوف' });
    setCookie(res, id); res.json(view(id));
});
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', `sid=; HttpOnly; ${cookieFlags()}; Path=/; Max-Age=0`); res.json({ ok: true }); });
app.get('/api/me', auth, (req, res) => res.json(view(req.uid)));

/* ---------- تغيير كلمة السر (المستخدم نفسه) ---------- */
app.post('/api/change-password', auth, (req, res) => {
    const ip = req.ip; if (tooMany(ip)) return res.status(429).json({ error: 'محاولات كتير، استنى شوية' });
    const a = accounts[req.uid];
    const oldPw = String(req.body.oldPassword || '');
    const newPw = String(req.body.newPassword || '');
    const okOld = crypto.timingSafeEqual(Buffer.from(hashPw(oldPw, a.salt).hash), Buffer.from(a.hash));
    if (!okOld) { attempts.get(ip).push(Date.now()); return res.status(400).json({ error: 'كلمة السر الحالية غلط' }); }
    if (newPw.length < 8) return res.status(400).json({ error: 'كلمة السر الجديدة لازم تكون 8 خانات على الأقل' });
    if (newPw === oldPw) return res.status(400).json({ error: 'الجديدة لازم تكون مختلفة عن القديمة' });
    Object.assign(a, hashPw(newPw)); saveAccounts();
    res.json({ ok: true });
});

app.post('/api/redeem', auth, (req, res) => {
    if (subs.normalizeCode(req.body.code) === config.masterCode) {          // الكود الثابت XFOUR4
        if (canUse(req.uid)) return res.status(400).json({ error: 'اشتراكك شغال بالفعل' });
        const ms = subs.parseDuration(config.masterCodeDuration);
        const [one] = subs.createCodes(ms === undefined ? null : ms, 1, 'master');
        subs.redeem(req.uid, one, { username: accounts[req.uid].username });
        return res.json(view(req.uid));
    }
    const r = subs.redeem(req.uid, req.body.code, { username: accounts[req.uid].username });
    if (!r.ok) return res.status(400).json({ error: r.reason === 'used' ? 'الكود مستخدم' : 'كود غير صحيح' });
    res.json(view(req.uid));
});

/* ---------- الأرقام ---------- */
const numbersOf = (id) => wa.userKeys(id).map((k) => ({
    slot: wa.slotOf(k), saved: wa.hasSession(k), connected: wa.isConnected(k), enabled: wa.isEnabled(k)
})).filter((n) => n.saved || n.connected);
const slotKey = (id, s) => { s = Number(s); return s >= 1 && s <= wa.MAX_NUMBERS ? wa.slotKey(id, s) : null; };

app.get('/api/numbers', auth, (req, res) => res.json(numbersOf(req.uid)));
app.post('/api/numbers/link', auth, paid, (req, res) => {
    const phone = String(req.body.phone || '').replace(/\D/g, '');
    const slot = Number(req.body.slot) || wa.firstFreeSlot(req.uid);
    const key = slotKey(req.uid, slot);
    if (!key) return res.status(400).json({ error: 'مفيش خانة فاضية' });
    if (!/^\d{8,15}$/.test(phone)) return res.status(400).json({ error: 'اكتب الرقم دولي بدون + (مثال 201234567890)' });
    if (wa.userRuntimes(req.uid).some((r) => r.phone === phone && r.state !== 'closed')) return res.status(409).json({ error: 'الرقم مربوط بالفعل' });
    res.json({ ok: true, slot });
    wa.connect(key, phone, {
        onCode: (code) => emit(req.uid, 'code', { slot, code }),
        onLoggedOut: () => emit(req.uid, 'numbers', numbersOf(req.uid))
    }).then(() => emit(req.uid, 'linked', { slot }))
      .catch((e) => emit(req.uid, 'link_error', { slot, error: e.message }))
      .finally(() => emit(req.uid, 'numbers', numbersOf(req.uid)));
});
app.post('/api/numbers/:slot/toggle', auth, (req, res) => {
    const key = slotKey(req.uid, req.params.slot); if (!key) return res.sendStatus(400);
    wa.setEnabled(key, !wa.isEnabled(key)); res.json(numbersOf(req.uid));
});
app.delete('/api/numbers/:slot', auth, (req, res) => {
    const key = slotKey(req.uid, req.params.slot); if (!key) return res.sendStatus(400);
    wa.removeSession(key); res.json(numbersOf(req.uid));
});
app.post('/api/numbers/wake', auth, paid, async (req, res) => {
    const need = wa.savedKeys(req.uid).filter((k) => !wa.isConnected(k));
    await Promise.allSettled(need.map((k) => wa.connect(k, null, {}, 45e3)));
    res.json(numbersOf(req.uid));
});

/* ---------- الفحص ---------- */
async function ensureConnected(id) {
    const need = wa.savedKeys(id).filter((k) => !wa.isConnected(k));
    if (need.length) await Promise.allSettled(need.map((k) => wa.connect(k, null, {}, 60e3)));
    return wa.activeKeys(id).length;
}
function startJob(id, job) {
    wa.saveJob(id, job);
    let last = 0;
    const hooks = {
        onFound: (name) => emit(id, 'found', { name }),
        onProgress: (j) => { if (Date.now() - last > 400) { last = Date.now(); emit(id, 'progress', summary(j)); } },
        onPause: (sec) => emit(id, 'pause', { seconds: sec }),
        onResume: () => emit(id, 'resume'),
        onNumberFailed: (slot, reason) => emit(id, 'number_failed', { slot, reason }),
        onDone: (j, reason) => { wa.saveJob(id, j); emit(id, 'done', { ...summary(j), reason, error: hooks.lastError || null }); }
    };
    emit(id, 'progress', summary(job));
    wa.runJob(id, job, hooks, () => canUse(id)).catch((e) => emit(id, 'done', { ...summary(job), reason: 'error', error: e.message }));
}
app.post('/api/check', auth, paid, async (req, res) => {
    if (wa.isRunning(req.uid) || hunter.isHunting(req.uid)) return res.status(409).json({ error: 'في فحص شغال بالفعل' });
    const p = wa.parseUsernames(req.body.text);
    if (!p.valid.length) return res.status(400).json({ error: 'مفيش يوزرات صالحة في القائمة' });
    if (!wa.anySaved(req.uid)) return res.status(400).json({ error: 'اربط رقم واتساب الأول' });
    if (!(await ensureConnected(req.uid))) return res.status(400).json({ error: 'تعذّر الاتصال بأي رقم' });
    startJob(req.uid, wa.newJob(p.valid, { invalid: p.invalid, duplicates: p.duplicates }));
    res.json({ ok: true, total: p.valid.length, invalid: p.invalid, duplicates: p.duplicates, truncated: p.truncated });
});
app.post('/api/check/resume', auth, paid, async (req, res) => {
    const job = wa.loadJob(req.uid);
    if (!job || job.index >= job.queue.length) return res.status(400).json({ error: 'مفيش فحص للاستكمال' });
    if (wa.isRunning(req.uid)) return res.status(409).json({ error: 'الفحص شغال' });
    if (!(await ensureConnected(req.uid))) return res.status(400).json({ error: 'تعذّر الاتصال بأي رقم' });
    startJob(req.uid, job); res.json({ ok: true });
});
app.post('/api/check/stop', auth, (req, res) => { wa.stopJob(req.uid); hunter.stopHunt(req.uid); res.json({ ok: true }); });
app.get('/api/check/state', auth, (req, res) => {
    const j = wa.loadJob(req.uid);
    res.json({ job: j && summary(j), running: wa.isRunning(req.uid), hunting: hunter.isHunting(req.uid) });
});

/* ---------- فحص برو: عشوائي أو من ملف ---------- */
app.post('/api/hunt', auth, paid, async (req, res) => {
    let opts;
    if (req.body.text) {
        const p = wa.parseUsernames(req.body.text);
        if (!p.valid.length) return res.status(400).json({ error: 'مفيش يوزرات صالحة في الملف' });
        opts = { list: p.valid, info: { total: p.valid.length, invalid: p.invalid, duplicates: p.duplicates } };
    } else {
        const len = Number(req.body.len), target = Math.min(Number(req.body.target) || 10, hunter.MAX_TARGET);
        if (!hunter.LENGTHS[len]) return res.status(400).json({ error: 'طول غير مدعوم (3-8)' });
        opts = { len, target, info: { total: null } };
    }
    if (wa.isRunning(req.uid) || hunter.isHunting(req.uid)) return res.status(409).json({ error: 'في فحص شغال بالفعل' });
    if (!(await ensureConnected(req.uid))) return res.status(400).json({ error: 'اربط رقم واتساب الأول' });
    res.json({ ok: true, ...opts.info });
    let last = 0;
    hunter.runHunt(req.uid, { len: opts.len, target: opts.target, list: opts.list }, {
        onFound: (names, remaining) => emit(req.uid, 'hunt_found', { names, remaining }),
        onProgress: (h) => { if (Date.now() - last > 400) { last = Date.now(); emit(req.uid, 'hunt_progress', { tried: h.tried, total: h.total, found: h.found.length }); } },
        onDone: (h, reason) => emit(req.uid, 'hunt_done', { reason, found: h.found, tried: h.tried, total: h.total })
    }, () => canUse(req.uid)).catch((e) => emit(req.uid, 'hunt_done', { reason: 'error', error: e.message }));
});

/* ---------- SSE ---------- */
app.get('/api/events', auth, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    if (!clients.has(req.uid)) clients.set(req.uid, new Set());
    clients.get(req.uid).add(res);
    res.write(`event: numbers\ndata: ${JSON.stringify(numbersOf(req.uid))}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 25e3);
    req.on('close', () => { clearInterval(ping); clients.get(req.uid)?.delete(res); });
});

/* ---------- لوحة تحكم المطوّر ---------- */
const byName = (n) => Object.keys(accounts).find((k) => accounts[k].username === String(n || '').trim().toLowerCase());
const target = (req, res) => { const id = byName(req.body.username); if (!id) { res.status(404).json({ error: 'مستخدم غير موجود' }); return null; } return id; };
const notSelf = (req, res, id) => (id === req.uid ? (res.status(400).json({ error: 'مينفعش على حسابك' }), false) : true);
const stopAll = (id) => { try { wa.stopJob(id); hunter.stopHunt(id); } catch { /* مفيش شغل */ } };

app.get('/api/admin/overview', auth, admin, (req, res) => {
    const ids = Object.keys(accounts);
    const users = ids.map((id) => ({
        id, username: accounts[id].username, admin: !!accounts[id].admin, banned: !!accounts[id].banned,
        createdAt: accounts[id].createdAt, active: canUse(id), remainingMs: accounts[id].admin ? null : subs.remaining(id),
        numbers: wa.connectedKeys(id).length, saved: wa.savedKeys(id).length,
        running: wa.isRunning(id) || hunter.isHunting(id), online: (clients.get(id)?.size || 0) > 0
    })).sort((a, b) => b.createdAt - a.createdAt);
    res.json({
        stats: {
            accounts: ids.length, subscribers: users.filter((u) => u.active && !u.admin).length, banned: users.filter((u) => u.banned).length,
            online: users.filter((u) => u.online).length, running: users.filter((u) => u.running).length,
            numbers: users.reduce((s, u) => s + u.numbers, 0), unusedCodes: subs.unusedCodes().length,
            uptimeSec: Math.round(process.uptime()), memMB: Math.round(process.memoryUsage().rss / 1048576),
            node: process.version, baileys: wa.baileysVersion?.() || ''
        },
        users, codes: subs.unusedCodes()
    });
});
app.post('/api/admin/codes', auth, admin, (req, res) => {
    const ms = subs.parseDuration(String(req.body.duration || ''));
    if (ms === undefined) return res.status(400).json({ error: 'مدة غير صالحة (مثال: 90m · 12h · 7d · perm)' });
    res.json({ codes: subs.createCodes(ms, Math.min(Number(req.body.count) || 1, subs.MAX_CODES_PER_BATCH), req.uid) });
});
app.delete('/api/admin/codes/:code', auth, admin, (req, res) => res.json({ ok: subs.deleteCode(req.params.code) }));
app.post('/api/admin/grant', auth, admin, (req, res) => {
    const id = target(req, res); if (!id) return;
    const ms = subs.parseDuration(String(req.body.duration || ''));
    if (ms === undefined) return res.status(400).json({ error: 'مدة غير صالحة' });
    const [code] = subs.createCodes(ms, 1, req.uid);
    subs.redeem(id, code, { username: accounts[id].username });
    emit(id, 'sub_updated'); res.json({ ok: true });
});
app.post('/api/admin/revoke', auth, admin, (req, res) => {
    const id = target(req, res); if (!id || !notSelf(req, res, id)) return;
    stopAll(id); emit(id, 'sub_updated'); res.json({ ok: subs.revoke(id) });
});
app.post('/api/admin/ban', auth, admin, (req, res) => {
    const id = target(req, res); if (!id || !notSelf(req, res, id)) return;
    accounts[id].banned = !!req.body.banned; saveAccounts();
    if (accounts[id].banned) { stopAll(id); for (const r of clients.get(id) || []) r.end(); }
    res.json({ ok: true });
});
app.post('/api/admin/stop', auth, admin, (req, res) => { const id = target(req, res); if (!id) return; stopAll(id); res.json({ ok: true }); });
app.post('/api/admin/reset-password', auth, admin, (req, res) => {
    const id = target(req, res); if (!id) return;
    const pw = String(req.body.password || ''); if (pw.length < 8) return res.status(400).json({ error: 'كلمة السر 8 خانات على الأقل' });
    Object.assign(accounts[id], hashPw(pw)); saveAccounts(); res.json({ ok: true });
});
app.post('/api/admin/delete-account', auth, admin, (req, res) => {
    const id = target(req, res); if (!id || !notSelf(req, res, id)) return;
    stopAll(id); wa.userKeys(id).forEach((k) => { try { wa.removeSession(k); } catch { /* مفيش جلسة */ } });
    subs.revoke(id); wa.deleteJob(id); delete accounts[id]; saveAccounts(); res.json({ ok: true });
});
/* ---------- عام: يوزر تليجرام + التواصل مع المطوّر ---------- */
app.get('/api/public', (req, res) => res.json({ telegram: process.env.TG_USERNAME || 'hnfhh' }));
app.post('/api/contact', (req, res) => {
    const text = String(req.body.message || '').trim().slice(0, 1000);
    const reach = String(req.body.reach || '').trim().slice(0, 100);
    if (!text) return res.status(400).json({ error: 'اكتب رسالتك الأول' });
    const id = readToken(cookie(req).sid);
    const from = id && accounts[id] ? accounts[id].username : '';
    messages.unshift({ id: crypto.randomBytes(6).toString('hex'), text, reach, from, at: Date.now() });
    messages = messages.slice(0, 500);
    saveMessages(); res.json({ ok: true });
});
app.get('/api/admin/messages', auth, admin, (req, res) => res.json(messages));
app.delete('/api/admin/messages/:id', auth, admin, (req, res) => {
    messages = messages.filter((m) => m.id !== req.params.id); saveMessages(); res.json({ ok: true });
});

app.get('/healthz', (req, res) => res.send('ok'));

app.listen(config.port, () => console.log(`🌐 الموقع شغال على المنفذ ${config.port}`));
