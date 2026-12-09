import React, { useEffect, useState } from 'react';
import { Check, Copy, Share2 } from 'lucide-react';
import { apiFetch } from '../lib/api';

interface ShareInfoRes {
  ok: boolean;
  shareUrl: string;
  token: string;
  stepsAr: string[];
}

export const ShareSheetSetupCard: React.FC = () => {
  const [info, setInfo] = useState<ShareInfoRes | null>(null);
  const [copied, setCopied] = useState<'url' | 'token' | null>(null);

  useEffect(() => {
    void apiFetch<ShareInfoRes>('/api/shortcuts/share-info')
      .then(setInfo)
      .catch(() => {});
  }, []);

  const copyVal = (kind: 'url' | 'token', value: string) => {
    void navigator.clipboard?.writeText(value);
    setCopied(kind);
    window.setTimeout(() => setCopied(null), 1600);
  };

  if (!info) return null;

  return (
    <details className="card col" style={{ gap: 10 }}>
      <summary className="row-between" style={{ cursor: 'pointer', listStyle: 'none' }}>
        <div className="row" style={{ gap: 8 }}>
          <Share2 size={17} color="var(--primary)" />
          <strong style={{ fontSize: '0.9rem' }}>مشاركة مباشرة من الآيفون (Share Sheet / Apple Shortcuts)</strong>
        </div>
        <span className="badge badge-success">فوري للكمبيوتر</span>
      </summary>

      <div className="col" style={{ gap: 8, marginTop: 10 }}>
        <div className="muted" style={{ fontSize: '0.82rem', lineHeight: 1.5 }}>
          أي صورة أو PDF أو رابط في الآيفون اضغط فيه <strong>مشاركة ← أرسل لجسر</strong> ليُحفظ في الكمبيوتر أو يُفتح فورًا على الشاشة!
        </div>

        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => copyVal('url', info.shareUrl)}>
            {copied === 'url' ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied === 'url' ? 'تم نسخ الرابط ✓' : 'نسخ رابط المشاركة'}</span>
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => copyVal('token', info.token)}>
            {copied === 'token' ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied === 'token' ? 'تم نسخ المفتاح ✓' : 'نسخ مفتاح x-jisr-key'}</span>
          </button>
        </div>

        <ol style={{ margin: 0, paddingInlineStart: 18, fontSize: '0.8rem', lineHeight: 1.6, color: 'var(--text-secondary)' }}>
          {info.stepsAr.map((s, idx) => (
            <li key={idx}>{s}</li>
          ))}
        </ol>
      </div>
    </details>
  );
};
