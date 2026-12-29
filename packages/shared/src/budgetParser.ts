import { round2, type ExpenseNecessity } from './budget.js';

export type PaymentIngestSource = 'apple_pay' | 'bank_sms' | 'shortcut' | 'paste';

export interface ParsedPaymentResult {
  accepted: boolean;
  ignoreReason?: string;
  amount: number;
  currency: string;
  merchant: string;
  category: string;
  necessity: ExpenseNecessity;
  walletHint: string | null;
  cardLast4: string | null;
  source: PaymentIngestSource;
  fingerprint: string;
}

const ARABIC_DIGITS: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

export function normalizeDigits(input: string): string {
  return input
    .replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_DIGITS[ch] ?? ch)
    .replace(/٬/g, ',')
    .replace(/٫/g, '.');
}

export function parseLooseAmount(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return round2(raw);
  }
  if (typeof raw !== 'string') return null;
  const norm = normalizeDigits(raw).trim();
  const m = norm.match(/(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/);
  if (!m) return null;
  const val = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(val) || val <= 0) return null;
  return round2(val);
}

const IGNORE_OTP_RE =
  /(?:رمز\s*التحقق|كود\s*التحقق|رمز\s*التفعيل|كلمة\s*المرور\s*المؤقتة|لا\s*تشارك\s*الرمز|verification\s*code|one[\s-]?time\s*password|\botp\b|passcode)/i;

const IGNORE_DECLINED_RE =
  /(?:عملية\s*مرفوضة|تم\s*رفض|رصيد\s*غير\s*كاف|فشل\s*العملية|غير\s*مكتملة|ملغاة|declined|insufficient\s*funds|rejected|failed\s*transaction|reversed|refunded|تم\s*استرجاع|استرداد)/i;

const IGNORE_INCOME_RE =
  /(?:تم\s*إيداع|ايداع\s*مبلغ|تم\s*استلام|حوالة\s*واردة|راتب\s*شهري|إيداع\s*راتب|تم\s*إضافة\s*مبلغ|credited\s*to\s*your|salary\s*credited|incoming\s*transfer|deposit\s*of)/i;

const EXPENSE_SIGNAL_RE =
  /(?:شراء|خصم|تم\s*خصم|سحب|دفع|سداد|حوالة\s*صادرة|نقاط\s*البيع|مدى|apple\s*pay|purchase|pos|debited|paid|payment|spent|charged|withdrawn)/i;

const CATEGORY_RULES: Array<{ re: RegExp; category: string; necessity: ExpenseNecessity }> = [
  {
    re: /(?:ستاربكس|بارنز|بارن\s*كافيه|كيان|هاف\s*مليون|دانكن|دوز|تيم\s*هورتنز|كوستا|كاريبو|قهوة|قهوه|كوفي|مقهى|كافيه|starbucks|barns|half\s*million|dunkin|tim\s*hortons|costa|coffee|cafe|roastery|espresso)/i,
    category: 'مقاهي',
    necessity: 'unnecessary',
  },
  {
    re: /(?:هنقرستيشن|هنقر|جاهز|كيتا|مرسول|تويو|ذا\s*شيفز|نينجا|طلبات|توصيل|hungerstation|jahez|keeta|mrsool|toyou|the\s*chefz|talabat|deliveroo|uber\s*eats)/i,
    category: 'توصيل',
    necessity: 'unnecessary',
  },
  {
    re: /(?:بقالة|بنده|بندة|العثيم|الدانوب|التميمي|لولو|كارفور|بن\s*داود|مانويل|سوبرماركت|تموينات|هايبر|صيدلية|النهدي|الدواء|وايتس|مستشفى|عيادة|طبيب|panda|othaim|danube|tamimi|lulu|carrefour|nahdi|aldawaa|pharmacy|supermarket|grocery|clinic|hospital)/i,
    category: 'تموين وصحة',
    necessity: 'essential',
  },
  {
    re: /(?:بنزين|محطة|أرامكو|ارامكو|الدريس|ساسكو|بترومين|نفط|أوبر|اوبر|كريم|مواقف|تأمين|مرور|فحص|aramco|aldrees|sasco|petromin|fuel|gas\s*station|uber|careem|parking)/i,
    category: 'مواصلات',
    necessity: 'essential',
  },
  {
    re: /(?:سداد|كهرباء|المياه|مياه|موبايلي|زين|سلام|ليبارا|فيرجن|اتصالات|فاتورة|إيجار|ايجار|أقساط|قسط|stc\s*bill|mobily|zain|electricity|water|sadad|rent|telecom)/i,
    category: 'فواتير والتزامات',
    necessity: 'essential',
  },
  {
    re: /(?:البيك|ماكدونالدز|ماك|كنتاكي|هرفي|كودو|شاورمر|برقر|برجر|بيتزا|دومينوز|شاورما|مطعم|بوفيه|فطور|غداء|عشاء|albaik|mcdonald|kfc|herfy|kudu|shawarmer|burger|pizza|domino|restaurant|grill|shawarma)/i,
    category: 'مطاعم',
    necessity: 'optional',
  },
  {
    re: /(?:ستيم|بلايستيشن|إكسبوكس|اكس\s*بوكس|نتفلكس|شاهد|سبوتيفاي|تيك\s*توك|روبلوكس|سينما|فوكس|موفي|لعبة|شحن|steam|playstation|psn|xbox|netflix|shahid|spotify|cinema|vox|muvi|roblox|valorant|riot|epic\s*games)/i,
    category: 'ترفيه وألعاب',
    necessity: 'unnecessary',
  },
  {
    re: /(?:أمازون|امازون|نون|شي\s*إن|شي\s*ان|جرير|إكسترا|اكسترا|نمشي|زارا|إيكيا|ايكيا|أبل|ابل|amazon|noon|shein|jarir|extra|namshi|zara|ikea|apple\.com)/i,
    category: 'تسوق',
    necessity: 'optional',
  },
];

export function classifyMerchant(merchant: string, rawContext = ''): { category: string; necessity: ExpenseNecessity } {
  const hay = `${merchant} ${rawContext}`;
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(hay)) {
      return { category: rule.category, necessity: rule.necessity };
    }
  }
  return { category: 'عام', necessity: 'optional' };
}

function detectWalletHint(text: string, sender = '', cardName = ''): { walletHint: string | null; cardLast4: string | null } {
  const combined = normalizeDigits(`${cardName} ${sender} ${text}`);

  // Extract card last 4 digits (e.g., بطاقة: 4821, By: 4821, *4821, xxxx4821, نهاية 4821, or cardName "AlRajhi mada 4821")
  let cardLast4: string | null = null;
  const cardMatch =
    combined.match(/(?:بطاقة|بطاقه|البطاقة|حساب|card|by|ending|نهاية|تنتهي\s*بـ?)[\s:*-]*(?:x+|\*+)?(\d{4})\b/i) ||
    combined.match(/(?:\*{2,}|x{2,})(\d{4})\b/i) ||
    (cardName ? normalizeDigits(cardName).match(/\b(\d{4})\b/) : null);
  if (cardMatch && !/^20[23]\d$/.test(cardMatch[1])) {
    cardLast4 = cardMatch[1];
  }

  // Detect specific wallet / bank brand
  const brandRules: Array<[RegExp, string]> = [
    [/stc\s*pay|اس\s*تي\s*سي\s*باي/i, 'STC Pay'],
    [/urpay|يور\s*باي/i, 'Urpay'],
    [/barq|برق/i, 'Barq'],
    [/tiqmo|تيكمو/i, 'Tiqmo'],
    [/d360/i, 'D360'],
    [/tamara|تمارا/i, 'تمارا'],
    [/tabby|تابي/i, 'تابي'],
    [/apple\s*pay|أبل\s*باي|ابل\s*باي/i, 'Apple Pay'],
    [/الراجحي|alrajhi|rajhi/i, 'الراجحي'],
    [/الأهلي|الاهلي|alahli|\bsnb\b/i, 'الأهلي'],
    [/الإنماء|الانماء|alinma/i, 'الإنماء'],
    [/الرياض|riyad/i, 'الرياض'],
    [/الأول|الاول|\bsab\b|\bsabb\b/i, 'الأول'],
    [/البلاد|albilad/i, 'البلاد'],
    [/الجزيرة|aljazira/i, 'الجزيرة'],
    [/مدى|mada/i, 'مدى'],
  ];

  // Prefer explicit cardName from Apple Pay if provided
  const cleanCardName = cardName.trim();
  if (cleanCardName) {
    for (const [re, label] of brandRules) {
      if (re.test(cleanCardName)) {
        return { walletHint: label, cardLast4 };
      }
    }
    return { walletHint: cleanCardName, cardLast4 };
  }

  for (const [re, label] of brandRules) {
    if (re.test(combined)) {
      return { walletHint: label, cardLast4 };
    }
  }
  return { walletHint: null, cardLast4 };
}

function extractAmountFromText(text: string): { amount: number; currency: string } | null {
  const norm = normalizeDigits(text);

  // Pattern 1: Explicit Arabic/English label before amount ("مبلغ: 45.50 SAR" or "Amount: SAR 45.50" or "بمبلغ 35 ريال")
  const labeledPatterns = [
    /(?:بمبلغ|المبلغ|مبلغ|خصم|قيمة|amount|amt|total|of|paid|spent)\s*[:：]?\s*(?:sar|ر\.?س\.?|ريال|usd|\$)?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(sar|ر\.?س\.?|ريال|usd|\$)?/i,
    /(?:sar|ر\.?س\.?)\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i,
    /(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(sar|ر\.?س\.?|ريال(?:\s*سعودي)?)/i,
  ];

  for (const re of labeledPatterns) {
    const m = norm.match(re);
    if (m) {
      const numStr = m[1];
      const val = Number(numStr.replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0 && val < 5_000_000) {
        const curRaw = (m[2] || '').toLowerCase();
        const currency = curRaw.includes('usd') || curRaw.includes('$') ? 'USD' : 'ر.س';
        return { amount: round2(val), currency };
      }
    }
  }
  return null;
}

function extractMerchantFromText(text: string): string {
  const norm = normalizeDigits(text).replace(/\r/g, '\n');

  const merchantPatterns = [
    /(?:لدى|التاجر|الجهة|المتجر|اسم\s*التاجر|من\s*متجر)\s*[:：]?\s*([^\n،,;|]+?)(?=\s+(?:بتاريخ|في\s*\d|ببطاقة|بطاقة|الرصيد|الباقي|متبقي|المبلغ|مبلغ|عبر|بواسطة|تاريخ|الساعة|SAR|ر\.س)|$|\n)/i,
    /(?:في)\s*[:：]?\s*([^\n،,;|]{2,45}?)(?=\s+(?:بتاريخ|بمبلغ|مبلغ|ببطاقة|بطاقة|الرصيد|عبر|الساعة|\d{2}[:/]\d{2}|SAR|ر\.س)|$|\n)/i,
    /(?:^|[\n\s])(?:at|merchant|to|pos\s*at)\s*[:：]?\s*([^\n,;|]+?)(?=\s+(?:via|using|through|with|on|date|bal|balance|card|by|sar|amount|\d{4}-\d{2}|\d{2}\/\d{2})|$|\n)/i,
  ];

  for (const re of merchantPatterns) {
    const m = norm.match(re);
    if (m && m[1]) {
      const cleaned = m[1]
        .replace(/^(?:نقاط\s*البيع|انترنت|الإنترنت|عبر|تطبيق|متجر)\s+/i, '')
        .replace(/[\s:؛،,.-]+$/g, '')
        .trim();
      if (cleaned.length >= 2 && !/^\d{4,}$/.test(cleaned) && !/^(?:الراجحي|الأهلي|الإنماء|مدى)$/i.test(cleaned)) {
        return cleaned.slice(0, 64);
      }
    }
  }

  return 'عملية دفع تلقائية';
}

export function buildPaymentFingerprint(amount: number, merchant: string, nowMs = Date.now()): string {
  // 3-minute rolling bucket so Apple Pay + Bank SMS for the exact same purchase share a fingerprint!
  const bucket = Math.floor(nowMs / (3 * 60 * 1000));
  const cleanMerch = merchant
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[^a-z0-9\u0621-\u064A]/g, '')
    .slice(0, 18);
  return `${round2(amount).toFixed(2)}|${cleanMerch || 'pay'}|${bucket}`;
}

export function parsePaymentPayload(
  input: {
    amount?: number | string;
    merchant?: string;
    cardName?: string;
    currency?: string;
    rawText?: string;
    sender?: string;
    source?: PaymentIngestSource;
  },
  nowMs = Date.now()
): ParsedPaymentResult {
  const source: PaymentIngestSource =
    input.source || (input.amount !== undefined && input.merchant ? 'apple_pay' : 'bank_sms');

  // Case 1: Structured Apple Pay Transaction Automation (merchant + amount directly from iOS Wallet!)
  const structuredAmount = parseLooseAmount(input.amount);
  const structuredMerchant = (input.merchant || '').trim();
  if (structuredAmount !== null && structuredMerchant) {
    const { walletHint, cardLast4 } = detectWalletHint(
      input.rawText || '',
      input.sender || '',
      input.cardName || 'Apple Pay'
    );
    const { category, necessity } = classifyMerchant(structuredMerchant, input.rawText || '');
    return {
      accepted: true,
      amount: structuredAmount,
      currency: input.currency?.trim() || 'ر.س',
      merchant: structuredMerchant.slice(0, 80),
      category,
      necessity,
      walletHint: walletHint || 'Apple Pay',
      cardLast4,
      source: input.source || 'apple_pay',
      fingerprint: buildPaymentFingerprint(structuredAmount, structuredMerchant, nowMs),
    };
  }

  // Case 2: Raw Bank SMS / Notification / Pasted Receipt Text
  const rawText = (input.rawText || '').trim();
  if (!rawText) {
    return {
      accepted: false,
      ignoreReason: 'لا يوجد نص أو مبلغ للتحليل',
      amount: 0,
      currency: 'ر.س',
      merchant: '',
      category: 'عام',
      necessity: 'optional',
      walletHint: null,
      cardLast4: null,
      source,
      fingerprint: '',
    };
  }

  if (IGNORE_OTP_RE.test(rawText)) {
    return {
      accepted: false,
      ignoreReason: 'رسالة رمز تحقق (OTP) — تم تجاهلها تلقائيًا',
      amount: 0,
      currency: 'ر.س',
      merchant: '',
      category: 'عام',
      necessity: 'optional',
      walletHint: null,
      cardLast4: null,
      source,
      fingerprint: '',
    };
  }

  if (IGNORE_DECLINED_RE.test(rawText)) {
    return {
      accepted: false,
      ignoreReason: 'عملية مرفوضة أو مستردة — لم تُخصم من ميزانيتك',
      amount: 0,
      currency: 'ر.س',
      merchant: '',
      category: 'عام',
      necessity: 'optional',
      walletHint: null,
      cardLast4: null,
      source,
      fingerprint: '',
    };
  }

  if (IGNORE_INCOME_RE.test(rawText) && !EXPENSE_SIGNAL_RE.test(rawText)) {
    return {
      accepted: false,
      ignoreReason: 'عملية إيداع/دخل وليست مصروفًا — تم تجاهلها من الخصم اليومي',
      amount: 0,
      currency: 'ر.س',
      merchant: '',
      category: 'عام',
      necessity: 'optional',
      walletHint: null,
      cardLast4: null,
      source,
      fingerprint: '',
    };
  }

  const amt = extractAmountFromText(rawText);
  if (!amt) {
    return {
      accepted: false,
      ignoreReason: 'لم يُعثر على مبلغ مالي واضح في الرسالة',
      amount: 0,
      currency: 'ر.س',
      merchant: '',
      category: 'عام',
      necessity: 'optional',
      walletHint: null,
      cardLast4: null,
      source,
      fingerprint: '',
    };
  }

  const merchant = structuredMerchant || extractMerchantFromText(rawText);
  const { walletHint, cardLast4 } = detectWalletHint(rawText, input.sender || '', input.cardName || '');
  const { category, necessity } = classifyMerchant(merchant, rawText);

  return {
    accepted: true,
    amount: amt.amount,
    currency: input.currency?.trim() || amt.currency,
    merchant,
    category,
    necessity,
    walletHint,
    cardLast4,
    source,
    fingerprint: buildPaymentFingerprint(amt.amount, merchant, nowMs),
  };
}

export interface BudgetDeductionNotice {
  title: string;
  body: string;
  fullText: string;
}

function fmtSignedAmount(n: number): string {
  const r = round2(n);
  if (Object.is(r, -0) || r === 0) return '0';
  return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/\.?0+$/, '');
}

/**
 * Formats the exact instant Arabic message from Jisr whenever money is spent,
 * clearly showing positive remaining, exact 0, or negative deficit deducted from tomorrow.
 */
export function formatBudgetDeductionNotice(params: {
  amount: number;
  merchant: string;
  todayRemaining: number;
  tomorrowProjectedBudget: number;
  walletName?: string | null;
  currency?: string;
}): BudgetDeductionNotice {
  const cur = params.currency || 'ر.س';
  const amtStr = fmtSignedAmount(params.amount);
  const rem = round2(params.todayRemaining);
  const remStr = fmtSignedAmount(rem);
  const tomStr = fmtSignedAmount(params.tomorrowProjectedBudget);
  const walletPart = params.walletName ? ` (${params.walletName})` : '';

  const title = `جسر · تم خصم ${amtStr} ${cur} من الميزانية اليومية`;
  let remainingClause: string;
  if (rem > 0) {
    remainingClause = `باقي لك اليوم: ${remStr} ${cur}`;
  } else if (rem === 0) {
    remainingClause = `باقي لك اليوم: 0 ${cur} (اكتملت ميزانية اليوم)`;
  } else {
    const overStr = fmtSignedAmount(Math.abs(rem));
    remainingClause = `باقي لك اليوم: ${remStr} ${cur} (تجاوزت بـ ${overStr} ${cur} وسُحبت من بكرة)`;
  }

  const body = `${params.merchant}${walletPart} · ${remainingClause} · ميزانية بكرة: ${tomStr} ${cur}`;
  return {
    title,
    body,
    fullText: `${title}\n${body}`,
  };
}
