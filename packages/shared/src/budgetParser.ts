import { round2, type ExpenseNecessity } from './budget.js';

export type PaymentIngestSource = 'apple_pay' | 'bank_sms' | 'shortcut' | 'paste';
export type PaymentDirection = 'expense' | 'transfer_out' | 'transfer_in';

export interface ParsedPaymentResult {
  accepted: boolean;
  ignoreReason?: string;
  direction: PaymentDirection;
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

const TRANSFER_IN_RE =
  /(?:حوالة\s*واردة|تحويل\s*وارد|تم\s*استلام|استلمت\s*حوالة|وصلتك\s*حوالة|تم\s*إيداع|ايداع\s*مبلغ|تم\s*إضافة\s*مبلغ|أضيف\s*لحسابك|اضيف\s*لحسابك|إلى\s*حسابك|الى\s*حسابك|incoming\s*transfer|received\s*(?:a\s*)?(?:transfer|payment|sar|amount)|credited\s*to\s*your|salary\s*credited|deposit\s*of)/i;

const TRANSFER_OUT_RE =
  /(?:حوالة\s*صادرة|تحويل\s*صادر|تم\s*تحويل|حوّلت|حولت|تم\s*إرسال\s*حوالة|ارسال\s*حوالة|حوالة\s*محلية|حوالة\s*سريعة|outgoing\s*transfer|transfer\s*to|transferred\s*(?:sar|to|\d)|sent\s*(?:sar|to|\d))/i;

const EXPENSE_SIGNAL_RE =
  /(?:شراء|خصم|تم\s*خصم|سحب|دفع|سداد|نقاط\s*البيع|مدى|apple\s*pay|purchase|pos|debited|paid|payment|spent|charged|withdrawn)/i;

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
    combined.match(/(?:\*+|x{2,})(\d{4})\b/i) ||
    (cardName ? normalizeDigits(cardName).match(/\b(\d{4})\b/) : null);
  if (cardMatch && !/^20[23]\d$/.test(cardMatch[1])) {
    cardLast4 = cardMatch[1];
  }

  // Detect specific wallet / bank brand (prioritizing Barq & SNB AlAhli)
  const brandRules: Array<[RegExp, string]> = [
    [/\bbarq\b|barqapp|برق|محفظة\s*برق|بطاقة\s*برق/i, 'برق'],
    [/البنك\s*الأهلي|البنك\s*الاهلي|الأهلي|الاهلي|alahli|alahlibank|\bsnb\b|snb-ksa|ncb/i, 'البنك الأهلي'],
    [/stc\s*pay|اس\s*تي\s*سي\s*باي/i, 'STC Pay'],
    [/urpay|يور\s*باي/i, 'Urpay'],
    [/tiqmo|تيكمو/i, 'Tiqmo'],
    [/d360/i, 'D360'],
    [/tamara|تمارا/i, 'تمارا'],
    [/tabby|تابي/i, 'تابي'],
    [/apple\s*pay|أبل\s*باي|ابل\s*باي/i, 'Apple Pay'],
    [/الراجحي|alrajhi|rajhi/i, 'الراجحي'],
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
    /(?:لدى|التاجر|الجهة|المتجر|اسم\s*التاجر|من\s*متجر)\s*[:：]?\s*([^\n،,;|]+?)(?=\s+(?:بتاريخ|في\s*\d|ببطاقة|بطاقة|الرصيد|الباقي|متبقي|المبلغ|مبلغ|عبر|بواسطة|من\s*محفظة|من\s*بطاقة|تاريخ|الساعة|SAR|ر\.س)|$|\n)/i,
    /(?:في)\s*[:：]?\s*([^\n،,;|]{2,45}?)(?=\s+(?:بتاريخ|بمبلغ|مبلغ|ببطاقة|بطاقة|الرصيد|عبر|بواسطة|من\s*محفظة|من\s*بطاقة|الساعة|\d{2}[:/]\d{2}|SAR|ر\.س)|$|\n)/i,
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

function extractTransferParty(text: string, direction: 'transfer_in' | 'transfer_out'): string {
  const norm = normalizeDigits(text).replace(/\r/g, '\n');
  const patterns =
    direction === 'transfer_in'
      ? [
          /(?:من\s*(?:حساب|محفظة)?|المرسل|from)\s*[:：]?\s*([^\n،,;|]+?)(?=\s+(?:إلى|الى|في|بتاريخ|بمبلغ|مبلغ|الرصيد|عبر|الساعة|SAR|ر\.س|on|at|to)|$|\n)/i,
        ]
      : [
          /(?:إلى|الى|المستفيد|لـ|to)\s*[:：]?\s*([^\n،,;|]+?)(?=\s+(?:من|في|بتاريخ|بمبلغ|مبلغ|الرصيد|عبر|بواسطة|الساعة|SAR|ر\.س|on|from|via)|$|\n)/i,
        ];
  for (const re of patterns) {
    const m = norm.match(re);
    if (m && m[1]) {
      const cleaned = m[1]
        .replace(/^(?:حساب|محفظة|بنك|بطاقة)\s+/i, '')
        .replace(/[\s:؛،,.-]+$/g, '')
        .trim();
      if (cleaned.length >= 2 && !/^(?:حسابك|محفظتك|برق|الأهلي|الاهلي)$/i.test(cleaned)) {
        return cleaned.slice(0, 64);
      }
    }
  }
  return direction === 'transfer_in' ? 'حوالة واردة' : 'حوالة صادرة';
}

export function buildPaymentFingerprint(
  amount: number,
  merchant: string,
  nowMs = Date.now(),
  direction: PaymentDirection = 'expense'
): string {
  // 3-minute rolling bucket so Apple Pay + Bank SMS for the exact same purchase share a fingerprint,
  // while outgoing transfer_out and incoming transfer_in remain distinct!
  const bucket = Math.floor(nowMs / (3 * 60 * 1000));
  const cleanMerch = merchant
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[^a-z0-9\u0621-\u064A]/g, '')
    .slice(0, 18);
  return `${direction}|${round2(amount).toFixed(2)}|${cleanMerch || 'pay'}|${bucket}`;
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
      direction: 'expense',
      amount: structuredAmount,
      currency: input.currency?.trim() || 'ر.س',
      merchant: structuredMerchant.slice(0, 80),
      category,
      necessity,
      walletHint: walletHint || 'Apple Pay',
      cardLast4,
      source: input.source || 'apple_pay',
      fingerprint: buildPaymentFingerprint(structuredAmount, structuredMerchant, nowMs, 'expense'),
    };
  }

  // Case 2: Raw Bank SMS / Notification / Pasted Receipt Text
  const rawText = (input.rawText || '').trim();
  if (!rawText) {
    return {
      accepted: false,
      ignoreReason: 'لا يوجد نص أو مبلغ للتحليل',
      direction: 'expense',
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
      direction: 'expense',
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
      direction: 'expense',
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
      direction: 'expense',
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

  const { walletHint, cardLast4 } = detectWalletHint(rawText, input.sender || '', input.cardName || '');

  // Detect direction: Incoming Transfer vs Outgoing Transfer vs Purchase Expense
  let direction: PaymentDirection = 'expense';
  if (TRANSFER_IN_RE.test(rawText) && !TRANSFER_OUT_RE.test(rawText) && !EXPENSE_SIGNAL_RE.test(rawText)) {
    direction = 'transfer_in';
  } else if (TRANSFER_OUT_RE.test(rawText) && !/(?:شراء|نقاط\s*البيع|pos|purchase)/i.test(rawText)) {
    direction = 'transfer_out';
  }

  if (direction === 'transfer_in') {
    const party = structuredMerchant || extractTransferParty(rawText, 'transfer_in');
    const title = party === 'حوالة واردة' ? party : `حوالة واردة من ${party}`;
    return {
      accepted: true,
      direction: 'transfer_in',
      amount: amt.amount,
      currency: input.currency?.trim() || amt.currency,
      merchant: title,
      category: 'حوالة واردة',
      necessity: 'essential',
      walletHint,
      cardLast4,
      source,
      fingerprint: buildPaymentFingerprint(amt.amount, title, nowMs, 'transfer_in'),
    };
  }

  if (direction === 'transfer_out') {
    const party = structuredMerchant || extractTransferParty(rawText, 'transfer_out');
    const title = party === 'حوالة صادرة' ? party : `حوالة إلى ${party}`;
    return {
      accepted: true,
      direction: 'transfer_out',
      amount: amt.amount,
      currency: input.currency?.trim() || amt.currency,
      merchant: title,
      category: 'حوالة صادرة',
      necessity: 'optional',
      walletHint,
      cardLast4,
      source,
      fingerprint: buildPaymentFingerprint(amt.amount, title, nowMs, 'transfer_out'),
    };
  }

  const merchant = structuredMerchant || extractMerchantFromText(rawText);
  const { category, necessity } = classifyMerchant(merchant, rawText);

  return {
    accepted: true,
    direction: 'expense',
    amount: amt.amount,
    currency: input.currency?.trim() || amt.currency,
    merchant,
    category,
    necessity,
    walletHint,
    cardLast4,
    source,
    fingerprint: buildPaymentFingerprint(amt.amount, merchant, nowMs, 'expense'),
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

export function formatBudgetIncomingTransferNotice(params: {
  amount: number;
  title: string;
  walletName?: string | null;
  newWalletBalance?: number | null;
  todayRemaining: number;
  currency?: string;
}): BudgetDeductionNotice {
  const cur = params.currency || 'ر.س';
  const amtStr = fmtSignedAmount(params.amount);
  const walletLabel = params.walletName || 'المحفظة';
  const balPart =
    typeof params.newWalletBalance === 'number'
      ? ` · رصيد ${walletLabel}: ${fmtSignedAmount(params.newWalletBalance)} ${cur}`
      : '';
  const remPart = ` · باقي لك اليوم: ${fmtSignedAmount(params.todayRemaining)} ${cur}`;
  const title = `جسر · وصلتك حوالة واردة +${amtStr} ${cur}`;
  const body = `${params.title} ← أُضيفت إلى ${walletLabel}${balPart}${remPart}`;
  return {
    title,
    body,
    fullText: `${title}\n${body}`,
  };
}
