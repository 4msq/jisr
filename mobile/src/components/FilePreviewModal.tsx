import React, { useEffect, useState } from 'react';
import { ArrowDownToLine, FileText, Save, X } from 'lucide-react';
import { formatBytesAr, type DownloadCatalogItem } from '@jisr/shared';
import { saveDownloadedFile } from '../transfer/engine';

export interface FilePreviewModalProps {
  file: File | null;
  item: DownloadCatalogItem | null;
  isLocalCopy: boolean;
  onClose: () => void;
  onDownloadToPhone?: (item: DownloadCatalogItem) => void;
}

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  file,
  item,
  isLocalCopy,
  onClose,
  onDownloadToPhone,
}) => {
  const [blobUrl, setBlobUrl] = useState<string>('');
  const [textContent, setTextContent] = useState<string | null>(null);

  useEffect(() => {
    if (!file) {
      setBlobUrl('');
      setTextContent(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setBlobUrl(url);

    const lower = file.name.toLowerCase();
    const isText =
      file.type.startsWith('text/') ||
      file.type.includes('json') ||
      /\.(txt|md|json|csv|log)$/i.test(lower);

    if (isText && file.size <= 512 * 1024) {
      void file.text().then(setTextContent).catch(() => setTextContent(null));
    } else {
      setTextContent(null);
    }

    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  if (!file || !item) return null;

  const lower = file.name.toLowerCase();
  const isPdf = file.type.includes('pdf') || lower.endsWith('.pdf');
  const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(lower);
  const isAudio = file.type.startsWith('audio/');
  const isVideo = file.type.startsWith('video/');

  return (
    <div
      className="modal-backdrop"
      data-testid="file-preview-modal"
      onClick={onClose}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div
        className="card col modal-card"
        style={{ maxInlineSize: 640 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="row-between">
          <div style={{ minInlineSize: 0 }}>
            <strong style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              <bdi dir="auto">{file.name}</bdi>
            </strong>
            <div className="muted ltr-inline" style={{ fontSize: '0.8rem' }}>
              {formatBytesAr(file.size)} · {isLocalCopy ? 'محفوظ على هذا الجوال' : `معاينة من ${item.deviceName}`}
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label="إغلاق المعاينة" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div
          style={{
            borderRadius: 12,
            overflow: 'hidden',
            background: 'var(--surface-alt)',
            border: '0.5px solid var(--border)',
            minBlockSize: 220,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {isPdf && blobUrl && (
            <iframe
              title={`معاينة ${file.name}`}
              data-testid="pdf-preview-frame"
              src={blobUrl}
              style={{ inlineSize: '100%', blockSize: '52dvh', border: 'none', background: '#fff' }}
            />
          )}
          {isImage && blobUrl && (
            <img
              src={blobUrl}
              alt={file.name}
              style={{ maxInlineSize: '100%', maxBlockSize: '55dvh', objectFit: 'contain' }}
            />
          )}
          {isAudio && blobUrl && (
            <div style={{ padding: 20, inlineSize: '100%' }}>
              <audio controls src={blobUrl} style={{ inlineSize: '100%' }} />
            </div>
          )}
          {isVideo && blobUrl && (
            <video controls src={blobUrl} style={{ maxInlineSize: '100%', maxBlockSize: '52dvh' }} />
          )}
          {textContent !== null && (
            <pre
              dir="auto"
              className="selectable"
              style={{
                margin: 0,
                padding: 14,
                inlineSize: '100%',
                maxBlockSize: '48dvh',
                overflow: 'auto',
                fontSize: '0.85rem',
                whiteSpace: 'pre-wrap',
              }}
            >
              {textContent}
            </pre>
          )}
          {!isPdf && !isImage && !isAudio && !isVideo && textContent === null && (
            <div className="col" style={{ alignItems: 'center', padding: 24 }}>
              <FileText size={36} color="var(--primary)" />
              <span className="muted">تم تجهيز الملف — يمكنك حفظه أو مشاركته مباشرة</span>
            </div>
          )}
        </div>

        <div className="row" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {!isLocalCopy && onDownloadToPhone && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="preview-download-btn"
              onClick={() => {
                onDownloadToPhone(item);
                onClose();
              }}
            >
              <ArrowDownToLine size={16} />
              <span>تنزيل إلى الجوال</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void saveDownloadedFile(file, file.name)}
          >
            <Save size={16} />
            <span>حفظ / مشاركة</span>
          </button>
        </div>
      </div>
    </div>
  );
};
