import React, { useEffect, useState } from 'react';
import {
  Check,
  ClipboardCopy,
  ClipboardPaste,
  Clock,
  ChevronDown,
  ChevronUp,
  Send,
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
  const [showManualInput, setShowManualInput] = useState(false);
  const [manualText, setManualText] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<'pull' | 'push' | null>(null);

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
        setHistory((prev) => [msg.entry, ...prev.filter((x) => x.id !== msg.entry.id)].slice(0, 20));
      }
    });
  }, []);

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

      <div className="row" style={{ gap: 8 }}>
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
          <span>{busy === 'push' ? 'جارٍ الإرسال...' : 'إرسال للكمبيوتر'}</span>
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
        <div className="col" style={{ gap: 6, maxBlockSize: 190, overflowY: 'auto' }}>
          {history.slice(0, 8).map((item) => (
            <button
              key={item.id}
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
                textAlign: 'start',
                padding: '8px 10px',
                borderRadius: 12,
                background: 'var(--surface-alt)',
                border: '0.5px solid var(--border)',
                color: 'inherit',
                cursor: 'pointer',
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
          ))}
        </div>
      )}
    </section>
  );
};
