import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  Folder,
  File as FileIcon,
  FolderOpen,
  Images,
  Plus,
  RefreshCw,
  Save,
  Search,
  XCircle,
  AlertTriangle,
} from 'lucide-react';
import { formatBytesAr, type DownloadCatalogItem, type PairedDeviceDto } from '@jisr/shared';
import { fetchDevices, phoneWs } from '../lib/api';
import { mobileDb } from '../lib/db';
import { navContextStore } from '../lib/navContext';
import { downloadsHub, type CatalogDownloadProgress } from '../lib/downloadsHub';
import { StateBox } from '../components/AsyncState';
import { FilePreviewModal } from '../components/FilePreviewModal';
import { ShareSheetSetupCard } from '../components/ShareSheetSetupCard';
import { rtcSessionManager } from '../rtc/manager';
import {
  fileTransferEngine,
  saveDownloadedFile,
  type ActiveTransferView,
  type FolderEntry,
  type FolderRoot,
} from '../transfer/engine';

export const FilesPage: React.FC = () => {
  const navigate = useNavigate();
  const savedCtx = navContextStore.getFiles();

  const [desktops, setDesktops] = useState<PairedDeviceDto[]>([]);
  const [selectedDesktopId, setSelectedDesktopId] = useState<string>('');
  const [loading, setLoading] = useState(true);

  const [channelReady, setChannelReady] = useState(fileTransferEngine.isChannelOpen());
  const [rtcSnap, setRtcSnap] = useState(() => rtcSessionManager.getSnapshot());
  const sessionPhase = channelReady ? 'connected' : rtcSnap.phase;
  const sessionReason = rtcSnap.phaseReason;

  // Preserved folder browsing state
  const [roots, setRoots] = useState<FolderRoot[]>([]);
  const [selectedUploadRoot, setSelectedUploadRoot] = useState<string>('');
  const [browseRootId, setBrowseRootId] = useState<string>(savedCtx.browseRootId);
  const [relPath, setRelPath] = useState<string>(savedCtx.relPath);
  const [entries, setEntries] = useState<FolderEntry[]>([]);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [loadingBrowse, setLoadingBrowse] = useState(false);

  // Synced Cross-Device Downloads Hub state
  const [dlItems, setDlItems] = useState<DownloadCatalogItem[]>([]);
  const [dlSyncedAt, setDlSyncedAt] = useState<string | null>(null);
  const [dlOffline, setDlOffline] = useState(false);
  const [dlSearch, setDlSearch] = useState(savedCtx.dlSearch);
  const [dlFilter, setDlFilter] = useState<'all' | 'self' | 'peer'>(savedCtx.dlFilter);
  const [dlPulls, setDlPulls] = useState<CatalogDownloadProgress[]>(downloadsHub.getActivePulls());
  const [localShaSet, setLocalShaSet] = useState<Set<string>>(new Set());
  const [dlError, setDlError] = useState<string | null>(null);
  const [mediaSend, setMediaSend] = useState<{ text: string; error?: boolean } | null>(null);
  const [previewState, setPreviewState] = useState<{
    file: File;
    item: DownloadCatalogItem;
    isLocal: boolean;
  } | null>(null);

  const [transfers, setTransfers] = useState<ActiveTransferView[]>(fileTransferEngine.getTransfers());
  const [replaceConfirmId, setReplaceConfirmId] = useState<string | null>(null);
  const [incomingPush, setIncomingPush] = useState<{
    desktopId: string;
    desktopName: string;
    files: Array<{ name: string; size: number; mime: string }>;
  } | null>(null);

  useEffect(() => {
    navContextStore.patchFiles({ browseRootId, relPath, dlSearch, dlFilter });
  }, [browseRootId, relPath, dlSearch, dlFilter]);

  const refreshDownloadsCatalog = useCallback(async () => {
    const localRows = await mobileDb.localFiles.toArray();
    setLocalShaSet(new Set(localRows.map((r) => (r.sha256 || '').toLowerCase()).filter(Boolean)));
    const cat = await downloadsHub.loadCatalog();
    setDlItems(cat.items);
    setDlSyncedAt(cat.syncedAt);
    setDlOffline(cat.offline);
  }, []);

  useEffect(() => {
    const load = async () => {
      setLoading(true);
      try {
        const list = await fetchDevices();
        setDesktops(list);
        const pick = list.find((d) => d.online) ?? list[0];
        if (pick) setSelectedDesktopId(pick.deviceId);
      } catch {
        const cached = await mobileDb.pairedDesktops.toArray();
        setDesktops(cached);
        if (cached[0]) setSelectedDesktopId(cached[0].deviceId);
      } finally {
        setLoading(false);
      }
      await refreshDownloadsCatalog();
    };
    void load();

    const unsubDl = downloadsHub.subscribe(() => {
      setDlPulls(downloadsHub.getActivePulls());
      void mobileDb.localFiles.toArray().then((rows) => {
        setLocalShaSet(new Set(rows.map((r) => (r.sha256 || '').toLowerCase()).filter(Boolean)));
      });
      void mobileDb.downloadsCache.orderBy('completedAt').reverse().toArray().then((cached) => {
        if (cached.length > 0) setDlItems(cached);
      });
    });

    const unsubTr = fileTransferEngine.subscribe(() => {
      setTransfers(fileTransferEngine.getTransfers());
      setChannelReady(fileTransferEngine.isChannelOpen());
    });
    const unsubRtc = rtcSessionManager.subscribe(() => {
      setRtcSnap(rtcSessionManager.getSnapshot());
    });
    const unsubWs = phoneWs.onMessage((msg) => {
      if (msg.type === 'file.incoming') {
        setIncomingPush({
          desktopId: msg.desktopId,
          desktopName: msg.desktopName,
          files: msg.files,
        });
      } else if (msg.type === 'downloads.changed') {
        void refreshDownloadsCatalog();
      } else if (msg.type === 'presence') {
        setDesktops((prev) =>
          prev.map((d) =>
            d.deviceId === msg.desktopId ? { ...d, online: msg.online, lastSeenAt: msg.lastSeenAt } : d
          )
        );
      }
    });

    return () => {
      unsubDl();
      unsubTr();
      unsubRtc();
      unsubWs();
    };
  }, [refreshDownloadsCatalog]);

  const currentDesktop = useMemo(
    () => desktops.find((d) => d.deviceId === selectedDesktopId) ?? desktops[0],
    [desktops, selectedDesktopId]
  );

  const loadRoots = async () => {
    if (!fileTransferEngine.isChannelOpen()) return;
    try {
      const list = await fileTransferEngine.requestRoots();
      setRoots(list);
      const recv = list.find((r) => r.allowReceive);
      if (recv && !selectedUploadRoot) setSelectedUploadRoot(recv.id);
      const browse = list.find((r) => r.id === browseRootId && r.allowBrowse) ?? list.find((r) => r.allowBrowse);
      if (browse) {
        const nextRel = browse.id === browseRootId ? relPath : '';
        setBrowseRootId(browse.id);
        await openFolder(browse.id, nextRel);
      }
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : 'تعذر جلب المجلدات');
    }
  };

  useEffect(() => {
    if (channelReady) {
      void loadRoots();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelReady]);

  const openFilesSession = async (targetDesktopId = selectedDesktopId) => {
    const desk = desktops.find((d) => d.deviceId === targetDesktopId);
    if (!desk) return;
    await rtcSessionManager.start(desk, 'files');
  };

  const openFolder = async (folderId: string, nextRelPath: string) => {
    setLoadingBrowse(true);
    setBrowseError(null);
    try {
      const list = await fileTransferEngine.listFolder(folderId, nextRelPath);
      setBrowseRootId(folderId);
      setRelPath(nextRelPath);
      setEntries(list);
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : 'تعذر فتح المجلد');
    } finally {
      setLoadingBrowse(false);
    }
  };

  const handleUploadPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    await fileTransferEngine.queueUploads(
      files,
      selectedUploadRoot || roots.find((r) => r.allowReceive)?.id || 'default-downloads'
    );
    if (!fileTransferEngine.isChannelOpen() && currentDesktop?.online) {
      void openFilesSession(currentDesktop.deviceId);
    }
  };

  // Photos/videos go straight to the PC over HTTPS (no file session needed) and land in its downloads list.
  const handleMediaToPc = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    try {
      for (const [i, f] of files.entries()) {
        const label = files.length > 1 ? `(${i + 1}/${files.length}) ` : '';
        await downloadsHub.uploadFileToPc(f, {
          desktopId: currentDesktop?.deviceId,
          onProgress: (pct) => setMediaSend({ text: `${label}جارٍ إرسال «${f.name}» … ${pct}%` }),
        });
      }
      setMediaSend({ text: files.length > 1 ? `تم إرسال ${files.length} ملفات إلى الكمبيوتر` : 'تم الإرسال إلى الكمبيوتر' });
      await refreshDownloadsCatalog();
    } catch (err) {
      setMediaSend({ text: err instanceof Error ? err.message : 'تعذّر إرسال الملف إلى الكمبيوتر', error: true });
    }
  };

  const handleImportToDownloads = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    setDlError(null);
    try {
      await downloadsHub.importFilesFromPicker(files);
      await refreshDownloadsCatalog();
    } catch (err) {
      setDlError(err instanceof Error ? err.message : 'تعذّر استيراد الملفات');
    }
  };

  const handlePreviewCatalogItem = async (item: DownloadCatalogItem) => {
    setDlError(null);
    try {
      const localFile = await downloadsHub.findLocalBlobForItem(item);
      const file = localFile || (await downloadsHub.fetchPreviewFile(item));
      setPreviewState({ file, item, isLocal: Boolean(localFile) });
    } catch (err) {
      setDlError(err instanceof Error ? err.message : 'تعذّر فتح معاينة الملف');
    }
  };

  const handleDownloadCatalogItem = async (item: DownloadCatalogItem) => {
    setDlError(null);
    try {
      await downloadsHub.downloadToPhone(item);
      await refreshDownloadsCatalog();
    } catch (err) {
      setDlError(err instanceof Error ? err.message : 'تعذّر تنزيل الملف إلى الجوال');
    }
  };

  const handleOpenOnPc = async (item: DownloadCatalogItem) => {
    setDlError(null);
    try {
      await downloadsHub.openOnPc(item.id);
    } catch (err) {
      setDlError(err instanceof Error ? err.message : 'تعذّر فتح الملف على الكمبيوتر');
    }
  };

  // Deduplicate cross-device copies in 'all' filter & apply search/device filter
  const visibleDownloads = useMemo(() => {
    const q = dlSearch.trim().toLowerCase();
    const seenKeys = new Set<string>();
    // Prefer phone rows first when deduplicating so localRef points to the local copy
    const ordered = [...dlItems].sort((a, b) => {
      if (a.completedAt !== b.completedAt) return b.completedAt.localeCompare(a.completedAt);
      return a.deviceKind === 'phone' ? -1 : 1;
    });

    return ordered.filter((item) => {
      const hasLocalCopy =
        item.deviceKind === 'phone' ||
        Boolean(item.sha256 && localShaSet.has(item.sha256.toLowerCase()));

      if (dlFilter === 'self' && !hasLocalCopy) return false;
      if (dlFilter === 'peer' && item.deviceKind !== 'desktop') return false;
      if (q && !item.name.toLowerCase().includes(q)) return false;

      if (dlFilter === 'all' && (item.availableOnBoth || hasLocalCopy)) {
        const key = item.sha256 ? `sha:${item.sha256.toLowerCase()}` : `ns:${item.name.toLowerCase()}:${item.size}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
      }
      return true;
    });
  }, [dlItems, dlFilter, dlSearch, localShaSet]);

  if (loading) {
    return <StateBox kind="loading" title="جارٍ تحميل الملفات والتنزيلات..." />;
  }

  if (desktops.length === 0) {
    return (
      <StateBox
        kind="permission"
        title="لم يتم إقران كمبيوتر بعد"
        reason="اقترن بالكمبيوتر أولًا لتبادل الملفات ومزامنة التنزيلات في الاتجاهين."
        actionLabel="ربط الكمبيوتر"
        onAction={() => navigate('/pair')}
      />
    );
  }

  return (
    <div className="col">
      {incomingPush && (
        <div className="card col" style={{ borderColor: 'var(--primary)', background: 'var(--primary-soft)' }}>
          <strong>ملفات واردة من {incomingPush.desktopName}</strong>
          <div className="col" style={{ gap: 4 }}>
            {incomingPush.files.map((f, i) => (
              <div key={i} className="row-between">
                <bdi dir="auto">{f.name}</bdi>
                <span className="ltr-inline muted">{formatBytesAr(f.size)}</span>
              </div>
            ))}
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                const deskId = incomingPush.desktopId;
                setIncomingPush(null);
                setSelectedDesktopId(deskId);
                void openFilesSession(deskId);
              }}
            >
              قبول وبدء الاستقبال
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setIncomingPush(null)}
            >
              تجاهل
            </button>
          </div>
        </div>
      )}

      {/* Prominent Cross-Device Downloads Hub («التنزيلات») */}
      <section className="card col" data-testid="downloads-hub-section">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <div className="row" style={{ gap: 8 }}>
              <Download size={19} color="var(--primary)" />
              <h2 className="card-title" style={{ margin: 0 }}>التنزيلات</h2>
            </div>
            <div className="muted" style={{ fontSize: '0.8rem', marginTop: 2 }}>
              {dlSyncedAt
                ? `آخر مزامنة: ${new Date(dlSyncedAt).toLocaleTimeString('ar-SA-u-nu-latn')}`
                : 'الملفات المستلمة والمحمّلة عبر الجوال والكمبيوتر'}
              {(dlOffline || !currentDesktop?.online) && ' · وضع دون اتصال بالكمبيوتر'}
            </div>
          </div>

          <div className="row" style={{ gap: 6 }}>
            <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
              <Plus size={15} />
              <span>استيراد ملف</span>
              <input
                type="file"
                multiple
                data-testid="import-downloads-input"
                style={{ display: 'none' }}
                onChange={(e) => void handleImportToDownloads(e)}
              />
            </label>
            <button
              type="button"
              className="icon-btn"
              aria-label="مزامنة التنزيلات"
              title="مزامنة التنزيلات"
              onClick={() => {
                if (currentDesktop?.online) {
                  void phoneWs
                    .sendPcCommand(currentDesktop.deviceId, { kind: 'sync_downloads' })
                    .finally(() => void refreshDownloadsCatalog());
                } else {
                  void refreshDownloadsCatalog();
                }
              }}
            >
              <RefreshCw size={16} />
            </button>
          </div>
        </div>

        <div className="row" style={{ position: 'relative' }}>
          <Search
            size={16}
            color="var(--text-muted)"
            style={{ position: 'absolute', insetInlineStart: 12, pointerEvents: 'none' }}
          />
          <input
            className="input"
            data-testid="downloads-search-input"
            style={{ paddingInlineStart: 36 }}
            value={dlSearch}
            onChange={(e) => setDlSearch(e.target.value)}
            placeholder="بحث باسم الملف (مثال: PDF أو تقرير)..."
          />
        </div>

        <div className="filter-chips" role="group" aria-label="تصفية التنزيلات حسب الجهاز">
          <button
            type="button"
            data-testid="dl-filter-all"
            className={`chip-btn ${dlFilter === 'all' ? 'active' : ''}`}
            onClick={() => setDlFilter('all')}
          >
            كل الأجهزة
          </button>
          <button
            type="button"
            data-testid="dl-filter-self"
            className={`chip-btn ${dlFilter === 'self' ? 'active' : ''}`}
            onClick={() => setDlFilter('self')}
          >
            هذا الجهاز
          </button>
          <button
            type="button"
            data-testid="dl-filter-peer"
            className={`chip-btn ${dlFilter === 'peer' ? 'active' : ''}`}
            onClick={() => setDlFilter('peer')}
          >
            {currentDesktop?.name || 'الكمبيوتر'}
          </button>
        </div>

        {dlError && <StateBox kind="error" title="تنبيه في التنزيلات" reason={dlError} />}

        {visibleDownloads.length === 0 ? (
          <div className="muted">لا توجد ملفات مطابقة في التنزيلات بعد.</div>
        ) : (
          <div className="col" style={{ gap: 8 }}>
            {visibleDownloads.map((item) => {
              const hasLocalCopy =
                item.deviceKind === 'phone' ||
                Boolean(item.sha256 && localShaSet.has(item.sha256.toLowerCase()));
              const onBoth = Boolean(item.availableOnBoth || (item.deviceKind === 'desktop' && hasLocalCopy));
              const activePull = dlPulls.find((p) => p.downloadId === item.id && p.status === 'active');
              const peerOnline = Boolean(currentDesktop?.online);

              return (
                <div
                  key={item.id}
                  className="card col"
                  style={{ padding: 12, gap: 8, background: 'var(--surface-alt)' }}
                  data-testid="downloads-catalog-card"
                  data-filename={item.name}
                >
                  <div className="row-between" style={{ alignItems: 'flex-start' }}>
                    <div style={{ minInlineSize: 0 }}>
                      <strong style={{ display: 'block', wordBreak: 'break-word' }}>
                        <bdi dir="auto">{item.name}</bdi>
                      </strong>
                      <div className="muted ltr-inline" style={{ fontSize: '0.8rem', marginTop: 2 }}>
                        {formatBytesAr(item.size)} ·{' '}
                        {new Date(item.completedAt).toLocaleString('ar-SA-u-ca-gregory-nu-latn', {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    </div>

                    {onBoth ? (
                      <span className="badge badge-success">متاح على الجهازين</span>
                    ) : hasLocalCopy ? (
                      <span className="badge badge-muted">هذا الجهاز</span>
                    ) : peerOnline ? (
                      <span className="badge badge-muted">{item.deviceName}</span>
                    ) : (
                      <span className="badge badge-warning">يتطلب اتصال الجهاز</span>
                    )}
                  </div>

                  {activePull && (
                    <div className="col" style={{ gap: 4 }}>
                      <div className="row-between muted" style={{ fontSize: '0.78rem' }}>
                        <span>جارٍ التنزيل إلى الجوال...</span>
                        <span className="ltr-inline">{activePull.progressPct}%</span>
                      </div>
                      <div className="gauge-track">
                        <div className="gauge-fill" style={{ width: `${activePull.progressPct}%` }} />
                      </div>
                    </div>
                  )}

                  <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                    {hasLocalCopy ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="dl-open-local-btn"
                        onClick={() => void handlePreviewCatalogItem(item)}
                      >
                        <Eye size={15} />
                        <span>فتح / معاينة</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          data-testid="dl-preview-btn"
                          disabled={!peerOnline}
                          onClick={() => void handlePreviewCatalogItem(item)}
                        >
                          <Eye size={15} />
                          <span>معاينة على الجوال</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          data-testid="dl-download-btn"
                          disabled={!peerOnline || Boolean(activePull)}
                          onClick={() => void handleDownloadCatalogItem(item)}
                        >
                          <ArrowDownToLine size={15} />
                          <span>تنزيل إلى الجوال</span>
                        </button>
                      </>
                    )}

                    {(item.deviceKind === 'desktop' || onBoth) && peerOnline && item.localRef && !item.localRef.startsWith('idb:') && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        data-testid="dl-open-pc-btn"
                        onClick={() => void handleOpenOnPc(item)}
                      >
                        <ExternalLink size={14} />
                        <span>فتح على الكمبيوتر</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Bidirectional Direct Transfer Channel */}
      <div className="card col">
        <div className="row-between">
          <div>
            <h2 className="card-title" style={{ margin: 0 }}>إرسال وتصفح ملفات الكمبيوتر</h2>
            <div className="muted">
              {channelReady
                ? 'قناة الملفات المباشرة مفتوحة وجاهزة (تعمل مع البث المباشر أو بدونه)'
                : 'افتح قناة الملفات لتصفح المجلدات المشاركة أو نقل الملفات الضخمة'}
            </div>
          </div>
          <span className={`badge ${channelReady ? 'badge-success' : 'badge-muted'}`}>
            {channelReady ? 'قناة الملفات متصلة' : 'غير متصلة'}
          </span>
        </div>

        {channelReady && (
          <div className="row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="simulate-disconnect-btn"
              onClick={() => {
                rtcSessionManager.stopByUser();
                setChannelReady(false);
              }}
            >
              إيقاف الاتصال مؤقتًا
            </button>
          </div>
        )}

        {!channelReady && (
          <div className="col">
            {sessionPhase === 'waiting_approval' && (
              <StateBox kind="loading" title="بانتظار الموافقة على الكمبيوتر..." />
            )}
            {sessionPhase === 'connecting' && (
              <StateBox kind="loading" title="جارٍ فتح قناة نقل الملفات..." />
            )}
            {sessionPhase === 'failed' && (
              <StateBox
                kind="error"
                title="تعذّر الاتصال بقناة الملفات"
                reason={sessionReason}
                actionLabel="إعادة المحاولة"
                onAction={() => void openFilesSession()}
              />
            )}
            {currentDesktop && !currentDesktop.online && (
              <StateBox kind="offline" title="الكمبيوتر غير متصل" reason="شغّل تطبيق جسر على Windows أولًا." />
            )}
            <button
              type="button"
              className="btn btn-primary"
              disabled={!currentDesktop?.online || sessionPhase === 'waiting_approval' || sessionPhase === 'connecting'}
              onClick={() => void openFilesSession()}
            >
              <FolderOpen size={18} />
              <span>اتصال بنظام ملفات الكمبيوتر</span>
            </button>
          </div>
        )}

        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
          <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
            <ArrowUpFromLine size={18} />
            <span>إرسال إلى الكمبيوتر</span>
            <input
              type="file"
              multiple
              data-testid="upload-file-input"
              style={{ display: 'none' }}
              onChange={(e) => void handleUploadPick(e)}
            />
          </label>

          <label
            className={`btn btn-secondary ${currentDesktop?.online ? '' : 'disabled'}`}
            style={{ cursor: currentDesktop?.online ? 'pointer' : 'not-allowed', opacity: currentDesktop?.online ? 1 : 0.5 }}
          >
            <Images size={18} />
            <span>صور وفيديو للكمبيوتر</span>
            <input
              type="file"
              multiple
              accept="image/*,video/*"
              data-testid="media-to-pc-input"
              disabled={!currentDesktop?.online}
              style={{ display: 'none' }}
              onChange={(e) => void handleMediaToPc(e)}
            />
          </label>

          {roots.filter((r) => r.allowReceive).length > 0 && (
            <select
              className="select"
              style={{ width: 'auto', minWidth: 180 }}
              value={selectedUploadRoot}
              onChange={(e) => setSelectedUploadRoot(e.target.value)}
            >
              {roots
                .filter((r) => r.allowReceive)
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    الوجهة: {r.label}
                  </option>
                ))}
            </select>
          )}
        </div>
        {mediaSend && (
          <div
            className="muted"
            role="status"
            style={{ fontSize: '0.85rem', color: mediaSend.error ? 'var(--danger)' : undefined }}
          >
            {mediaSend.text}
          </div>
        )}
      </div>

      {/* Active & History transfers (separated from completed Downloads Hub) */}
      <div className="card col">
        <h2 className="card-title">عمليات النقل الجارية والسجل ({transfers.length})</h2>
        {transfers.length === 0 ? (
          <div className="muted">لا توجد عمليات نقل جارية حاليًا.</div>
        ) : (
          <div className="col">
            {transfers.map((tr) => (
              <div
                key={tr.transferId}
                className="card"
                style={{ padding: 12, background: 'var(--surface-alt)' }}
                data-testid={`transfer-${tr.transferId}`}
              >
                <div className="row-between">
                  <div className="row">
                    {tr.direction === 'upload' ? <ArrowUpFromLine size={16} /> : <ArrowDownToLine size={16} />}
                    <strong>
                      <bdi dir="auto">{tr.name}</bdi>
                    </strong>
                  </div>
                  <span
                    className={`badge ${
                      tr.status === 'completed'
                        ? 'badge-success'
                        : tr.status === 'failed' || tr.status === 'canceled'
                          ? 'badge-danger'
                          : 'badge-warning'
                    }`}
                  >
                    {tr.status === 'completed'
                      ? 'مكتمل ومتحقق منه'
                      : tr.status === 'active'
                        ? 'جارٍ النقل'
                        : tr.status === 'paused'
                          ? 'متوقف مؤقتًا'
                          : tr.status === 'canceled'
                            ? 'ملغى'
                            : 'فشل'}
                  </span>
                </div>

                <div className="row-between muted" style={{ marginTop: 6, fontSize: '0.84rem' }}>
                  <span className="ltr-inline">
                    {formatBytesAr(tr.bytesDone)} / {formatBytesAr(tr.size)} ({tr.progressPct}%)
                  </span>
                  {tr.status === 'active' && (
                    <span className="ltr-inline">
                      {formatBytesAr(tr.speedBps)}/s {tr.etaSec !== null ? `· ${tr.etaSec}s` : ''}
                    </span>
                  )}
                </div>

                <div className="gauge-track" style={{ marginTop: 6 }}>
                  <div
                    style={{
                      width: `${tr.progressPct}%`,
                      height: '100%',
                      background: tr.status === 'completed' ? 'var(--success)' : 'var(--primary)',
                    }}
                  />
                </div>

                {tr.error && <div className="muted" style={{ color: 'var(--danger)', marginTop: 6 }}>{tr.error}</div>}

                {tr.conflict && (
                  <div className="state-box offline" style={{ marginTop: 10 }}>
                    <div className="row">
                      <AlertTriangle size={18} />
                      <span>
                        يوجد ملف بنفس الاسم (<bdi dir="auto">{tr.conflict.existingName}</bdi> ·{' '}
                        <bdi dir="ltr">{formatBytesAr(tr.conflict.existingSize)}</bdi>)
                      </span>
                    </div>
                    {replaceConfirmId === tr.transferId ? (
                      <div className="col" style={{ gap: 6 }}>
                        <span>تأكيد استبدال الملف الموجود على الكمبيوتر؟</span>
                        <div className="row">
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => {
                              setReplaceConfirmId(null);
                              fileTransferEngine.resolveConflict(tr.transferId, 'replace');
                            }}
                          >
                            نعم، استبدال
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setReplaceConfirmId(null)}
                          >
                            رجوع
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="row" style={{ flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => fileTransferEngine.resolveConflict(tr.transferId, 'keep_both')}
                        >
                          الاحتفاظ بالنسختين
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => setReplaceConfirmId(tr.transferId)}
                        >
                          استبدال
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => fileTransferEngine.resolveConflict(tr.transferId, 'skip')}
                        >
                          تخطي
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                  {(tr.status === 'active' || tr.status === 'paused') && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => fileTransferEngine.cancelTransfer(tr.transferId)}
                    >
                      <XCircle size={14} />
                      <span>إلغاء</span>
                    </button>
                  )}
                  {(tr.status === 'paused' || tr.status === 'failed') && tr.direction === 'upload' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => fileTransferEngine.retryTransfer(tr.transferId)}
                    >
                      <RefreshCw size={14} />
                      <span>استئناف</span>
                    </button>
                  )}
                  {tr.status === 'completed' && tr.direction === 'download' && tr.savedFile && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void saveDownloadedFile(tr.savedFile!, tr.name)}
                    >
                      <Save size={14} />
                      <span>حفظ الملف</span>
                    </button>
                  )}
                  {tr.status === 'completed' && (
                    <span className="row muted" style={{ fontSize: '0.82rem' }}>
                      <CheckCircle2 size={14} color="var(--success)" />
                      <span>تم التحقق من السلامة (SHA-256)</span>
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* PC Folder Browser */}
      {channelReady && (
        <div className="card col" data-testid="pc-folder-browser">
          <div className="row-between">
            <h2 className="card-title" style={{ margin: 0 }}>تصفح مجلدات الكمبيوتر</h2>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadRoots()}>
              <RefreshCw size={14} />
              <span>تحديث</span>
            </button>
          </div>

          {roots.filter((r) => r.allowBrowse).length === 0 ? (
            <div className="muted">
              لم تفعّل تصفح أي مجلد في إعدادات الكمبيوتر بعد. فعّل خيار «تصفح وتنزيل» على المجلد المطلوب في الكمبيوتر.
            </div>
          ) : (
            <>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                {roots
                  .filter((r) => r.allowBrowse)
                  .map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className={`btn btn-sm ${browseRootId === r.id ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => void openFolder(r.id, '')}
                    >
                      {r.label}
                    </button>
                  ))}
              </div>

              {relPath && (
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      const parts = relPath.split('/').filter(Boolean);
                      parts.pop();
                      void openFolder(browseRootId, parts.join('/'));
                    }}
                  >
                    رجوع للمجلد الأعلى
                  </button>
                  <span className="muted ltr-inline">/{relPath}</span>
                </div>
              )}

              {loadingBrowse && <StateBox kind="loading" title="جارٍ قراءة المجلد..." />}
              {browseError && <StateBox kind="error" title="تعذّر التصفح" reason={browseError} />}

              <div className="col" style={{ gap: 6 }}>
                {entries.map((ent) => (
                  <div
                    key={ent.name}
                    className="row-between"
                    style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--surface-alt)' }}
                  >
                    <div className="row">
                      {ent.isDir ? <Folder size={17} color="var(--primary)" /> : <FileIcon size={17} />}
                      <bdi dir="auto">{ent.name}</bdi>
                    </div>
                    {ent.isDir ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void openFolder(browseRootId, relPath ? `${relPath}/${ent.name}` : ent.name)}
                      >
                        فتح
                      </button>
                    ) : (
                      <div className="row">
                        <span className="muted ltr-inline">{formatBytesAr(ent.size)}</span>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          aria-label={`تنزيل إلى الجوال ${ent.name}`}
                          onClick={() =>
                            fileTransferEngine.requestDownload(
                              browseRootId,
                              relPath ? `${relPath}/${ent.name}` : ent.name
                            )
                          }
                        >
                          تنزيل
                        </button>
                      </div>
                    )}
                  </div>
                ))}
                {!loadingBrowse && entries.length === 0 && (
                  <div className="muted">المجلد فارغ.</div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <ShareSheetSetupCard />

      <FilePreviewModal
        file={previewState?.file ?? null}
        item={previewState?.item ?? null}
        isLocalCopy={Boolean(previewState?.isLocal)}
        onClose={() => setPreviewState(null)}
        onDownloadToPhone={(item) => void handleDownloadCatalogItem(item)}
      />
    </div>
  );
};
