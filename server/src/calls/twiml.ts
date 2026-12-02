function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildVoiceGatherTwiml(opts: {
  jobId: string;
  messageText: string;
  ttsLanguage: string;
  ttsVoice: string;
  publicUrl: string;
}): string {
  const actionUrl = `${opts.publicUrl.replace(/\/+$/, '')}/webhooks/twilio/gather/${opts.jobId}`;
  const lang = escapeXml(opts.ttsLanguage);
  const voice = escapeXml(opts.ttsVoice);
  const msg = escapeXml(opts.messageText);

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather numDigits="1" timeout="10" action="${escapeXml(actionUrl)}" method="POST">
    <Say language="${lang}" voice="${voice}">${msg}</Say>
    <Pause length="1"/>
    <Say language="${lang}" voice="${voice}">${msg}</Say>
  </Gather>
  <Say language="${lang}" voice="${voice}">لم يتم استلام أي خيار. شكرًا لك.</Say>
</Response>`;
}

export function buildSimpleSayTwiml(text: string, ttsLanguage: string, ttsVoice: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say language="${escapeXml(ttsLanguage)}" voice="${escapeXml(ttsVoice)}">${escapeXml(text)}</Say>
</Response>`;
}
