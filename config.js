import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
// تحميل .env (بدون مكتبات)
try {
    for (const line of fs.readFileSync(path.join(__dir, '.env'), 'utf-8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
        if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
} catch { /* مفيش .env */ }

// سر الجلسات: من البيئة، وإلا بيتولّد مرة واحدة ويتحفظ في data/
function loadSecret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    const f = path.join(__dir, 'data', 'secret.key');
    try { return fs.readFileSync(f, 'utf-8').trim(); } catch { /* أول تشغيل */ }
    const sec = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, sec, { mode: 0o600 });
    return sec;
}

export default {
    // توكن البوت (تم التغيير حسب الطلب)
    botToken: "",

    // هوية البوت
    botName: "WA Username Checker",

    // المالك (الوحيد المسموح له يستخدم البوت)
    developerUsername: "hnfhh",
    developerId: 0,

    // كود ربط واتساب الثابت (8 خانات تظهر لك وقت الربط)
    waPairingCode: process.env.WA_PAIRING_CODE || "xfour444",

    // أقصى عدد أرقام واتساب يقدر المستخدم يربطها ويفحص بيها في نفس الوقت
    waMaxNumbers: 5,

    // أقصى عدد عمليات فحص شغالة في نفس الوقت (كل واحدة رقم واتساب مختلف)
    waMaxConcurrent: 3,

    // معرّف طلب الفحص الجماعي (20 يوزر في الطلب) المستخدم في «فحص يوزرات بدون ملف»
    waHuntQueryId: "27134626522840286",

    // معرّفات طلبات واتساب الداخلية (ممكن تتغيّر مع تحديثات واتساب — لو الفحص وقف بخطأ control_failed غيّرها)
    waUsernameCheckDocId: "26124072630599518",

    /* ------------------------------------------------------------------ */
    /* إعدادات السرعة — السرعة الأعلى = خطر أعلى من حظر الرقم من واتساب     */
    /* ------------------------------------------------------------------ */
    waBatchSize: 20,                 // عدد اليوزرات في الطلب الواحد لفحص الملف (أقصى 20)
    waBatchDelayMs: 100,             // الفاصل بين كل طلب وطلب (لكل رقم)
    waCheckIntervalMs: 450,          // الفاصل بين اليوزرات لو الفحص الجماعي مش شغال (فحص فردي احتياطي)
    waPauseEvery: 500,              // بعد كام يوزر يستريح البوت (500 ثم استراحة 30 ثانية)
    waPauseMs: 30 * 1000,            // مدة الاستراحة (30 ثانية) — بتظهر على الزر بدون رسائل
    waHuntDelayMs: 100,              // الفاصل بين كل دفعة (20 يوزر) في الفحص بدون ملف
    waConfirmDelayMs: 50,           // تأخير بين فحوصات التأكيد لليوزر "المتاح"

    // ---- إعدادات الموقع ----
    port: Number(process.env.PORT || 8080),
    sessionSecret: loadSecret(),
    adminUsername: String(process.env.ADMIN_USERNAME || "admin").toLowerCase(),
    masterCode: (process.env.MASTER_CODE || "XFOUR4").toUpperCase(),
    masterCodeDuration: process.env.MASTER_CODE_DURATION || "perm",
    adminPassword: process.env.ADMIN_PASSWORD || ""
};
