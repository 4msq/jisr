# دليل إعداد Tailscale بالتفصيل لربط جسر (TAILSCALE_SETUP.md)

هذا الدليل يشرح تثبيت وربط **Tailscale** خطوة بخطوة بالتفصيل الممل، لكي يعمل تطبيق **جسر (Jisr)** بين كمبيوترك وجوالك من أي مكان في العالم (Wi-Fi أو 4G/5G) بعنوان ثابت وآمن ومجاني.

---

## 1. ما هو Tailscale ولماذا نحتاجه؟

- **Tailscale** هو شبكة خاصة افتراضية مشفّرة (Mesh VPN مبنية على WireGuard) تربط أجهزتك الشخصية ببعضها مباشرة.
- **لماذا نحتاجه مع جسر؟**
  - بدون Tailscale، يعمل جسر فقط عندما يكون جوالك وكمبيوترك على نفس شبكة الـ Wi-Fi في المنزل.
  - مع Tailscale، يحصل كمبيوترك على عنوان IP خاص وثابت يبدأ بـ **`100.x.x.x`** (واسم نطاق مثل `my-pc.tailxxxx.ts.net`) لا يتغير، فيتصل جوالك بكمبيوترك من أي مكان في العالم بأمان كامل وتشفير طرف-لطرف.
  - **مجاني تمامًا** للاستخدام الشخصي (حتى 100 جهاز).

---

## 2. إنشاء حساب Tailscale مجاني

1. افتح الرابط: **https://login.tailscale.com/start**
2. سجّل الدخول باستخدام حساب **Google** أو **Microsoft** أو **Apple** (أو GitHub).
3. ⚠️ **ملاحظة حاسمة:** يجب استخدام **نفس الحساب بالضبط** عند تسجيل الدخول على الكمبيوتر وعلى الجوال؛ وإلا لن يرى الجهازان بعضهما.

---

## 3. تثبيت Tailscale على Windows

يمكنك التثبيت بإحدى 3 طرق (اختر الأسهل لك):

### الطريقة أ: عبر الأمر الصامت (PowerShell — مفضلة للذكاء الاصطناعي)
```powershell
winget install --id Tailscale.Tailscale -e --silent --accept-package-agreements --accept-source-agreements
```

### الطريقة ب: من داخل تطبيق جسر مباشرة
- افتح **جسر** ← الصفحة الرئيسية ← بطاقة **«ربط فوري عبر Tailscale»** ← اضغط **«تثبيت Tailscale تلقائيًا»** ووافق على نافذة UAC.

### الطريقة ج: التنزيل اليدوي من الموقع الرسمي
1. افتح https://tailscale.com/download/windows ونزّل المثبّت الرسمي وشغّله.

### تسجيل الدخول والتحقق على Windows:
1. بعد التثبيت، افتح أيقونة **Tailscale** من شريط المهام (بجانب الساعة) واضغط **Log in** (أو نفّذ `& "C:\Program Files\Tailscale\tailscale.exe" up`).
2. ستفتح صفحة المتصفح — اضغط **Connect** لتأكيد ربط جهاز Windows بحسابك.
3. **التحقق من النجاح (PowerShell):**
   ```powershell
   & "C:\Program Files\Tailscale\tailscale.exe" ip -4
   ```
   يجب أن يطبع عنوانًا مثل: `100.75.105.37`.

---

## 4. تثبيت Tailscale على iPhone (iOS)

1. افتح **App Store** وابحث عن **`Tailscale`**.
2. اضغط **تنزيل / تثبيت (Get)** ثم افتح التطبيق.
3. اضغط **Log in** وسجّل الدخول **بنفس الحساب** الذي استخدمته على Windows.
4. سيطلب نظام iOS إذن **«السماح بإضافة إعدادات VPN» (Allow VPN Configurations)** ← اضغط **السماح (Allow)** وأدخل رمز قفل الآيفون أو Face ID.
5. فعّل المفتاح أعلى التطبيق حتى تصبح الحالة **Connected (متصل)**.

---

## 5. تثبيت Tailscale على Android

1. افتح **Google Play Store** وابحث عن **`Tailscale`** وثبّته.
2. افتح التطبيق ← **Log in** بنفس الحساب ← وافق على طلب إضافة اتصال VPN ← فعّل المفتاح حتى يصبح **Connected**.

---

## 6. التحقق من أن الجهازين على نفس الـ tailnet

1. افتح لوحة إدارة Tailscale: **https://login.tailscale.com/admin/machines**
2. تأكد أن كلاً من **جهاز Windows** و**الجوال (iPhone/Android)** يظهران في القائمة وبجانبهما نقطة خضراء (**Connected**) وعنوان يبدأ بـ `100.`.

---

## 7. تفعيل MagicDNS (موصى به)

1. افتح صفحة DNS في لوحة الإدارة: **https://login.tailscale.com/admin/dns**
2. إذا لم يكن **MagicDNS** مفعّلًا، اضغط **Enable MagicDNS**.
3. (اختياري) في أسفل نفس الصفحة يمكنك تفعيل **HTTPS Certificates** إذا أردت أسماء نطاقات `.ts.net` معتمدة.

---

## 8. معرفة رابط جسر عبر Tailscale

بمجرد اتصال Tailscale على Windows، يكتشفه جسر تلقائيًا خلال 15 ثانية ويعرضه في:
- الصفحة الرئيسية في تطبيق جسر (بطاقة **«ربط فوري عبر Tailscale»**).
- رمز **QR** عند الضغط على «ربط جوال جديد».
- استجابة `http://127.0.0.1:3456/api/health` في الحقل `tailscaleUrl`.

**صيغ الرابط:**
- عبر عنوان IP الثابت (HTTPS — موصى به للميكروفون والإشعارات):
  `https://100.x.x.x:3457`
- عبر اسم MagicDNS:
  `https://<اسم-الجهاز>.<tailnet>.ts.net:3457`
- عبر HTTP (للفحص السريع فقط):
  `http://100.x.x.x:3456`

---

## 9. إعدادات مهمة لعمل دائم بدون انقطاع

1. **تعطيل انتهاء صلاحية المفتاح (Disable key expiry) للكمبيوتر:**
   - افتح **https://login.tailscale.com/admin/machines**
   - بجانب جهاز Windows اضغط زر القائمة **`⋯`** ← اختر **Disable key expiry**.
   - هذا يضمن ألا ينقطع الربط تلقائيًا بعد 180 يومًا.
2. **تشغيل Tailscale دائمًا مع الإقلاع (Run unattended):**
   - اضغط بزر الفأرة الأيمن على أيقونة Tailscale في شريط مهام Windows ← **Preferences** ← فعّل **Run unattended** (أو `Start on login`).

---

## 10. استكشاف الأخطاء (Troubleshooting)

| العَرَض | السبب المحتمل | الحل |
|---|---|---|
| الجوال لا يتصل برابط `100.x.x.x` | VPN Tailscale متوقف على الجوال أو مسجّل بحساب مختلف | افتح تطبيق Tailscale على الجوال وتأكد أن المفتاح مفعّل (**Connected**) وأن الحساب مطابق لحساب الكمبيوتر. |
| الكمبيوتر يظهر **Offline** في لوحة الإدارة | Tailscale متوقف على Windows أو الكمبيوتر في وضع السكون | افتح Tailscale من شريط مهام Windows واضغط Connect، وفعّل **Run unattended**. |
| تعارض مع VPN آخر | تشغيل VPN تجاري (مثل NordVPN / ProtonVPN) مع Tailscale على iPhone | أوقف الـ VPN الآخر لأن iOS يسمح باتصال VPN شخصي واحد نشط فقط في نفس الوقت. |
| جدار الحماية (Windows Firewall) يحجب المنفذ `3456` أو `3457` | قواعد جدار الحماية الافتراضية تمنع الاتصالات الواردة عبر واجهة Tailscale | شغّل PowerShell **كمسؤول (Administrator)** ونفّذ الأمر أدناه لفتح المنفذين على شبكة Tailscale. |
| لا يعمل عند التبديل إلى شبكة 5G / بيانات الجوال | افتح الرابط بـ LAN IP (`192.168.x.x`) بدل رابط Tailscale (`100.x.x.x`) | افتح جسر عبر رابط Tailscale الدائم `https://100.x.x.x:3457` وثبّته على الشاشة الرئيسية من ذلك الرابط. |

### أمر فتح المنفذين `3456` و`3457` في جدار حماية Windows (PowerShell كمسؤول):
```powershell
New-NetFirewallRule -DisplayName "Jisr Tailscale HTTP 3456" -Direction Inbound -Protocol TCP -LocalPort 3456 -RemoteAddress 100.64.0.0/10 -Action Allow
New-NetFirewallRule -DisplayName "Jisr Tailscale HTTPS 3457" -Direction Inbound -Protocol TCP -LocalPort 3457 -RemoteAddress 100.64.0.0/10 -Action Allow
```
