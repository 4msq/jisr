import { describe, expect, it, afterEach } from 'vitest';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig, type ServerConfig } from '../src/config.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

function makeConfig(): ServerConfig {
  return loadConfig({
    port: 0,
    publicUrl: 'http://127.0.0.1:0',
    lanUrl: '',
    tailscaleUrl: '',
    lanHttpsPort: 0,
    databasePath: ':memory:',
    migrationsDir,
    mobileDistDir: path.resolve(__dirname, '../nonexistent'),
    devSelfSigned: false,
    callProvider: 'mock',
  });
}

describe('Smart Daily Budget API (1/3 Salary, Rollover/Deficit, Wallets & Audit)', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.app.close();
      ctx.hub.dispose();
      ctx = null;
    }
  });

  it('splits salary into thirds, merges empty obligations into investment, deducts wallet balance, and carries deficit to tomorrow', async () => {
    const fixedDate = new Date('2026-04-01T10:00:00.000Z'); // April = 30 days
    ctx = await createApp(makeConfig(), { now: () => fixedDate, startScheduler: false });

    const accRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/accounts',
      payload: {
        phoneName: 'Test Phone',
        phonePublicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestBudgetPublicKey0123456789ABCDEF',
        timezone: 'Asia/Riyadh',
      },
    });
    expect(accRes.statusCode).toBe(201);
    const { token } = accRes.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };

    // 1. Set monthly salary = 1800 -> 600 invest, 600 obligations (0 actual -> +600 invest = 1200!), 600 spending (20/day)
    const cfgRes = await ctx.app.inject({
      method: 'PUT',
      url: '/api/budget/config',
      headers: auth,
      payload: { monthlySalary: 1800, budgetMode: 'salary', currency: 'ر.س', cycleStartDay: 1, tz: 'Asia/Riyadh' },
    });
    expect(cfgRes.statusCode).toBe(200);
    const cfgBody = cfgRes.json();
    expect(cfgBody.summary.investmentTotal).toBe(1200);
    expect(cfgBody.summary.baseDailyBudget).toBe(20);
    expect(cfgBody.wallets.length).toBeGreaterThanOrEqual(2);
    expect(cfgBody.wallets.some((w: { name: string }) => w.name.includes('الأهلي'))).toBe(true);
    expect(cfgBody.wallets.some((w: { name: string }) => w.name.includes('برق'))).toBe(true);

    // 2. Top up first wallet to 1000
    const firstWalletId = cfgBody.wallets[0].id as string;
    const patchW = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/budget/wallets/${firstWalletId}`,
      headers: auth,
      payload: { balance: 1000 },
    });
    expect(patchW.statusCode).toBe(200);

    // 3. Spend 30 on day 1 (when daily budget is 20 -> deficit -10 -> tomorrow becomes 10!)
    const expRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/budget/expenses',
      headers: auth,
      payload: {
        title: 'قهوة ستاربكس وحلا',
        amount: 30,
        category: 'مقاهي',
        necessity: 'unnecessary',
        walletId: firstWalletId,
        dateIso: '2026-04-01',
        tz: 'Asia/Riyadh',
      },
    });
    expect(expRes.statusCode).toBe(200);
    const expBody = expRes.json();
    expect(expBody.summary.todayBudgetAvailable).toBe(20);
    expect(expBody.summary.todaySpent).toBe(30);
    expect(expBody.summary.todayRemaining).toBe(-10);
    expect(expBody.summary.tomorrowProjectedBudget).toBe(10);

    // Wallet balance automatically deducted: 1000 - 30 = 970
    const updatedWallet = expBody.wallets.find((w: { id: string }) => w.id === firstWalletId);
    expect(updatedWallet.balance).toBe(970);

    // 4. Run unnecessary spend analysis
    const auditRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/budget/analyze',
      headers: auth,
      payload: { tz: 'Asia/Riyadh' },
    });
    expect(auditRes.statusCode).toBe(200);
    const auditBody = auditRes.json();
    expect(auditBody.analysis.itemCount).toBe(1);
    expect(auditBody.analysis.totalUnnecessary).toBe(30);

    // 5. Test instant automatic payment webhook (Apple Pay Automation + Bank SMS deduplication!)
    const cfgAutoRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/budget/auto-track/config',
      headers: auth,
    });
    expect(cfgAutoRes.statusCode).toBe(200);
    const { shortcutKey } = cfgAutoRes.json() as { shortcutKey: string };
    expect(shortcutKey).toMatch(/^jisr_sc_/);

    // First hit: Apple Pay fires instantly on tap (no Bearer token needed, uses ?key=...)
    const apRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/budget/auto-track/ingest?key=${encodeURIComponent(shortcutKey)}`,
      payload: {
        merchant: 'AlBaik',
        amount: 'SAR 25.00',
        cardName: 'Apple Pay',
        source: 'apple_pay',
        tz: 'Asia/Riyadh',
      },
    });
    expect(apRes.statusCode).toBe(200);
    const apBody = apRes.json();
    expect(apBody.recorded).toBe(true);
    expect(apBody.duplicate).toBe(false);
    expect(apBody.summary.todaySpent).toBe(55); // 30 + 25
    expect(apBody.summary.tomorrowProjectedBudget).toBe(-15); // 20 - 35 deficit

    // Second hit 5 seconds later: Bank SMS arrives for the exact same purchase -> MUST deduplicate!
    const smsDupRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/budget/auto-track/ingest?key=${encodeURIComponent(shortcutKey)}`,
      payload: {
        rawText: 'PoS Purchase Amount: SAR 25.00 At: AlBaik via Apple Pay',
        source: 'bank_sms',
        tz: 'Asia/Riyadh',
      },
    });
    expect(smsDupRes.statusCode).toBe(200);
    const smsDupBody = smsDupRes.json();
    expect(smsDupBody.recorded).toBe(false);
    expect(smsDupBody.duplicate).toBe(true);
    expect(smsDupBody.summary.todaySpent).toBe(55); // Still 55, NEVER double-counted!

    // 6. Test Incoming Transfer (حوالة واردة لك) to Barq -> ADDS to Barq balance without deducting daily budget!
    const incRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/budget/auto-track/ingest?key=${encodeURIComponent(shortcutKey)}`,
      payload: {
        rawText: 'حوالة واردة بمبلغ 500 ريال من خالد إلى محفظة برق',
        sender: 'Barq',
        source: 'bank_sms',
        tz: 'Asia/Riyadh',
      },
    });
    expect(incRes.statusCode).toBe(200);
    const incBody = incRes.json();
    expect(incBody.recorded).toBe(true);
    expect(incBody.direction).toBe('transfer_in');
    expect(incBody.summary.todaySpent).toBe(55); // Incoming transfer NEVER increases todaySpent
    const barqWallet = incBody.wallets.find((w: { name: string }) => w.name.includes('برق'));
    expect(barqWallet.balance).toBe(500);

    // 7. Test Outgoing Transfer (أنا حوّلت) from Barq -> DEDUCTS from Barq balance AND daily budget!
    const outRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/budget/auto-track/ingest?key=${encodeURIComponent(shortcutKey)}`,
      payload: {
        rawText: 'تم تحويل مبلغ 100 ريال إلى محمد عبر برق',
        sender: 'Barq',
        source: 'bank_sms',
        tz: 'Asia/Riyadh',
      },
    });
    expect(outRes.statusCode).toBe(200);
    const outBody = outRes.json();
    expect(outBody.recorded).toBe(true);
    expect(outBody.summary.todaySpent).toBe(155); // 55 + 100 outgoing transfer
    const barqAfterOut = outBody.wallets.find((w: { name: string }) => w.name.includes('برق'));
    expect(barqAfterOut.balance).toBe(400); // 500 - 100
  });
});
