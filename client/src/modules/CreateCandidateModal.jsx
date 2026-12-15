import { useCallback, useEffect, useState } from 'react';
import { X, UserPlus, Loader2, Sparkles, FileText, AlertTriangle, UserCheck } from 'lucide-react';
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

export default function CreateCandidateModal({ threadId, onClose, onCreated }) {
  const [phase, setPhase] = useState('parsing'); // parsing | review | saving
  const [draft, setDraft] = useState({ name: '', email: '', phone: '' });
  const [parsedMeta, setParsedMeta] = useState(null);
  const [attachments, setAttachments] = useState([]);
  const [tracks, setTracks] = useState([]);
  const [positions, setPositions] = useState([]);
  const [trackId, setTrackId] = useState('');
  const [positionId, setPositionId] = useState('');
  const [selectedAttachment, setSelectedAttachment] = useState(null);
  const [error, setError] = useState('');
  const [duplicate, setDuplicate] = useState(null); // existing candidate info when server returns 409

  const loadBoardMeta = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding');
      setTracks(data.tracks || []);
      setPositions(data.positions || []);
    } catch (_) {
      // Non-fatal — user can still type a name
    }
  }, []);

  const runParse = useCallback(async () => {
    setPhase('parsing');
    setError('');
    try {
      const { data } = await api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/parse-for-candidate`);
      setParsedMeta(data);
      setDraft({
        name: data.draft?.name || '',
        email: data.draft?.email || '',
        phone: data.draft?.phone || '',
      });
      // Auto-pick the matched position (and its track) when the server was able
      // to map the parsed position hint to a real DB row.
      if (data.matchedPosition?.id) {
        setTrackId(String(data.matchedPosition.track_id));
        setPositionId(String(data.matchedPosition.id));
      }
      setAttachments(data.attachments || []);
      const likely = (data.attachments || []).find(isLikelyResume);
      setSelectedAttachment(likely ? `${likely.messageId}:${likely.attachmentId}` : '');
      setPhase('review');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not parse the thread.');
      setPhase('review');
    }
  }, [threadId]);

  useEffect(() => {
    void loadBoardMeta();
    void runParse();
  }, [loadBoardMeta, runParse]);

  const dirty = Boolean(draft.name || draft.email || draft.phone);
  function tryClose() {
    if (phase === 'saving') return;
    if (dirty && !window.confirm('Close without creating the candidate?')) return;
    onClose?.();
  }
  useEscToClose(tryClose);

  const filteredPositions = positions.filter(p => String(p.track_id) === String(trackId));

  // Default to single track if only one exists
  useEffect(() => {
    if (tracks.length === 1 && !trackId) setTrackId(String(tracks[0].id));
  }, [tracks, trackId]);
  useEffect(() => {
    if (filteredPositions.length === 1 && !positionId) setPositionId(String(filteredPositions[0].id));
  }, [filteredPositions, positionId]);

  function buildResumePayload() {
    if (!selectedAttachment) return null;
    const [messageId, attachmentId] = selectedAttachment.split(':');
    const att = attachments.find(a => a.messageId === messageId && a.attachmentId === attachmentId);
    if (!att) return null;
    return { messageId, attachmentId, filename: att.filename, mimeType: att.mimeType };
  }

  async function onSubmit() {
    if (!draft.name.trim()) { setError('Name is required'); return; }
    if (!trackId || !positionId) { setError('Pick a track and position'); return; }
    setError('');
    setDuplicate(null);
    setPhase('saving');
    try {
      const { data } = await api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/create-candidate`, {
        name: draft.name.trim(),
        email: draft.email.trim(),
        phone: draft.phone.trim(),
        trackId: Number(trackId),
        positionId: Number(positionId),
        resume: buildResumePayload(),
      });
      onCreated?.(data);
    } catch (requestError) {
      const data = requestError.response?.data;
      if (data?.code === 'duplicate_candidate' && data.existing) {
        setDuplicate(data.existing);
        setPhase('duplicate');
      } else {
        setError(data?.error || 'Could not create candidate.');
        setPhase('review');
      }
    }
  }

  async function onLinkToExisting() {
    if (!duplicate) return;
    setError('');
    setPhase('saving');
    try {
      const { data } = await api.post(`/api/onboarding/inbox/threads/${encodeURIComponent(threadId)}/link-to-candidate`, {
        candidateId: duplicate.id,
        resume: buildResumePayload(),
      });
      onCreated?.({ ...data, reapplied: true, existing: duplicate });
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not link thread.');
      setPhase('duplicate');
    }
  }

  const sourceLabel = parsedMeta?.source;
  const usedAi = parsedMeta?.needsAi;

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget) tryClose();
    }}>
      <div className="onboarding-modal ccm" role="dialog" aria-labelledby="ccm-title">
        <header>
          <div>
            <span>NEW CANDIDATE FROM INBOX</span>
            <h2 id="ccm-title">Create candidate from thread</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={phase === 'saving'}>
            <X size={19} />
          </button>
        </header>

        {phase === 'parsing' && (
          <div className="ccm-parsing">
            <Loader2 size={24} className="spin" />
            <p>{usedAi === false ? 'Reading sender details…' : 'Extracting applicant details with AI…'}</p>
          </div>
        )}

        {phase === 'duplicate' && duplicate && (
          <div className="ccm-duplicate">
            <UserCheck size={28} />
            <h3>Already in our records</h3>
            <p>
              <strong>{duplicate.name}</strong> matched on {duplicate.matchedOn}.
              Lifecycle: <em>{duplicate.lifecycle_status || 'candidate'}</em>, stage <em>{duplicate.stage}</em>.
              {duplicate.rehire_eligible && (
                <> Rehire eligibility on file: <strong>{duplicate.rehire_eligible}</strong>.</>
              )}
            </p>
            {duplicate.separation_type && (
              <p className="ccm-muted">
                Last separation: {duplicate.separation_type}{duplicate.separation_notes ? ` — "${duplicate.separation_notes}"` : ''}
              </p>
            )}
            {duplicate.rejection_reason && !duplicate.separation_type && (
              <p className="ccm-muted">Last rejection reason: {duplicate.rejection_reason}</p>
            )}
            <p className="ccm-muted">
              Link this thread to their record{selectedAttachment ? ' and attach the selected resume' : ''}?
              Nothing in their existing record is deleted — the resume (if any) replaces the resume_s3_key but the old file stays in storage.
            </p>
            {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}
            <footer>
              <button type="button" className="onboarding-cancel" onClick={() => { setDuplicate(null); setPhase('review'); }}>
                Back
              </button>
              <button type="button" className="onboarding-add" onClick={onLinkToExisting} disabled={phase === 'saving'}>
                {phase === 'saving' ? (
                  <><Loader2 size={14} className="spin" /> Linking…</>
                ) : (
                  <><UserCheck size={14} /> Link to {duplicate.name}</>
                )}
              </button>
            </footer>
          </div>
        )}

        {phase !== 'parsing' && phase !== 'duplicate' && (
          <>
            {parsedMeta && (
              <div className="ccm-source">
                {usedAi ? (
                  <><Sparkles size={13} /> Parsed from <strong>{sourceLabel}</strong> using AI ·
                    confidence <em>{parsedMeta.draft?.confidence || 'n/a'}</em></>
                ) : (
                  <>Sender details used directly (<strong>{sourceLabel}</strong>)</>
                )}
              </div>
            )}

            {error && (
              <div className="interview-modal-alert" role="alert">
                <AlertTriangle size={14} /> {error}
              </div>
            )}

            {parsedMeta?.existingCandidateId && (
              <div className="interview-modal-alert" role="alert">
                <AlertTriangle size={14} /> This thread is already linked to candidate {parsedMeta.existingCandidateName || `#${parsedMeta.existingCandidateId}`}. Creating a new one will not work.
              </div>
            )}

            {parsedMeta?.requiresEmailFromAdmin && (
              <div className="ccm-indeed-banner">
                <AlertTriangle size={14} />
                <div>
                  <strong>{parsedMeta.isIndeed ? 'Indeed application' : 'Job-board application'}:</strong>{' '}
                  the sender address ({parsedMeta.senderAddress}) is the relay, not the candidate's real email.
                  {parsedMeta.resumeExtract?.email || parsedMeta.resumeExtract?.phone
                    ? <> We pulled contact info off the attached resume — <strong>please verify</strong> before saving.</>
                    : <> Enter the applicant's actual email below.</>
                  }
                </div>
              </div>
            )}

            <label>Full name
              <input
                required
                autoFocus
                value={draft.name}
                onChange={e => setDraft(d => ({ ...d, name: e.target.value }))}
              />
            </label>
            <label className={parsedMeta?.requiresEmailFromAdmin && !draft.email.trim() ? 'ccm-field-attention' : ''}>
              Email
              {parsedMeta?.resumeExtract?.email && parsedMeta.resumeExtract.email === draft.email && (
                <small className="ccm-source-tag">from resume</small>
              )}
              {parsedMeta?.requiresEmailFromAdmin && !parsedMeta?.resumeExtract?.email && (
                <small>(applicant's real email — not the relay)</small>
              )}
              <input
                type="email"
                value={draft.email}
                placeholder={parsedMeta?.requiresEmailFromAdmin ? 'applicant@example.com' : ''}
                onChange={e => setDraft(d => ({ ...d, email: e.target.value }))}
              />
            </label>
            <label>
              Phone
              {parsedMeta?.resumeExtract?.phone && parsedMeta.resumeExtract.phone === draft.phone && (
                <small className="ccm-source-tag">from resume</small>
              )}
              <input
                type="tel"
                value={draft.phone}
                onChange={e => setDraft(d => ({ ...d, phone: e.target.value }))}
              />
            </label>

            <div className="onboarding-form-row">
              <label>Track
                <select required value={trackId} onChange={e => { setTrackId(e.target.value); setPositionId(''); }}>
                  <option value="">Select track</option>
                  {tracks.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </label>
              <label>Position
                <select required value={positionId} onChange={e => setPositionId(e.target.value)} disabled={!trackId}>
                  <option value="">Select position</option>
                  {filteredPositions.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            </div>

            {parsedMeta?.draft?.position_hint && (
              <p className="ccm-hint">
                {parsedMeta.matchedPosition?.created
                  ? <>Added new position: <strong>{parsedMeta.matchedPosition.name}</strong> (auto-selected). It's now in the dropdown for future candidates.</>
                  : parsedMeta.matchedPosition
                  ? <>Matched position: <strong>{parsedMeta.matchedPosition.name}</strong> (auto-selected)</>
                  : <>Parsed position: <strong>{parsedMeta.draft.position_hint}</strong> (no exact match — pick one above)</>
                }
              </p>
            )}

            <div className="ccm-attachments">
              <div className="ccm-attachments-head">
                <FileText size={13} /> Attachments ({attachments.length})
              </div>
              {attachments.length === 0 && <p className="ccm-muted">No attachments on this thread.</p>}
              {attachments.length > 0 && (
                <>
                  <label className="ccm-attach-row">
                    <input
                      type="radio"
                      name="ccm-resume"
                      checked={selectedAttachment === ''}
                      onChange={() => setSelectedAttachment('')}
                    />
                    <span>Skip — no resume</span>
                  </label>
                  {attachments.map(att => {
                    const key = `${att.messageId}:${att.attachmentId}`;
                    return (
                      <label key={key} className={`ccm-attach-row ${isLikelyResume(att) ? 'is-likely' : ''}`}>
                        <input
                          type="radio"
                          name="ccm-resume"
                          checked={selectedAttachment === key}
                          onChange={() => setSelectedAttachment(key)}
                        />
                        <span className="ccm-attach-name">{att.filename || '(unnamed)'}</span>
                        <span className="ccm-attach-meta">{att.mimeType} · {formatSize(att.size)}</span>
                      </label>
                    );
                  })}
                </>
              )}
            </div>

            <footer>
              <button type="button" className="onboarding-cancel" onClick={onClose} disabled={phase === 'saving'}>
                Cancel
              </button>
              <button
                type="button"
                className="onboarding-add"
                onClick={onSubmit}
                disabled={phase === 'saving' || Boolean(parsedMeta?.existingCandidateId)}
              >
                <UserPlus size={14} /> {phase === 'saving' ? 'Creating…' : 'Create candidate'}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
