import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  Download,
  Eye,
  FolderUp,
  Loader2,
  Share2,
  Upload,
  X,
  AlertCircle,
} from 'lucide-react';
import { formatBytesAr, type DownloadCatalogItem } from '@jisr/shared';
import {
  downloadsHub,
  triggerNativeSaveOrShare,
  type VoiceTransferBanner,
} from '../lib/downloadsHub';
import { FilePreviewModal } from './FilePreviewModal';

export const GlobalTransferSheet: React.FC = () => {
  const [banner, setBanner] = useState<VoiceTransferBanner | null>(() => downloadsHub.getVoiceBanner());
  const [previewState, setPreviewState] = useState<{
    file: File;
    item: DownloadCatalogItem;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    downloadsHub.init();
    setBanner(downloadsHub.getVoiceBanner());
    return downloadsHub.subscribe(() => {
      setBanner(downloadsHub.getVoiceBanner());
    });
  }, []);

  if (!banner && !previewState) return null;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      void downloadsHub.uploadFilesForActiveRequest(files);
    }
    e.target.value = '';
  };

  const sheetNode = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={handleFileChange}
      />

      {banner && (
        <div
          className="global-transfer-sheet"
          role="dialog"
          aria-live="polite"
          data-testid="global-transfer-sheet"
          style={{
            position: 'fixed',
            top: 'calc(env(safe-area-inset-top, 0px) + 12px)',
            left: '50%',
            transform: 'translateX(-50%)',
            width: 'min(420px, calc(100vw - 24px))',
            zIndex: 9600,
            borderRadius: 22,
            padding: '14px 16px',
            background: 'rgba(13, 21, 38, 0.90)',
            border: '1px solid rgba(110, 195, 255, 0.32)',
            boxShadow: '0 20px 54px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.16)',
            backdropFilter: 'blur(26px) saturate(180%)',
            WebkitBackdropFilter: 'blur(26px) saturate(180%)',
            color: '#f4f8ff',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            direction: 'rtl',
          }}
        >
          {banner.kind === 'incoming_download' ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <div
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 12,
                      display: 'grid',
                      placeItems: 'center',
                      flexShrink: 0,
                      background:
                        banner.status === 'ready'
                          ? 'rgba(52, 199, 89, 0.22)'
                          : banner.status === 'error'
                            ? 'rgba(255, 69, 58, 0.22)'
                            : 'rgba(10, 132, 255, 0.22)',
                      color:
                        banner.status === 'ready'
                          ? '#34c759'
                          : banner.status === 'error'
                            ? '#ff453a'
                            : '#64d2ff',
                    }}
                  >
                    {banner.status === 'ready' ? (
                      <CheckCircle2 size={19} />
                    ) : banner.status === 'error' ? (
                      <AlertCircle size={19} />
                    ) : (
                      <Download size={19} />
                    )}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: '0.88rem',
                        fontWeight: 700,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {banner.name}
                    </div>
                    <div style={{ fontSize: '0.76rem', color: 'rgba(235, 245, 255, 0.72)' }}>
                      {banner.status === 'downloading'
                        ? `جارٍ الاستلام من ${banner.desktopName} · ${banner.progressPct}%`
                        : banner.status === 'ready'
                          ? `تم حفظه في جسر (${formatBytesAr(banner.size)})`
                          : banner.error || 'تعذّر تنزيل الملف'}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => downloadsHub.dismissVoiceBanner()}
                  aria-label="إغلاق"
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 999,
                    border: 'none',
                    background: 'rgba(255, 255, 255, 0.10)',
                    color: '#fff',
                    display: 'grid',
                    placeItems: 'center',
                    cursor: 'pointer',
                    flexShrink: 0,
                  }}
                >
                  <X size={15} />
                </button>
              </div>

              {banner.status === 'downloading' && (
                <div
                  style={{
                    height: 6,
                    borderRadius: 999,
                    background: 'rgba(255, 255, 255, 0.14)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(5, Math.min(100, banner.progressPct))}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: 'linear-gradient(90deg, #0a84ff, #64d2ff)',
                      transition: 'width 180ms ease',
                    }}
                  />
                </div>
              )}

              {banner.status === 'ready' && banner.localFile && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    onClick={() => void triggerNativeSaveOrShare(banner.localFile!)}
                    style={{
                      flex: 1,
                      minHeight: 40,
                      borderRadius: 12,
                      border: 'none',
                      background: 'linear-gradient(135deg, #0a84ff, #38bdf8)',
                      color: '#fff',
                      fontWeight: 700,
                      fontSize: '0.84rem',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      cursor: 'pointer',
                    }}
                  >
                    <Share2 size={15} />
                    <span>حفظ / مشاركة</span>
                  </button>
                  {banner.catalogItem && (
                    <button
                      type="button"
                      onClick={() =>
                        setPreviewState({
                          file: banner.localFile!,
                          item: banner.catalogItem!,
                        })
                      }
                      style={{
                        minHeight: 40,
                        paddingInline: 14,
                        borderRadius: 12,
                        border: '1px solid rgba(255, 255, 255, 0.18)',
                        background: 'rgba(255, 255, 255, 0.10)',
                        color: '#fff',
                        fontWeight: 600,
                        fontSize: '0.84rem',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                        cursor: 'pointer',
                      }}
                    >
                      <Eye size={15} />
                      <span>معاينة</span>
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <div
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 12,
                      display: 'grid',
                      placeItems: 'center',
                      flexShrink: 0,
                      background:
                        banner.status === 'done'
                          ? 'rgba(52, 199, 89, 0.22)'
                          : banner.status === 'error'
                            ? 'rgba(255, 69, 58, 0.22)'
                            : 'rgba(10, 132, 255, 0.22)',
                      color:
                        banner.status === 'done'
                          ? '#34c759'
                          : banner.status === 'error'
                            ? '#ff453a'
                            : '#64d2ff',
                    }}
                  >
                    {banner.status === 'done' ? (
                      <CheckCircle2 size={19} />
                    ) : banner.status === 'uploading' ? (
                      <Loader2 size={19} className="spin" />
                    ) : banner.status === 'error' ? (
                      <AlertCircle size={19} />
                    ) : (
                      <FolderUp size={19} />
                    )}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '0.86rem', fontWeight: 700, lineHeight: 1.35 }}>
                      {banner.prompt}
                    </div>
                    <div style={{ fontSize: '0.75rem', color: 'rgba(235, 245, 255, 0.72)' }}>
                      {banner.status === 'uploading'
                        ? `جارٍ الرفع إلى الكمبيوتر · ${banner.progressPct}%`
                        : banner.status === 'error'
                          ? banner.error || 'تعذّر رفع الملف'
                          : `الوجهة: ${banner.destFolder || 'التنزيلات \\ من الجوال'}`}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => downloadsHub.dismissVoiceBanner()}
                  aria-label="إغلاق"
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 999,
                    border: 'none',
                    background: 'rgba(255, 255, 255, 0.10)',
                    color: '#fff',
                    display: 'grid',
                    placeItems: 'center',
                    cursor: 'pointer',
                    flexShrink: 0,
                  }}
                >
                  <X size={15} />
                </button>
              </div>

              {banner.status === 'uploading' && (
                <div
                  style={{
                    height: 6,
                    borderRadius: 999,
                    background: 'rgba(255, 255, 255, 0.14)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(5, Math.min(100, banner.progressPct))}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: 'linear-gradient(90deg, #0a84ff, #34c759)',
                      transition: 'width 180ms ease',
                    }}
                  />
                </div>
              )}

              {(banner.status === 'waiting_pick' || banner.status === 'error') && (
                <button
                  type="button"
                  data-testid="global-transfer-pick-btn"
                  onClick={() => fileInputRef.current?.click()}
                  style={{
                    width: '100%',
                    minHeight: 42,
                    borderRadius: 13,
                    border: 'none',
                    background: 'linear-gradient(135deg, #0a84ff, #38bdf8)',
                    color: '#fff',
                    fontWeight: 700,
                    fontSize: '0.88rem',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    cursor: 'pointer',
                    boxShadow: '0 8px 20px rgba(10, 132, 255, 0.35)',
                  }}
                >
                  <Upload size={16} />
                  <span>اختر ملفًا أو صورة لإرسالها للكمبيوتر</span>
                </button>
              )}
            </>
          )}
        </div>
      )}

      {previewState && (
        <FilePreviewModal
          file={previewState.file}
          item={previewState.item}
          isLocalCopy={true}
          onClose={() => setPreviewState(null)}
        />
      )}
    </>
  );

  return typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode;
};
