import type { CallPlaceRequest, CallProvider } from './types.js';

export interface MockActiveCall {
  jobId: string;
  toE164: string;
  messageText: string;
  startedAt: string;
}

export class MockCallProvider implements CallProvider {
  readonly name = 'mock' as const;
  private otps = new Map<string, { code: string; expiresAt: number }>();
  private ringing = new Map<string, MockActiveCall>();
  private latestOtpLog: Array<{ e164: string; code: string; createdAt: string }> = [];

  constructor(private now: () => Date = () => new Date()) {}

  async startOtp(e164: string): Promise<{ ok: boolean; devOtp?: string; error?: string }> {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    this.otps.set(e164, { code, expiresAt: this.now().getTime() + 10 * 60_000 });
    this.latestOtpLog.unshift({ e164, code, createdAt: this.now().toISOString() });
    if (this.latestOtpLog.length > 20) this.latestOtpLog.pop();
    console.log(`[MOCK OTP] Phone ${e164} verification code: ${code}`);
    return { ok: true, devOtp: code };
  }

  async verifyOtp(e164: string, code: string): Promise<{ ok: boolean; error?: string }> {
    const rec = this.otps.get(e164);
    if (!rec) return { ok: false, error: 'لم يتم طلب رمز تحقق لهذا الرقم' };
    if (this.now().getTime() > rec.expiresAt) return { ok: false, error: 'انتهت صلاحية رمز التحقق' };
    if (rec.code !== code.trim()) return { ok: false, error: 'رمز التحقق غير صحيح' };
    this.otps.delete(e164);
    return { ok: true };
  }

  async placeCall(req: CallPlaceRequest): Promise<{ providerCallId: string }> {
    const providerCallId = `mock-call-${req.jobId}`;
    this.ringing.set(req.jobId, {
      jobId: req.jobId,
      toE164: req.toE164,
      messageText: req.messageText,
      startedAt: this.now().toISOString(),
    });
    console.log(`[MOCK CALL] Dialing ${req.toE164} (${req.jobId}): ${req.messageText}`);
    return { providerCallId };
  }

  getRingingCalls(): MockActiveCall[] {
    return Array.from(this.ringing.values());
  }

  clearRingingCall(jobId: string) {
    this.ringing.delete(jobId);
  }

  getRecentOtps() {
    return this.latestOtpLog;
  }
}
