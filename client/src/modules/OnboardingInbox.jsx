import { useCallback, useEffect, useState } from 'react';
import { Inbox, Mail, AlertTriangle, CheckCircle2, RefreshCw, Link2, Unlink, Settings } from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';

function parseConnectResultFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const result = params.get('onboarding_connect');
  if (!result) return null;
  const reason = params.get('reason');
  // Clean the URL so the banner doesn't stick on refresh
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

export default function OnboardingInbox() {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'super_admin'
    || (user?.additionalRoles || []).includes('super_admin');

  const [status, setStatus] = useState(null);
  const [threads, setThreads] = useState([]);
  const [listMessage, setListMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [bannerResult, setBannerResult] = useState(() => parseConnectResultFromUrl());

  const loadStatus = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/gmail/status');
      setStatus(data);
      setError('');
      return data;
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load connection status.');
      return null;
    }
  }, []);

  const loadThreads = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/inbox/threads');
      setThreads(data.threads || []);
      setListMessage(data.message || '');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load inbox threads.');
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadThreads();
  }, [loadStatus, loadThreads]);

  async function onConnect() {
    // Full page navigation so Google's consent screen can redirect back cleanly
    window.location.href = '/api/onboarding/gmail/connect';
  }

  async function onDisconnect() {
    if (!window.confirm('Disconnect the shared mailbox? Sync will stop until reconnected.')) return;
    setBusy(true);
    try {
      await api.post('/api/onboarding/gmail/disconnect');
      await loadStatus();
      await loadThreads();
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
      const data = requestError.response?.data;
      if (data?.code === 'NOT_IMPLEMENTED') {
        setError(data.error);
      } else {
        setError(data?.error || 'Resync failed.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-inbox">
      {bannerResult && (
        <div
          className={`onboarding-inbox-banner is-${bannerResult.ok ? 'ok' : 'err'}`}
          role="alert"
        >
          {bannerResult.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
          <span>
            {bannerResult.ok
              ? 'Shared mailbox connected.'
              : `Could not connect the shared mailbox: ${bannerResult.reason || 'unknown error'}`}
          </span>
          <button type="button" onClick={() => setBannerResult(null)}>Dismiss</button>
        </div>
      )}

      {error && (
        <div className="onboarding-error" role="alert">{error}</div>
      )}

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
                  <button
                    type="button"
                    className="onboarding-add"
                    onClick={onConnect}
                  >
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
              {['Inbox', 'Sent', 'Unmatched', 'Awaiting response', 'All mail'].map(t => (
                <button type="button" key={t} className={t === 'Inbox' ? 'active' : ''} disabled>
                  {t}
                </button>
              ))}
            </div>
          </aside>

          <section className="onboarding-inbox-main">
            {listMessage && (
              <div className="onboarding-inbox-notice">
                <AlertTriangle size={14} /> {listMessage}
              </div>
            )}
            {!threads.length && !listMessage && (
              <div className="onboarding-inbox-empty-list">
                <Mail size={28} />
                <p>No messages yet.</p>
              </div>
            )}
            {threads.map(thread => (
              <article className={`onboarding-inbox-thread${thread.unread ? ' is-unread' : ''}`} key={thread.id}>
                <div className="onboarding-inbox-thread-top">
                  <strong>{thread.from || '(unknown sender)'}</strong>
                  <span>{thread.time || ''}</span>
                </div>
                <div className="onboarding-inbox-thread-subject">{thread.subject || '(no subject)'}</div>
                <div className="onboarding-inbox-thread-snippet">{thread.snippet || ''}</div>
                {thread.candidate_name ? (
                  <span className="onboarding-inbox-chip">{thread.candidate_name}</span>
                ) : (
                  <span className="onboarding-inbox-chip is-unmatched">Unmatched</span>
                )}
              </article>
            ))}
          </section>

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
                <dt>Callback URL</dt><dd className="mono">{status.callbackUrl}</dd>
              </dl>
              <div className="onboarding-inbox-debug-actions">
                <button type="button" onClick={onForceResync} disabled={busy}>
                  <RefreshCw size={12} /> Force resync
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
