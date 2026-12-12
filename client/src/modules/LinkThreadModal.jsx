import { useCallback, useEffect, useRef, useState } from 'react';
import {
  X, Link2, Loader2, Search, AlertTriangle, PhoneCall, Mail, Sparkles, FileText,
} from 'lucide-react';
import api from '../api';
import { useEscToClose } from '../utils/modal';

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function isLikelyResume(att) {
  const name = String(att.filename || '').toLowerCase();
  const mime = String(att.mimeType || '').toLowerCase();
  if (mime.includes('pdf') || mime.includes('msword') || mime.includes('officedocument.wordprocessing')) return true;
  return /\.(pdf|docx?|rtf|odt)$/.test(name);
}

function CandidateRow({ candidate, selected, onSelect, reasonBadge }) {
  const subtitle = [candidate.position_name, candidate.track_name].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      className={`ltm-cand-row ${selected ? 'is-selected' : ''}`}
      onClick={() => onSelect(candidate)}
    >
      <div className="ltm-cand-main">
        <div className="ltm-cand-name">
          <strong>{candidate.name}</strong>
          {candidate.lifecycle_status && candidate.lifecycle_status !== 'candidate' && (
            <span className="ltm-cand-pill">{candidate.lifecycle_status}</span>
          )}
          <span className="ltm-cand-stage">{candidate.stage}</span>
        </div>
        <div className="ltm-cand-sub">
          {candidate.email || '—'}{candidate.phone ? ` · ${candidate.phone}` : ''}
        </div>
        {subtitle && <div className="ltm-cand-sub">{subtitle}</div>}
        {candidate.rehire_eligible && (
          <div className="ltm-cand-warn">
            <AlertTriangle size={11} /> Rehire eligibility on file: <strong>{candidate.rehire_eligible}</strong>
          </div>
        )}
      </div>
      {reasonBadge && <div className="ltm-cand-badge">{reasonBadge}</div>}
    </button>
  );
}

export default function LinkThreadModal({ threadId, threadSubject, onClose, onLinked }) {
  const [phase, setPhase] = useState('loading'); // loading | ready | saving | error
  const [suggestions, setSuggestions] = useState([]);
  const [draft, setDraft] = useState({});
  const [kind, setKind] = useState('direct'); // direct | job_board | voicemail_callback
  const [source, setSource] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [selectedAttachment, setSelectedAttachment] = useState('');
  const [selectedCandidate, setSelectedCandidate] = useState(null);
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const searchTimer = useRef(null);

  const loadSuggestions = useCallback(async () => {
    setPhase('loading');
    setError('');
    try {
      const [sugRes, parseRes] = await Promise.all([
        api.get(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/suggest-candidates`),
        api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/parse-for-candidate`),
      ]);
      setSuggestions(sugRes.data.suggestions || []);
      setDraft(sugRes.data.draft || {});
      setKind(sugRes.data.kind || 'direct');
      setSource(sugRes.data.source || '');
      const atts = parseRes.data.attachments || [];
      setAttachments(atts);
      const likely = atts.find(isLikelyResume);
      setSelectedAttachment(likely ? `${likely.messageId}:${likely.attachmentId}` : '');
      setPhase('ready');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load suggestions.');
      setPhase('error');
    }
  }, [threadId]);

  useEffect(() => { void loadSuggestions(); }, [loadSuggestions]);
  useEscToClose(() => { if (phase !== 'saving') onClose?.(); });

  const runSearch = useCallback(async (q) => {
    if (q.trim().length < 2) { setSearchResults([]); return; }
    setSearching(true);
    try {
      const { data } = await api.get('/api/onboarding/candidates/search', {
        params: { q, limit: 10 },
      });
      setSearchResults(data.candidates || []);
    } catch (_) {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  }, []);

  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => { void runSearch(searchQ); }, 220);
    return () => { if (searchTimer.current) clearTimeout(searchTimer.current); };
  }, [searchQ, runSearch]);

  function buildResumePayload() {
    if (!selectedAttachment) return null;
    const [messageId, attachmentId] = selectedAttachment.split(':');
    const att = attachments.find(a => a.messageId === messageId && a.attachmentId === attachmentId);
    if (!att) return null;
    return { messageId, attachmentId, filename: att.filename, mimeType: att.mimeType };
  }

  async function onLink() {
    if (!selectedCandidate) { setError('Pick a candidate first.'); return; }
    setError('');
    setPhase('saving');
    try {
      const { data } = await api.post(
        `/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/link-to-candidate`,
        {
          candidateId: selectedCandidate.id,
          resume: buildResumePayload(),
          reason: kind === 'voicemail_callback' ? 'voicemail callback' : 'manual link',
        },
      );
      onLinked?.(data);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not link thread.');
      setPhase('ready');
    }
  }

  const kindLabel =
    kind === 'voicemail_callback' ? 'Voicemail from answering service'
    : kind === 'job_board' ? `Forwarded via ${source}`
    : 'Direct email';

  const topSuggestion = suggestions[0];
  const callbackBannerShown = kind === 'voicemail_callback' && draft.phone;

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={(e) => {
      if (e.target !== e.currentTarget || phase === 'saving') return;
      if (selectedCandidate && !window.confirm('Close without linking?')) return;
      onClose?.();
    }}>
      <div className="onboarding-modal ltm" role="dialog" aria-labelledby="ltm-title">
        <header>
          <div>
            <span>LINK THIS EMAIL</span>
            <h2 id="ltm-title">Link to an existing candidate</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={phase === 'saving'}>
            <X size={19} />
          </button>
        </header>

        <div className="ltm-body">
          {threadSubject && (
            <div className="ltm-subject">
              <strong>Thread:</strong> {threadSubject}
            </div>
          )}

          <div className="ltm-source">
            <Sparkles size={12} /> {kindLabel}
            {draft.phone && <> · caller phone <strong>{draft.phone}</strong></>}
            {draft.name && <> · name <strong>{draft.name}</strong></>}
          </div>

          {callbackBannerShown && topSuggestion?.suggestionConfidence === 'high' && (
            <div className="ltm-callback-banner">
              <PhoneCall size={14} />
              <div>
                <strong>Likely callback from {topSuggestion.name}</strong>
                <div className="ltm-muted">
                  Called from {draft.phone} · currently at stage <em>{topSuggestion.stage}</em>
                  {draft.message_summary && <> · {draft.message_summary}</>}
                </div>
              </div>
            </div>
          )}

          {phase === 'loading' && (
            <div className="ltm-loading">
              <Loader2 size={20} className="spin" /> Looking up matching candidates…
            </div>
          )}

          {phase === 'error' && (
            <div className="interview-modal-alert" role="alert">
              <AlertTriangle size={14} /> {error}
            </div>
          )}

          {phase !== 'loading' && phase !== 'error' && (
            <>
              {suggestions.length > 0 && (
                <section className="ltm-section">
                  <h3>Suggested matches</h3>
                  <div className="ltm-cand-list">
                    {suggestions.map(c => (
                      <CandidateRow
                        key={c.id}
                        candidate={c}
                        selected={selectedCandidate?.id === c.id}
                        onSelect={setSelectedCandidate}
                        reasonBadge={
                          <span className={`ltm-match-tag is-${c.suggestionConfidence}`}>
                            {c.suggestionReason}
                          </span>
                        }
                      />
                    ))}
                  </div>
                </section>
              )}

              <section className="ltm-section">
                <h3>Search all candidates</h3>
                <div className="ltm-search">
                  <Search size={13} />
                  <input
                    type="text"
                    placeholder="Search by name, email, or phone…"
                    value={searchQ}
                    onChange={e => setSearchQ(e.target.value)}
                    autoFocus={suggestions.length === 0}
                  />
                  {searching && <Loader2 size={13} className="spin" />}
                </div>
                {searchResults.length > 0 && (
                  <div className="ltm-cand-list">
                    {searchResults
                      .filter(c => !suggestions.find(s => s.id === c.id))
                      .map(c => (
                        <CandidateRow
                          key={c.id}
                          candidate={c}
                          selected={selectedCandidate?.id === c.id}
                          onSelect={setSelectedCandidate}
                        />
                      ))}
                  </div>
                )}
                {searchQ.trim().length >= 2 && !searching && searchResults.length === 0 && (
                  <p className="ltm-muted">No matches for "{searchQ}".</p>
                )}
              </section>

              {attachments.length > 0 && (
                <section className="ltm-section">
                  <h3><FileText size={13} /> Attach a file</h3>
                  <label className="ccm-attach-row">
                    <input
                      type="radio"
                      name="ltm-attach"
                      checked={selectedAttachment === ''}
                      onChange={() => setSelectedAttachment('')}
                    />
                    <span>None — just link the thread</span>
                  </label>
                  {attachments.map(att => {
                    const k = `${att.messageId}:${att.attachmentId}`;
                    return (
                      <label key={k} className={`ccm-attach-row ${isLikelyResume(att) ? 'is-likely' : ''}`}>
                        <input
                          type="radio"
                          name="ltm-attach"
                          checked={selectedAttachment === k}
                          onChange={() => setSelectedAttachment(k)}
                        />
                        <span className="ccm-attach-name">{att.filename || '(unnamed)'}</span>
                        <span className="ccm-attach-meta">{att.mimeType} · {formatSize(att.size)}</span>
                      </label>
                    );
                  })}
                  {selectedCandidate?.id && selectedAttachment && (
                    <p className="ltm-muted">
                      Selected file will replace {selectedCandidate.name}'s resume_s3_key.
                      The previous file is not deleted from storage.
                    </p>
                  )}
                </section>
              )}
            </>
          )}

          {error && phase === 'ready' && (
            <div className="interview-modal-alert" role="alert">
              <AlertTriangle size={14} /> {error}
            </div>
          )}
        </div>

        <footer>
          <button type="button" className="onboarding-cancel" onClick={onClose} disabled={phase === 'saving'}>
            Cancel
          </button>
          <button
            type="button"
            className="onboarding-add"
            onClick={onLink}
            disabled={phase !== 'ready' || !selectedCandidate}
          >
            {phase === 'saving' ? (
              <><Loader2 size={13} className="spin" /> Linking…</>
            ) : (
              <><Link2 size={14} /> Link to {selectedCandidate?.name || 'candidate'}</>
            )}
          </button>
        </footer>
      </div>
    </div>
  );
}
