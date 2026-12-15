import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Inbox, Mail, AlertTriangle, CheckCircle2, RefreshCw, Link2, Unlink, Settings,
  Archive, Send, MailOpen, MailMinus, X, UserPlus, User as UserIcon, Paperclip, CheckSquare,
  FileText, PhoneCall,
} from 'lucide-react';

// mail@urphonemessages.com is the answering service that forwards voicemails.
// These are almost always existing candidates calling back, so flag them so
// recruiters can tie the thread to the right person quickly.
function isVoicemailFrom(fromAddress) {
  return /urphonemessages\.com/i.test(String(fromAddress || ''));
}

// Job-board forwards carry a real applicant in the body — not the sender.
// Used to make the "New candidate" button extra prominent on these threads.
function isJobBoardFrom(fromAddress) {
  return /@(?:[\w-]+\.)*(?:indeed(?:email)?|linkedin|ziprecruiter|glassdoor|monster|careerbuilder)\.com/i
    .test(String(fromAddress || ''));
}
import api from '../api';
import { useAuth } from '../context/AuthContext';
import CreateCandidateModal from './CreateCandidateModal';
import LinkThreadModal from './LinkThreadModal';

const TABS = [
  { key: 'inbox',             label: 'Inbox' },
  { key: 'sent',              label: 'Sent' },
  { key: 'unmatched',         label: 'Unmatched' },
  { key: 'awaiting_response', label: 'Awaiting' },
  { key: 'all_mail',          label: 'All' },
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

function formatAbsolute(sqlLike) {
  if (!sqlLike) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(new Date(`${String(sqlLike).replace(' ', 'T')}Z`)) + ' ET';
}

function formatRelative(sqlLike) {
  if (!sqlLike) return '';
  const d = new Date(`${String(sqlLike).replace(' ', 'T')}Z`);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  if (isToday) {
    return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(d);
  }
  const diffMs = now.getTime() - d.getTime();
  const diffDay = Math.floor(diffMs / (24 * 60 * 60 * 1000));
  if (diffDay < 7) {
    return new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(d);
  }
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
}

function parseAddress(raw) {
  if (!raw) return { name: '', email: '' };
  const match = String(raw).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim(), email: match[2].trim() };
  return { name: '', email: String(raw).trim() };
}

function displayName(raw) {
  const { name, email } = parseAddress(raw);
  return name || email || '(unknown)';
}

function avatarInitial(raw) {
  const name = displayName(raw).trim();
  return (name[0] || '?').toUpperCase();
}

function avatarColor(raw) {
  const s = displayName(raw);
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) & 0xffffff;
  const hue = hash % 360;
  return `hsl(${hue}, 55%, 45%)`;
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
  // Map of thread_id → unsaved reply text. Lets recruiters jump between
  // threads without losing typing.
  const [replyDrafts, setReplyDrafts] = useState({});
  const [replySending, setReplySending] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [createCandidateOpen, setCreateCandidateOpen] = useState(false);
  const [linkThreadOpen, setLinkThreadOpen] = useState(false);
  const [templates, setTemplates] = useState([]);
  const [templatesOpen, setTemplatesOpen] = useState(false);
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
        void api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/read`)
          .then(() => loadThreads())
          .catch(err => console.warn('[inbox] mark-read failed:', err?.response?.data?.error || err?.message));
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

  const defaultReplyTo = useMemo(() => {
    if (!thread) return '';
    const inbound = [...(thread.messages || [])].reverse().find(m => !m.isOutbound);
    return inbound?.from ? parseAddress(inbound.from).email : '';
  }, [thread]);

  const defaultReplySubject = useMemo(() => {
    const subj = thread?.subject || '';
    return /^re:\s/i.test(subj) ? subj : `Re: ${subj}`;
  }, [thread]);

  const tabCounts = useMemo(() => {
    const total = threads.length;
    const unread = threads.filter(t => t.unread).length;
    return { total, unread };
  }, [threads]);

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

  async function onMarkHandled() {
    if (!thread) return;
    setBusy(true);
    try {
      await api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(thread.id)}/mark-handled`);
      await loadThread(thread.id);
      await loadThreads();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Mark handled failed.');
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

  async function loadTemplates() {
    if (templates.length) return;
    try {
      const { data } = await api.get('/api/onboarding/templates');
      setTemplates(data.templates || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load templates.');
    }
  }

  async function onInsertTemplate(templateId) {
    try {
      const payload = thread?.candidateId ? { candidateId: thread.candidateId } : {};
      const { data } = await api.post(`/api/onboarding/templates/${templateId}/preview`, payload);
      setReplyBody(data.body || '');
      setTemplatesOpen(false);
      if ((data.missing || []).length > 0) {
        setError(`Template inserted but missing fields: ${data.missing.join(', ')}. Fill those in before sending.`);
      }
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load template.');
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
      setReplyDrafts(prev => { const next = { ...prev }; delete next[thread.id]; return next; });
      await loadThread(thread.id);
      await loadThreads();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Reply failed.');
    } finally {
      setReplySending(false);
    }
  }

  function selectThread(threadId) {
    // Stash the current thread's draft (if any) before navigating away.
    if (selectedId && replyBody) {
      setReplyDrafts(prev => ({ ...prev, [selectedId]: replyBody }));
    }
    const existingDraft = replyDrafts[threadId] || '';
    setSelectedId(threadId);
    setReplyOpen(Boolean(existingDraft));
    setReplyBody(existingDraft);
    void loadThread(threadId);
  }

  // Disconnected / config gap state
  if (status && !status.connected) {
    return (
      <div className="ib">
        {bannerResult && (
          <div className={`ib-banner is-${bannerResult.ok ? 'ok' : 'err'}`} role="alert">
            {bannerResult.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
            <span>{bannerResult.ok ? 'Shared mailbox connected.' : `Could not connect: ${bannerResult.reason || 'unknown error'}`}</span>
            <button type="button" onClick={() => setBannerResult(null)}><X size={14} /></button>
          </div>
        )}
        {error && <div className="ib-error">{error}</div>}
        <div className="ib-disconnected">
          <Inbox size={44} />
          <h3>Shared mailbox is not connected</h3>
          {isSuperAdmin ? (
            status.configGaps?.length ? (
              <>
                <p>Missing environment variables:</p>
                <ul className="ib-gaps">
                  {status.configGaps.map(gap => <li key={gap}><code>{gap}</code></li>)}
                </ul>
                <p className="ib-muted">Set these in <code>.env</code> and restart the server.</p>
              </>
            ) : (
              <>
                <p>Connect {status.expectedMailbox || 'the shared mailbox'} to start syncing.</p>
                <p className="ib-muted">Before you click: open an incognito window or sign out of other Google accounts first.</p>
                <button type="button" className="ib-primary-btn" onClick={onConnect}>
                  <Link2 size={14} /> Connect shared mailbox
                </button>
              </>
            )
          ) : (
            <p className="ib-muted">Ask a super admin to connect the shared mailbox.</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="ib">
      {bannerResult && (
        <div className={`ib-banner is-${bannerResult.ok ? 'ok' : 'err'}`} role="alert">
          {bannerResult.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
          <span>{bannerResult.ok ? 'Shared mailbox connected.' : `Could not connect: ${bannerResult.reason || 'unknown error'}`}</span>
          <button type="button" onClick={() => setBannerResult(null)}><X size={14} /></button>
        </div>
      )}

      {status?.connected && status?.healthy === false && (
        <div className="ib-health-banner" role="alert">
          <AlertTriangle size={14} />
          <div>
            <strong>Mailbox sync paused — authentication failed</strong>
            <div>{status.lastSyncError || 'Shared mailbox token may be revoked.'} Sync is paused until you reconnect.</div>
          </div>
          {isSuperAdmin && (
            <button type="button" onClick={onConnect}><Link2 size={13} /> Reconnect</button>
          )}
        </div>
      )}

      {error && (
        <div className="ib-error">
          <AlertTriangle size={14} /> {error}
          <button type="button" onClick={() => setError('')}><X size={12} /></button>
        </div>
      )}

      <div className="ib-toolbar">
        <div className="ib-connected-badge" title={`Last sync: ${formatAbsolute(status?.lastSyncAt) || 'never'}`}>
          <CheckCircle2 size={13} />
          <span>{status?.email}</span>
        </div>
        <div className="ib-tabs">
          {TABS.map(t => (
            <button
              key={t.key}
              type="button"
              className={`ib-tab ${tab === t.key ? 'is-active' : ''}`}
              onClick={() => { setTab(t.key); setSelectedId(null); setThread(null); }}
            >
              {t.label}
              {tab === t.key && tabCounts.total > 0 && (
                <span className="ib-tab-count">{tabCounts.unread > 0 ? `${tabCounts.unread} / ${tabCounts.total}` : tabCounts.total}</span>
              )}
            </button>
          ))}
        </div>
        {isSuperAdmin && (
          <button
            type="button"
            className={`ib-debug-btn ${debugOpen ? 'is-active' : ''}`}
            onClick={() => setDebugOpen(v => !v)}
            title="Debug panel"
          >
            <Settings size={14} />
          </button>
        )}
      </div>

      <div className="ib-pane">
        <aside className="ib-list" aria-label="Thread list">
          {listMessage && (
            <div className="ib-notice"><AlertTriangle size={13} /> {listMessage}</div>
          )}
          {!threads.length && !listMessage && (
            <div className="ib-list-empty">
              <Mail size={28} />
              <p>No messages in this view.</p>
              {tab !== 'inbox' && (
                <button
                  type="button"
                  onClick={() => setTab('inbox')}
                  style={{ marginTop: 8, padding: '5px 12px', border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', borderRadius: 4, cursor: 'pointer', font: '600 12px var(--font-sans)' }}
                >
                  Back to Inbox
                </button>
              )}
              {tab === 'inbox' && (
                <button
                  type="button"
                  onClick={loadThreads}
                  style={{ marginTop: 8, padding: '5px 12px', border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', borderRadius: 4, cursor: 'pointer', font: '600 12px var(--font-sans)', display: 'inline-flex', alignItems: 'center', gap: 5 }}
                >
                  <RefreshCw size={12} /> Refresh
                </button>
              )}
            </div>
          )}
          {threads.map(t => {
            const { name, email } = parseAddress(t.from);
            return (
              <button
                type="button"
                key={t.id}
                className={`ib-row ${selectedId === t.id ? 'is-selected' : ''} ${t.unread ? 'is-unread' : ''}`}
                onClick={() => selectThread(t.id)}
              >
                <div className="ib-avatar" style={{ background: avatarColor(t.from) }}>
                  {avatarInitial(t.from)}
                </div>
                <div className="ib-row-body">
                  <div className="ib-row-top">
                    <span className="ib-row-sender">{name || email || '(unknown)'}</span>
                    <span className="ib-row-time">{formatRelative(t.time)}</span>
                  </div>
                  <div className="ib-row-subject">
                    {t.unread && <span className="ib-unread-dot" aria-label="unread" />}
                    {t.subject || '(no subject)'}
                  </div>
                  <div className="ib-row-snippet">{t.snippet || ''}</div>
                  <div className="ib-row-chips">
                    {t.candidateName ? (
                      <span className="ib-chip is-match">{t.candidateName}</span>
                    ) : (
                      <span className="ib-chip is-unmatched">Unmatched</span>
                    )}
                    {isVoicemailFrom(t.from) && !t.candidateName && (
                      <span className="ib-chip is-voicemail" title="Answering service voicemail — likely a candidate callback">
                        <PhoneCall size={10} /> Callback
                      </span>
                    )}
                    {t.messageCount > 1 && <span className="ib-chip is-count">{t.messageCount}</span>}
                  </div>
                </div>
              </button>
            );
          })}
        </aside>

        <section className="ib-detail" aria-label="Thread detail">
          {!selectedId && (
            <div className="ib-detail-empty">
              <Mail size={48} />
              <p>Select a message to read</p>
            </div>
          )}

          {selectedId && (
            <>
              <header className="ib-detail-header">
                <div className="ib-detail-head-main">
                  <h2>{thread?.subject || '(no subject)'}</h2>
                  <div className="ib-detail-head-meta">
                    {thread?.candidateName && <span className="ib-chip is-match">{thread.candidateName}</span>}
                    {isVoicemailFrom(thread?.messages?.[0]?.from) && !thread?.candidateId && (
                      <span className="ib-chip is-voicemail" title="Answering service voicemail — likely a candidate callback">
                        <PhoneCall size={11} /> Voicemail callback
                      </span>
                    )}
                    {thread?.messages?.length > 1 && (
                      <span className="ib-muted">{thread.messages.length} messages</span>
                    )}
                  </div>
                </div>
                <div className="ib-detail-actions">
                  <button type="button" onClick={onToggleRead} disabled={busy || !thread} title={thread?.unread ? 'Mark read' : 'Mark unread'}>
                    {thread?.unread ? <MailOpen size={14} /> : <MailMinus size={14} />}
                  </button>
                  <button type="button" onClick={onArchive} disabled={busy || !thread} title="Archive">
                    <Archive size={14} />
                  </button>
                  {thread && !thread.candidateId && (
                    <>
                      <button
                        type="button"
                        onClick={() => setLinkThreadOpen(true)}
                        disabled={busy}
                        title="Link to an existing candidate"
                        className={isVoicemailFrom(thread?.messages?.[0]?.from) ? 'ib-primary-btn' : ''}
                      >
                        <Link2 size={14} /> {isVoicemailFrom(thread?.messages?.[0]?.from) ? 'Tie to candidate' : 'Link'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setCreateCandidateOpen(true)}
                        disabled={busy}
                        title="Create candidate from this thread"
                        className={`ib-new-candidate-btn${isJobBoardFrom(thread?.messages?.[0]?.from) ? ' is-job-board' : ''}`}
                      >
                        <UserPlus size={14} /> New candidate
                      </button>
                    </>
                  )}
                  {thread?.needsReply && (
                    <button type="button" onClick={onMarkHandled} disabled={busy} title="Mark this thread handled (no reply needed)">
                      <CheckSquare size={14} /> Mark handled
                    </button>
                  )}
                  <button
                    type="button"
                    className="ib-primary-btn"
                    onClick={() => setReplyOpen(v => !v)}
                    disabled={!thread}
                  >
                    <Send size={13} /> {replyOpen ? 'Close' : 'Reply'}
                  </button>
                </div>
              </header>

              <div className="ib-messages">
                {threadLoading && <div className="ib-muted ib-loading">Loading…</div>}
                {!threadLoading && thread?.messages?.map((message, idx) => (
                  <article key={message.id} className={`ib-msg ${message.isOutbound ? 'is-outbound' : ''}`}>
                    <header className="ib-msg-head">
                      <div className="ib-avatar sm" style={{ background: avatarColor(message.from) }}>
                        {avatarInitial(message.from)}
                      </div>
                      <div className="ib-msg-meta">
                        <div className="ib-msg-from">
                          <strong>{displayName(message.from)}</strong>
                          <span className="ib-muted">&lt;{parseAddress(message.from).email}&gt;</span>
                        </div>
                        <div className="ib-msg-sub">
                          <UserIcon size={10} /> to {displayName(message.to) || '(unknown)'}
                          <span className="ib-msg-sep">·</span>
                          {formatAbsolute(message.sentAt)}
                        </div>
                      </div>
                      {message.isOutbound && (
                        <span className="ib-chip is-outbound">
                          {message.sentByUser ? `Sent by ${String(message.sentByUser).split('@')[0]}` : 'Sent'}
                        </span>
                      )}
                    </header>

                    {message.bodyHtml ? (
                      <iframe
                        title={`Message ${idx}`}
                        className="ib-msg-body"
                        sandbox=""
                        srcDoc={`<html><head><meta charset="utf-8"><base target="_blank"><style>
                          html,body{margin:0;padding:0;}
                          body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;font-size:13.5px;color:#1f2937;padding:14px;line-height:1.55;}
                          a{color:#2563eb;text-decoration:underline;}
                          blockquote{border-left:3px solid #e5e7eb;padding:0 12px;color:#6b7280;margin:10px 0;}
                          img{max-width:100%;height:auto;}
                          pre{white-space:pre-wrap;word-wrap:break-word;font-family:inherit;}
                          table{border-collapse:collapse;}
                          h1,h2,h3,h4{margin:14px 0 6px;}
                        </style></head><body>${message.bodyHtml}</body></html>`}
                      />
                    ) : (
                      <pre className="ib-msg-text">{message.bodyText || message.snippet}</pre>
                    )}

                    {message.attachments?.length > 0 && (
                      <div className="ib-msg-attachments">
                        <div className="ib-msg-attachments-head"><Paperclip size={11} /> {message.attachments.length} attachment{message.attachments.length === 1 ? '' : 's'}</div>
                        <div className="ib-msg-attachments-list">
                          {message.attachments.map(att => {
                            const url = `/api/onboarding/inbox/attachments/${encodeURIComponent(message.id)}/${encodeURIComponent(att.attachmentId)}?filename=${encodeURIComponent(att.filename || 'attachment')}&mimeType=${encodeURIComponent(att.mimeType || '')}`;
                            return (
                              <a key={att.attachmentId} href={url} target="_blank" rel="noreferrer" className="ib-msg-attachment">
                                <Paperclip size={11} />
                                <span>{att.filename || '(unnamed)'}</span>
                                <span className="ib-msg-attachment-meta">{att.mimeType}</span>
                              </a>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </article>
                ))}
              </div>

              {replyOpen && (
                <div className="ib-compose">
                  <div className="ib-compose-head">
                    <div><span className="ib-muted">To:</span> {defaultReplyTo || <em>unknown</em>}</div>
                    <div><span className="ib-muted">Subject:</span> {defaultReplySubject}</div>
                  </div>
                  <textarea
                    autoFocus
                    rows={8}
                    value={replyBody}
                    onChange={e => setReplyBody(e.target.value)}
                    placeholder="Type your reply…"
                  />
                  <div className="ib-compose-actions">
                    <div className="ib-template-wrap">
                      <button
                        type="button"
                        className="ib-secondary-btn"
                        onClick={() => { setTemplatesOpen(v => !v); void loadTemplates(); }}
                        disabled={replySending}
                      >
                        <FileText size={13} /> Insert template
                      </button>
                      {templatesOpen && (
                        <div className="ib-template-menu" onClick={e => e.stopPropagation()}>
                          <div className="ib-template-menu-head">Pick a template</div>
                          {templates.length === 0 && <div className="ib-muted" style={{ padding: '10px 12px', fontSize: 11 }}>Loading…</div>}
                          {templates.map(t => (
                            <button
                              key={t.id}
                              type="button"
                              className="ib-template-item"
                              onClick={() => onInsertTemplate(t.id)}
                            >
                              <strong>{t.key}</strong>
                              <span className="ib-muted">{t.subject?.slice(0, 50) || '(no subject)'}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="ib-secondary-btn"
                      onClick={() => { setReplyOpen(false); setReplyBody(''); setTemplatesOpen(false); }}
                      disabled={replySending}
                    >
                      Discard
                    </button>
                    <button
                      type="button"
                      className="ib-primary-btn"
                      onClick={onSendReply}
                      disabled={replySending || !replyBody.trim()}
                    >
                      <Send size={13} /> {replySending ? 'Sending…' : 'Send'}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {createCandidateOpen && selectedId && (
        <CreateCandidateModal
          threadId={selectedId}
          onClose={() => setCreateCandidateOpen(false)}
          onCreated={async (result) => {
            setCreateCandidateOpen(false);
            await loadThread(selectedId);
            await loadThreads();
            if (result?.resumeError) setError(`Candidate created, but resume failed: ${result.resumeError}`);
          }}
        />
      )}

      {linkThreadOpen && selectedId && (
        <LinkThreadModal
          threadId={selectedId}
          threadSubject={thread?.subject}
          onClose={() => setLinkThreadOpen(false)}
          onLinked={async (result) => {
            setLinkThreadOpen(false);
            await loadThread(selectedId);
            await loadThreads();
            if (result?.resumeError) setError(`Linked, but resume failed: ${result.resumeError}`);
          }}
        />
      )}

      {isSuperAdmin && debugOpen && status && (
        <div className="ib-debug-drawer">
          <header>
            <h3><Settings size={14} /> Debug</h3>
            <button type="button" onClick={() => setDebugOpen(false)}><X size={14} /></button>
          </header>
          <dl>
            <dt>Connected account</dt><dd>{status.email}</dd>
            <dt>Connected by</dt><dd>{status.connectedBy || '—'}</dd>
            <dt>Connected at</dt><dd>{formatAbsolute(status.connectedAt)}</dd>
            <dt>Last history ID</dt><dd>{status.lastHistoryId || '—'}</dd>
            <dt>Last sync at</dt><dd>{formatAbsolute(status.lastSyncAt) || 'never'}</dd>
            <dt>Last sync error</dt><dd>{status.lastSyncError || 'none'}</dd>
            <dt>Sync in flight</dt><dd>{status.syncInFlight ? 'yes' : 'no'}</dd>
            <dt>Callback URL</dt><dd className="mono">{status.callbackUrl}</dd>
          </dl>
          <div className="ib-debug-actions">
            <button type="button" onClick={onForceResync} disabled={busy}>
              <RefreshCw size={12} className={busy ? 'spin' : ''} /> Force resync
            </button>
            <button type="button" className="danger" onClick={onDisconnect} disabled={busy}>
              <Unlink size={12} /> Disconnect
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
