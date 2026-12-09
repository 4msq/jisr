import React, { useEffect, useState } from 'react';
import { Brain, Play, Plus, Sparkles, Trash2, Zap } from 'lucide-react';
import type {
  JisrPersonaMode,
  SmartTriggerAction,
  SmartTriggerEvent,
  SmartTriggerRuleDto,
} from '@jisr/shared';
import { apiFetch } from '../lib/api';

const EVENT_LABELS: Record<SmartTriggerEvent, string> = {
  battery_low: 'انخفاض بطارية اللابتوب (≤15%)',
  pdf_downloaded: 'وصول ملف PDF في التنزيلات',
  download_done: 'انتهاء تحميل ملف',
  build_done: 'انتهاء البناء (Build)',
  cpu_high: 'ارتفاع المعالج (CPU)',
  ram_high: 'ارتفاع الرام (RAM)',
};

const ACTION_LABELS: Record<SmartTriggerAction, string> = {
  power_saver_and_notify: 'تفعيل توفير الطاقة + تنبيه',
  offer_send_or_summarize_pdf: 'عرض زر إرسال للجوال / تلخيص',
  interactive_call: 'مكالمة جسر التفاعلية فورًا',
  notify: 'إرسال تنبيه ذكي',
  run_background_mission: 'تشغيل مهمة خلفية تلقائية',
};

export const SmartTriggersCard: React.FC = () => {
  const [personaMode, setPersonaMode] = useState<JisrPersonaMode>('balanced');
  const [triggers, setTriggers] = useState<SmartTriggerRuleDto[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [newEvent, setNewEvent] = useState<SmartTriggerEvent>('download_done');
  const [newAction, setNewAction] = useState<SmartTriggerAction>('interactive_call');
  const [newName, setNewName] = useState('');
  const [note, setNote] = useState<string | null>(null);

  const flash = (m: string) => {
    setNote(m);
    window.setTimeout(() => setNote(null), 2200);
  };

  useEffect(() => {
    void apiFetch<{ ok: boolean; personaMode: JisrPersonaMode; triggers: SmartTriggerRuleDto[] }>('/api/triggers')
      .then((res) => {
        if (res.personaMode) setPersonaMode(res.personaMode);
        if (res.triggers) setTriggers(res.triggers);
      })
      .catch(() => {});
  }, []);

  const updatePersona = async (mode: JisrPersonaMode) => {
    setPersonaMode(mode);
    await apiFetch('/api/triggers/persona', {
      method: 'PUT',
      body: JSON.stringify({ personaMode: mode }),
    }).catch(() => {});
    flash('تم تحديث وضع شخصية جسر ✓');
  };

  const persistTriggers = async (next: SmartTriggerRuleDto[]) => {
    setTriggers(next);
    await apiFetch('/api/triggers', {
      method: 'PUT',
      body: JSON.stringify({ triggers: next }),
    }).catch(() => {});
  };

  const handleToggle = (id: string) => {
    const next = triggers.map((t) => (t.id === id ? { ...t, enabled: !t.enabled } : t));
    void persistTriggers(next);
  };

  const handleDelete = (id: string) => {
    const next = triggers.filter((t) => t.id !== id);
    void persistTriggers(next);
  };

  const handleAdd = () => {
    const label = newName.trim() || `إذا ${EVENT_LABELS[newEvent]} ← ${ACTION_LABELS[newAction]}`;
    const rule: SmartTriggerRuleDto = {
      id: `trg_${Date.now().toString(36)}`,
      nameAr: label,
      event: newEvent,
      action: newAction,
      enabled: true,
    };
    void persistTriggers([...triggers, rule]);
    setNewName('');
    setShowAdd(false);
    flash('تمت إضافة المشغّل الذكي ✓');
  };

  const handleTest = async (event: SmartTriggerEvent) => {
    try {
      const res = await apiFetch<{ ok: boolean; matchedIds: string[] }>('/api/triggers/test', {
        method: 'POST',
        body: JSON.stringify({ event }),
      });
      flash(res.matchedIds.length > 0 ? 'تم تنفيذ المشغّل التجريبي بنجاح ✓' : 'القاعدة غير مفعّلة حاليًا');
    } catch {
      flash('تعذّر اختبار المشغّل');
    }
  };

  return (
    <div className="card col" style={{ gap: 12 }}>
      <div className="row-between">
        <div className="row" style={{ gap: 8 }}>
          <Zap size={18} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>
            أوضاع الشخصية + المشغّلات الذكية (Triggers)
          </h2>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAdd((v) => !v)}>
          <Plus size={14} />
          <span>قاعدة جديدة</span>
        </button>
      </div>

      {/* Persona Modes */}
      <div className="row" style={{ gap: 6 }}>
        <button
          type="button"
          className={`btn btn-sm ${personaMode === 'pilot' ? 'btn-primary' : 'btn-secondary'}`}
          style={{ flex: 1 }}
          onClick={() => void updatePersona('pilot')}
        >
          <Zap size={14} />
          <span>طيار سريع</span>
        </button>
        <button
          type="button"
          className={`btn btn-sm ${personaMode === 'balanced' ? 'btn-primary' : 'btn-secondary'}`}
          style={{ flex: 1 }}
          onClick={() => void updatePersona('balanced')}
        >
          <Sparkles size={14} />
          <span>متوازن</span>
        </button>
        <button
          type="button"
          className={`btn btn-sm ${personaMode === 'engineer' ? 'btn-primary' : 'btn-secondary'}`}
          style={{ flex: 1 }}
          onClick={() => void updatePersona('engineer')}
        >
          <Brain size={14} />
          <span>مهندس خبير</span>
        </button>
      </div>

      {showAdd && (
        <div className="col" style={{ gap: 8, padding: 10, borderRadius: 12, background: 'var(--surface-alt)' }}>
          <select className="select" value={newEvent} onChange={(e) => setNewEvent(e.target.value as SmartTriggerEvent)}>
            {(Object.keys(EVENT_LABELS) as SmartTriggerEvent[]).map((k) => (
              <option key={k} value={k}>
                إذا: {EVENT_LABELS[k]}
              </option>
            ))}
          </select>
          <select className="select" value={newAction} onChange={(e) => setNewAction(e.target.value as SmartTriggerAction)}>
            {(Object.keys(ACTION_LABELS) as SmartTriggerAction[]).map((k) => (
              <option key={k} value={k}>
                فعل: {ACTION_LABELS[k]}
              </option>
            ))}
          </select>
          <input
            className="input"
            placeholder="اسم اختياري للقاعدة..."
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <button type="button" className="btn btn-primary btn-sm" onClick={handleAdd}>
            إضافة القاعدة
          </button>
        </div>
      )}

      {/* Smart Trigger Rules */}
      <div className="col" style={{ gap: 8 }}>
        {triggers.map((rule) => (
          <div
            key={rule.id}
            className="row-between"
            style={{
              gap: 8,
              padding: '9px 11px',
              borderRadius: 12,
              background: 'var(--surface-alt)',
              border: '1px solid var(--border)',
              flexWrap: 'wrap',
            }}
          >
            <label className="row" style={{ gap: 8, flex: 1, cursor: 'pointer', fontSize: '0.82rem' }}>
              <input type="checkbox" checked={rule.enabled} onChange={() => handleToggle(rule.id)} />
              <span>{rule.nameAr}</span>
            </label>
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ padding: '4px 8px', fontSize: '0.74rem' }}
                onClick={() => void handleTest(rule.event)}
                title="اختبار القاعدة الآن"
              >
                <Play size={12} />
                <span>تجربة</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ padding: '4px 6px' }}
                onClick={() => handleDelete(rule.id)}
                aria-label="حذف القاعدة"
              >
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        ))}
      </div>

      {note && <div className="badge badge-success">{note}</div>}
    </div>
  );
};
