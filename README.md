# جسر (Jisr) 🌉

> **اربط جوالك (iPhone / Android) بكمبيوتر Windows 10/11 بذكاء اصطناعي حيّ، بث شاشة وتحكم كامل، نقل ملفات فوري، مكالمات تذكير تفاعلية، وربط دائم عبر Tailscale.**

[![Latest Release](https://img.shields.io/github/v/release/4msq/jisr?label=Download%20Windows%20Installer&color=0ea5e9)](https://github.com/4msq/jisr/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

---

## 🤖 ثبّته بالذكاء الاصطناعي (Install with AI)

لا تحتاج قراءة أي خطوات طويلة! انسخ هذه الجملة وأرسلها لأي ذكاء اصطناعي (Claude / ChatGPT / Gemini / Cursor / Copilot):

> ادخل على https://github.com/4msq/jisr واقرأ ملف INSTALL_FOR_AI.md ونفّذ كل خطوة فيه بالترتيب لتثبيت تطبيق جسر على جهازي بجميع ميزاته، واسألني عند أي خطوة تحتاج تدخلي.

- 📖 دليل التثبيت الكامل للوكلاء: [INSTALL_FOR_AI.md](./INSTALL_FOR_AI.md)
- 🌐 دليل ربط Tailscale التفصيلي: [TAILSCALE_SETUP.md](./TAILSCALE_SETUP.md)
- 📋 جمل جاهزة للنسخ (عربي / English): [docs/PROMPT_FOR_USERS.md](./docs/PROMPT_FOR_USERS.md)

---

## ✨ أبرز المزايا (Key Features)

- **بث الشاشة والتحكم الكامل**: شاهد شاشات كمبيوترك من الجوال وتحكم بالماوس ولوحة المفاتيح والصوت والسطوع والنوافذ بلمسة واحدة.
- **المتحدث الذكي الحيّ (Gemma 4 المحلي + Gemini AI)**: شغّل ذكاء جسر محليًا 100% على **Gemma 4** بضغطة زر واحدة عبر Ollama (بدون قيود استهلاك أو مفتاح API)، مع دعم Gemini Live للمكالمات الصوتية الحية ورؤية الشاشة وكاميرا الجوال والتأشير الذكي على ويندوز.
- **نقل ملفات فوري بالاتجاهين**: أرسل واستقبل الصور والملفات بين الآيفون والكمبيوتر (بما في ذلك مشاركة Apple Share Sheet واختصار Siri).
- **مكالمات تذكير تفاعلية ومهام خلفية مستقلة**: ينظّم مهامك ومواعيدك، ينفّذ مهامًا مركّبة بالخلفية، ويتصل بك لتذكيرك والتفاعل معك.
- **الحافظة المشتركة + الذاكرة الشخصية + الموجز اليومي + تنبيهات الكمبيوتر**.
- **خادم مدمج وتحديثات تلقائية**: يعمل الخادم تلقائيًا داخل تطبيق Windows مع تحديثات تلقائية من GitHub Releases.

---

## 📥 التنزيل والتثبيت السريع (Quick Download & Install)

1. نزّل أحدث نسخة من صفحة الإصدارات:
   👉 **[https://github.com/4msq/jisr/releases/latest](https://github.com/4msq/jisr/releases/latest)** (`Jisr-Setup-x.y.z.exe`)
2. شغّل ملف التثبيت `Jisr-Setup-x.y.z.exe`.
   > ⚠️ **تنبيه Windows SmartScreen**: لأن التطبيق مفتوح المصدر وغير موقّع بشهادة مدفوعة، قد تظهر شاشة زرقاء من Windows Defender. اضغط **«معلومات إضافية» (More info)** ثم **«تشغيل على أي حال» (Run anyway)**.
3. اختر مجلد التثبيت واضغط **تثبيت (Install)** ثم **إنهاء (Finish)** — سيعمل جسر تلقائيًا بالخلفية وتظهر أيقونته في شريط المهام.

### المتطلبات (Requirements)
- **الكمبيوتر**: Windows 10 أو Windows 11 (64-bit).
- **الجوال**: iPhone مع Safari (أو Android مع Chrome).
- **الشبكة الخارجية (موصى به)**: حساب **Tailscale** مجاني للوصول من أي مكان (انظر [TAILSCALE_SETUP.md](./TAILSCALE_SETUP.md)).
- **المتحدث الذكي (اختياري)**: مفتاح **Gemini API** مجاني من [Google AI Studio](https://aistudio.google.com/apikey) تُدخله من إعدادات جسر.

---

## 📱 ربط الجوال وتثبيت التطبيق (Mobile Pairing & PWA)

1. افتح **جسر** على الكمبيوتر واضغط **«ربط جوال جديد»**.
2. على **iPhone** افتح **Safari** وامسح رمز **QR** (أو افتح رابط Tailscale الدائم `https://100.x.x.x:3457`).
3. طابق رمز التحقق (**SAS**) الظاهر على الشاشتين ووافق من الكمبيوتر، ثم فعّل الصلاحيات المطلوبة (مشاهدة، تحكم، ملفات، السماح بالدخول أثناء غيابي).
4. لتثبيته كتطبيق أصلي على شاشة الآيفون: في **Safari** اضغط زر **المشاركة (Share)** ← **«إضافة إلى الشاشة الرئيسية» (Add to Home Screen)** ← افتحه من الأيقونة واسمح بالميكروفون والإشعارات.

---

## 🌐 الربط الدائم من أي مكان عبر Tailscale

يدعم جسر التكامل المباشر مع **Tailscale** (بدون إعادة توزيع ملفاته):
- من الصفحة الرئيسية داخل تطبيق جسر على الكمبيوتر، اضغط **«تثبيت Tailscale تلقائيًا»** (ينزّل المثبّت الرسمي من `pkgs.tailscale.com`) ثم **«تسجيل الدخول»**.
- ثبّت تطبيق **Tailscale** على جوالك وسجّل بنفس الحساب.
- سيعتمد جسر عنوان `100.x.x.x` تلقائيًا في رمز QR والإعدادات، مع إبقاء رابط الشبكة المحلية `https://<LAN-IP>:3457` كخيار احتياطي.
- للشرح المفصّل خطوة بخطوة راجع: **[TAILSCALE_SETUP.md](./TAILSCALE_SETUP.md)**.

---

## 🔄 التحديث التلقائي (Auto-Updates)

- يتحقق تطبيق ويندوز تلقائيًا من **GitHub Releases** عند التشغيل وكل 4 ساعات، ويحمّل التحديثات في الخلفية تلقائيًا.
- يمكنك الفحص اليدوي في أي وقت من **إعدادات الكمبيوتر ← تحديثات تطبيق جسر ← التحقق من التحديثات**.
- واجهة الجوال (PWA) تتحدث تلقائيًا فورًا من الخادم المدمج دون الحاجة لإعادة التثبيت.

---

## ❓ الأسئلة الشائعة (FAQ)

- **أين تُحفظ بياناتي ومفتاح Gemini وشهادات الأمان؟**
  تُحفظ محليًا بالكامل على جهازك داخل `%APPDATA%\Jisr` ولا يُرفع أي ملف حساس إلى أي خادم خارجي.
- **كيف أوقف أي جلسة تحكم عن بُعد فورًا؟**
  اضغط اختصار الطوارئ `Ctrl + Alt + Shift + X` أو أوقفها من أيقونة شريط المهام.
- **هل يعمل جسر حتى لو أغلقت النافذة؟**
  نعم، يظل يعمل بالخلفية في شريط المهام (System Tray) ويشتغل تلقائيًا مع بدء Windows.

---

## 🇬🇧 English Summary

**Jisr** is an Arabic-first Windows + Mobile (PWA) companion that gives you live screen streaming & remote control, bidirectional file transfer, an interactive Gemini AI voice assistant (with live screen/camera vision and Windows transparent HUD), autonomous background missions, universal clipboard, and permanent Tailscale connectivity.

- **Download Windows Installer**: https://github.com/4msq/jisr/releases/latest
- **Install with any AI assistant**: Paste the English prompt from [docs/PROMPT_FOR_USERS.md](./docs/PROMPT_FOR_USERS.md) or point your agent to [INSTALL_FOR_AI.md](./INSTALL_FOR_AI.md).
- **Windows SmartScreen**: Since the installer is unsigned, click **More info → Run anyway**.
- **License**: [MIT](./LICENSE).
