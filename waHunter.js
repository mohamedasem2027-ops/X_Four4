// محرك «فحص يوزرات بدون ملف»: يولّد يوزرات عشوائية بطول محدد ويفحصها دفعات (20 يوزر في الطلب).
// بيستخدم نفس جلسة واتساب المربوطة في waChecker.js (ربط واحد يكفي للقسمين).

import config from './config.js';
import wa, { CONFIRM_DELAY_MS, checkBatch, buildBatchNode, parseBatchResponse, isRateLimit, isTransient, waitOpen } from './waChecker.js';

export { checkBatch, buildBatchNode, parseBatchResponse };

export const BATCH_SIZE = 20;
export const BATCH_DELAY_MS = Number(config.waHuntDelayMs || 600);
export const MAX_ROUNDS = 500;
export const MAX_TARGET = 200;

export const LENGTHS = { 3: 'ثلاثي', 4: 'رباعي', 5: 'خماسي', 6: 'سداسي', 7: 'سباعي', 8: 'ثماني' };
/** اسم الأمر ← الطول (يقبل الشرطة والشرطة السفلية) */
export const LENGTH_COMMANDS = Object.fromEntries(
    Object.entries(LENGTHS).flatMap(([len, name]) => [[`يوزر-${name}`, Number(len)], [`يوزر_${name}`, Number(len)]])
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** أول خانة حرف دايماً (يوزر واتساب لازم يحتوي حرف) */
export function generateRandomUsername(len) {
    let out = LETTERS[Math.floor(Math.random() * LETTERS.length)];
    for (let i = 1; i < len; i++) out += CHARS[Math.floor(Math.random() * CHARS.length)];
    return out;
}

export function generateBatch(len, size = BATCH_SIZE) {
    const set = new Set();
    while (set.size < size) set.add(generateRandomUsername(len));
    return [...set];
}


async function abortableSleep(hunt, ms) {
    const end = Date.now() + ms;
    while (hunt.active && Date.now() < end) await sleep(Math.min(250, end - Date.now()));
}

export const isHunting = (userId) => wa.userRuntimes(userId).some((rt) => rt.hunt?.active);

export function stopHunt(userId) {
    for (const rt of wa.userRuntimes(userId)) if (rt.hunt) rt.hunt.active = false;
}

/**
 * يصيد يوزرات لحد الهدف أو الحد الأقصى للمحاولات، على كل الأرقام المتصلة **في وقت واحد**
 * (كل رقم عامل مستقل، والنتايج مشتركة). ما بيرميش أخطاء أبداً.
 * hooks: onFound(names, remaining) · onDone(hunt, reason)
 * reason: finished | stopped | rate_limit | disconnected | error | busy | expired
 */
export async function runHunt(userId, { len, target, list }, hooks = {}, stillAllowed = () => true) {
    const useList = Array.isArray(list) && list.length > 0;   // وضع «برو من ملف»: يفحص اليوزرات اللي إنت بعتها بدل التوليد العشوائي
    if (useList) target = list.length;
    let cursor = 0;
    const leftover = [];                                       // دفعات رجعت من رقم وقع عشان رقم تاني يكملها
    const takeBatch = () => {
        if (leftover.length) return leftover.shift();
        if (cursor >= list.length) return [];
        const b = list.slice(cursor, cursor + BATCH_SIZE); cursor += b.length; return b;
    };
    const listDone = () => useList && cursor >= list.length && !leftover.length;
    const hunt = { active: true, len, target, total: useList ? list.length : null, found: [], tried: 0, rounds: 0, startedAt: Date.now(), numbers: 0 };
    const call = (name, ...args) => {
        try {
            const r = hooks[name]?.(...args);
            if (r && typeof r.catch === 'function') r.catch(() => {});
        } catch { /* hook تالف */ }
    };

    const keys = wa.activeKeys(userId);
    if (!keys.length) { await hooks.onDone?.(hunt, 'disconnected'); return hunt; }
    const free = keys.filter((k) => !wa.getRuntime(k)?.running);
    if (!free.length) { await hooks.onDone?.(hunt, 'busy'); return hunt; } // فحص ملف شغال على الأرقام

    const rts = free.map((k) => wa.getRuntime(k));
    hunt.numbers = rts.length;
    for (const rt of rts) { rt.running = true; rt.hunt = hunt; clearTimeout(rt.idleTimer); }

    const reasons = [];   // أسباب توقف كل رقم لو وقف قبل الهدف
    let expired = false;
    const maxRounds = useList ? Infinity : MAX_ROUNDS * rts.length;

    const worker = async (rt) => {
        let failures = 0;
        let limitHits = 0;
        let batch = null;
        try {
            while (hunt.rounds < maxRounds) {
                if (!hunt.active || hunt.found.length >= target) return;
                if (!stillAllowed()) { expired = true; return; }
                // انقطاع مؤقت (إعادة اتصال تلقائية): نستنى الاتصال يرجع بدل ما الرقم يخرج من الصيد
                if (rt.state !== 'open' && !(await waitOpen(rt, 60 * 1000))) { reasons.push('disconnected'); return; }

                hunt.rounds++;
                const startedAt = Date.now();
                if (!batch) batch = useList ? takeBatch() : generateBatch(len);
                if (!batch.length) return;   // الملف خلص

                try {
                    const available = await checkBatch(rt.sock, batch);
                    hunt.tried += batch.length;
                    batch = null;
                    call('onProgress', hunt);
                    failures = 0;
                    limitHits = 0;

                    if (available.length) {
                        // تأكيد ثلاثي مشترك مع فحص الملفات
                        const { confirmed } = await wa.confirmCandidates(rt.sock, available);
                        const fresh = confirmed.filter((u) => !hunt.found.includes(u));
                        if (fresh.length) {
                            hunt.found.push(...fresh);
                            call('onFound', fresh, Math.max(0, target - hunt.found.length));
                        }
                    }
                } catch (e) {
                    if (isRateLimit(e)) {
                        // نهدّي ونعيد بنفس جدول الفحص بالملفات (2 ← 4 ← 8 … ث)، ومانوقفش الرقم من أول مرة
                        if (++limitHits > 8) { reasons.push('rate_limit'); hunt.lastError = String(e?.message || e).slice(0, 200); return; }
                        await abortableSleep(hunt, Math.min(2 * 2 ** (limitHits - 1), 60) * 1000);
                        continue;
                    }
                    if (isTransient(e) || rt.state !== 'open') {
                        if (++failures >= 6) { reasons.push('disconnected'); return; }
                        await abortableSleep(hunt, 3000);
                        continue;
                    }
                    console.error('Hunt Error:', e.message);
                    if (++failures >= 5) { reasons.push('error'); hunt.lastError = e.message; return; }
                }

                await abortableSleep(hunt, Math.max(0, BATCH_DELAY_MS - (Date.now() - startedAt)));
            }
        } catch (e) {
            console.error('wa hunt error:', e);
            hunt.lastError = e?.message;
            reasons.push('error');
        } finally {
            if (useList && batch?.length) leftover.push(batch);   // دفعة ماتفحصتش: نسيبها لرقم تاني
        }
    };

    await Promise.all(rts.map(worker));

    let reason;
    if (hunt.found.length >= target || hunt.rounds >= maxRounds || listDone()) reason = 'finished';
    else if (expired) reason = 'expired';
    else if (!hunt.active) reason = 'stopped';
    else reason = reasons[0] || 'error';

    hunt.active = false;
    free.forEach((k, i) => { rts[i].running = false; wa.touchIdle(k); });
    try { await hooks.onDone?.(hunt, reason); } catch { /* ما نوقعش البوت */ }
    return hunt;
}

export default { LENGTHS, LENGTH_COMMANDS, MAX_TARGET, generateBatch, runHunt, stopHunt, isHunting, checkBatch };
