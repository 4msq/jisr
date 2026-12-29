import { describe, expect, it } from 'vitest';
import { formatBudgetDeductionNotice, parsePaymentPayload } from './budgetParser.js';

describe('Ultra-Accurate Saudi Bank SMS & Apple Pay Payment Parser', () => {
  it('parses structured Apple Pay Transaction Automation payload accurately', () => {
    const res = parsePaymentPayload({
      merchant: 'Starbucks KSA',
      amount: 'SAR 24.50',
      cardName: 'AlRajhi mada 4821',
      source: 'apple_pay',
    });
    expect(res.accepted).toBe(true);
    expect(res.amount).toBe(24.5);
    expect(res.merchant).toBe('Starbucks KSA');
    expect(res.category).toBe('مقاهي');
    expect(res.necessity).toBe('unnecessary');
    expect(res.walletHint).toBe('الراجحي');
    expect(res.cardLast4).toBe('4821');
  });

  it('parses Al Rajhi Arabic POS SMS accurately', () => {
    const sms = 'شراء عبر نقاط البيع\nبطاقة: 4821\nمبلغ: 35.00 SAR\nلدى: البيك\nفي: 29/12/2026 14:05';
    const res = parsePaymentPayload({ rawText: sms, sender: 'AlRajhiBank' });
    expect(res.accepted).toBe(true);
    expect(res.amount).toBe(35);
    expect(res.merchant).toContain('البيك');
    expect(res.category).toBe('مطاعم');
    expect(res.walletHint).toBe('الراجحي');
    expect(res.cardLast4).toBe('4821');
  });

  it('parses Al Rajhi English PoS SMS and STC Pay Arabic SMS', () => {
    const enSms = 'PoS Purchase By: 9912 Amount: SAR 60.00 At: Aldrees Fuel Station';
    const r1 = parsePaymentPayload({ rawText: enSms });
    expect(r1.accepted).toBe(true);
    expect(r1.amount).toBe(60);
    expect(r1.category).toBe('مواصلات');
    expect(r1.necessity).toBe('essential');
    expect(r1.cardLast4).toBe('9912');

    const stcSms = 'تم خصم ٢٨.٥٠ ريال في هنقرستيشن عبر محفظة STC Pay';
    const r2 = parsePaymentPayload({ rawText: stcSms, sender: 'STCPay' });
    expect(r2.accepted).toBe(true);
    expect(r2.amount).toBe(28.5);
    expect(r2.category).toBe('توصيل');
    expect(r2.necessity).toBe('unnecessary');
    expect(r2.walletHint).toBe('STC Pay');

    // Barq (برق) Arabic & English SMS
    const barqAr = parsePaymentPayload({
      rawText: 'تم خصم 24.50 ريال لدى Starbucks عبر بطاقة برق',
      sender: 'Barq',
    });
    expect(barqAr.accepted).toBe(true);
    expect(barqAr.amount).toBe(24.5);
    expect(barqAr.merchant).toBe('Starbucks');
    expect(barqAr.walletHint).toBe('برق');

    const barqEn = parsePaymentPayload({
      rawText: 'Purchase of SAR 55.00 at Aldrees Fuel using Barq card *5512',
    });
    expect(barqEn.accepted).toBe(true);
    expect(barqEn.amount).toBe(55);
    expect(barqEn.walletHint).toBe('برق');
    expect(barqEn.cardLast4).toBe('5512');

    // SNB AlAhli (البنك الأهلي) Arabic SMS
    const snbAr = parsePaymentPayload({
      rawText: 'عملية شراء نقاط بيع\nمن بطاقة الأهلي *4821\nمبلغ: 35.00 ريال\nلدى: البيك',
      sender: 'AlAhliBank',
    });
    expect(snbAr.accepted).toBe(true);
    expect(snbAr.amount).toBe(35);
    expect(snbAr.merchant).toContain('البيك');
    expect(snbAr.walletHint).toBe('البنك الأهلي');
    expect(snbAr.cardLast4).toBe('4821');
  });

  it('automatically ignores OTP codes and declined transactions, while tracking incoming & outgoing transfers', () => {
    const otp = parsePaymentPayload({ rawText: 'رمز التحقق لعملية شراء بمبلغ 50 ريال هو 482910 لا تشارك الرمز' });
    expect(otp.accepted).toBe(false);

    const declined = parsePaymentPayload({ rawText: 'عملية مرفوضة بمبلغ 120 ريال لدى جرير - رصيد غير كاف' });
    expect(declined.accepted).toBe(false);

    const incoming = parsePaymentPayload({
      rawText: 'حوالة واردة بمبلغ 500 ريال من خالد إلى حسابك في البنك الأهلي',
      sender: 'AlAhliBank',
    });
    expect(incoming.accepted).toBe(true);
    expect(incoming.direction).toBe('transfer_in');
    expect(incoming.amount).toBe(500);
    expect(incoming.walletHint).toBe('البنك الأهلي');

    const outgoing = parsePaymentPayload({
      rawText: 'تم تحويل مبلغ 120 ريال إلى محمد عبر برق',
      sender: 'Barq',
    });
    expect(outgoing.accepted).toBe(true);
    expect(outgoing.direction).toBe('transfer_out');
    expect(outgoing.amount).toBe(120);
    expect(outgoing.walletHint).toBe('برق');
  });

  it('produces identical anti-duplicate fingerprint for Apple Pay + SMS within the same bucket', () => {
    const t = Date.UTC(2026, 11, 29, 11, 1, 10);
    const p1 = parsePaymentPayload({ merchant: 'Starbucks', amount: 22, source: 'apple_pay' }, t);
    const p2 = parsePaymentPayload({ rawText: 'شراء مبلغ: 22.00 SAR لدى: Starbucks عبر مدى' }, t + 15_000);
    expect(p1.accepted).toBe(true);
    expect(p2.accepted).toBe(true);
    expect(p1.fingerprint).toBe(p2.fingerprint);
  });

  it('formats clear Arabic deduction messages for positive, exact 0, and negative remaining balances', () => {
    const pos = formatBudgetDeductionNotice({
      amount: 15,
      merchant: 'البيك',
      todayRemaining: 25,
      tomorrowProjectedBudget: 45,
      walletName: 'Apple Pay',
    });
    expect(pos.title).toContain('تم خصم 15 ر.س');
    expect(pos.body).toContain('باقي لك اليوم: 25 ر.س');

    const zero = formatBudgetDeductionNotice({
      amount: 20,
      merchant: 'البيك',
      todayRemaining: 0,
      tomorrowProjectedBudget: 20,
    });
    expect(zero.body).toContain('باقي لك اليوم: 0 ر.س');

    const neg = formatBudgetDeductionNotice({
      amount: 30,
      merchant: 'Starbucks',
      todayRemaining: -10,
      tomorrowProjectedBudget: 10,
      walletName: 'STC Pay',
    });
    expect(neg.title).toContain('تم خصم 30 ر.س');
    expect(neg.body).toContain('باقي لك اليوم: -10 ر.س');
    expect(neg.body).toContain('ميزانية بكرة: 10 ر.س');
  });
});
