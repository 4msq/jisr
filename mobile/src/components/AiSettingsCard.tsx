import React, { useEffect, useState } from 'react';
import { Sparkles, KeyRound, CheckCircle2, AlertCircle, ExternalLink, Mic, Eye, EyeOff, Loader2 } from 'lucide-react';
import { apiFetch } from '../lib/api';

export interface AiStatusDto {
  configured: boolean;
  textModel: string | null;
  textModels?: string[];
  liveModels: string[];
  ttsModel: string | null;
}

export interface AiSettingsCardProps {
  compact?: boolean;
  onConfigured?: (status: AiStatusDto) => void;
}

export const AiSettingsCard: React.FC<AiSettingsCardProps> = ({ compact = false, onConfigured }) => {
  const [status, setStatus] = useState<AiStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const loadStatus = async () => {
    setLoading(true);
    try {
      const data = await apiFetch<AiStatusDto>('/api/ai/status');
      setStatus(data);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = apiKeyInput.trim();
    if (!key || saving) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    try {
      const res = await apiFetch<AiStatusDto & { ok: boolean }>('/api/ai/key', {
        method: 'POST',
        body: JSON.stringify({ apiKey: key }),
      });
      setStatus({
        configured: res.configured,
        textModel: res.textModel,
        textModels: res.textModels,
        liveModels: res.liveModels || [],
        ttsModel: res.ttsModel,
      });
      setApiKeyInput('');
      setSavedMsg('تم التحقق من المفتاح وتفعيل الذكاء الاصطناعي بنجاح.');
      onConfigured?.(res);
      setTimeout(() => setSavedMsg(null), 4000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر التحقق من مفتاح Gemini API');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="card col"
      style={{
        gap: 10,
        padding: compact ? 12 : undefined,
        backdropFilter: 'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
      }}
      data-testid="ai-settings-card"
    >
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          <Sparkles size={19} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0, fontSize: compact ? '0.98rem' : undefined }}>
            الذكاء الاصطناعي (Gemini AI)
          </h2>
        </div>
        {loading ? (
          <span className="badge badge-muted">جارٍ الفحص...</span>
        ) : status?.configured ? (
          <span className="badge badge-success">
            <CheckCircle2 size={13} /> مفعّل وجاهز
          </span>
        ) : (
          <span className="badge badge-warning">
            <AlertCircle size={13} /> غير مفعّل
          </span>
        )}
      </div>

      {!compact && (
        <p className="muted" style={{ margin: 0, fontSize: '0.88rem' }}>
          يتيح للمساعد تنفيذ أي طلب مباشرة على كمبيوترك بالذكاء الاصطناعي (تشغيل أوامر، رؤية الشاشة، فتح التطبيقات والملفات، والمكالمة الصوتية الحية).
        </p>
      )}

      {status?.configured && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {status.textModel && (
            <span className="badge badge-muted" style={{ fontSize: '0.78rem' }}>
              النموذج النشط: <bdi dir="ltr" style={{ fontWeight: 700 }}>{status.textModel}</bdi>
            </span>
          )}
          <span
            className={`badge ${status.liveModels.length > 0 ? 'badge-success' : 'badge-muted'}`}
            style={{ fontSize: '0.78rem' }}
          >
            <Mic size={12} />{' '}
            {status.liveModels.length > 0 ? 'المكالمة الصوتية الحية جاهزة' : 'المكالمة الحية غير متاحة'}
          </span>
          {status.ttsModel && (
            <span className="badge badge-muted" style={{ fontSize: '0.78rem' }}>
              النطق الصوتي: <bdi dir="ltr">{status.ttsModel}</bdi>
            </span>
          )}
        </div>
      )}

      <form className="col" style={{ gap: 8 }} onSubmit={(e) => void handleSave(e)}>
        <div className="row" style={{ gap: 6 }}>
          <div style={{ position: 'relative', flex: 1, display: 'flex', alignItems: 'center' }}>
            <input
              type={showKey ? 'text' : 'password'}
              dir="ltr"
              className="input ltr"
              style={{ width: '100%', paddingInlineEnd: 36 }}
              placeholder={status?.configured ? 'أدخل مفتاح Gemini جديد لتحديثه...' : 'AIza... أدخل مفتاح Gemini API'}
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              disabled={saving}
              autoComplete="off"
            />
            <button
              type="button"
              aria-label={showKey ? 'إخفاء المفتاح' : 'إظهار المفتاح'}
              onClick={() => setShowKey((v) => !v)}
              style={{
                position: 'absolute',
                insetInlineEnd: 8,
                background: 'transparent',
                border: 'none',
                color: 'var(--text-secondary)',
                cursor: 'pointer',
                display: 'inline-flex',
                padding: 4,
              }}
            >
              {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={saving || apiKeyInput.trim().length < 10}
          >
            {saving ? <Loader2 size={15} className="spin" /> : <KeyRound size={15} />}
            <span>{saving ? 'جارٍ التحقق...' : 'حفظ'}</span>
          </button>
        </div>

        <a
          href="https://aistudio.google.com/apikey"
          target="_blank"
          rel="noopener noreferrer"
          className="row"
          style={{
            gap: 5,
            fontSize: '0.82rem',
            color: 'var(--primary)',
            textDecoration: 'none',
            alignSelf: 'flex-start',
          }}
        >
          <ExternalLink size={13} />
          <span>احصل على مفتاح API من Google AI Studio</span>
        </a>
      </form>

      {error && (
        <div
          className="badge badge-danger"
          style={{ alignSelf: 'stretch', justifyContent: 'flex-start', padding: '8px 10px', whiteSpace: 'normal' }}
        >
          <AlertCircle size={14} style={{ flexShrink: 0 }} />
          <span>{error}</span>
        </div>
      )}
      {savedMsg && (
        <div
          className="badge badge-success"
          style={{ alignSelf: 'stretch', justifyContent: 'flex-start', padding: '8px 10px', whiteSpace: 'normal' }}
        >
          <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
          <span>{savedMsg}</span>
        </div>
      )}
    </div>
  );
};
