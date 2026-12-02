export interface CallPlaceRequest {
  jobId: string;
  toE164: string;
  messageText: string;
  publicUrl: string;
}

export interface CallProvider {
  readonly name: 'mock' | 'twilio';
  startOtp(e164: string): Promise<{ ok: boolean; devOtp?: string; error?: string }>;
  verifyOtp(e164: string, code: string): Promise<{ ok: boolean; error?: string }>;
  placeCall(req: CallPlaceRequest): Promise<{ providerCallId: string }>;
  sendSmsFallback?(toE164: string, body: string): Promise<void>;
}
