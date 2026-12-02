import twilio from 'twilio';
import type { ServerConfig } from '../../config.js';
import type { CallPlaceRequest, CallProvider } from './types.js';

export class TwilioCallProvider implements CallProvider {
  readonly name = 'twilio' as const;
  private client: ReturnType<typeof twilio>;

  constructor(private config: ServerConfig) {
    this.client = twilio(config.twilioAccountSid, config.twilioAuthToken);
  }

  async startOtp(e164: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.client.verify.v2
        .services(this.config.twilioVerifyServiceSid)
        .verifications.create({ to: e164, channel: 'sms' });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'فشل إرسال رمز التحقق عبر Twilio' };
    }
  }

  async verifyOtp(e164: string, code: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const check = await this.client.verify.v2
        .services(this.config.twilioVerifyServiceSid)
        .verificationChecks.create({ to: e164, code: code.trim() });
      if (check.status === 'approved') return { ok: true };
      return { ok: false, error: 'رمز التحقق غير صحيح' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'فشل التحقق عبر Twilio' };
    }
  }

  async placeCall(req: CallPlaceRequest): Promise<{ providerCallId: string }> {
    const base = req.publicUrl.replace(/\/+$/, '');
    const call = await this.client.calls.create({
      to: req.toE164,
      from: this.config.twilioFromNumber,
      url: `${base}/webhooks/twilio/voice/${req.jobId}`,
      statusCallback: `${base}/webhooks/twilio/status/${req.jobId}`,
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      timeout: 30,
    });
    return { providerCallId: call.sid };
  }

  async sendSmsFallback(toE164: string, body: string): Promise<void> {
    await this.client.messages.create({
      to: toE164,
      from: this.config.twilioFromNumber,
      body,
    });
  }

  validateSignature(signatureHeader: string, fullUrl: string, params: Record<string, string>): boolean {
    return twilio.validateRequest(this.config.twilioAuthToken, signatureHeader, fullUrl, params);
  }
}
