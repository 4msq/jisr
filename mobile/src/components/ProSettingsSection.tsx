import React, { useEffect, useState } from 'react';
import {
  Bell,
  Brain,
  Check,
  Copy,
  Download,
  KeyRound,
  Play,
  Plus,
  RefreshCw,
  Smartphone,
  Trash2,
} from 'lucide-react';
import {
  formatRelativePastAr,
  type AssistantMemoryCategory,
  type AssistantMemoryDto,
  type PcAlertDto,
} from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';

interface ShortcutPreset {
  id: string;
  title: string;
  description: string;
  bodyTemplate: Record<string, unknown>;
}

interface ShortcutStatusDto {
  key: string;
  endpointUrl: string;
  downloadUrl?: string;
  lastUsedAt: string | null;
  presets: ShortcutPreset[];
}

const CATEGORY_LABELS: Record<AssistantMemoryCategory, string> = {
  preference: 'تفضيل',
  project: 'مشروع',
  folder: 'مجلد',
  person: 'شخص',
  routine: 'روتين',
  general: 'عام',
};

export const ProSettingsSection: React.FC = () => {
  const [memories, setMemories] = useState<AssistantMemoryDto[]>([]);
  const [memInput, setMemInput] = useState('');
  const [memCategory, setMemCategory] = useState<AssistantMemoryCategory>('preference');
  const [savingMem, setSavingMem] = useState(false);

  const [alerts, setAlerts] = useState<PcAlertDto[]>([]);
  const [unreadAlerts, setUnreadAlerts] = useState(0);

  const [shortcut, setShortcut] = useState<ShortcutStatusDto | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testingShortcut, setTestingShortcut] = useState(false);

  const loadAll = async () => {
    const [mRes, aRes, sRes] = await Promise.allSettled([
      apiFetch<{ items: AssistantMemoryDto[] }>('/api/memories'),
      apiFetch<{ items: PcAlertDto[]; unreadCount: number }>('/api/alerts'),
      apiFetch<ShortcutStatusDto>('/api/shortcuts/status'),
    ]);
    if (mRes.status === 'fulfilled') setMemories(mRes.value.items || []);
    if (aRes.status === 'fulfilled') {
      setAlerts(aRes.value.items || []);
      setUnreadAlerts(aRes.value.unreadCount || 0);
    }
    if (sRes.status === 'fulfilled') setShortcut(sRes.value);
  };

  useEffect(() => {
    void loadAll();
    return phoneWs.onMessage((msg) => {
      if (msg.type === 'pc.alert' && msg.alert) {
        setAlerts((prev) => [msg.alert, ...prev].slice(0, 30));
        setUnreadAlerts((n) => n + 1);
      }
    });
  }, []);

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
    } catch {
      // ignore
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memInput.trim()) return;
    setSavingMem(true);
    try {
      const res = await apiFetch<{ ok: boolean; item: AssistantMemoryDto }>('/api/memories', {
        method: 'POST',
        body: JSON.stringify({ content: memInput.trim(), category: memCategory }),
      });
      setMemories((prev) => [res.item, ...prev.filter((x) => x.id !== res.item.id)]);
      setMemInput('');
    } finally {
      setSavingMem(false);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    await apiFetch(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setMemories((prev) => prev.filter((x) => x.id !== id));
  };

  const handleMarkAlertsRead = async () => {
    await apiFetch('/api/alerts/mark-read', { method: 'POST', body: '{}' });
    setUnreadAlerts(0);
    setAlerts((prev) => prev.map((a) => ({ ...a, readAt: a.readAt || new Date().toISOString() })));
  };

  const handleRegenerateShortcutKey = async () => {
    const res = await apiFetch<{ ok: boolean; key: string }>('/api/shortcuts/token', {
      method: 'POST',
      body: '{}',
    });
    setShortcut((prev) => (prev ? { ...prev, key: res.key, lastUsedAt: null } : prev));
  };

  const handleTestShortcut = async () => {
    if (!shortcut) return;
    setTestingShortcut(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/shortcuts/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Jisr-Shortcut-Key': shortcut.key,
        },
        body: JSON.stringify({ action: 'briefing' }),
      });
      const data = (await res.json()) as { ok?: boolean; spokenText?: string; error?: string };
      setTestResult(data.ok ? `نجح الاختبار: ${data.spokenText}` : data.error || 'فشل الاختبار');
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : 'تعذّر اختبار الاختصار');
    } finally {
      setTestingShortcut(false);
    }
  };

  return (
    <>
      {/* 1. Long-Term Personal Memory */}
      <div className="card col" data-testid="memory-settings-card">
        <div className="row-between">
          <div className="row" style={{ gap: 8 }}>
            <Brain size={19} color="var(--primary)" />
            <h2 className="card-title" style={{ margin: 0 }}>ذاكرة جسر الشخصية</h2>
          </div>
          <span className="badge">{memories.length} محفوظة</span>
        </div>
        <p className="muted" style={{ margin: 0 }}>
          يتذكر «جسر» تفضيلاتك ومجلداتك ومشاريعك تلقائيًا في كل محادثة صوتية أو نصية. يمكنك أيضًا قول «تذكّر أن...» مباشرة بالصوت.
        </p>

        <form onSubmit={(e) => void handleAddMemory(e)} className="col" style={{ gap: 8 }}>
          <input
            type="text"
            className="input"
            placeholder="مثال: مجلد مشاريعي في Desktop\Project وأفضل الردود المختصرة"
            value={memInput}
            onChange={(e) => setMemInput(e.target.value)}
          />
          <div className="row" style={{ gap: 8 }}>
            <select
              className="input"
              style={{ flex: 1 }}
              value={memCategory}
              onChange={(e) => setMemCategory(e.target.value as AssistantMemoryCategory)}
            >
              {(Object.keys(CATEGORY_LABELS) as AssistantMemoryCategory[]).map((cat) => (
                <option key={cat} value={cat}>
                  {CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
            <button type="submit" className="btn btn-primary btn-sm" disabled={savingMem || !memInput.trim()}>
              <Plus size={15} />
              <span>حفظ بالذاكرة</span>
            </button>
          </div>
        </form>

        {memories.length === 0 ? (
          <div className="muted" style={{ fontSize: '0.82rem' }}>
            لا توجد ذكريات محفوظة بعد — أضف واحدة هنا أو أخبر «جسر» بصوتك بما تريد أن يتذكره.
          </div>
        ) : (
          <div className="col" style={{ gap: 6 }}>
            {memories.map((m) => (
              <div
                key={m.id}
                className="row-between"
                style={{
                  padding: '9px 11px',
                  borderRadius: 12,
                  background: 'var(--surface-alt)',
                  border: '0.5px solid var(--border)',
                  gap: 8,
                }}
              >
                <div className="col" style={{ gap: 3, minWidth: 0, flex: 1 }}>
                  <span className="badge" style={{ alignSelf: 'flex-start', fontSize: '0.7rem' }}>
                    {CATEGORY_LABELS[m.category] || m.category}
                  </span>
                  <div style={{ fontSize: '0.84rem', lineHeight: 1.4 }}>{m.content}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label="حذف الذاكرة"
                  onClick={() => void handleDeleteMemory(m.id)}
                >
                  <Trash2 size={15} color="var(--danger)" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Smart PC Monitoring & Alerts */}
      <div className="card col" data-testid="alerts-settings-card">
        <div className="row-between">
          <div className="row" style={{ gap: 8 }}>
            <Bell size={19} color="var(--primary)" />
            <h2 className="card-title" style={{ margin: 0 }}>مراقبة وتنبيهات الكمبيوتر</h2>
          </div>
          {unreadAlerts > 0 && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleMarkAlertsRead()}>
              تحديد الكل كمقروء ({unreadAlerts})
            </button>
          )}
        </div>
        <p className="muted" style={{ margin: 0 }}>
          يصلك تنبيه فوري على الآيفون عند اكتمال تحميل ملف كبير (5MB+)، أو استمرار ضغط المعالج/الذاكرة، أو انخفاض بطارية اللابتوب.
        </p>

        {alerts.length === 0 ? (
          <div className="muted" style={{ fontSize: '0.82rem' }}>
            كل شيء مستقر — لم تُسجل أي تنبيهات بعد.
          </div>
        ) : (
          <div className="col" style={{ gap: 6, maxBlockSize: 220, overflowY: 'auto' }}>
            {alerts.slice(0, 10).map((a) => (
              <div
                key={a.id}
                style={{
                  padding: '9px 11px',
                  borderRadius: 12,
                  background: 'var(--surface-alt)',
                  border: `0.5px solid ${a.readAt ? 'var(--border)' : 'var(--primary)'}`,
                }}
              >
                <div className="row-between" style={{ gap: 8 }}>
                  <strong style={{ fontSize: '0.84rem' }}>{a.title}</strong>
                  <span className="muted" style={{ fontSize: '0.72rem' }}>
                    {formatRelativePastAr(a.createdAt)}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: '0.79rem', marginTop: 2 }}>
                  {a.body}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. iOS Shortcuts & Siri / Action Button */}
      <div className="card col" data-testid="ios-shortcuts-card">
        <div className="row-between">
          <div className="row" style={{ gap: 8 }}>
            <Smartphone size={19} color="var(--primary)" />
            <h2 className="card-title" style={{ margin: 0 }}>اختصارات iOS و Siri وزر الأكشن</h2>
          </div>
          <span className="badge badge-success">جاهز للربط</span>
        </div>
        <p className="muted" style={{ margin: 0 }}>
          اربط تطبيق «الاختصارات» (Shortcuts) على الآيفون لتنفيذ أي أمر على كمبيوترك بصوت Siri أو بزر الأكشن الجانبي دون فتح التطبيق.
        </p>

        {shortcut && (
          <>
            <div className="col" style={{ gap: 8, padding: 12, borderRadius: 14, background: 'var(--surface-alt)' }}>
              <div className="row-between" style={{ gap: 8 }}>
                <span className="muted" style={{ fontSize: '0.76rem' }}>رابط التنفيذ الثابت (POST)</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void copyText('sc_url', shortcut.endpointUrl)}
                >
                  {copiedId === 'sc_url' ? <Check size={14} /> : <Copy size={14} />}
                  <span>{copiedId === 'sc_url' ? 'تم النسخ' : 'نسخ الرابط'}</span>
                </button>
              </div>
              <div className="ltr-inline" style={{ fontSize: '0.78rem', wordBreak: 'break-all', fontWeight: 600 }}>
                {shortcut.endpointUrl}
              </div>

              <div className="row-between" style={{ gap: 8, marginTop: 4 }}>
                <span className="row muted" style={{ fontSize: '0.76rem', gap: 5 }}>
                  <KeyRound size={13} />
                  <span>مفتاح الاختصار (Header: X-Jisr-Shortcut-Key)</span>
                </span>
                <div className="row" style={{ gap: 4 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void copyText('sc_key', shortcut.key)}
                  >
                    {copiedId === 'sc_key' ? <Check size={14} /> : <Copy size={14} />}
                    <span>{copiedId === 'sc_key' ? 'نُسخ' : 'نسخ'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    title="تجديد المفتاح"
                    onClick={() => void handleRegenerateShortcutKey()}
                  >
                    <RefreshCw size={14} />
                  </button>
                </div>
              </div>
              <div className="ltr-inline muted" style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>
                {shortcut.key}
              </div>
            </div>

            <div className="col" style={{ gap: 6 }}>
              <div style={{ fontWeight: 700, fontSize: '0.84rem' }}>وصفات اختصارات جاهزة (انسخ JSON):</div>
              {shortcut.presets.map((p) => (
                <div
                  key={p.id}
                  className="row-between"
                  style={{
                    padding: '9px 11px',
                    borderRadius: 12,
                    background: 'var(--surface-alt)',
                    border: '0.5px solid var(--border)',
                    gap: 8,
                  }}
                >
                  <div className="col" style={{ gap: 2, minWidth: 0, flex: 1 }}>
                    <strong style={{ fontSize: '0.83rem' }}>{p.title}</strong>
                    <span className="muted" style={{ fontSize: '0.75rem' }}>{p.description}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void copyText(`preset_${p.id}`, JSON.stringify(p.bodyTemplate))}
                  >
                    {copiedId === `preset_${p.id}` ? <Check size={14} /> : <Copy size={14} />}
                    <span>{copiedId === `preset_${p.id}` ? 'نُسخ' : 'JSON'}</span>
                  </button>
                </div>
              ))}
            </div>

            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {shortcut.downloadUrl && (
                <a
                  href={shortcut.downloadUrl}
                  download="Jisr.shortcut"
                  className="btn btn-primary btn-sm"
                  data-testid="download-jisr-shortcut-btn"
                  style={{ textDecoration: 'none' }}
                >
                  <Download size={14} />
                  <span>تحميل ملف اختصار جسر (Jisr.shortcut)</span>
                </a>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={testingShortcut}
                onClick={() => void handleTestShortcut()}
              >
                <Play size={14} />
                <span>{testingShortcut ? 'جارٍ الاختبار...' : 'اختبار الاختصار الآن'}</span>
              </button>
            </div>
            <div className="muted" style={{ fontSize: '0.75rem', lineHeight: 1.5 }}>
              ملاحظة iOS: أبل تشترط توقيع ملفات <code dir="ltr">.shortcut</code> قبل فتحها في تطبيق الاختصارات — بعد تحميل الملف افتحه عبر تطبيق <strong>Shortcuty</strong> المجاني من App Store واضغط <strong>Sign Shortcut</strong> ليُضاف فورًا لاختصاراتك.
            </div>
            {testResult && (
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: 10,
                  background: 'var(--surface-alt)',
                  fontSize: '0.79rem',
                  lineHeight: 1.45,
                }}
              >
                {testResult}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
};
