// محرك فحص يوزرات واتساب (بدون أي واجهة تيليجرام).
//  - الربط عبر Baileys بكود ربط ثابت (xfour444)
//  - قراءة قائمة اليوزرات وتنظيفها
//  - سرعة الفحص ومدة الوقف قابلة للتحكم من config.js، مع حفظ نقطة التوقف لاستكمال الفحص
//
// الجلسات بتتخزن في data/wa_sessions/<userId> والمهام في data/wa_jobs/<userId>.json

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';
import config from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSIONS_DIR = path.join(__dirname, 'data', 'wa_sessions');
const JOBS_DIR = path.join(__dirname, 'data', 'wa_jobs');

/** كود الربط الثابت اللي بيظهر للمستخدم في واتساب (8 خانات) */
export const PAIRING_CODE = String(config.waPairingCode || 'xfour444').toUpperCase();

// القيم دي بتتقرأ من config.js عشان تقدر تتحكم في السرعة من غير ما تعدّل كود المحرك.
export const CHECK_INTERVAL_MS = Number(config.waCheckIntervalMs || 300);  // فحص فردي (احتياطي)
export const BATCH_SIZE = Math.max(1, Math.min(20, Number(config.waBatchSize || 20)));
export const BATCH_DELAY_MS = Number(config.waBatchDelayMs ?? 200);   // تأخير أدنى بين الدفعات (بيتكيّف تلقائياً مع ضغط واتساب)
export const PAUSE_EVERY = Math.max(0, Number(config.waPauseEvery ?? 500));    // استراحة بعد كل 500 يوزر بالظبط (0 = معطّلة)
export const PAUSE_MS = Number(config.waPauseMs || 30 * 1000);                // مدة الاستراحة
export const CONFIRM_DELAY_MS = Number(config.waConfirmDelayMs ?? 100);
export const MAX_USERNAMES = 20000;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* قراءة وتنظيف اليوزرات                                               */
/* ------------------------------------------------------------------ */

/**
 * قواعد يوزر واتساب (تحقق محلي محافظ لتوفير الطلبات):
 * 3-35 حرف، حروف إنجليزية صغيرة وأرقام و . و _ ، لازم حرف واحد على الأقل،
 * مايبدأش بـ www ولا ينتهي بنقطة/ولا يبدأ بها ولا فيه نقطتين ورا بعض.
 */
const RESERVED = new Set([
    'whatsapp', 'meta', 'facebook', 'instagram', 'threads', 'messenger', 'admin', 'administrator',
    'support', 'help', 'official', 'verified', 'security', 'system', 'root', 'staff', 'team', 'business'
]);

export function validateUsername(u) {
    if (typeof u !== 'string') return false;
    if (RESERVED.has(u)) return false; // أسماء علامات/نظام محجوزة
    if (u.length < 3 || u.length > 35) return false;
    if (!/^[a-z0-9._]+$/.test(u)) return false;
    if (!/[a-z]/.test(u)) return false;
    if (u.startsWith('www')) return false;
    if (u.startsWith('.') || u.endsWith('.') || u.includes('..')) return false;
    return true;
}

/** يحوّل نص الملف لقائمة يوزرات: بيفصل بسطر/مسافة/فاصلة، يشيل @ ويحوّل لحروف صغيرة */
export function parseUsernames(text) {
    const tokens = String(text || '')
        .replace(/^﻿/, '')
        .split(/[\s,;|]+/)
        .map((s) => s.trim().replace(/^@/, '').toLowerCase())
        .filter(Boolean);

    const seen = new Set();
    const valid = [];
    let invalid = 0;
    let duplicates = 0;
    for (const tk of tokens) {
        if (seen.has(tk)) { duplicates++; continue; }
        seen.add(tk);
        if (validateUsername(tk)) valid.push(tk);
        else invalid++;
    }
    const truncated = valid.length > MAX_USERNAMES;
    return { valid: valid.slice(0, MAX_USERNAMES), invalid, duplicates, truncated, total: tokens.length };
}

/* ------------------------------------------------------------------ */
/* المهام (نقطة التوقف)                                                */
/* ------------------------------------------------------------------ */

const jobPath = (userId) => path.join(JOBS_DIR, `${userId}.json`);

export function loadJob(userId) {
    try {
        return JSON.parse(fs.readFileSync(jobPath(userId), 'utf-8'));
    } catch {
        return null;
    }
}

export function saveJob(userId, job) {
    fs.mkdirSync(JOBS_DIR, { recursive: true });
    fs.writeFileSync(jobPath(userId), JSON.stringify(job), 'utf-8');
}

export function deleteJob(userId) {
    try { fs.unlinkSync(jobPath(userId)); } catch { /* مفيش مهمة */ }
}

export function newJob(queue, stats = {}) {
    return {
        queue,
        index: 0,          // أول يوزر لسه ماتفحصش (نقطة الاستكمال)
        available: [],
        taken: 0,
        errors: 0,
        invalid: stats.invalid || 0,
        duplicates: stats.duplicates || 0,
        createdAt: Date.now(),
        finishedAt: null
    };
}

/* ------------------------------------------------------------------ */
/* جلسات واتساب                                                        */
/* ------------------------------------------------------------------ */

global.waRuntimes ??= new Map(); // userId -> { sock, state, running, abort, ... }
const runtimes = global.waRuntimes;

const sessionDir = (userId) => path.join(SESSIONS_DIR, String(userId));
export const hasSession = (userId) => fs.existsSync(path.join(sessionDir(userId), 'creds.json'));
export const getRuntime = (userId) => runtimes.get(String(userId));
export const isConnected = (userId) => runtimes.get(String(userId))?.state === 'open';

// Baileys بيطلب logger فيه child() — لوجر صامت بدل ما نضيف pino
const silentLogger = () => {
    const l = { level: 'silent', child: () => l };
    for (const m of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) l[m] = () => {};
    return l;
};

async function loadBaileys() {
    let mod;
    try {
        mod = await import('@whiskeysockets/baileys');
    } catch {
        throw new Error('مكتبة Baileys غير منصبة. شغّل: npm install @whiskeysockets/baileys');
    }
    const makeWASocket = mod.default?.default || mod.default || mod.makeWASocket;
    return { ...mod, makeWASocket };
}

const IDLE_MS = 5 * 60 * 1000; // اتصال واتساب بيتقفل لو مفيش فحص شغال 5 دقايق (بيوفر موارد السيرفر)
export const MAX_CONCURRENT = Number(config.waMaxConcurrent || 3);

/** يقفل الاتصال بس ويسيب الجلسة محفوظة (الاستكمال بيعيد الاتصال من غير كود جديد) */
export function closeSocket(userId) {
    const rt = runtimes.get(String(userId));
    if (!rt || rt.running) return;
    clearTimeout(rt.idleTimer);
    rt.wantConnected = false;
    try { rt.sock?.end?.(undefined); } catch { /* مقفول */ }
    runtimes.delete(String(userId));
}

function scheduleIdle(userId, rt) {
    clearTimeout(rt.idleTimer);
    rt.idleTimer = setTimeout(() => { if (runtimes.get(String(userId)) === rt && !rt.running) closeSocket(userId); }, IDLE_MS);
    rt.idleTimer.unref?.();
}

/** يعيد جدولة غلق الاتصال الخامل (بيستخدمه الصيد بعد ما يخلص) */
export const touchIdle = (userId) => { const rt = runtimes.get(String(userId)); if (rt && !rt.running) scheduleIdle(userId, rt); };

/* ------------------------------------------------------------------ */
/* أكتر من رقم لنفس المستخدم                                           */
/* الرقم 1 = مفتاحه userId (متوافق مع الجلسات القديمة)، والباقي userId_2 …  */
/* ------------------------------------------------------------------ */

export const MAX_NUMBERS = Math.max(1, Math.min(10, Number(config.waMaxNumbers || 5)));
export const slotKey = (userId, slot) => (Number(slot) === 1 ? String(userId) : `${userId}_${slot}`);
export const slotOf = (key) => { const p = String(key).split('_'); return p[1] ? Number(p[1]) : 1; };
export const baseUser = (key) => String(key).split('_')[0];
export const userKeys = (userId) => Array.from({ length: MAX_NUMBERS }, (_, i) => slotKey(userId, i + 1));

/** الأرقام اللي ليها جلسة محفوظة / المتصلة حالياً / الشغالة في فحص */
export const savedKeys = (userId) => userKeys(userId).filter((k) => hasSession(k));
export const connectedKeys = (userId) => userKeys(userId).filter((k) => runtimes.get(k)?.state === 'open');
/** تفعيل/تعطيل رقم للفحص (بيتحفظ مع الجلسة) */
const flagFile = (key) => path.join(sessionDir(key), 'disabled.flag');
export const isEnabled = (key) => !fs.existsSync(flagFile(key));
export function setEnabled(key, on) {
    try {
        if (on) fs.rmSync(flagFile(key), { force: true });
        else { fs.mkdirSync(sessionDir(key), { recursive: true }); fs.writeFileSync(flagFile(key), '1'); }
    } catch { /* القرص */ }
}
/** الأرقام المفعّلة للفحص (المحفوظة / المتصلة) */
export const enabledSavedKeys = (userId) => savedKeys(userId).filter(isEnabled);
export const activeKeys = (userId) => connectedKeys(userId).filter(isEnabled);

export const anySaved = (userId) => savedKeys(userId).length > 0;
export const anyConnected = (userId) => connectedKeys(userId).length > 0;
export const firstFreeSlot = (userId) => userKeys(userId).findIndex((k) => !hasSession(k) && !runtimes.get(k)) + 1 || 0;
/** كل الـ runtimes الخاصة بالمستخدم */
export const userRuntimes = (userId) => userKeys(userId).map((k) => runtimes.get(k)).filter(Boolean);

/** عدد المستخدمين (مش الأرقام) اللي عندهم فحص شغال */
export const runningCount = () =>
    new Set([...runtimes].filter(([, r]) => r.running).map(([k]) => baseUser(k))).size;

export function removeSession(userId) {
    const rt = runtimes.get(String(userId));
    if (rt) {
        rt.abort = true;
        clearTimeout(rt.idleTimer);
        rt.wantConnected = false;
        try { rt.sock?.end?.(undefined); } catch { /* مقفول */ }
        runtimes.delete(String(userId));
    }
    try { fs.rmSync(sessionDir(userId), { recursive: true, force: true }); } catch { /* مفيش */ }
}

/**
 * يفتح اتصال واتساب لمستخدم. لو الرقم لسه غير مربوط بيطلب كود الربط.
 * callbacks: onCode(code) · onOpen() · onLoggedOut() · onClose(reason)
 * بيرجع Promise بتتحقق لما الاتصال يفتح (أو ترمي خطأ بعد timeoutMs).
 */
export async function connect(userId, phone, callbacks = {}, timeoutMs = 4 * 60 * 1000) {
    const b = await loadBaileys();
    const old = runtimes.get(String(userId));
    if (old?.state === 'open') return old;
    if (old) {
        old.wantConnected = false;
        try { old.sock?.end?.(undefined); } catch { /* مقفول */ }
    }

    fs.mkdirSync(sessionDir(userId), { recursive: true });
    const rt = { sock: null, state: 'connecting', wantConnected: true, running: false, abort: false, phone, retries: 0 };
    runtimes.set(String(userId), rt);

    let version;
    try { ({ version } = await b.fetchLatestBaileysVersion()); } catch { /* نكمل بالنسخة الافتراضية */ }

    return new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
        const timer = setTimeout(() => {
            rt.wantConnected = false;
            try { rt.sock?.end?.(undefined); } catch { /* مقفول */ }
            rt.state = 'closed';
            done(reject, new Error('انتهت مهلة الربط، أعد المحاولة وأدخل الكود بسرعة'));
        }, timeoutMs);

        const start = async () => {
            const { state, saveCreds } = await b.useMultiFileAuthState(sessionDir(userId));
            const sock = b.makeWASocket({
                version,
                auth: state,
                logger: silentLogger(),
                printQRInTerminal: false,
                browser: b.Browsers?.ubuntu ? b.Browsers.ubuntu('Chrome') : ['XFour', 'Chrome', '1.0'],
                markOnlineOnConnect: false,
                syncFullHistory: false,
                // تخفيف الحمل: ما نعالجش رسائل/تاريخ الحساب، إحنا محتاجين الاتصال للفحص بس
                shouldSyncHistoryMessage: () => false,
                shouldIgnoreJid: () => true,
                emitOwnEvents: false,
                generateHighQualityLinkPreview: false,
                defaultQueryTimeoutMs: 20000
            });
            rt.sock = sock;
            sock.ev.on('creds.update', saveCreds);

            let codeRequested = false;
            sock.ev.on('connection.update', async (u) => {
                const { connection, lastDisconnect, qr } = u;

                // qr = السوكت جاهز؛ لو الرقم مش مربوط نطلب كود الربط (مرة واحدة)
                if (qr && !codeRequested && !state.creds.registered && phone) {
                    codeRequested = true;
                    try {
                        const code = await sock.requestPairingCode(phone, PAIRING_CODE);
                        callbacks.onCode?.(String(code).replace(/-/g, ''));
                    } catch (e) {
                        rt.wantConnected = false;
                        done(reject, new Error(`تعذّر طلب كود الربط: ${e.message}`));
                    }
                }

                if (connection === 'open') {
                    rt.state = 'open';
                    rt.retries = 0;
                    if (!rt.running) scheduleIdle(userId, rt);
                    callbacks.onOpen?.();
                    done(resolve, rt);
                }

                if (connection === 'close') {
                    rt.state = 'closed';
                    const status = lastDisconnect?.error?.output?.statusCode;
                    const loggedOut = status === (b.DisconnectReason?.loggedOut ?? 401);

                    if (loggedOut) {
                        rt.wantConnected = false;
                        removeSession(userId);
                        callbacks.onLoggedOut?.();
                        done(reject, new Error('تم تسجيل الخروج من واتساب'));
                        return;
                    }
                    // 515 بيحصل بعد نجاح الربط مباشرة = لازم نعيد فتح الاتصال؛ ونفس الشيء لأي انقطاع
                    if (rt.wantConnected && rt.retries < 8) {
                        rt.retries++;
                        rt.state = 'connecting';
                        await sleep(Math.min(3000 * rt.retries, 15000));
                        if (rt.wantConnected) start().catch((e) => done(reject, e));
                    } else if (rt.wantConnected) {
                        rt.wantConnected = false;
                        callbacks.onClose?.('lost');
                        done(reject, new Error('انقطع الاتصال بواتساب'));
                    }
                }
            });
        };

        start().catch((e) => done(reject, e));
    });
}

/* ------------------------------------------------------------------ */
/* فحص يوزر واحد                                                       */
/* ------------------------------------------------------------------ */

/**
 * فحص يوزر عبر طلب واتساب الأصلي: w:mex ← UsernameCheck (GraphQL persisted query).
 * المصدر: توثيق هندسة عكسية لواتساب أندرويد 2.26.41.6 (github.com/7ucg/whatsapp-docs ← WA_USERNAME.md).
 * ⚠️ التوثيق تحليل ساكن ومش متأكد على حركة حية، والـ doc_id ممكن يتغير مع تحديثات واتساب
 *    (لذلك بيتغيّر من config.waUsernameCheckDocId، وفيه اختبار معايرة قبل أي فحص — شوف selfTest).
 *
 * نتيجة الرد (data.xwa2_username_check):
 *   result = SUCCESS  → متاح
 *   result = INVALID + rejection_reasons فيها ALREADY_TAKEN → مستخدم
 *   result = INVALID بأي سبب تاني (غير صالح / محجوز / يحتاج ربط فيسبوك أو انستجرام) → غير متاح
 */
const USERNAME_CHECK_DOC_ID = String(config.waUsernameCheckDocId || '26124072630599518');

const nodeText = (n) => {
    const c = n?.content;
    if (c == null) return '';
    if (typeof c === 'string') return c;
    if (c instanceof Uint8Array) return Buffer.from(c).toString('utf-8');
    return '';
};
const childByTag = (n, tags) =>
    Array.isArray(n?.content) ? n.content.find((x) => tags.includes(x?.tag)) : null;

/** يبني طلب الفحص (منفصل عشان يتختبر) */
export function buildUsernameCheckNode(username) {
    return {
        tag: 'iq',
        attrs: { to: '@s.whatsapp.net', xmlns: 'w:mex', type: 'get' },
        content: [{
            tag: 'query',
            attrs: { query_id: USERNAME_CHECK_DOC_ID },
            content: Buffer.from(JSON.stringify({
                queryId: USERNAME_CHECK_DOC_ID,
                variables: { username, include_suggestions: false, source: 'USER_INPUT' }
            }))
        }]
    };
}

/** يفسّر رد واتساب → { status: 'available'|'taken'|'unavailable', reasons } أو يرمي خطأ لو الرد غير مفهوم */
export function parseUsernameCheckResponse(node) {
    const resNode = childByTag(node, ['result', 'query']) || node;
    let json;
    try {
        json = JSON.parse(nodeText(resNode));
    } catch {
        throw new Error('رد غير مفهوم من واتساب (مش JSON)');
    }
    if (Array.isArray(json?.errors) && json.errors.length && !json?.data) {
        const e = json.errors[0];
        throw new Error(`واتساب رفض الطلب: ${e?.message || e?.error_code || JSON.stringify(e).slice(0, 120)}`);
    }
    const r = json?.data?.xwa2_username_check;
    if (!r || typeof r.result !== 'string') throw new Error('رد بدون نتيجة فحص (xwa2_username_check)');
    if (r.result === 'SUCCESS') return { status: 'available', reasons: [] };
    if (r.result === 'INVALID') {
        const reasons = Array.isArray(r.rejection_reasons) ? r.rejection_reasons : [];
        return { status: reasons.includes('ALREADY_TAKEN') ? 'taken' : 'unavailable', reasons };
    }
    throw new Error(`نتيجة غير معروفة: ${r.result}`);
}

export async function checkUsernameRaw(sock, username) {
    if (typeof sock?.query !== 'function') {
        const err = new Error('اتصال واتساب غير جاهز (sock.query غير موجود).');
        err.code = 'UNSUPPORTED';
        throw err;
    }
    const res = await sock.query(buildUsernameCheckNode(username));
    return parseUsernameCheckResponse(res);
}

/** يرجع 'available' فقط لو واتساب قال SUCCESS؛ أي حاجة تانية (مستخدم/محجوز/غير صالح) = 'taken' */
export async function checkUsername(sock, username) {
    const { status } = await checkUsernameRaw(sock, username);
    return status === 'available' ? 'available' : 'taken';
}

/* ------------------------------------------------------------------ */
/* فحص جماعي: حتى 20 يوزر في طلب واحد (نفس طلب «فحص بدون ملف»)           */
/* ------------------------------------------------------------------ */

const BATCH_QUERY_ID = String(config.waHuntQueryId || '27134626522840286');

export function buildBatchNode(sock, usernames) {
    return {
        tag: 'iq',
        attrs: { id: sock.generateMessageTag(), type: 'get', to: '@s.whatsapp.net', xmlns: 'w:mex' },
        content: [{
            tag: 'query',
            attrs: { query_id: BATCH_QUERY_ID },
            content: Buffer.from(JSON.stringify({ variables: { usernames } }), 'utf-8')
        }]
    };
}

/** يفسّر الرد → اليوزرات المتاحة (SUCCESS) فقط. يرمي خطأ لو الرد غير مفهوم. */
export function parseBatchResponse(node) {
    const child = Array.isArray(node?.content) ? node.content.find((x) => x?.tag === 'result') : null;
    const raw = nodeText(child || node);
    if (!raw) throw new Error('فشل التحقق من اليوزرات (رد فاضي)');
    let json;
    try { json = JSON.parse(raw); } catch { throw new Error('رد غير مفهوم من واتساب (مش JSON)'); }

    if (Array.isArray(json?.errors) && json.errors.length) {
        const e = json.errors[0];
        const err = new Error(e?.message || 'واتساب رفض الطلب');
        err.statusCode = e?.extensions?.error_code || 400;
        throw err;
    }
    const results = json?.data?.xwa2_username_check_multi?.results;
    if (!Array.isArray(results)) throw new Error('رد بدون نتيجة فحص (xwa2_username_check_multi)');
    return results
        .filter((r) => r?.response?.result === 'SUCCESS' && typeof r.username === 'string')
        .map((r) => r.username);
}

export async function checkBatch(sock, usernames) {
    if (typeof sock?.query !== 'function') {
        const err = new Error('اتصال واتساب غير جاهز (sock.query غير موجود).');
        err.code = 'UNSUPPORTED';
        throw err;
    }
    return parseBatchResponse(await sock.query(buildBatchNode(sock, usernames)));
}

/**
 * تفسير مفصّل للرد الجماعي: كل يوزر مطلوب ياخد حالة مستقلة:
 *   available = SUCCESS · taken = INVALID (أي سبب) · unknown = رد ناقص/خطأ/يوزر ماجاش في الرد
 * اليوزر unknown ما يتحسبش «مأخوذ» أبداً — بيتعاد فحصه بطلب مختلف.
 */
export function parseBatchDetailed(node, asked) {
    const child = Array.isArray(node?.content) ? node.content.find((x) => x?.tag === 'result') : null;
    const raw = nodeText(child || node);
    if (!raw) throw new Error('فشل التحقق من اليوزرات (رد فاضي)');
    let json;
    try { json = JSON.parse(raw); } catch { throw new Error('رد غير مفهوم من واتساب (مش JSON)'); }
    if (Array.isArray(json?.errors) && json.errors.length) {
        const e = json.errors[0];
        const err = new Error(e?.message || 'واتساب رفض الطلب');
        err.statusCode = e?.extensions?.error_code || 400;
        throw err;
    }
    const results = json?.data?.xwa2_username_check_multi?.results;
    if (!Array.isArray(results)) throw new Error('رد بدون نتيجة فحص (xwa2_username_check_multi)');

    const map = new Map(asked.map((u) => [u, { status: 'unknown', reasons: [] }]));
    for (const r of results) {
        if (typeof r?.username !== 'string' || !map.has(r.username)) continue;
        const res = r?.response?.result;
        if (res === 'SUCCESS') map.set(r.username, { status: 'available', reasons: [] });
        else if (res === 'INVALID') {
            map.set(r.username, { status: 'taken', reasons: Array.isArray(r.response.rejection_reasons) ? r.response.rejection_reasons : [] });
        } // أي قيمة تانية تفضل unknown
    }
    return map;
}

export async function checkBatchDetailed(sock, usernames) {
    if (typeof sock?.query !== 'function') {
        const err = new Error('اتصال واتساب غير جاهز (sock.query غير موجود).');
        err.code = 'UNSUPPORTED';
        throw err;
    }
    return parseBatchDetailed(await sock.query(buildBatchNode(sock, usernames)), usernames);
}

/** تشغيل مهام بالتوازي بحد أقصى (تأكيد أسرع من الواحد ورا التاني) */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
    }));
    return out;
}

const CONFIRM_CONCURRENCY = 4;

/**
 * تأكيد «المتاح»: لازم يتفق ثلاثة ردود (الأول + إعادة جماعية + فحص فردي بطلب مختلف).
 * بيرجع { confirmed, unstable }. أخطاء الـ rate limit والاتصال بتطلع لفوق (مش بتتبلع).
 */
export async function confirmCandidates(sock, names) {
    if (!names.length) return { confirmed: [], unstable: 0 };
    await sleep(CONFIRM_DELAY_MS);
    const again = await checkBatchDetailed(sock, names);
    const stage2 = names.filter((u) => again.get(u)?.status === 'available');
    const singles = await mapLimit(stage2, CONFIRM_CONCURRENCY, async (u) => {
        try { return (await checkUsername(sock, u)) === 'available' ? u : null; }
        catch (e) { if (e.code === 'UNSUPPORTED' || isRateLimit(e) || isTransient(e)) throw e; return null; }
    });
    const confirmed = singles.filter(Boolean);
    return { confirmed, unstable: names.length - confirmed.length };
}

/** نسخة Baileys المنصبة (للتشخيص) */
export function baileysVersion() {
    try {
        const f = path.join(__dirname, 'node_modules', '@whiskeysockets', 'baileys', 'package.json');
        return JSON.parse(fs.readFileSync(f, 'utf-8')).version || '?';
    } catch {
        return '?';
    }
}

/**
 * هل السوكت الحالي يقدر يبحث باليوزر؟ + أي دوال فيها كلمة username (للتشخيص).
 * بيتنفذ قبل ما نعلن بدء الفحص عشان المستخدم ما يشوفش رسائل متناقضة.
 */
export function capabilities(userId) {
    const sock = runtimes.get(String(userId))?.sock;
    const candidates = sock
        ? Object.keys(sock).filter((k) => typeof sock[k] === 'function' && /user.?name|mex|query/i.test(k))
        : [];
    return {
        supported: typeof sock?.query === 'function',
        version: baileysVersion(),
        candidates
    };
}

/**
 * اختبار معايرة إلزامي قبل أي فحص (على الرقم المربوط فعلاً):
 *   ١) يوزر عشوائي طويل لازم يرجع «متاح»
 *   ٢) يوزر whatsapp لازم يرجع «مش متاح»
 * لو أي واحد خالف التوقع (أو الرد مش مفهوم) نوقف بدل ما نبعت نتايج غلط —
 * ده بيحمينا من تغيّر doc_id أو شكل الرد في تحديثات واتساب.
 * بيرجع { ok, verified, reason, message }
 */
async function selfTestOnce(sock) {
    if (!sock?.user?.id) return { ok: false, reason: 'not_registered' };
    if (typeof sock.query !== 'function') {
        return { ok: false, reason: 'unsupported', message: 'اتصال واتساب غير جاهز.' };
    }
    const random = 'xf' + randomBytes(9).toString('hex'); // 20 حرف: حروف صغيرة وأرقام
    try {
        const free = await checkUsernameRaw(sock, random);
        const taken = await checkUsernameRaw(sock, 'whatsapp');
        if (free.status === 'available' && taken.status !== 'available') return { ok: true, verified: true };
        return {
            ok: false,
            reason: 'control_failed',
            message: `عيّنة عشوائية=${free.status} · عيّنة whatsapp=${taken.status} (المتوقع: available / غير available)`
        };
    } catch (e) {
        if (e.code === 'UNSUPPORTED') return { ok: false, reason: 'unsupported', message: e.message };
        return { ok: false, reason: 'control_failed', message: e.message };
    }
}

/** اختبار المعايرة بـ 3 محاولات (رد مؤقت/خطأ شبكة ما يوقفش الفحص بالغلط) */
export async function selfTest(sock) {
    let last = null;
    for (let i = 0; i < 3; i++) {
        last = await selfTestOnce(sock);
        if (last.ok || last.reason === 'unsupported' || last.reason === 'not_registered') return last;
        await sleep(2000 * (i + 1));
    }
    return last;
}

/** «متاح» ما يتأكدش إلا بفحصين متتاليين متطابقين (يمنع النتايج الغلط من رد مؤقت/ناقص) */
async function confirmAvailable(sock, name) {
    await sleep(CONFIRM_DELAY_MS);
    return (await checkUsername(sock, name)) === 'available';
}

/* ------------------------------------------------------------------ */
/* مشغّل الفحص                                                         */
/* ------------------------------------------------------------------ */

// rate limit حقيقي فقط (كلمة rate لوحدها كانت بتطابق رسائل عادية وتوقف الفحص بالغلط)
export const isRateLimit = (e) => /rate[-_ ]?(over)?limit|overlimit|too many|\b429\b/i.test(String(e?.message || e)) || e?.statusCode === 429 || e?.output?.statusCode === 429;
// أخطاء اتصال مؤقتة: مش ذنب اليوزر، فمنتخطّهوش
export const isTransient = (e) => /closed|connection|timed? ?out|socket|ECONN|ETIMEDOUT|stream|offline|network|temporar|unavailable|\b50[0-4]\b|internal-server/i.test(String(e?.message || e));

/** نوم ممكن نقطعه لو المستخدم ضغط إيقاف */
async function abortableSleep(rt, ms) {
    const end = Date.now() + ms;
    while (!rt.abort && Date.now() < end) await sleep(Math.min(250, end - Date.now()));
}

/** يستنى إعادة الاتصال التلقائي (لحد ms) — يرجع true لو الاتصال رجع */
export async function waitOpen(rt, ms) {
    const end = Date.now() + ms;
    while (!rt.abort && Date.now() < end) {
        if (rt.state === 'open' && rt.sock) return true;
        if (!rt.wantConnected && rt.state === 'closed') return false; // خرج/فصل نهائي
        await sleep(500);
    }
    return rt.state === 'open';
}

/** هل الفحص الجماعي شغال على الرقم ده؟ (يوزرين عشوائيين لازم يطلعوا متاحين، و whatsapp لأ) */
async function batchWorks(sock) {
    // 3 محاولات: خطأ مؤقت أو rate limit لحظي ما يحوّلش الفحص كله للفردي للأبد
    for (let i = 0; i < 3; i++) {
        let wait = 1500 * (i + 1);
        try {
            const a = 'xf' + randomBytes(9).toString('hex');
            const b = 'xf' + randomBytes(9).toString('hex');
            const ok = await checkBatch(sock, [a, b, 'whatsapp']);
            if (ok.includes(a) && ok.includes(b) && !ok.includes('whatsapp')) return true;
        } catch (e) {
            if (e.code === 'UNSUPPORTED') return false;
            if (isRateLimit(e)) wait = 4000 * (i + 1);
        }
        await sleep(wait);
    }
    return false;
}

/**
 * مرحلة ١: فحص الدفعة. كل يوزر ياخد حالة مستقلة؛ اللي حالته غير مفهومة بيتعاد فحصه فردياً
 * (مش بنفترض إنه مأخوذ). بيرجع المرشّحين «للمتاح» + عدد الأخطاء.
 */
async function scanChunk(sock, names) {
    const first = await checkBatchDetailed(sock, names);
    const candidates = [];
    const unknown = [];
    for (const u of names) {
        const st = first.get(u)?.status;
        if (st === 'available') candidates.push(u);
        else if (st !== 'taken') unknown.push(u);
    }
    let errors = 0;
    await mapLimit(unknown, CONFIRM_CONCURRENCY, async (u) => {
        try {
            const { status } = await checkUsernameRaw(sock, u);
            if (status === 'available') candidates.push(u);
        } catch (e) {
            if (e.code === 'UNSUPPORTED' || isRateLimit(e) || isTransient(e)) throw e;
            errors++;
        }
    });
    return { candidates, errors };
}

/** مرحلة ٢: التأكيد الثلاثي للمرشّحين (بتشتغل في الخلفية أثناء فحص الدفعة اللي بعدها) */
async function confirmScan(sock, scan) {
    const { confirmed, unstable } = await confirmCandidates(sock, scan.candidates);
    return { available: confirmed, unstable, errors: scan.errors };
}

async function checkChunkBatch(sock, names) {
    return confirmScan(sock, await scanChunk(sock, names));
}

/** فحص فردي احتياطي (لو الجماعي مش شغال). أخطاء الاتصال/الـ rate limit بتطلع للمشغّل. */
async function checkChunkSingles(sock, names) {
    const available = [];
    let unstable = 0;
    let errors = 0;
    for (const name of names) {
        try {
            if ((await checkUsername(sock, name)) === 'available') {
                if (await confirmAvailable(sock, name)) available.push(name);
                else unstable++;
            }
        } catch (e) {
            if (e.code === 'UNSUPPORTED' || isRateLimit(e) || isTransient(e)) throw e;
            errors++;
        }
    }
    return { available, unstable, errors };
}

/**
 * يفحص من job.index لحد آخر القائمة على كل الأرقام المتصلة للمستخدم **في وقت واحد**.
 * كل رقم «عامل» مستقل بياخد مجموعات (حتى 20 يوزر) من نفس الطابور، وبعد كل PAUSE_EVERY يوزر
 * (500) بيستريح PAUSE_MS (30 ثانية) لوحده. ما بيرميش أخطاء أبداً (أي استثناء بيتحوّل لسبب إنهاء).
 * hooks: onVerified(slot) · onFound(name) · onPause(seconds, slot) · onResume(slot) · onProgress(job)
 *        · onNumberFailed(slot, reason, message) · onDone(job, reason)
 * reason: 'finished' | 'stopped' | 'disconnected' | 'unsupported' | 'premium'
 *         | 'not_registered' | 'control_failed' | 'rate_limit' | 'error'
 * رقم واحد وقع (حظر/انقطاع) بيتشال ويكمل الباقي، وشغله بيتوزع على الأرقام اللي لسه شغالة.
 */
export async function runJob(userId, job, hooks = {}, stillAllowed = () => true) {
    if (isRunning(userId)) return;
    const keys = activeKeys(userId);
    const call = (name, ...args) => {
        try {
            const r = hooks[name]?.(...args);
            if (r && typeof r.catch === 'function') r.catch(() => {});
        } catch { /* hook تالف */ }
    };
    if (!keys.length) return hooks.onDone?.(job, 'disconnected');

    const rts = keys.map((k) => runtimes.get(k));
    for (const rt of rts) { rt.running = true; rt.abort = false; clearTimeout(rt.idleTimer); }

    const total = job.queue.length;
    let cursor = job.index;               // أول يوزر لسه ماتوزعش
    const inflight = new Set();           // بدايات المجموعات الجارية
    const retryQ = [];                    // مجموعات رجعت (رقم وقع) محتاجة حد يكملها
    const failures = [];                  // { slot, reason, message }
    let stopReason = null;

    /** نقطة الاستكمال الآمنة: كل اللي قبلها اتفحص فعلاً */
    const safeIndex = () => Math.min(cursor, ...inflight, ...retryQ.map((c) => c.start));
    const claim = (max) => {
        let c = retryQ.shift();
        if (!c) {
            if (cursor >= total) return null;
            c = { start: cursor, size: Math.min(max, total - cursor) };
            cursor += c.size;
        }
        inflight.add(c.start);
        return c;
    };
    const giveBack = (c) => {
        inflight.delete(c.start);
        retryQ.push(c);
        retryQ.sort((x, y) => x.start - y.start);
    };

    const worker = async (rt, key) => {
        const slot = slotOf(key);
        const mine = new Set();           // مجموعات العامل ده الجارية (لو وقع بترجع للباقي)
        let pending = null;               // { chunk, promise }: تأكيد الدفعة السابقة شغال في الخلفية
        let delay = BATCH_DELAY_MS;       // تأخير متكيّف: بيزيد لما واتساب يضغط وبيرجع يقل لما يهدا
        let sinceBreak = 0, retry = 0, limitHits = 0;

        const fail = (reason, message) => {
            for (const c of mine) giveBack(c);
            mine.clear(); pending = null;
            failures.push({ slot, reason, message });
            call('onNumberFailed', slot, reason, message);
        };
        const rest = async (sec, silent = false) => {
            saveJob(userId, job);
            if (!silent) call('onPause', sec, slot);
            await abortableSleep(rt, sec * 1000);
            if (!silent) call('onResume', slot);
        };
        /** يسجّل نتيجة دفعة خلصت */
        const finalize = (c, res) => {
            const names = job.queue.slice(c.start, c.start + c.size);
            for (const name of res.available) {
                if (!job.available.includes(name)) { job.available.push(name); call('onFound', name); }
            }
            const bad = (res.unstable || 0) + (res.errors || 0);   // غير ثابت/خطأ: مش هنعتبره متاح ولا مأخوذ
            job.errors += bad;
            job.taken += names.length - res.available.length - bad;
            inflight.delete(c.start);
            mine.delete(c);
            job.index = safeIndex();
            saveJob(userId, job);
            call('onProgress', job);
        };
        /** يستنى تأكيد الدفعة السابقة ويسجّله (يرمي لو فشل) */
        const settle = async () => {
            if (!pending) return;
            const p = pending;
            pending = null;
            finalize(p.chunk, await p.promise);
        };
        const drain = async () => { try { await settle(); } catch { /* الدفعة هتفضل معلّقة ونقطة الاستكمال بتحميها */ } };

        /** معالجة خطأ: يرجع true لو العامل يكمل، false لو يخرج */
        const onError = async (e) => {
            if (e.code === 'UNSUPPORTED') { fail('unsupported', e.message); return false; }
            for (const c of mine) giveBack(c);   // أي دفعة لسه ماخلصتش ترجع للطابور
            mine.clear(); pending = null;
            if (isRateLimit(e)) {
                console.warn(`⚠️ رقم ${slot} rate limit (${limitHits + 1}):`, String(e?.message || e).slice(0, 200));
                if (++limitHits > 15) { fail('rate_limit', String(e?.message || e).slice(0, 200)); return false; }
                delay = Math.min(delay * 2 + 100, 4000);              // نهدّي السرعة
                const sec = Math.min(2 * 2 ** (limitHits - 1), 60);    // إعادة محاولة بتزيد: 2 ← 4 ← 8 ← 16 ← 32 ← 60 ث
                await rest(sec, sec < 10);                             // القصيرة صامتة (مش بتظهر كوقوف)
                return !rt.abort;
            }
            if (isTransient(e) || rt.state !== 'open') {
                if (++retry >= 12) { fail('disconnected', 'مشاكل اتصال متكررة'); return false; }
                await abortableSleep(rt, 3000);
                return !rt.abort;
            }
            console.error(`Check Error (رقم ${slot}):`, e?.message);
            if (++retry >= 12) { fail('error', e?.message); return false; }
            await abortableSleep(rt, 1500);
            return !rt.abort;
        };

        try {
            const test = await selfTest(rt.sock);
            if (!test.ok) return fail(test.reason === 'unsupported' ? 'unsupported' : test.reason, test.message);
            call('onVerified', slot);

            let useBatch = await batchWorks(rt.sock);
            let singleChunks = 0;
            if (!useBatch) console.warn(`⚠️ الفحص الجماعي مش شغال على الرقم ${slot} — تم التحويل للفحص الفردي.`);

            while (true) {
                if (rt.abort || stopReason) { await drain(); return; }

                if (rt.state !== 'open') {
                    await drain();
                    saveJob(userId, job);
                    if (!(await waitOpen(rt, 60 * 1000))) return rt.abort ? undefined : fail('disconnected', 'انقطع الاتصال');
                }
                if (!stillAllowed()) { stopReason = 'premium'; await drain(); return; }

                // استراحة دورية اختيارية (PAUSE_EVERY=0 يعني معطّلة)
                if (PAUSE_EVERY && sinceBreak >= PAUSE_EVERY) {
                    await drain();
                    await rest(PAUSE_MS / 1000);
                    if (rt.abort) return;
                    sinceBreak = 0;
                }

                try {
                    if (!useBatch && ++singleChunks % 30 === 0) useBatch = await batchWorks(rt.sock); // نرجع للجماعي لو اتصلّح
                    const max = useBatch ? (PAUSE_EVERY ? Math.min(BATCH_SIZE, PAUSE_EVERY - sinceBreak) : BATCH_SIZE) : 1;
                    const chunk = claim(max);
                    if (!chunk) {
                        await settle();
                        if (inflight.size) { await abortableSleep(rt, 500); continue; } // ممكن رقم تاني يرجّع مجموعة
                        return;
                    }
                    mine.add(chunk);
                    const names = job.queue.slice(chunk.start, chunk.start + chunk.size);
                    const startedAt = Date.now();

                    if (useBatch && retry < 3) {
                        const scan = await scanChunk(rt.sock, names);   // مرحلة ١ (سريعة)
                        await settle();                                  // نتيجة تأكيد الدفعة السابقة
                        const promise = confirmScan(rt.sock, scan);      // مرحلة ٢ في الخلفية
                        promise.catch(() => {});
                        pending = { chunk, promise };
                    } else {
                        await settle();
                        finalize(chunk, await checkChunkSingles(rt.sock, names)); // الجماعي فشل: فردي
                    }

                    sinceBreak += names.length;
                    retry = 0;
                    limitHits = 0;
                    delay = Math.max(BATCH_DELAY_MS, Math.floor(delay * 0.85));  // نرجع نسرّع تدريجياً بعد الهدوء
                    await abortableSleep(rt, Math.max(0, (useBatch ? delay : CHECK_INTERVAL_MS) - (Date.now() - startedAt)));
                } catch (e) {
                    if (!(await onError(e))) return;
                }
            }
        } catch (e) {
            console.error('wa worker error:', e);
            fail('error', e?.message);
        }
    };

    // طبقة الاسترداد: لو كل الأرقام وقعت لسبب مؤقت (انقطاع / rate limit / خطأ) ننتظر بتدرج، نعيد ربطها، ونكمل من نفس النقطة
    const RECOVER_ROUNDS = 8;
    const RECOVERABLE = new Set(['disconnected', 'rate_limit', 'error']);
    for (let round = 0; ; round++) {
        failures.length = 0;
        for (const rt of rts) { rt.running = true; rt.abort = false; clearTimeout(rt.idleTimer); }
        const launch = rts.map((rt, i) => (rt.state === 'open' ? worker(rt, keys[i]) : null)).filter(Boolean);
        try {
            await Promise.all(launch);
        } catch (e) {
            console.error('wa runJob error:', e);
            failures.push({ slot: 0, reason: 'error', message: e?.message });
        }
        const finished = cursor >= total && !retryQ.length && !inflight.size;
        if (finished || stopReason || rts.some((r) => r.abort)) break;
        if (failures.length && !failures.every((f) => RECOVERABLE.has(f.reason))) break;
        if (round >= RECOVER_ROUNDS) break;

        const sec = Math.min(20 * 2 ** round, 300);
        console.warn(`🔁 الفحص وقف مؤقتاً — محاولة استرداد ${round + 1} بعد ${sec} ث`);
        call('onPause', sec, slotOf(keys[0]));
        const end = Date.now() + sec * 1000;
        while (Date.now() < end && !rts.some((r) => r.abort)) await sleep(Math.min(500, end - Date.now()));
        call('onResume', slotOf(keys[0]));
        if (rts.some((r) => r.abort)) break;

        // رجّع الأرقام اللي قطعت (لو فشل الاتصال بنجرّب في الجولة الجاية)
        for (let i = 0; i < rts.length; i++) {
            if (rts[i].state === 'open' && rts[i].sock) continue;
            try { await connect(keys[i], null, {}, 60 * 1000); } catch { /* الجولة الجاية */ }
            rts[i] = runtimes.get(keys[i]) || rts[i];
        }
        if (!rts.some((r) => r.state === 'open' && r.sock)) break;
    }

    const complete = cursor >= total && !retryQ.length && !inflight.size;
    job.index = complete ? total : safeIndex();
    let reason;
    if (complete) reason = 'finished';
    else if (stopReason) reason = stopReason;
    else if (rts.some((r) => r.abort)) reason = 'stopped';
    else { reason = failures[0]?.reason || 'disconnected'; hooks.lastError = failures[0]?.message; }
    if (complete) job.finishedAt = Date.now();

    keys.forEach((k, i) => { rts[i].running = false; scheduleIdle(k, rts[i]); });
    try { saveJob(userId, job); } catch { /* القرص */ }
    try { await hooks.onDone?.(job, reason); } catch { /* ما نوقعش البوت */ }
}

/** إيقاف الفحص على كل أرقام المستخدم */
export function stopJob(userId) {
    for (const rt of userRuntimes(userId)) rt.abort = true;
}

export const isRunning = (userId) => userRuntimes(userId).some((rt) => rt.running);

export default {
    PAIRING_CODE, parseUsernames, validateUsername, loadJob, saveJob, deleteJob, newJob,
    connect, removeSession, hasSession, isConnected, getRuntime, runJob, stopJob, isRunning, checkUsername, selfTest, capabilities, baileysVersion, closeSocket, runningCount, isEnabled, setEnabled, enabledSavedKeys, activeKeys, slotKey, slotOf, baseUser, userKeys, savedKeys, connectedKeys, anySaved, anyConnected, firstFreeSlot, userRuntimes, MAX_NUMBERS, checkBatch, checkBatchDetailed, confirmCandidates, buildUsernameCheckNode, parseUsernameCheckResponse, checkUsernameRaw, touchIdle
};
