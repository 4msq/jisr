import React, { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { formatBytesAr } from '@jisr/shared';

export interface PhonePreviewInfo {
  path: string;
  name: string;
  mime: string;
  size: number;
}

interface Props {
  info: PhonePreviewInfo;
  onSave: () => void;
  onClose: () => void;
  isSaving: boolean;
}

/** Shows a phone photo/video that was sent to a temp folder, so the user can decide to download it. */
export function PhonePreviewModal({ info, onSave, onClose, isSaving }: Props) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isVideo = info.mime.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(info.name);

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    window.jisrDesktop
      .readPreviewFile(info.path)
      .then((bytes) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: info.mime }));
        setUrl(objectUrl);
      })
      .catch(() => setError('تعذّر قراءة ملف المعاينة'));
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [info.path, info.mime]);

  const unsupported = () => setError('لا يمكن عرض هذه الصيغة هنا — نزّل الملف وافتحه من الكمبيوتر');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`معاينة ${info.name}`}
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        background: 'rgba(0, 0, 0, 0.72)',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
      }}
    >
      <div
        className="card"
        onClick={(e) => e.stopPropagation()}
        style={{ maxInlineSize: 'min(900px, 92vw)', maxBlockSize: '90vh', display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        <div className="row-between">
          <div>
            <strong><bdi dir="auto">{info.name}</bdi></strong>
            <div className="sub ltr" style={{ textAlign: 'right' }}>{formatBytesAr(info.size)}</div>
          </div>
          <button type="button" className="btn" aria-label="إغلاق المعاينة" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div style={{ minBlockSize: 200, display: 'grid', placeItems: 'center', overflow: 'hidden' }}>
          {error ? (
            <div className="sub">{error}</div>
          ) : !url ? (
            <div className="sub">جارٍ التحميل…</div>
          ) : isVideo ? (
            <video src={url} controls autoPlay style={{ maxInlineSize: '100%', maxBlockSize: '68vh' }} onError={unsupported} />
          ) : (
            <img src={url} alt={info.name} style={{ maxInlineSize: '100%', maxBlockSize: '68vh', objectFit: 'contain' }} onError={unsupported} />
          )}
        </div>

        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn" onClick={onClose}>إغلاق</button>
          <button type="button" className="btn primary" onClick={onSave} disabled={isSaving}>
            <Download size={15} />
            <span>{isSaving ? 'جارٍ الحفظ…' : 'تنزيل على الكمبيوتر'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
