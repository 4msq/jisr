import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bell,
  Brain,
  Calendar,
  CheckCheck,
  FileText,
  Loader2,
  MessageSquare,
  PhoneCall,
  Search,
  X,
} from 'lucide-react';
import { formatBytesAr } from '@jisr/shared';
import { apiFetch, phoneWs } from '../lib/api';

interface GlobalSearchRes {
  ok: boolean;
  query: string;
  tasks: Array<{ id: string; title: string; date: string; startTime: string | null; status: string }>;
  files: Array<{ id: string; name: string; sourceKind: string; sizeBytes: number }>;
  memories: Array<{ id: string; key: string; value: string; category: string }>;
  messages: Array<{ id: string; role: string; snippet: string; createdAt: string }>;
}

interface ActivityFeedRes {
  ok: boolean;
  unreadAlerts: number;
  alerts: Array<{
    id: string;
    desktopName: string;
    severity: string;
    title: string;
    body: string;
    readAt: string | null;
    createdAt: string;
  }>;
  recentFiles: Array<{ id: string; name: string; sourceKind: string; sizeBytes: number; createdAt: string }>;
  recentCalls: Array<{ id: string; kind: string; status: string; messageText: string; updatedAt: string }>;
}

export const GlobalSearchAndActivityBar: React.FC = () => {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<GlobalSearchRes | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [feed, setFeed] = useState<ActivityFeedRes | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const loadFeed = async () => {
    try {
      const res = await apiFetch<ActivityFeedRes>('/api/activity/feed');
      setFeed(res);
    } catch {
      // ignore offline
    }
  };

  useEffect(() => {
    void loadFeed();
    const unsub = phoneWs.onMessage((msg) => {
      if (msg.type === 'pc.alert') {
        void loadFeed();
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    const trimmed = query.trim();
    if (!trimmed) {
      setResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    timerRef.current = window.setTimeout(async () => {
      try {
        const res = await apiFetch<GlobalSearchRes>(`/api/search?q=${encodeURIComponent(trimmed)}`);
        setResults(res);
      } catch {
        setResults(null);
      } finally {
        setSearching(false);
      }
    }, 240);
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [query]);

  const handleMarkAllRead = async () => {
    try {
      await apiFetch('/api/alerts/read-all', { method: 'POST' });
      await loadFeed();
    } catch {
      // ignore
    }
  };

  const totalHits =
    (results?.tasks.length || 0) +
    (results?.files.length || 0) +
    (results?.memories.length || 0) +
    (results?.messages.length || 0);

  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8 }}>
        <div
          className="row"
          style={{
            flex: 1,
            padding: '8px 12px',
            borderRadius: 16,
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            gap: 8,
          }}
        >
          {searching ? <Loader2 size={16} className="spin" color="var(--primary)" /> : <Search size={16} color="var(--muted)" />}
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="بحث شامل: مهامك، ملفات الكمبيوتر، ذاكرة جسر، المحادثات..."
            style={{
              flex: 1,
              border: 'none',
              background: 'transparent',
              color: 'var(--text)',
              outline: 'none',
              fontSize: '0.88rem',
            }}
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setResults(null);
              }}
              aria-label="مسح البحث"
              style={{ border: 'none', background: 'transparent', color: 'var(--muted)', cursor: 'pointer', padding: 2 }}
            >
              <X size={15} />
            </button>
          )}
        </div>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            setActivityOpen((v) => !v);
            if (!activityOpen) void loadFeed();
          }}
          aria-label="مركز التنبيهات والنشاط"
          style={{ position: 'relative', padding: '10px 12px', borderRadius: 16 }}
        >
          <Bell size={18} />
          {(feed?.unreadAlerts ?? 0) > 0 && (
            <span
              style={{
                position: 'absolute',
                top: 4,
                right: 4,
                minWidth: 16,
                height: 16,
                borderRadius: 999,
                background: '#ff3b30',
                color: '#fff',
                fontSize: '0.68rem',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '0 4px',
              }}
            >
              {feed!.unreadAlerts > 9 ? '9+' : feed!.unreadAlerts}
            </span>
          )}
        </button>
      </div>

      {/* Global Search Results Panel */}
      {results && query.trim() && (
        <div className="card col" style={{ gap: 10, padding: 12 }}>
          <div className="row-between">
            <strong style={{ fontSize: '0.85rem' }}>
              نتائج البحث الشامل ({totalHits})
            </strong>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setQuery('');
                setResults(null);
              }}
            >
              إغلاق
            </button>
          </div>

          {totalHits === 0 && (
            <div className="muted" style={{ fontSize: '0.84rem' }}>
              لا توجد نتائج مطابقة لـ «{results.query}».
            </div>
          )}

          {results.tasks.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              <div className="row muted" style={{ gap: 5, fontSize: '0.78rem' }}>
                <Calendar size={13} /> <span>المهام والتذكيرات</span>
              </div>
              {results.tasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ justifyContent: 'space-between', textAlign: 'right' }}
                  onClick={() => navigate('/tasks')}
                >
                  <span>{t.title}</span>
                  <span className="muted" style={{ fontSize: '0.75rem' }}>
                    {t.date} {t.startTime || ''}
                  </span>
                </button>
              ))}
            </div>
          )}

          {results.files.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              <div className="row muted" style={{ gap: 5, fontSize: '0.78rem' }}>
                <FileText size={13} /> <span>ملفات الكمبيوتر والجوال</span>
              </div>
              {results.files.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ justifyContent: 'space-between', textAlign: 'right' }}
                  onClick={() => navigate('/files')}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                  <span className="muted" style={{ fontSize: '0.75rem', flexShrink: 0 }}>
                    {formatBytesAr(f.sizeBytes)}
                  </span>
                </button>
              ))}
            </div>
          )}

          {results.memories.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              <div className="row muted" style={{ gap: 5, fontSize: '0.78rem' }}>
                <Brain size={13} /> <span>ذاكرة جسر</span>
              </div>
              {results.memories.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ justifyContent: 'space-between', textAlign: 'right' }}
                  onClick={() => {
                    void navigator.clipboard?.writeText(`${m.key}: ${m.value}`);
                    setCopiedId(m.id);
                    window.setTimeout(() => setCopiedId(null), 1500);
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <strong>{m.key}:</strong> {m.value}
                  </span>
                  <span className="muted" style={{ fontSize: '0.72rem' }}>
                    {copiedId === m.id ? 'نُسخ ✓' : 'نسخ'}
                  </span>
                </button>
              ))}
            </div>
          )}

          {results.messages.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              <div className="row muted" style={{ gap: 5, fontSize: '0.78rem' }}>
                <MessageSquare size={13} /> <span>سجل المحادثات</span>
              </div>
              {results.messages.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ justifyContent: 'flex-start', textAlign: 'right' }}
                  onClick={() => navigate('/assistant')}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {m.snippet}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Unified Alerts & Activity Center */}
      {activityOpen && (
        <div className="card col" style={{ gap: 10, padding: 12 }}>
          <div className="row-between">
            <strong style={{ fontSize: '0.9rem' }}>مركز التنبيهات والنشاط الموحد</strong>
            <div className="row" style={{ gap: 6 }}>
              {(feed?.unreadAlerts ?? 0) > 0 && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleMarkAllRead()}>
                  <CheckCheck size={14} />
                  <span>قراءة الكل</span>
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setActivityOpen(false)}>
                إغلاق
              </button>
            </div>
          </div>

          {feed && feed.alerts.length > 0 ? (
            <div className="col" style={{ gap: 6 }}>
              <div className="muted" style={{ fontSize: '0.78rem' }}>آخر التنبيهات الذكية</div>
              {feed.alerts.slice(0, 5).map((a) => (
                <div
                  key={a.id}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 10,
                    background: a.readAt ? 'var(--surface-alt)' : 'rgba(10, 132, 255, 0.12)',
                    border: a.severity === 'critical' ? '1px solid rgba(255,59,48,0.4)' : '1px solid var(--border)',
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: '0.84rem' }}>{a.title}</div>
                  <div className="muted" style={{ fontSize: '0.78rem' }}>{a.body}</div>
                </div>
              ))}
            </div>
          ) : (
            <div className="muted" style={{ fontSize: '0.82rem' }}>لا توجد تنبيهات جديدة حاليًا.</div>
          )}

          {feed && feed.recentCalls.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              <div className="row muted" style={{ gap: 5, fontSize: '0.78rem' }}>
                <PhoneCall size={13} /> <span>آخر مكالمات جسر</span>
              </div>
              {feed.recentCalls.slice(0, 3).map((c) => (
                <div key={c.id} className="row-between" style={{ fontSize: '0.8rem', padding: '4px 6px' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '75%' }}>
                    {c.messageText}
                  </span>
                  <span className={`badge ${c.status === 'completed' ? 'badge-success' : 'badge-muted'}`}>
                    {c.status === 'completed' ? 'تمت' : c.status === 'scheduled' ? 'مجدولة' : c.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
