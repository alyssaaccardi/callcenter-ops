import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Inbox, Mail, AlertTriangle, CheckCircle2, RefreshCw, Link2, Unlink, Settings,
  Archive, Send, Eye, EyeOff, ArrowLeft, Clock, User as UserIcon,
} from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';

const TABS = [
  { key: 'inbox',             label: 'Inbox' },
  { key: 'sent',              label: 'Sent' },
  { key: 'unmatched',         label: 'Unmatched' },
  { key: 'awaiting_response', label: 'Awaiting response' },
  { key: 'all_mail',          label: 'All mail' },
];

function parseConnectResultFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const result = params.get('onboarding_connect');
  if (!result) return null;
  const reason = params.get('reason');
  params.delete('onboarding_connect');
  params.delete('reason');
  const next = window.location.pathname + (params.toString() ? `?${params}` : '');
  window.history.replaceState({}, '', next);
  return { ok: result === 'ok', reason };
}

function formatTimestamp(sqlLike) {
  if (!sqlLike) return 'never';
  return new Date(`${String(sqlLike).replace(' ', 'T')}Z`).toLocaleString();
}

function formatRelativeTime(sqlLike) {
  if (!sqlLike) return '';
  const d = new Date(`${String(sqlLike).replace(' ', 'T')}Z`);
  const diffMs = Date.now() - d.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
}

function stripBrackets(addr) {
  return String(addr || '').replace(/[<>]/g, '').trim();
}

export default function OnboardingInbox() {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'super_admin'
    || (user?.additionalRoles || []).includes('super_admin');

  const [status, setStatus] = useState(null);
  const [tab, setTab] = useState('inbox');
  const [threads, setThreads] = useState([]);
  const [listMessage, setListMessage] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [thread, setThread] = useState(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [bannerResult, setBannerResult] = useState(() => parseConnectResultFromUrl());
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyBody, setReplyBody] = useState('');
  const [replySending, setReplySending] = useState(false);
  const streamRef = useRef(null);

  const loadStatus = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/gmail/status');
      setStatus(data);
      return data;
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load connection status.');
      return null;
    }
  }, []);

  const loadThreads = useCallback(async (nextTab) => {
    try {
      const { data } = await api.get(`/api/onboarding/inbox/threads?tab=${encodeURIComponent(nextTab || tab)}`);
      setThreads(data.threads || []);
      setListMessage(data.pending ? 'First sync still running — thread list will fill in shortly.' : '');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load inbox threads.');
    }
  }, [tab]);

  const loadThread = useCallback(async (threadId) => {
    if (!threadId) { setThread(null); return; }
    setThreadLoading(true);
    try {
      const { data } = await api.get(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}`);
      setThread(data.thread);
      if (data.thread?.unread) {
        // Mark read on open
        void api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/read`)
          .then(() => loadThreads());
      }
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load thread.');
    } finally {
      setThreadLoading(false);
    }
  }, [loadThreads]);

  useEffect(() => {
    void loadStatus();
    void loadThreads(tab);
  }, [loadStatus, loadThreads, tab]);

  // Live-refresh when the server broadcasts history changes
  useEffect(() => {
    const stream = new EventSource('/api/onboarding/stream', { withCredentials: true });
    streamRef.current = stream;
    stream.onmessage = () => {
      void loadStatus();
      void loadThreads();
      if (selectedId) void loadThread(selectedId);
    };
    stream.onerror = () => {};
    return () => stream.close();
  }, [loadStatus, loadThreads, loadThread, selectedId]);

  // Default reply recipient = the last inbound From address
  const defaultReplyTo = useMemo(() => {
    if (!thread) return '';
    const inbound = [...(thread.messages || [])].reverse().find(m => !m.isOutbound);
    return inbound?.from ? stripBrackets(inbound.from) : (thread.messages?.[0]?.from || '');
  }, [thread]);

  const defaultReplySubject = useMemo(() => {
    const subj = thread?.subject || '';
    return /^re:\s/i.test(subj) ? subj : `Re: ${subj}`;
  }, [thread]);

  async function onConnect() {
    window.location.href = '/api/onboarding/gmail/connect';
  }

  async function onDisconnect() {
    if (!window.confirm('Disconnect the shared mailbox? Sync will stop until reconnected.')) return;
    setBusy(true);
    try {
      await api.post('/api/onboarding/gmail/disconnect');
      await loadStatus();
      setThread(null);
      setSelectedId(null);
      setThreads([]);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Disconnect failed.');
    } finally {
      setBusy(false);
    }
  }

  async function onForceResync() {
    setBusy(true);
    setError('');
    try {
      await api.post('/api/onboarding/gmail/resync');
      await loadStatus();
      await loadThreads();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Resync failed.');
    } finally {
      setBusy(false);
    }
  }

  async function onArchive() {
    if (!thread) return;
    setBusy(true);
    try {
      await api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(thread.id)}/archive`);
      setSelectedId(null);
      setThread(null);
      await loadThreads();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Archive failed.');
    } finally {
      setBusy(false);
    }
  }

  async function onToggleRead() {
    if (!thread) return;
    setBusy(true);
    try {
      const action = thread.unread ? 'read' : 'unread';
      await api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(thread.id)}/${action}`);
      await loadThread(thread.id);
      await loadThreads();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Action failed.');
    } finally {
      setBusy(false);
    }
  }

  async function onSendReply() {
    if (!thread) return;
    if (!replyBody.trim()) { setError('Reply body is empty'); return; }
    setReplySending(true);
    setError('');
    try {
      await api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(thread.id)}/reply`, {
        to: defaultReplyTo,
        subject: defaultReplySubject,
        body: replyBody,
      });
      setReplyBody('');
      setReplyOpen(false);
      await loadThread(thread.id);
      await loadThreads();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Reply failed.');
    } finally {
      setReplySending(false);
    }
  }

  function selectThread(threadId) {
    setSelectedId(threadId);
    setReplyOpen(false);
    setReplyBody('');
    void loadThread(threadId);
  }

  return (
    <div className="onboarding-inbox">
      {bannerResult && (
        <div className={`onboarding-inbox-banner is-${bannerResult.ok ? 'ok' : 'err'}`} role="alert">
          {bannerResult.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
          <span>
            {bannerResult.ok
              ? 'Shared mailbox connected.'
              : `Could not connect the shared mailbox: ${bannerResult.reason || 'unknown error'}`}
          </span>
          <button type="button" onClick={() => setBannerResult(null)}>Dismiss</button>
        </div>
      )}

      {error && <div className="onboarding-error" role="alert">{error}</div>}

      {status && !status.connected && (
        <div className="onboarding-inbox-empty">
          <Inbox size={36} />
          <h3>Shared mailbox is not connected</h3>
          {isSuperAdmin ? (
            <>
              {status.configGaps?.length ? (
                <>
                  <p>Missing environment variables:</p>
                  <ul className="onboarding-inbox-gaps">
                    {status.configGaps.map(gap => <li key={gap}><code>{gap}</code></li>)}
                  </ul>
                  <p className="onboarding-muted">
                    Set these in <code>.env</code> and restart the server, then return here to connect.
                  </p>
                </>
              ) : (
                <>
                  <p>Connect the Google account for the shared mailbox{status.expectedMailbox ? ` (${status.expectedMailbox})` : ''} to start syncing.</p>
                  <p className="onboarding-muted">
                    Before you click: sign out of any other Google account in this browser, OR open an incognito window.
                  </p>
                  <button type="button" className="onboarding-add" onClick={onConnect}>
                    <Link2 size={14} /> Connect shared mailbox
                  </button>
                </>
              )}
            </>
          ) : (
            <p className="onboarding-muted">Ask a super admin to connect the shared mailbox.</p>
          )}
        </div>
      )}

      {status?.connected && (
        <div className="onboarding-inbox-layout">
          <aside className="onboarding-inbox-sidebar">
            <div className="onboarding-inbox-connected">
              <CheckCircle2 size={14} /> Connected
              <div>{status.email}</div>
            </div>
            <div className="onboarding-inbox-tabs">
              {TABS.map(t => (
                <button
                  type="button"
                  key={t.key}
                  className={tab === t.key ? 'active' : ''}
                  onClick={() => { setTab(t.key); setSelectedId(null); setThread(null); }}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </aside>

          {!selectedId && (
            <section className="onboarding-inbox-main">
              {listMessage && (
                <div className="onboarding-inbox-notice">
                  <AlertTriangle size={14} /> {listMessage}
                </div>
              )}
              {!threads.length && !listMessage && (
                <div className="onboarding-inbox-empty-list">
                  <Mail size={28} />
                  <p>No messages in this view.</p>
                </div>
              )}
              {threads.map(t => (
                <article
                  key={t.id}
                  className={`onboarding-inbox-thread${t.unread ? ' is-unread' : ''}`}
                  onClick={() => selectThread(t.id)}
                >
                  <div className="onboarding-inbox-thread-top">
                    <strong>{stripBrackets(t.from) || '(unknown sender)'}</strong>
                    <span>{formatRelativeTime(t.time)}</span>
                  </div>
                  <div className="onboarding-inbox-thread-subject">{t.subject || '(no subject)'}</div>
                  <div className="onboarding-inbox-thread-snippet">{t.snippet || ''}</div>
                  {t.candidateName ? (
                    <span className="onboarding-inbox-chip">{t.candidateName}</span>
                  ) : (
                    <span className="onboarding-inbox-chip is-unmatched">Unmatched</span>
                  )}
                </article>
              ))}
            </section>
          )}

          {selectedId && (
            <section className="onboarding-inbox-thread-view">
              <header className="onboarding-inbox-thread-header">
                <button type="button" className="onboarding-inbox-back" onClick={() => { setSelectedId(null); setThread(null); }}>
                  <ArrowLeft size={14} /> Back
                </button>
                <div className="onboarding-inbox-thread-title">
                  <h2>{thread?.subject || '(no subject)'}</h2>
                  {thread?.candidateName && (
                    <span className="onboarding-inbox-chip">{thread.candidateName}</span>
                  )}
                </div>
                <div className="onboarding-inbox-thread-actions">
                  <button type="button" onClick={onToggleRead} disabled={busy || !thread}>
                    {thread?.unread ? <><Eye size={12} /> Mark read</> : <><EyeOff size={12} /> Mark unread</>}
                  </button>
                  <button type="button" onClick={onArchive} disabled={busy || !thread}>
                    <Archive size={12} /> Archive
                  </button>
                  <button type="button" className="primary" onClick={() => setReplyOpen(v => !v)} disabled={!thread}>
                    <Send size={12} /> {replyOpen ? 'Hide reply' : 'Reply'}
                  </button>
                </div>
              </header>

              <div className="onboarding-inbox-thread-messages">
                {threadLoading && <div className="onboarding-muted">Loading thread…</div>}
                {thread?.messages?.map(message => (
                  <article
                    key={message.id}
                    className={`onboarding-inbox-message${message.isOutbound ? ' is-outbound' : ''}`}
                  >
                    <header>
                      <div>
                        <UserIcon size={12} /> <strong>{stripBrackets(message.from)}</strong>
                        {message.to && <> → <span>{stripBrackets(message.to)}</span></>}
                      </div>
                      <div><Clock size={11} /> {formatTimestamp(message.sentAt)}</div>
                    </header>
                    {message.bodyHtml ? (
                      <iframe
                        title={`Message ${message.id}`}
                        className="onboarding-inbox-message-body"
                        sandbox=""
                        srcDoc={`<html><head><meta charset="utf-8"><style>
                          body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:13px;color:#1f2937;margin:12px;line-height:1.5;}
                          a{color:#2563eb;}
                          blockquote{border-left:3px solid #e5e7eb;padding-left:10px;color:#6b7280;margin:8px 0;}
                          img{max-width:100%;height:auto;}
                          pre{white-space:pre-wrap;}
                        </style></head><body>${message.bodyHtml}</body></html>`}
                      />
                    ) : (
                      <pre className="onboarding-inbox-message-text">{message.bodyText || message.snippet}</pre>
                    )}
                  </article>
                ))}
              </div>

              {replyOpen && (
                <div className="onboarding-inbox-reply">
                  <div className="onboarding-inbox-reply-meta">
                    <div><strong>To:</strong> {defaultReplyTo || <em>unknown</em>}</div>
                    <div><strong>Subject:</strong> {defaultReplySubject}</div>
                  </div>
                  <textarea
                    rows={8}
                    value={replyBody}
                    onChange={e => setReplyBody(e.target.value)}
                    placeholder="Write your reply…"
                  />
                  <div className="onboarding-inbox-reply-actions">
                    <button type="button" className="onboarding-cancel" onClick={() => { setReplyOpen(false); setReplyBody(''); }} disabled={replySending}>
                      Cancel
                    </button>
                    <button type="button" className="onboarding-add" onClick={onSendReply} disabled={replySending || !replyBody.trim()}>
                      <Send size={13} /> {replySending ? 'Sending…' : 'Send reply'}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {isSuperAdmin && (
            <aside className="onboarding-inbox-debug">
              <h3><Settings size={14} /> Debug</h3>
              <dl>
                <dt>Connected account</dt><dd>{status.email}</dd>
                <dt>Connected by</dt><dd>{status.connectedBy}</dd>
                <dt>Connected at</dt><dd>{formatTimestamp(status.connectedAt)}</dd>
                <dt>Last history id</dt><dd>{status.lastHistoryId || '—'}</dd>
                <dt>Last sync at</dt><dd>{formatTimestamp(status.lastSyncAt)}</dd>
                <dt>Last sync error</dt><dd>{status.lastSyncError || 'none'}</dd>
                <dt>Sync in flight</dt><dd>{status.syncInFlight ? 'yes' : 'no'}</dd>
                <dt>Callback URL</dt><dd className="mono">{status.callbackUrl}</dd>
              </dl>
              <div className="onboarding-inbox-debug-actions">
                <button type="button" onClick={onForceResync} disabled={busy}>
                  <RefreshCw size={12} className={busy ? 'spin' : ''} /> Force resync
                </button>
                <button type="button" className="danger" onClick={onDisconnect} disabled={busy}>
                  <Unlink size={12} /> Disconnect
                </button>
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
