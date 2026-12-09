import React, { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  Check,
  ClipboardCopy,
  ClipboardPaste,
  Clock,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Search,
  Send,
  Star,
  Laptop,
  Smartphone,
} from 'lucide-react';
import { formatRelativePastAr, type ClipboardEntryDto } from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';
import { hapticTap } from '../ui/routes';

export const UniversalClipboardCard: React.FC<{ pcOnline: boolean }> = ({ pcOnline }) => {
  const [latest, setLatest] = useState<ClipboardEntryDto | null>(null);
  const [history, setHistory] = useState<ClipboardEntryDto[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [showManualInput, setShowManualInput] = useState(false);
  const [manualText, setManualText] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<'pull' | 'push' | 'handoff' | null>(null);

  const flashStatus = (msg: string) => {
    setStatusMsg(msg);
    window.setTimeout(() => {
      setStatusMsg((cur) => (cur === msg ? null : cur));
    }, 2600);
  };

  const load = async () => {
    try {
      const res = await apiFetch<{ latest: ClipboardEntryDto | null; history: ClipboardEntryDto[] }>('/api/clipboard');
      setLatest(res.latest);
      setHistory(res.history || []);
    } catch {
      // ignore offline
    }
  };

  useEffect(() => {
    void load();
    return phoneWs.onMessage((msg) => {
      if (msg.type === 'clipboard.updated' && msg.entry) {
        setLatest(msg.entry);
        setHistory((prev) => [msg.entry, ...prev.filter((x) => x.id !== msg.entry.id)].slice(0, 50));
      } else if (msg.type === 'continuity.handoff') {
        flashStatus(`Handoff من الكمبيوتر: ${msg.title.slice(0, 32)}`);
        void load();
      }
    });
  }, []);

  const handleHandoffFromPc = async () => {
    hapticTap();
    setBusy('handoff');
    try {
      const res = await apiFetch<{ ok: boolean; title: string; url: string | null; text: string }>(
        '/api/continuity/handoff',
        { method: 'POST', body: JSON.stringify({ direction: 'pc_to_phone' }) }
      );
      if (res.url) {
        flashStatus('تم سحب الرابط من الكمبيوتر — جارٍ فتحه ✓');
        window.open(res.url, '_blank', 'noopener,noreferrer');
      } else if (res.text) {
        await navigator.clipboard?.writeText(res.text).catch(() => {});
        flashStatus(`تم سحب السياق من الكمبيوتر: ${res.title.slice(0, 28)} ✓`);
      }
      await load();
    } catch (err) {
      flashStatus(err instanceof Error ? err.message : 'تعذّر سحب السياق من الكمبيوتر');
    } finally {
      setBusy(null);
    }
  };

  const handleTogglePin = async (item: ClipboardEntryDto) => {
    hapticTap();
    try {
      const res = await apiFetch<{ ok: boolean; pinned: boolean }>(`/api/clipboard/${encodeURIComponent(item.id)}/pin`, {
        method: 'POST',
        body: JSON.stringify({ pinned: !item.pinned }),
      });
      setHistory((prev) =>
        prev
          .map((x) => (x.id === item.id ? { ...x, pinned: res.pinned } : x))
          .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
      );
    } catch {
      // ignore
    }
  };

  const handlePasteFromPc = async () => {
    hapticTap();
    setBusy('pull');
    try {
      let text = '';
      if (pcOnline) {
        const res = await apiFetch<{ ok: boolean; text: string; entry: ClipboardEntryDto | null }>(
          '/api/clipboard/pull-pc',
          { method: 'POST', body: '{}' }
        );
        text = res.text || '';
        if (res.entry) {
          setLatest(res.entry);
          setHistory((prev) => [res.entry!, ...prev.filter((x) => x.id !== res.entry!.id)].slice(0, 20));
        }
      } else if (latest?.text) {
        text = latest.text;
      }

      if (!text) {
        flashStatus('حافظة الكمبيوتر فارغة حاليًا');
        return;
      }
      await navigator.clipboard.writeText(text);
      flashStatus('تم النسخ إلى حافظة الآيفون ✓');
    } catch (err) {
      flashStatus(err instanceof Error ? err.message : 'تعذّر قراءة حافظة الكمبيوتر');
    } finally {
      setBusy(null);
    }
  };

  const pushTextToPc = async (text: string) => {
    const cleaned = text.trim();
    if (!cleaned) return;
    setBusy('push');
    try {
      const res = await apiFetch<{ ok: boolean; entry: ClipboardEntryDto; pushedToPc: boolean }>(
        '/api/clipboard/sync',
        {
          method: 'POST',
          body: JSON.stringify({ text: cleaned, pushToPc: true }),
        }
      );
      setLatest(res.entry);
      setHistory((prev) => [res.entry, ...prev.filter((x) => x.id !== res.entry.id)].slice(0, 20));
      setManualText('');
      setShowManualInput(false);
      flashStatus(res.pushedToPc ? 'نُسخ فورًا في حافظة الكمبيوتر (Ctrl+V) ✓' : 'تم حفظه في الحافظة السحابية ✓');
    } catch (err) {
      flashStatus(err instanceof Error ? err.message : 'تعذّرت مزامنة الحافظة');
    } finally {
      setBusy(null);
    }
  };

  const handleSendPhoneClipboard = async () => {
    hapticTap();
    try {
      if (navigator.clipboard?.readText) {
        const clip = await navigator.clipboard.readText();
        if (clip && clip.trim()) {
          await pushTextToPc(clip);
          return;
        }
      }
      setShowManualInput(true);
    } catch {
      // iOS Safari may require manual paste into an input
      setShowManualInput(true);
    }
  };

  return (
    <section className="card col" style={{ gap: 12 }} data-testid="universal-clipboard-card">
      <div className="row-between">
        <div className="row" style={{ gap: 8 }}>
          <span className="bento-icon-badge cyan" style={{ inlineSize: 34, blockSize: 34 }}>
            <ClipboardCopy size={17} />
          </span>
          <div>
            <div style={{ fontWeight: 700, fontSize: '0.94rem' }}>الحافظة الفورية</div>
            <div className="muted" style={{ fontSize: '0.76rem' }}>
              مزامنة فورية بين الآيفون والويندوز
            </div>
          </div>
        </div>
        {history.length > 1 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setShowHistory((v) => !v)}
          >
            <Clock size={14} />
            <span>السجل ({history.length})</span>
            {showHistory ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        )}
      </div>

      {latest && (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 14,
            background: 'var(--surface-alt)',
            border: '0.5px solid var(--border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
          }}
        >
          <div className="row-between" style={{ fontSize: '0.74rem' }}>
            <span className="row muted" style={{ gap: 5 }}>
              {latest.sourceKind === 'desktop' ? <Laptop size={12} /> : <Smartphone size={12} />}
              <span>{latest.sourceDeviceName}</span>
            </span>
            <span className="muted">{formatRelativePastAr(latest.createdAt)}</span>
          </div>
          <div
            style={{
              fontSize: '0.84rem',
              lineHeight: 1.45,
              wordBreak: 'break-word',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {latest.text}
          </div>
        </div>
      )}

      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          style={{ flex: 1 }}
          disabled={busy !== null}
          data-testid="clipboard-pull-pc-btn"
          onClick={() => void handlePasteFromPc()}
        >
          <ClipboardPaste size={15} />
          <span>{busy === 'pull' ? 'جارٍ الجلب...' : 'لصق من الكمبيوتر'}</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          style={{ flex: 1 }}
          disabled={busy !== null}
          data-testid="clipboard-push-pc-btn"
          onClick={() => void handleSendPhoneClipboard()}
        >
          <Send size={15} />
          <span>{busy === 'push' ? 'جارٍ الإرسال...' : 'أكمله على الكمبيوتر'}</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy !== null || !pcOnline}
          onClick={() => void handleHandoffFromPc()}
          title="اسحب الرابط أو النص النشط من الكمبيوتر فورًا (Handoff)"
        >
          <ArrowLeftRight size={15} />
          <span>{busy === 'handoff' ? 'جارٍ...' : 'Handoff'}</span>
        </button>
      </div>

      {showManualInput && (
        <div className="row" style={{ gap: 6 }}>
          <input
            type="text"
            className="input"
            placeholder="الصق النص أو الرابط هنا لإرساله للكمبيوتر..."
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && manualText.trim()) void pushTextToPc(manualText);
            }}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!manualText.trim() || busy !== null}
            onClick={() => void pushTextToPc(manualText)}
          >
            إرسال
          </button>
        </div>
      )}

      {statusMsg && (
        <div
          className="row"
          style={{
            gap: 6,
            fontSize: '0.8rem',
            color: 'var(--success)',
            fontWeight: 600,
          }}
        >
          <Check size={14} />
          <span>{statusMsg}</span>
        </div>
      )}

      {showHistory && history.length > 0 && (
        <div className="col" style={{ gap: 8 }}>
          <div className="row" style={{ gap: 6, padding: '6px 10px', borderRadius: 10, background: 'var(--surface-alt)', border: '1px solid var(--border)' }}>
            <Search size={14} color="var(--muted)" />
            <input
              type="search"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder={`ابحث في آلة زمن الحافظة (${history.length} عنصر)...`}
              style={{ flex: 1, border: 'none', background: 'transparent', color: 'var(--text)', outline: 'none', fontSize: '0.8rem' }}
            />
          </div>
          <div className="col" style={{ gap: 6, maxBlockSize: 240, overflowY: 'auto' }}>
            {history
              .filter((item) => !searchQ.trim() || item.text.toLowerCase().includes(searchQ.trim().toLowerCase()))
              .slice(0, 50)
              .map((item) => {
                const isUrl = item.kind === 'url' || /^https?:\/\/\S+$/i.test(item.text.trim());
                return (
                  <div
                    key={item.id}
                    className="row-between"
                    style={{
                      gap: 8,
                      padding: '8px 10px',
                      borderRadius: 12,
                      background: item.pinned ? 'rgba(255, 204, 0, 0.1)' : 'var(--surface-alt)',
                      border: item.pinned ? '1px solid rgba(255, 204, 0, 0.35)' : '0.5px solid var(--border)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={async () => {
                        hapticTap();
                        try {
                          await navigator.clipboard.writeText(item.text);
                          flashStatus('تم النسخ لحافظة الآيفون ✓');
                        } catch {
                          // ignore
                        }
                      }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        textAlign: 'start',
                        background: 'transparent',
                        border: 'none',
                        color: 'inherit',
                        cursor: 'pointer',
                        padding: 0,
                      }}
                    >
                      <div
                        style={{
                          fontSize: '0.81rem',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {item.text}
                      </div>
                      <div className="muted" style={{ fontSize: '0.72rem', marginTop: 2 }}>
                        {item.sourceDeviceName} · {formatRelativePastAr(item.createdAt)}
                      </div>
                    </button>
                    <div className="row" style={{ gap: 4, flexShrink: 0 }}>
                      {isUrl && (
                        <a
                          href={item.text.trim()}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-secondary btn-sm"
                          style={{ padding: '4px 6px' }}
                          aria-label="فتح الرابط"
                        >
                          <ExternalLink size={13} />
                        </a>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ padding: '4px 6px', color: item.pinned ? '#ffcc00' : undefined }}
                        onClick={() => void handleTogglePin(item)}
                        aria-label={item.pinned ? 'إلغاء التثبيت' : 'تثبيت في المفضلة'}
                      >
                        <Star size={13} fill={item.pinned ? '#ffcc00' : 'none'} />
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}
    </section>
  );
};
