# WA Hunter — موقع فحص يوزرات واتساب

## الرفع على Google Cloud (3 خطوات)
1. اعمل VM من Compute Engine: نوع `e2-small`، نظام Ubuntu 22.04، وفعّل HTTP/HTTPS (أو افتح منفذ 8080).
2. ارفع محتويات الـ zip على الـ VM (من زر SSH ← Upload File، ثم `unzip`).
3. شغّل:
   ```bash
   bash deploy.sh yourdomain.com      # مع دومين وHTTPS تلقائي
   bash deploy.sh                     # من غير دومين (المنفذ 8080)
   ```
   هيسألك عن اسم وكلمة سر المطوّر، وبيثبّت كل حاجة ويشغّل الموقع (pm2) ويرجع يشتغل لوحده بعد أي ريستارت.

## لوحة المطوّر
ادخل بحساب المطوّر ← تبويب **👑 الأدمن**: إحصائيات حية، إنشاء أكواد، ومنح/إلغاء اشتراك، إيقاف/حذف حسابات، وقف فحص شغال، تغيير كلمة سر أي مستخدم.

## تشغيل محلي
```bash
cp .env.example .env   # عدّل الباسورد
npm install && npm start
```

## Docker
```bash
docker build -t wa-hunter .
docker run -d -p 8080:8080 -v wa-data:/app/data --env-file .env wa-hunter
```

## ملاحظات
- مجلد `data/` فيه الحسابات والاشتراكات وجلسات واتساب: خد منه نسخة احتياطية دورية.
- لو الفحص وقف بـ `control_failed` حدّث `waUsernameCheckDocId` في `config.js`.
- `/healthz` للتأكد إن السيرفر شغال.

## النشر على GitHub Pages + سيرفر (Render)
الواجهة (`public/index.html`) على GitHub Pages، والبوت (الـ backend) على Render أو Railway لأن GitHub Pages ما بيشغّلش Node.

1. **السيرفر (Render):** New → Web Service → وصّل المستودع (أو ارفع الكود)، Runtime = Docker. أضف Persistent Disk على المسار `/app/data` عشان الحسابات والجلسات ما تتمسحش.
2. **Environment Variables:** `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `MASTER_CODE`, `TG_USERNAME`, و:
   `CORS_ORIGINS=https://<اسمك>.github.io`
3. **الواجهة:** في `index.html` غيّر `YOUR-SERVICE.onrender.com` لعنوان السيرفر اللي طلع لك.
4. ارفع `index.html` على مستودع GitHub Pages (مثلاً `XFOUR4`) وفعّل Pages من Settings ← Pages.
5. **ملحوظة:** الكوكي بتتبعت بين دومينين، فبعض المتصفحات بتحظرها (خصوصاً مع إعدادات حظر الكوكيز التالتة). لو الدخول ما بيفضلش، الحل إن الواجهة تتفتح من رابط السيرفر نفسه.
