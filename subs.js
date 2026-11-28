// نظام الاشتراك بالأكواد: الأدمن يصنع أكواد بمدة (دقائق/ساعات/أيام/دائم)، والمستخدم يفعّلها.
// التخزين: data/subs.json   { codes: { CODE: {...} }, users: { id: {...} } }

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomInt } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, 'data', 'subs.json');

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const MAX_CODES_PER_BATCH = 50;
const MAX_DURATION_MS = 36500 * DAY; // 100 سنة كحد أقصى للمدد الرقمية

let db = { codes: {}, users: {} };
try { db = { codes: {}, users: {}, ...JSON.parse(fs.readFileSync(FILE, 'utf-8')) }; } catch { /* أول تشغيل */ }

function save() {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db), 'utf-8');
    fs.renameSync(tmp, FILE); // كتابة ذرّية: ما يتلفش الملف لو السيرفر وقع أثناء الحفظ
}

/* ---------- المدد ---------- */

const UNITS = [
    [/^(m|min|mins|د|دقيقة|دقايق|دقائق)$/i, MIN],
    [/^(h|hr|hrs|س|ساعة|ساعه|ساعات)$/i, HOUR],
    [/^(d|day|days|ي|يوم|ايام|أيام)$/i, DAY],
    [/^(w|week|weeks|اسبوع|أسبوع|اسابيع|أسابيع)$/i, 7 * DAY]
];

/** يحوّل نص مدة لـ ms. "perm" أو "دائم" → null (بلا نهاية). غير صالح → undefined */
export function parseDuration(text) {
    const t = String(text || '').trim().toLowerCase();
    if (/^(perm|permanent|forever|inf|∞|دائم|للابد|للأبد|نهائي|مفتوح)$/i.test(t)) return null;
    const m = t.match(/^(\d+(?:\.\d+)?)\s*([^\d\s]+)$/);
    if (!m) return undefined;
    const n = parseFloat(m[1]);
    const unit = UNITS.find(([re]) => re.test(m[2]));
    if (!unit || !(n > 0)) return undefined;
    const ms = Math.round(n * unit[1]);
    return ms > MAX_DURATION_MS ? undefined : ms;
}

export function formatDuration(ms) {
    if (ms == null) return 'دائم ♾️';
    const d = Math.floor(ms / DAY), h = Math.floor((ms % DAY) / HOUR), m = Math.floor((ms % HOUR) / MIN);
    const parts = [];
    if (d) parts.push(`${d} يوم`);
    if (h) parts.push(`${h} ساعة`);
    if (m && !d) parts.push(`${m} دقيقة`);
    return parts.join(' و ') || 'أقل من دقيقة';
}

/* ---------- الأكواد ---------- */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // بدون 0/O/1/I عشان ما يتلخبطوش
const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
export const CODE_RE = /^XF(?:-[A-Z0-9]{4}){3}$/;
export const normalizeCode = (t) => String(t || '').trim().toUpperCase().replace(/\s+/g, '');

/** يصنع كود (أو عدة أكواد) بمدة durationMs (null = دائم). يرجع قائمة الأكواد */
export function createCodes(durationMs, count = 1, by = null) {
    const out = [];
    for (let i = 0; i < Math.min(count, MAX_CODES_PER_BATCH); i++) {
        let code;
        do { code = `XF-${group()}-${group()}-${group()}`; } while (db.codes[code]);
        db.codes[code] = { durationMs, createdAt: Date.now(), createdBy: by, usedBy: null, usedAt: null };
        out.push(code);
    }
    save();
    return out;
}

export const unusedCodes = () => Object.entries(db.codes).filter(([, c]) => !c.usedBy).map(([code, c]) => ({ code, ...c }));
export function deleteCode(code) {
    const c = db.codes[normalizeCode(code)];
    if (!c || c.usedBy) return false;
    delete db.codes[normalizeCode(code)];
    save();
    return true;
}

/** تفعيل كود: بيمدّد الاشتراك الحالي لو موجود. يرجع { ok, expires, durationMs } أو { ok:false, reason } */
export function redeem(userId, rawCode, info = {}) {
    const code = normalizeCode(rawCode);
    const c = db.codes[code];
    if (!c) return { ok: false, reason: 'invalid' };
    if (c.usedBy) return { ok: false, reason: 'used' };

    const now = Date.now();
    const cur = db.users[userId];
    const curActive = cur && (cur.expires == null || cur.expires > now);
    let expires;
    if (c.durationMs == null || (curActive && cur.expires == null)) expires = null;
    else expires = (curActive ? cur.expires : now) + c.durationMs;

    c.usedBy = userId;
    c.usedAt = now;
    db.users[userId] = { expires, username: info.username || null, name: info.name || null, activatedAt: now, lastCode: code };
    save();
    return { ok: true, expires, durationMs: c.durationMs };
}

/* ---------- الاشتراكات ---------- */

export function isActive(userId) {
    const u = db.users[userId];
    return !!u && (u.expires == null || u.expires > Date.now());
}

/** الوقت المتبقي بالـ ms، null = دائم، 0 = غير مشترك/منتهي */
export function remaining(userId) {
    const u = db.users[userId];
    if (!u) return 0;
    if (u.expires == null) return null;
    return Math.max(0, u.expires - Date.now());
}

export const activeUsers = () =>
    Object.entries(db.users).filter(([id]) => isActive(id)).map(([id, u]) => ({ id, ...u }));

export function revoke(userId) {
    if (!db.users[userId]) return false;
    delete db.users[userId];
    save();
    return true;
}

export default {
    parseDuration, formatDuration, createCodes, unusedCodes, deleteCode, redeem,
    isActive, remaining, activeUsers, revoke, CODE_RE, normalizeCode, MAX_CODES_PER_BATCH
};
