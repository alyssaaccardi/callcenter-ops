import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X, Edit2, Save, Trash2, Merge, FileText, Calendar, Video, Mail,
  Clock, User as UserIcon, AlertTriangle, CheckCircle2, Users, Phone,
  ClipboardList,
} from 'lucide-react';
import api from '../api';
import LogCallModal from './LogCallModal';
import InterviewChecklistModal from './InterviewChecklistModal';

const STAGE_COLORS = {
  'New':                'var(--surface-sunken)',
  'Call for Interview': 'var(--royal-050)',
  'Interview Set':      'var(--royal-050)',
  'Interview Passed':   'var(--ok-050, #e6f7ea)',
  'Potential Hire':     'var(--warn-050, #fff7e6)',
  'Training Day 1':     'var(--ok-050, #e6f7ea)',
  'Training Day 2':     'var(--ok-050, #e6f7ea)',
  'Passed Training':    'var(--ok-050, #e6f7ea)',
  'Hired':              'var(--ok-050, #e6f7ea)',
  'No-Show':            'var(--warn-050, #fff7e6)',
  'Unresponsive':       'var(--warn-050, #fff7e6)',
  'Withdrawn':          'var(--surface-sunken)',
  'Rejected':           'var(--crit-050)',
};

function fmtDateTime(sqlLike) {
  if (!sqlLike) return '—';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(new Date(`${String(sqlLike).replace(' ', 'T')}Z`)) + ' ET';
}

function describeAction(action, payload = {}) {
  switch (action) {
    case 'candidate_created': return `Added to board`;
    case 'candidate_from_inbox': return `Created from inbox thread`;
    case 'candidate_edited': return `Updated candidate details`;
    case 'candidate_reapplied': return `Re-applied, resume updated`;
    case 'candidate_merged': return `Merged with ${payload.from?.name || `#${payload.from?.id}`}`;
    case 'stage_changed':     return `Moved ${payload.from || '—'} → ${payload.to}${payload.rejection_reason ? ` (${payload.rejection_reason})` : ''}`;
    case 'interview_scheduled':    return `Scheduled interview with ${payload.interviewer || 'unknown'}`;
    case 'interview_rescheduled':  return `Rescheduled interview`;
    case 'interview_cancelled':    return `Cancelled interview`;
    case 'interview_outcome_recorded': return `Interview outcome: ${payload.outcome}`;
    case 'gmail_reply_sent':       return `Replied to candidate`;
    default: return action;
  }
}

export default function CandidateDrawer({
  candidateId,
  onClose,
  onEditInterview,
  onCancelInterview,
  onOpenMerge,
  onRecordOutcome,
  onSeparate,
  onRefreshBoard,
}) {
  const [data, setData] = useState(null);
  const [boardMeta, setBoardMeta] = useState({ tracks: [], positions: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editMode, setEditMode] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', phone: '', trackId: '', positionId: '' });
  const [saving, setSaving] = useState(false);
  const [callAttempts, setCallAttempts] = useState([]);
  const [logCallOpen, setLogCallOpen] = useState(false);
  const [application, setApplication] = useState(null);
  const [checklists, setChecklists] = useState([]);
  const [openChecklist, setOpenChecklist] = useState(null); // the checklist row currently open in the modal
  const [creatingChecklist, setCreatingChecklist] = useState(false);

  const load = useCallback(async () => {
    if (!candidateId) return;
    setLoading(true);
    try {
      const [detail, board, calls, app, lists] = await Promise.all([
        api.get(`/api/onboarding/candidates/${candidateId}`),
        api.get('/api/onboarding'),
        api.get(`/api/onboarding/candidates/${candidateId}/call-attempts`),
        api.get(`/api/onboarding/candidates/${candidateId}/application`).catch(() => ({ data: { submitted: false } })),
        api.get(`/api/onboarding/candidates/${candidateId}/interview-checklists`).catch(() => ({ data: { checklists: [] } })),
      ]);
      setData(detail.data);
      setCallAttempts(calls.data.attempts || []);
      setApplication(app.data);
      setChecklists(lists.data.checklists || []);
      setBoardMeta({ tracks: board.data.tracks || [], positions: board.data.positions || [] });
      setForm({
        name: detail.data.candidate.name || '',
        email: detail.data.candidate.email || '',
        phone: detail.data.candidate.phone || '',
        trackId: String(detail.data.candidate.track_id || ''),
        positionId: String(detail.data.candidate.position_id || ''),
      });
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load candidate.');
    } finally {
      setLoading(false);
    }
  }, [candidateId]);

  useEffect(() => { void load(); }, [load]);

  async function onSetActive() {
    try {
      await api.post(`/api/onboarding/candidates/${candidateId}/set-active`);
      await load();
      onRefreshBoard?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not set active.');
    }
  }

  async function onSave() {
    setSaving(true);
    setError('');
    try {
      await api.patch(`/api/onboarding/candidates/${candidateId}`, {
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        trackId: Number(form.trackId),
        positionId: Number(form.positionId),
      });
      setEditMode(false);
      await load();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  const filteredPositions = useMemo(
    () => boardMeta.positions.filter(p => String(p.track_id) === form.trackId),
    [boardMeta.positions, form.trackId],
  );

  if (!candidateId) return null;

  const candidate = data?.candidate;
  const interview = data?.interview;
  const threads = data?.threads || [];
  const stageHistory = data?.stageHistory || [];
  const activity = data?.activity || [];
  const resumeUrl = candidate?.resume_s3_key ? `/api/onboarding/candidates/${candidateId}/resume` : null;
  const resumeIsPdf = resumeUrl && (/\.pdf$/i.test(candidate?.resume_s3_key || '') || true);

  return (
    <div className="cdrawer-backdrop" onClick={onClose}>
      <aside className="cdrawer" onClick={e => e.stopPropagation()} role="dialog" aria-labelledby="cdrawer-title">
        <header className="cdrawer-head">
          {!loading && candidate && (
            <>
              <div className="cdrawer-head-main">
                {editMode ? (
                  <input
                    className="cdrawer-name-input"
                    value={form.name}
                    onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                  />
                ) : (
                  <h2 id="cdrawer-title">{candidate.name}</h2>
                )}
                <span className="cdrawer-stage-chip" style={{ background: STAGE_COLORS[candidate.stage] }}>
                  {candidate.stage}
                </span>
              </div>
              <div className="cdrawer-head-actions">
                {editMode ? (
                  <>
                    <button type="button" onClick={() => { setEditMode(false); void load(); }}>Cancel</button>
                    <button type="button" className="primary" onClick={onSave} disabled={saving}>
                      <Save size={12} /> {saving ? 'Saving…' : 'Save'}
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => setEditMode(true)}><Edit2 size={12} /> Edit</button>
                    <button type="button" onClick={() => onOpenMerge?.(candidate)}><Merge size={12} /> Merge</button>
                  </>
                )}
                <button type="button" onClick={onClose} title="Close"><X size={16} /></button>
              </div>
            </>
          )}
        </header>

        {loading && <div className="cdrawer-loading">Loading…</div>}
        {error && !loading && (
          <div className="cdrawer-error"><AlertTriangle size={14} /> {error}</div>
        )}

        {!loading && candidate && (
          <div className="cdrawer-body">
            <section className="cdrawer-section">
              <h3>Lifecycle</h3>
              <div className="cdrawer-lifecycle">
                <span className={`cdrawer-lc-chip is-${candidate.lifecycle_status}`}>
                  {candidate.lifecycle_status}
                </span>
                {candidate.hire_date && <span className="cdrawer-muted">hired {candidate.hire_date}</span>}
                {candidate.separation_date && (
                  <span className="cdrawer-muted">separated {candidate.separation_date} ({candidate.separation_type})</span>
                )}
                {candidate.rehire_eligible && (
                  <span className={`cdrawer-lc-chip is-rehire-${candidate.rehire_eligible}`}>
                    rehire: {candidate.rehire_eligible}
                  </span>
                )}
              </div>
              {candidate.separation_notes && (
                <div className="cdrawer-muted" style={{ fontSize: 12 }}>{candidate.separation_notes}</div>
              )}
              <div className="cdrawer-lifecycle-actions">
                {candidate.lifecycle_status === 'hired' && (
                  <button type="button" onClick={onSetActive}>Mark Active</button>
                )}
                {['hired', 'active'].includes(candidate.lifecycle_status) && (
                  <button type="button" className="danger" onClick={() => onSeparate?.(candidate)}>Separate</button>
                )}
              </div>
            </section>

            <section className="cdrawer-section">
              <h3>Contact</h3>
              {editMode ? (
                <>
                  <label>Email<input type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} /></label>
                  <label>Phone<input type="tel" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} /></label>
                  <div className="cdrawer-grid-2">
                    <label>Track
                      <select value={form.trackId} onChange={e => setForm(f => ({ ...f, trackId: e.target.value, positionId: '' }))}>
                        {boardMeta.tracks.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                    </label>
                    <label>Position
                      <select value={form.positionId} onChange={e => setForm(f => ({ ...f, positionId: e.target.value }))}>
                        <option value="">Select</option>
                        {filteredPositions.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                    </label>
                  </div>
                </>
              ) : (
                <dl className="cdrawer-dl">
                  <dt>Email</dt><dd>{candidate.email ? <a href={`mailto:${candidate.email}`}>{candidate.email}</a> : '—'}</dd>
                  <dt>Phone</dt><dd>{candidate.phone || '—'}</dd>
                  <dt>Track</dt><dd>{candidate.track}</dd>
                  <dt>Position</dt><dd>{candidate.position}</dd>
                  <dt>Source</dt><dd>{candidate.source || 'manual'}</dd>
                  {candidate.rejection_reason && (
                    <>
                      <dt>Rejection reason</dt>
                      <dd>
                        <strong>{candidate.rejection_reason}</strong>
                        {candidate.rejection_notes ? <><br /><span className="cdrawer-muted">{candidate.rejection_notes}</span></> : null}
                      </dd>
                    </>
                  )}
                </dl>
              )}
            </section>

            {candidate.stage === 'Interview Set' && interview && (
              <section className="cdrawer-section">
                <h3>Interview</h3>
                <div className="cdrawer-interview">
                  <div><Calendar size={13} /> {fmtDateTime(interview.start_at)}</div>
                  {interview.interviewer_name && <div><UserIcon size={13} /> {interview.interviewer_name}</div>}
                  {interview.meet_link && (
                    <div><Video size={13} /> <a href={interview.meet_link} target="_blank" rel="noreferrer">Join Meet</a></div>
                  )}
                  <div className="cdrawer-interview-actions">
                    <button type="button" onClick={() => onEditInterview?.(candidate, interview)}>Reschedule</button>
                    <button type="button" className="danger" onClick={() => onCancelInterview?.(interview, candidate.name)}>Cancel</button>
                    <button
                      type="button"
                      className={`primary${hasCompletedChecklist(checklists) ? ' is-done' : ''}`}
                      disabled={creatingChecklist}
                      onClick={() => openOrCreateChecklist(checklists, setCreatingChecklist, setOpenChecklist, setError, load, candidateId)}
                    >
                      <ClipboardList size={13} /> {checklistButtonLabel(checklists, creatingChecklist)}
                    </button>
                    <button type="button" className="primary" onClick={() => onRecordOutcome?.(candidate, interview)}>Record outcome</button>
                  </div>
                </div>
              </section>
            )}

            {/* History list — show past checklists for any post-Interview Set stage, or if
                multiple exist on an Interview Set candidate (reschedules). */}
            {stageShowsChecklistSection(candidate.stage) && checklists.length > 0 && (
              candidate.stage !== 'Interview Set' || checklists.length > 1
            ) && (
              <section className="cdrawer-section">
                <h3>Interview checklist history</h3>
                <div className="cdrawer-checklist-list">
                  {checklists.map(cl => (
                    <button
                      type="button"
                      key={cl.id}
                      className={`cdrawer-checklist-row${cl.completed_at ? ' is-complete' : ' is-draft'}`}
                      onClick={() => setOpenChecklist(cl)}
                    >
                      <span className="cdrawer-checklist-icon">
                        {cl.completed_at ? <CheckCircle2 size={14} /> : <ClipboardList size={14} />}
                      </span>
                      <span className="cdrawer-checklist-main">
                        <strong>{cl.completed_at ? 'Completed' : 'Draft'}</strong>
                        <span className="cdrawer-muted"> · {fmtDateTime(cl.completed_at || cl.updated_at || cl.created_at)}</span>
                      </span>
                      <span className="cdrawer-muted">{cl.updated_by || cl.created_by}</span>
                    </button>
                  ))}
                </div>
                {/* "New checklist" button for stages other than Interview Set where the
                    Interview section (with its button) isn't rendered. */}
                {candidate.stage !== 'Interview Set' && (
                  <button
                    type="button"
                    className="cdrawer-add-call"
                    disabled={creatingChecklist}
                    onClick={() => openOrCreateChecklist(null, setCreatingChecklist, setOpenChecklist, setError, load, candidateId)}
                  >
                    <ClipboardList size={12} /> {creatingChecklist ? 'Creating…' : 'New interview checklist'}
                  </button>
                )}
              </section>
            )}

            {application?.submitted && (
              <section className="cdrawer-section">
                <h3>Application</h3>
                <div className="cdrawer-app-meta">
                  <span className="cdrawer-chip is-match">✓ Submitted {application.submission?.submitted_at?.slice(0, 10)}</span>
                  {application.submission?.knockout_flags?.length > 0 && (
                    <span className="cdrawer-chip" style={{ background: '#fee2e2', color: '#991b1b' }}>
                      ⚠ {application.submission.knockout_flags.length} knockout flag(s)
                    </span>
                  )}
                  <button type="button" onClick={() => window.print()} style={{ marginLeft: 'auto', padding: '4px 10px', border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', background: 'var(--surface)', fontSize: 11, cursor: 'pointer' }}>
                    Print
                  </button>
                </div>
                {application.form?.schema?.sections?.map(sec => {
                  const answers = application.submission.answers?.[sec.key];
                  if (!answers) return null;
                  return (
                    <div key={sec.key} className="cdrawer-app-section">
                      <h4>{sec.title}</h4>
                      {sec.repeatable ? (
                        <ol>
                          {(Array.isArray(answers) ? answers : []).map((entry, i) => (
                            <li key={i}>
                              {sec.fields.map(f => entry[f.key] ? (
                                <div key={f.key}><strong>{f.label}:</strong> {String(entry[f.key])}</div>
                              ) : null)}
                            </li>
                          ))}
                        </ol>
                      ) : (
                        <dl className="cdrawer-dl">
                          {sec.fields.map(f => {
                            const v = answers[f.key];
                            if (v == null || v === '' || (Array.isArray(v) && !v.length)) return null;
                            return (
                              <>
                                <dt key={`dt-${f.key}`}>{f.label}</dt>
                                <dd key={`dd-${f.key}`}>{Array.isArray(v) ? v.join(', ') : String(v)}</dd>
                              </>
                            );
                          })}
                        </dl>
                      )}
                    </div>
                  );
                })}
                {application.submission?.signature && (
                  <div className="cdrawer-muted" style={{ fontSize: 11, marginTop: 8 }}>
                    Signed by <strong>{application.submission.signature}</strong> · form v{application.submission.form_version}
                    {application.submission.ip_address && <> · IP {application.submission.ip_address}</>}
                  </div>
                )}
              </section>
            )}

            {resumeUrl && (
              <section className="cdrawer-section">
                <h3>Resume</h3>
                {resumeIsPdf ? (
                  <iframe title="Resume" src={resumeUrl} className="cdrawer-resume-pdf" />
                ) : (
                  <a className="cdrawer-resume-link" href={resumeUrl} target="_blank" rel="noreferrer">
                    <FileText size={14} /> Download resume
                  </a>
                )}
              </section>
            )}

            <section className="cdrawer-section">
              <h3>Call attempts ({callAttempts.length})</h3>
              <button type="button" className="cdrawer-add-call" onClick={() => setLogCallOpen(true)}>
                <Phone size={12} /> Log a call
              </button>
              {callAttempts.length > 0 && (
                <ul className="cdrawer-calls">
                  {callAttempts.map(ca => (
                    <li key={ca.id}>
                      <div><strong>{ca.outcome}</strong> · <span className="cdrawer-muted">{ca.user}</span></div>
                      <div className="cdrawer-muted">{fmtDateTime(ca.created_at)}</div>
                      {ca.notes && <div className="cdrawer-call-notes">{ca.notes}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {threads.length > 0 && (
              <section className="cdrawer-section">
                <h3>Email threads ({threads.length})</h3>
                <div className="cdrawer-threads">
                  {threads.map(t => (
                    <article key={t.thread_id} className={`cdrawer-thread${t.unread ? ' is-unread' : ''}`}>
                      <div className="cdrawer-thread-top">
                        <strong>{t.subject || '(no subject)'}</strong>
                        <span>{fmtDateTime(t.last_message_at)}</span>
                      </div>
                      <div className="cdrawer-thread-meta">{t.from_address}</div>
                      <div className="cdrawer-thread-snippet">{t.snippet}</div>
                      {t.needs_reply === 1 && <span className="cdrawer-chip is-warn">Awaiting reply</span>}
                    </article>
                  ))}
                </div>
              </section>
            )}

            {stageHistory.length > 0 && (
              <section className="cdrawer-section">
                <h3>Stage history</h3>
                <ol className="cdrawer-timeline">
                  {stageHistory.map(s => (
                    <li key={s.id}>
                      <div className="cdrawer-timeline-dot" />
                      <div>
                        <strong>{s.from_stage || 'Created'} → {s.to_stage}</strong>
                        <div className="cdrawer-muted">{s.changed_by} · {fmtDateTime(s.created_at)}</div>
                      </div>
                    </li>
                  ))}
                </ol>
              </section>
            )}

            {activity.length > 0 && (
              <section className="cdrawer-section">
                <h3>Activity</h3>
                <ol className="cdrawer-timeline">
                  {activity.map(a => (
                    <li key={a.id}>
                      <div className="cdrawer-timeline-dot" />
                      <div>
                        {describeAction(a.action, a.payload)}
                        <div className="cdrawer-muted">{a.user} · {fmtDateTime(a.created_at)}</div>
                      </div>
                    </li>
                  ))}
                </ol>
              </section>
            )}
          </div>
        )}
      </aside>

      {logCallOpen && candidate && (
        <LogCallModal
          candidate={candidate}
          onClose={() => setLogCallOpen(false)}
          onDone={() => { setLogCallOpen(false); void load(); }}
        />
      )}
      {openChecklist && candidate && (
        <InterviewChecklistModal
          candidate={candidate}
          checklist={openChecklist}
          onClose={() => setOpenChecklist(null)}
          onSaved={() => { void load(); }}
        />
      )}
    </div>
  );
}

// Show the checklist UI for Interview Set and anything after it, so admins can
// create/view the record retroactively (reschedules, back-filling history).
function stageShowsChecklistSection(stage) {
  return [
    'Interview Set',
    'Interview Passed',
    'Potential Hire',
    'Training Day 1',
    'Training Day 2',
    'Passed Training',
    'Hired',
    'No-Show',
    'Rejected',
  ].includes(stage);
}

function hasCompletedChecklist(checklists) {
  return (checklists || []).some(cl => cl.completed_at);
}

function checklistButtonLabel(checklists, creating) {
  if (creating) return 'Opening…';
  const list = checklists || [];
  const draft = list.find(cl => !cl.completed_at);
  if (draft) return 'Resume interview checklist';
  if (list.some(cl => cl.completed_at)) return 'View interview checklist';
  return 'Interview checklist';
}

// If a draft checklist exists, open it. Else create a new one and open.
// Pass `existingChecklists=null` to always create new (used from the history
// list section for post-Interview Set stages).
async function openOrCreateChecklist(existingChecklists, setCreating, setOpen, setError, reload, candidateId) {
  setCreating(true);
  try {
    if (existingChecklists) {
      const draft = existingChecklists.find(cl => !cl.completed_at);
      if (draft) { setOpen(draft); return; }
      // No draft — if a completed one already exists, open the most recent so
      // the admin sees what's there before adding another. They can click
      // "New interview checklist" from the history list if they want a fresh one.
      const completed = existingChecklists.find(cl => cl.completed_at);
      if (completed) { setOpen(completed); return; }
    }
    const { data } = await api.post(`/api/onboarding/candidates/${candidateId}/interview-checklists`);
    await reload();
    setOpen(data.checklist);
  } catch (e) {
    setError(e.response?.data?.error || 'Could not open the checklist.');
  } finally {
    setCreating(false);
  }
}
