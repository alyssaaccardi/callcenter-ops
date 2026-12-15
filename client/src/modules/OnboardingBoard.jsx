import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Users, Activity, GripVertical, X, Calendar, CalendarDays, Inbox, Video, RotateCcw, Trash2, AlertTriangle, FileText, Phone, Mail as MailIcon } from 'lucide-react';
import api from '../api';
import InterviewModal from './InterviewModal';
import OnboardingCalendar from './OnboardingCalendar';
import OnboardingInbox from './OnboardingInbox';
import CandidateDrawer from './CandidateDrawer';
import OutcomeModal from './OutcomeModal';
import RejectionModal from './RejectionModal';
import MergeCandidateModal from './MergeCandidateModal';
import LogCallModal from './LogCallModal';
import FollowUpModal from './FollowUpModal';
import SeparationModal from './SeparationModal';
import StageTriggerEmailModal from './StageTriggerEmailModal';
import TrainingTransitionModal from './TrainingTransitionModal';
import OnboardingTraining from './OnboardingTraining';
import OnboardingHome from './OnboardingHome';
import OnboardingReports from './OnboardingReports';
import { useAuth } from '../context/AuthContext';
import { Headset, Home, LayoutGrid, Table as TableIcon, TrendingUp } from 'lucide-react';
import { fmtRelative, fmtAbsolute } from '../utils/dates';
import OnboardingPeople from './OnboardingPeople';
import OnboardingTemplates from './OnboardingTemplates';
import { Users as UsersIcon, Settings as SettingsIcon } from 'lucide-react';
import './OnboardingBoard.css';

const EMPTY_FORM = { name: '', email: '', phone: '', trackId: '', positionId: '' };
const INTERVIEW_STAGE = 'Interview Set';

function displayActivity(item) {
  const name = item.payload?.name || 'Candidate';
  if (item.action === 'candidate_created') return `${item.user} added ${name}`;
  if (item.action === 'stage_changed') return `${item.user} moved ${name} to ${item.payload.to}`;
  if (item.action === 'interview_scheduled') return `${item.user} scheduled an interview for ${name}`;
  if (item.action === 'interview_rescheduled') return `${item.user} rescheduled ${name}'s interview`;
  if (item.action === 'interview_cancelled') return `${item.user} cancelled ${name}'s interview`;
  if (item.action === 'interview_email_retried') return `${item.user} resent the interview email for ${name}`;
  return `${item.user} updated ${item.target_type}`;
}

function formatInterviewTime(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(`${String(sqlDate).replace(' ', 'T')}Z`);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(d) + ' ET';
}

// Fallback palette — only used if the pipeline_stages config hasn't loaded.
// Normally the color comes from board.stageConfig returned by the server.
const STAGE_COLORS_FALLBACK = {
  'New':                '#6b7280',
  'Call for Interview': '#2563eb',
  'Interview Set':      '#7c3aed',
  'Interview Passed':   '#059669',
  'Potential Hire':     '#f59e0b',
  'Training Day 1':     '#0891b2',
  'Training Day 2':     '#0e7490',
  'Passed Training':    '#16a34a',
  'Hired':              '#15803d',
  'No-Show':            '#d97706',
  'Unresponsive':       '#ca8a04',
  'Withdrawn':          '#6b7280',
  'Rejected':           '#dc2626',
};

function stageColorFromConfig(board, key) {
  const config = (board?.stageConfig || []).find(s => s.key === key);
  return config?.color || STAGE_COLORS_FALLBACK[key] || '#6b7280';
}

function BoardTable({ candidates, stages, onOpen, sort, onSort, board, onAddCandidate }) {
  const sorted = [...candidates].sort((a, b) => {
    const dir = sort.dir === 'asc' ? 1 : -1;
    const k = sort.key;
    const av = a[k] ?? '';
    const bv = b[k] ?? '';
    if (k === 'stage') {
      const idx = { ...Object.fromEntries(stages.map((s, i) => [s, i])) };
      return dir * ((idx[av] ?? 99) - (idx[bv] ?? 99));
    }
    if (typeof av === 'number' && typeof bv === 'number') return dir * (av - bv);
    return dir * String(av).localeCompare(String(bv));
  });

  function clickHeader(key) {
    if (sort.key === key) onSort({ key, dir: sort.dir === 'asc' ? 'desc' : 'asc' });
    else onSort({ key, dir: key === 'updated_at' || key === 'created_at' ? 'desc' : 'asc' });
  }

  const SortArrow = ({ k }) => sort.key === k ? (
    <span style={{ marginLeft: 3, fontSize: 9, color: 'var(--text-muted)' }}>{sort.dir === 'asc' ? '↑' : '↓'}</span>
  ) : null;

  return (
    <div className="ob-board-table-wrap">
      <table className="ob-board-table">
        <thead>
          <tr>
            <th onClick={() => clickHeader('name')}>Name <SortArrow k="name" /></th>
            <th onClick={() => clickHeader('stage')}>Stage <SortArrow k="stage" /></th>
            <th onClick={() => clickHeader('track')}>Track / Position <SortArrow k="track" /></th>
            <th>Contact</th>
            <th onClick={() => clickHeader('updated_at')}>Last activity <SortArrow k="updated_at" /></th>
            <th>Flags</th>
          </tr>
        </thead>
        <tbody>
          {sorted.length === 0 && (
            <tr>
              <td colSpan={6} className="ob-board-table-empty">
                No candidates match.
                {onAddCandidate && (
                  <button
                    type="button"
                    style={{ marginLeft: 12, padding: '4px 10px', border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', borderRadius: 4, cursor: 'pointer', font: '600 11.5px var(--font-sans)' }}
                    onClick={onAddCandidate}
                  >
                    + Add a candidate
                  </button>
                )}
              </td>
            </tr>
          )}
          {sorted.map(c => (
            <tr key={c.id} className="ob-board-table-row" onClick={() => onOpen(c.id)}>
              <td>
                <strong>{c.name}</strong>
                {c.email && <div className="ob-board-table-sub">{c.email}</div>}
              </td>
              <td>
                <span className="ob-board-table-stage" style={{ background: stageColorFromConfig(board, c.stage) }}>
                  {c.stage}
                </span>
                {c.lifecycle_status && c.lifecycle_status !== 'candidate' && (
                  <div className="ob-board-table-sub">{c.lifecycle_status}</div>
                )}
              </td>
              <td>
                {c.track}
                <div className="ob-board-table-sub">{c.position}</div>
              </td>
              <td>
                {c.phone || <span className="ob-board-table-sub">—</span>}
                {c.owner_user && <div className="ob-board-table-sub">owner: {c.owner_user.split('@')[0]}</div>}
              </td>
              <td className="ob-board-table-sub">
                {c.updated_at ? fmtRelative(c.updated_at) : '—'}
              </td>
              <td>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {c.needs_reply_count > 0 && <span className="onboarding-badge is-warn">Reply</span>}
                  {c.unread_count > 0 && <span className="onboarding-badge is-info">{c.unread_count}</span>}
                  {c.application_status === 'submitted' && <span className="onboarding-badge is-ok">Application ✓</span>}
                  {c.knockout_flags_json && c.knockout_flags_json !== '[]' && <span className="onboarding-badge is-crit">⚠</span>}
                  {c.resume_s3_key && <span className="onboarding-badge is-ok">Resume</span>}
                  {c.needs_followup === 1 && <span className="onboarding-badge is-warn">Follow up</span>}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function OnboardingBoard() {
  const { user: authUser } = useAuth();
  const isManager = ['super_admin', 'onboarding_manager'].includes(authUser?.role)
    || (authUser?.additionalRoles || []).some(r => ['super_admin', 'onboarding_manager'].includes(r));
  const [board, setBoard] = useState({ candidates: [], tracks: [], positions: [], stages: [], activity: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [draggedId, setDraggedId] = useState(null);
  const [interviewTarget, setInterviewTarget] = useState(null);
  const [outcomeTarget, setOutcomeTarget] = useState(null);
  const [rejectionTarget, setRejectionTarget] = useState(null);
  const [mergeTarget, setMergeTarget] = useState(null);
  const [drawerCandidateId, setDrawerCandidateId] = useState(null);
  const [logCallTarget, setLogCallTarget] = useState(null);
  const [followUpTarget, setFollowUpTarget] = useState(null);
  const [separationTarget, setSeparationTarget] = useState(null);
  const [stageTriggerTarget, setStageTriggerTarget] = useState(null); // { candidate, triggerKey, headline }
  const [triggers, setTriggers] = useState({});
  const [trainingTransitionTarget, setTrainingTransitionTarget] = useState(null);
  const [envFlags, setEnvFlags] = useState({ jobsEnabled: true });
  const [view, setView] = useState('home');
  const [boardFilter, setBoardFilter] = useState('all');
  const [boardLayout, setBoardLayout] = useState(() => localStorage.getItem('ob_board_layout') || 'kanban');
  const [tableSort, setTableSort] = useState({ key: 'updated_at', dir: 'desc' });

  function toggleLayout(next) {
    setBoardLayout(next);
    localStorage.setItem('ob_board_layout', next);
  }
  // { candidate, interview?: existing when rescheduling }

  const loadBoard = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding');
      setBoard(data);
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load the onboarding board.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadTriggers = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/triggers');
      const map = {};
      for (const t of data.triggers || []) map[t.trigger_key] = t;
      setTriggers(map);
    } catch (_) {}
  }, []);

  useEffect(() => {
    void loadTriggers();
    void api.get('/api/onboarding/system/env-flags').then(r => setEnvFlags(r.data)).catch(() => {});
  }, [loadTriggers]);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => { void loadBoard(); }, 0);
    const stream = new EventSource('/api/onboarding/stream', { withCredentials: true });
    stream.onmessage = () => loadBoard();
    stream.onerror = () => setError('Live updates disconnected. The board will refresh when reconnected.');
    return () => {
      window.clearTimeout(initialLoad);
      stream.close();
    };
  }, [loadBoard]);

  const positions = useMemo(
    () => board.positions.filter(position => String(position.track_id) === String(form.trackId)),
    [board.positions, form.trackId],
  );
  const filteredCandidates = useMemo(() => {
    if (boardFilter === 'awaiting_reply') return board.candidates.filter(c => c.needs_reply_count > 0);
    if (boardFilter === 'has_unread') return board.candidates.filter(c => c.unread_count > 0);
    return board.candidates;
  }, [board.candidates, boardFilter]);

  const countByStage = useMemo(() => {
    const counts = Object.fromEntries(board.stages.map(stage => [stage, 0]));
    for (const candidate of filteredCandidates) counts[candidate.stage] = (counts[candidate.stage] || 0) + 1;
    return counts;
  }, [filteredCandidates, board.stages]);

  function formatRelative(sql) {
    if (!sql) return '';
    const d = new Date(`${String(sql).replace(' ', 'T')}Z`);
    const diff = Date.now() - d.getTime();
    const h = Math.floor(diff / 3_600_000);
    if (h < 1) return `${Math.max(1, Math.floor(diff / 60_000))}m ago`;
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function updateForm(field, value) {
    setForm(current => ({
      ...current,
      [field]: value,
      ...(field === 'trackId' ? { positionId: '' } : {}),
    }));
  }

  async function addCandidate(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      await api.post('/api/onboarding/candidates', {
        ...form,
        trackId: Number(form.trackId),
        positionId: Number(form.positionId),
      });
      setForm(EMPTY_FORM);
      setShowAdd(false);
      await loadBoard();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not add candidate.');
    } finally {
      setSaving(false);
    }
  }

  function triggerForStageChange(fromStage, toStage) {
    if (toStage === 'Rejected') {
      const postInterviewStages = ['Interview Set', 'Interview Passed', 'Potential Hire', 'Training Day 1', 'Training Day 2', 'Passed Training'];
      return postInterviewStages.includes(fromStage) ? 'stage_rejected_post_interview' : 'stage_rejected_pre_interview';
    }
    if (toStage === 'No-Show')  return 'stage_no_show';
    if (toStage === 'Hired')    return 'stage_hired';
    return null;
  }

  async function maybeFireStageTrigger(candidate, fromStage, toStage, headline) {
    const triggerKey = triggerForStageChange(fromStage, toStage);
    if (!triggerKey) return;
    const trigger = triggers[triggerKey];
    if (!trigger || trigger.send_mode === 'off') return;
    if (trigger.send_mode === 'auto') {
      // Fire-and-forget; fetch preview to get rendered content, then send
      try {
        const { data } = await api.get(
          `/api/onboarding/candidates/${candidate.id}/trigger-preview`,
          { params: { trigger: triggerKey } },
        );
        if ((data.missing || []).length === 0 && data.to) {
          await api.post(`/api/onboarding/candidates/${candidate.id}/send-trigger`, {
            triggerKey,
            to: data.to,
            subject: data.subject,
            body: data.body,
          });
        }
      } catch (err) {
        const msg = err?.response?.data?.error || err?.message || 'Auto-send failed';
        console.warn('[stage-trigger auto-send failed]', msg);
        // Surface to the user — the stage move succeeded but the email didn't.
        setError(`Stage changed, but the ${triggerKey.replace(/^stage_/, '')} email failed to send: ${msg}`);
      }
      return;
    }
    // confirm
    setStageTriggerTarget({ candidate, triggerKey, headline });
  }

  async function moveCandidate(candidate, stage) {
    setError('');
    if (stage === candidate.stage) return;
    if (stage === INTERVIEW_STAGE) {
      setInterviewTarget({ candidate, interview: candidate.interview || null });
      return;
    }
    // Soft gate: moving out of Interview Set to a forward stage without a
    // completed interview checklist. Skip the warning for No-Show / Rejected
    // / Withdrawn / Unresponsive since those paths mean the interview didn't
    // happen cleanly (or at all).
    if (candidate.stage === INTERVIEW_STAGE
        && ['Interview Passed', 'Potential Hire', 'Training Day 1'].includes(stage)
        && (candidate.interview_checklist_completed_count || 0) === 0) {
      const proceed = window.confirm(
        `No interview checklist has been completed for ${candidate.name}. `
        + `Continue moving them to ${stage} anyway?\n\n`
        + `(You can fill one out from the candidate drawer.)`,
      );
      if (!proceed) return;
    }
    if (candidate.stage === INTERVIEW_STAGE && ['Interview Passed', 'No-Show', 'Rejected'].includes(stage)) {
      setOutcomeTarget({ candidate, interview: candidate.interview || null });
      return;
    }
    if (stage === 'Rejected') {
      setRejectionTarget({ candidate });
      return;
    }
    if (stage === 'Training Day 1') {
      setTrainingTransitionTarget({ candidate, mode: 'day1' });
      return;
    }
    if (stage === 'Training Day 2') {
      setTrainingTransitionTarget({ candidate, mode: 'day2' });
      return;
    }
    if (stage === 'Passed Training') {
      setTrainingTransitionTarget({ candidate, mode: 'qc' });
      return;
    }
    const fromStage = candidate.stage;
    try {
      await api.patch(`/api/onboarding/candidates/${candidate.id}/stage`, { stage });
      await loadBoard();
      await maybeFireStageTrigger(candidate, fromStage, stage);
    } catch (requestError) {
      const data = requestError.response?.data;
      if (data?.code === 'needs_outcome_modal') { setOutcomeTarget({ candidate, interview: candidate.interview || null }); return; }
      if (data?.code === 'needs_rejection_reason') { setRejectionTarget({ candidate }); return; }
      if (data?.code === 'needs_training_day1_modal') { setTrainingTransitionTarget({ candidate, mode: 'day1' }); return; }
      if (data?.code === 'needs_training_day2_modal') { setTrainingTransitionTarget({ candidate, mode: 'day2' }); return; }
      if (data?.code === 'needs_qc_shifts_modal')     { setTrainingTransitionTarget({ candidate, mode: 'qc'   }); return; }
      if (data?.code === 'needs_interview_passed')    { setError('Training Day 1 can only follow Interview Passed or Potential Hire. Record the outcome first.'); return; }
      if (data?.code === 'needs_training_day1')       { setError('Training Day 2 can only follow Training Day 1.'); return; }
      if (data?.code === 'needs_training_day2')       { setError('Passed Training can only follow Training Day 2.'); return; }
      if (data?.code === 'needs_passed_training')     { setError('Hired can only follow Passed Training.'); return; }
      setError(data?.error || 'Could not move candidate.');
    }
  }

  function onDrop(event, stage) {
    event.preventDefault();
    const candidateId = Number(event.dataTransfer.getData('text/plain'));
    const candidate = board.candidates.find(c => c.id === candidateId);
    setDraggedId(null);
    if (candidate) moveCandidate(candidate, stage);
  }

  async function cancelInterview(interview, candidateName) {
    if (!window.confirm(`Cancel the interview for ${candidateName}? The candidate will NOT be moved out of Interview Set automatically.`)) {
      return;
    }
    setError('');
    try {
      await api.delete(`/api/onboarding/interviews/${interview.id}`);
      await loadBoard();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not cancel the interview.');
    }
  }

  return (
    <section className="onboarding">
      <header className="onboarding-header">
        <div>
          <div className="onboarding-eyebrow">Recruiting workspace</div>
          <h1>Onboarding</h1>
          <p>Shared candidate pipeline · {board.candidates.length} candidates</p>
        </div>
        <div className="onboarding-header-actions">
          <div className="onboarding-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'home'}
              className={view === 'home' ? 'active' : ''}
              onClick={() => setView('home')}
            >
              <Home size={14} /> Home
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'board'}
              className={view === 'board' ? 'active' : ''}
              onClick={() => setView('board')}
            >
              <Users size={14} /> Board
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'calendar'}
              className={view === 'calendar' ? 'active' : ''}
              onClick={() => setView('calendar')}
            >
              <CalendarDays size={14} /> Calendar
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'inbox'}
              className={view === 'inbox' ? 'active' : ''}
              onClick={() => setView('inbox')}
            >
              <Inbox size={14} /> Inbox
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'training'}
              className={view === 'training' ? 'active' : ''}
              onClick={() => setView('training')}
            >
              <Headset size={14} /> Training
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'people'}
              className={view === 'people' ? 'active' : ''}
              onClick={() => setView('people')}
            >
              <UsersIcon size={14} /> People
            </button>
            {isManager && (
              <button
                type="button"
                role="tab"
                aria-selected={view === 'reports'}
                className={view === 'reports' ? 'active' : ''}
                onClick={() => setView('reports')}
              >
                <TrendingUp size={14} /> Admin Snapshot
              </button>
            )}
            {isManager && (
              <button
                type="button"
                role="tab"
                aria-selected={view === 'settings'}
                className={view === 'settings' ? 'active' : ''}
                onClick={() => setView('settings')}
              >
                <SettingsIcon size={14} /> Settings
              </button>
            )}
          </div>
          {view === 'board' && (
            <button className="onboarding-add" type="button" onClick={() => setShowAdd(true)}>
              <Plus size={17} /> Add candidate
            </button>
          )}
        </div>
      </header>

      {!envFlags.jobsEnabled && (
        <div className="onboarding-dev-banner" role="status">
          <AlertTriangle size={14} />
          <strong>DEV — automations off</strong>
          <span>No scheduled reminders, no auto-sends, no auto stage moves.</span>
          {envFlags.devEmailOverrideAddress && (
            <span className="onboarding-dev-chip">email → {envFlags.devEmailOverrideAddress}</span>
          )}
        </div>
      )}

      {error && <div className="onboarding-error" role="alert">{error}</div>}

      {view === 'board' && (
        <div className="onboarding-filter-row">
          <span className="ib-muted" style={{ fontSize: 11, fontWeight: 600, letterSpacing: '.05em', textTransform: 'uppercase' }}>Filter</span>
          <button type="button" className={`onboarding-filter-chip${boardFilter === 'all' ? ' is-active' : ''}`} onClick={() => setBoardFilter('all')}>All ({board.candidates.length})</button>
          <button type="button" className={`onboarding-filter-chip${boardFilter === 'awaiting_reply' ? ' is-active' : ''}`} onClick={() => setBoardFilter('awaiting_reply')}>
            <MailIcon size={11} /> Awaiting reply ({board.candidates.filter(c => c.needs_reply_count > 0).length})
          </button>
          <button type="button" className={`onboarding-filter-chip${boardFilter === 'has_unread' ? ' is-active' : ''}`} onClick={() => setBoardFilter('has_unread')}>
            Has unread ({board.candidates.filter(c => c.unread_count > 0).length})
          </button>
          <div className="ob-layout-toggle">
            <button type="button" className={boardLayout === 'kanban' ? 'is-active' : ''} onClick={() => toggleLayout('kanban')} title="Kanban view">
              <LayoutGrid size={12} /> Kanban
            </button>
            <button type="button" className={boardLayout === 'table' ? 'is-active' : ''} onClick={() => toggleLayout('table')} title="Table view">
              <TableIcon size={12} /> Table
            </button>
          </div>
        </div>
      )}

      {view === 'home' ? (
        <OnboardingHome
          onOpenCandidate={(id) => setDrawerCandidateId(id)}
          onNavigate={setView}
        />
      ) : view === 'reports' ? (
        <OnboardingReports />
      ) : view === 'calendar' ? (
        <OnboardingCalendar />
      ) : view === 'inbox' ? (
        <OnboardingInbox />
      ) : view === 'training' ? (
        <OnboardingTraining onOpenCandidate={(id) => setDrawerCandidateId(id)} />
      ) : view === 'people' ? (
        <OnboardingPeople onOpenCandidate={(id) => setDrawerCandidateId(id)} />
      ) : view === 'settings' ? (
        <OnboardingTemplates />
      ) : loading ? (
        <div className="onboarding-loading">Loading candidates…</div>
      ) : (
        <div className="onboarding-layout">
          {boardLayout === 'table' ? (
            <BoardTable
              candidates={filteredCandidates}
              stages={board.stages}
              onOpen={id => setDrawerCandidateId(id)}
              sort={tableSort}
              onSort={setTableSort}
              board={board}
              onAddCandidate={() => setShowAdd(true)}
            />
          ) : (
          <div className="onboarding-board" aria-label="Candidate pipeline">
            {board.stages.map(stage => (
              <section
                className={`onboarding-column${draggedId ? ' is-drop-target' : ''}`}
                key={stage}
                onDragOver={event => event.preventDefault()}
                onDrop={event => onDrop(event, stage)}
              >
                <header className="onboarding-column-head">
                  <h2>{stage}</h2><span>{countByStage[stage] || 0}</span>
                </header>
                <div className="onboarding-cards">
                  {filteredCandidates.filter(candidate => candidate.stage === stage).map(candidate => (
                    <article
                      className={`onboarding-candidate${draggedId === candidate.id ? ' is-dragged' : ''}`}
                      key={candidate.id}
                      draggable
                      onDragStart={event => {
                        event.dataTransfer.setData('text/plain', String(candidate.id));
                        setDraggedId(candidate.id);
                      }}
                      onDragEnd={() => setDraggedId(null)}
                      onClick={event => {
                        if (event.target.closest('select') || event.target.closest('a') || event.target.closest('button')) return;
                        setDrawerCandidateId(candidate.id);
                      }}
                    >
                      <div className="onboarding-candidate-name">
                        <GripVertical size={15} aria-hidden="true" />
                        <strong>{candidate.name}</strong>
                      </div>
                      {candidate.email && <a href={`mailto:${candidate.email}`}>{candidate.email}</a>}
                      {candidate.phone && <span>{candidate.phone}</span>}
                      <div className="onboarding-tags">
                        <span>{candidate.track}</span>
                        <span>{candidate.position}</span>
                        {candidate.resume_s3_key && (
                          <a
                            href={`/api/onboarding/candidates/${candidate.id}/resume`}
                            target="_blank"
                            rel="noreferrer"
                            className="onboarding-resume-link"
                            onClick={e => e.stopPropagation()}
                          >
                            <FileText size={10} /> Resume
                          </a>
                        )}
                        {candidate.needs_reply_count > 0 && (
                          <span className="onboarding-badge is-warn" title="Awaiting reply"><MailIcon size={9} /> Reply</span>
                        )}
                        {candidate.unread_count > 0 && (
                          <span className="onboarding-badge is-info" title={`${candidate.unread_count} unread`}>{candidate.unread_count}</span>
                        )}
                        {candidate.application_status === 'submitted' && (
                          <span className="onboarding-badge is-ok" title="Application submitted">Application ✓</span>
                        )}
                        {candidate.knockout_flags_json && candidate.knockout_flags_json !== '[]' && (
                          <span className="onboarding-badge is-crit" title="Knockout flags on application">⚠ Flag</span>
                        )}
                        {stage === 'Interview Set' && (candidate.interview_checklist_completed_count || 0) === 0 && (
                          <span className="onboarding-badge is-warn" title="Interview checklist not filled out">⚠ Checklist</span>
                        )}
                        {(candidate.interview_checklist_completed_count || 0) > 0 && (
                          <span className="onboarding-badge is-ok" title="Interview checklist completed">Checklist ✓</span>
                        )}
                      </div>

                      {stage === 'Call for Interview' && (
                        <div className="onboarding-calls">
                          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="onboarding-log-call-btn"
                              onClick={e => { e.stopPropagation(); setLogCallTarget(candidate); }}
                            >
                              <Phone size={11} /> Log call
                            </button>
                            {candidate.needs_followup === 1 && (
                              <button
                                type="button"
                                className="onboarding-followup-btn"
                                onClick={e => { e.stopPropagation(); setFollowUpTarget(candidate); }}
                                title={`${candidate.failed_call_count} failed attempts — send follow-up email`}
                              >
                                Send follow-up
                              </button>
                            )}
                          </div>
                          {candidate.call_attempt_count > 0 && (
                            <span className="onboarding-calls-meta">
                              {candidate.call_attempt_count} attempt{candidate.call_attempt_count === 1 ? '' : 's'} · last {formatRelative(candidate.last_call_attempt)}
                            </span>
                          )}
                        </div>
                      )}

                      {stage === INTERVIEW_STAGE && candidate.interview && (
                        <div className="onboarding-interview">
                          <div className="onboarding-interview-row">
                            <Calendar size={12} /> {formatInterviewTime(candidate.interview.start_at)}
                          </div>
                          {candidate.interview.interviewer_name && (
                            <div className="onboarding-interview-row">
                              <Users size={12} /> {candidate.interview.interviewer_name}
                            </div>
                          )}
                          {candidate.interview.meet_link && (
                            <div className="onboarding-interview-row">
                              <Video size={12} />
                              <a href={candidate.interview.meet_link} target="_blank" rel="noreferrer">Meet link</a>
                            </div>
                          )}
                          {!candidate.interview.email_message_id && (
                            <div className="onboarding-interview-warn">
                              <AlertTriangle size={11} /> Email not sent
                            </div>
                          )}
                          <div className="onboarding-interview-actions">
                            <button
                              type="button"
                              onClick={() => setInterviewTarget({ candidate, interview: candidate.interview })}
                            >
                              <RotateCcw size={11} /> Reschedule
                            </button>
                            <button
                              type="button"
                              className="danger"
                              onClick={() => cancelInterview(candidate.interview, candidate.name)}
                            >
                              <Trash2 size={11} /> Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {stage === INTERVIEW_STAGE && !candidate.interview && (
                        <div className="onboarding-interview-missing">
                          No interview on record. <button
                            type="button"
                            onClick={() => setInterviewTarget({ candidate, interview: null })}
                          >Schedule one</button>
                        </div>
                      )}

                      <label className="onboarding-move">
                        <span>Move to</span>
                        <select
                          value={candidate.stage}
                          aria-label={`Move ${candidate.name} to stage`}
                          onChange={event => moveCandidate(candidate, event.target.value)}
                        >
                          {board.stages.map(option => <option key={option} value={option}>{option}</option>)}
                        </select>
                      </label>
                    </article>
                  ))}
                  {countByStage[stage] === 0 && <div className="onboarding-empty">Drop candidate here</div>}
                </div>
              </section>
            ))}
          </div>
          )}

          <aside className="onboarding-activity">
            <h2><Activity size={17} /> Team activity</h2>
            {!board.activity.length && <p className="onboarding-muted">Activity will appear here.</p>}
            {board.activity.map(item => (
              <div className="onboarding-activity-item" key={item.id}>
                <span className="onboarding-activity-icon"><Users size={14} /></span>
                <div><p>{displayActivity(item)}</p><time>{fmtAbsolute(item.created_at)}</time></div>
              </div>
            ))}
          </aside>
        </div>
      )}

      {showAdd && (
        <div className="onboarding-modal-backdrop" onMouseDown={event => {
          if (event.target === event.currentTarget) setShowAdd(false);
        }}>
          <form className="onboarding-modal" onSubmit={addCandidate} aria-labelledby="onboarding-add-title">
            <header><div><span>NEW RECORD</span><h2 id="onboarding-add-title">Add candidate</h2></div>
              <button type="button" aria-label="Close" onClick={() => setShowAdd(false)}><X size={19} /></button>
            </header>
            <label>Full name<input required autoFocus value={form.name} onChange={event => updateForm('name', event.target.value)} /></label>
            <label>Email<input type="email" value={form.email} onChange={event => updateForm('email', event.target.value)} /></label>
            <label>Phone<input type="tel" value={form.phone} onChange={event => updateForm('phone', event.target.value)} /></label>
            <div className="onboarding-form-row">
              <label>Track<select required value={form.trackId} onChange={event => updateForm('trackId', event.target.value)}>
                <option value="">Select track</option>
                {board.tracks.map(track => <option key={track.id} value={track.id}>{track.name}</option>)}
              </select></label>
              <label>Position<select required value={form.positionId} onChange={event => updateForm('positionId', event.target.value)} disabled={!form.trackId}>
                <option value="">Select position</option>
                {positions.map(position => <option key={position.id} value={position.id}>{position.name}</option>)}
              </select></label>
            </div>
            <footer><button type="button" className="onboarding-cancel" onClick={() => setShowAdd(false)}>Cancel</button>
              <button type="submit" className="onboarding-add" disabled={saving}>{saving ? 'Saving…' : 'Add to board'}</button>
            </footer>
          </form>
        </div>
      )}

      {interviewTarget && (
        <InterviewModal
          candidate={interviewTarget.candidate}
          interview={interviewTarget.interview}
          onClose={() => setInterviewTarget(null)}
          onComplete={() => { void loadBoard(); }}
        />
      )}

      {outcomeTarget && (
        <OutcomeModal
          candidate={outcomeTarget.candidate}
          interview={outcomeTarget.interview}
          onClose={() => setOutcomeTarget(null)}
          onDone={async (outcome) => {
            const target = outcomeTarget;
            setOutcomeTarget(null);
            await loadBoard();
            // Recorded outcome drives the trigger: no_show or not_a_fit
            if (outcome === 'no_show') {
              await maybeFireStageTrigger(target.candidate, 'Interview Set', 'No-Show', 'NO-SHOW FOLLOW-UP');
            } else if (outcome === 'not_a_fit') {
              await maybeFireStageTrigger(target.candidate, 'Interview Set', 'Rejected', 'POST-INTERVIEW REJECTION');
            }
          }}
        />
      )}

      {rejectionTarget && (
        <RejectionModal
          candidate={rejectionTarget.candidate}
          onClose={() => setRejectionTarget(null)}
          onDone={async () => {
            const target = rejectionTarget;
            setRejectionTarget(null);
            await loadBoard();
            await maybeFireStageTrigger(target.candidate, target.candidate.stage, 'Rejected', 'REJECTION EMAIL');
          }}
        />
      )}

      {mergeTarget && (
        <MergeCandidateModal
          source={mergeTarget}
          onClose={() => setMergeTarget(null)}
          onDone={() => { setMergeTarget(null); setDrawerCandidateId(null); void loadBoard(); }}
        />
      )}

      {logCallTarget && (
        <LogCallModal
          candidate={logCallTarget}
          onClose={() => setLogCallTarget(null)}
          onDone={() => { setLogCallTarget(null); void loadBoard(); }}
        />
      )}

      {followUpTarget && (
        <FollowUpModal
          candidate={followUpTarget}
          onClose={() => setFollowUpTarget(null)}
          onDone={() => { setFollowUpTarget(null); void loadBoard(); }}
        />
      )}

      {stageTriggerTarget && (
        <StageTriggerEmailModal
          candidate={stageTriggerTarget.candidate}
          triggerKey={stageTriggerTarget.triggerKey}
          headline={stageTriggerTarget.headline}
          onClose={() => setStageTriggerTarget(null)}
          onSent={() => { setStageTriggerTarget(null); void loadBoard(); }}
        />
      )}

      {separationTarget && (
        <SeparationModal
          candidate={separationTarget}
          onClose={() => setSeparationTarget(null)}
          onDone={() => { setSeparationTarget(null); void loadBoard(); }}
        />
      )}

      {trainingTransitionTarget && (
        <TrainingTransitionModal
          candidate={trainingTransitionTarget.candidate}
          mode={trainingTransitionTarget.mode}
          onClose={() => setTrainingTransitionTarget(null)}
          onComplete={async () => {
            setTrainingTransitionTarget(null);
            await loadBoard();
          }}
        />
      )}

      {drawerCandidateId && (
        <CandidateDrawer
          candidateId={drawerCandidateId}
          onClose={() => setDrawerCandidateId(null)}
          onEditInterview={(candidate, interview) => setInterviewTarget({ candidate, interview })}
          onCancelInterview={async (interview, candidateName) => {
            if (!window.confirm(`Cancel the interview for ${candidateName}?`)) return;
            try {
              await api.delete(`/api/onboarding/interviews/${interview.id}`);
              await loadBoard();
            } catch (err) {
              setError(err.response?.data?.error || 'Could not cancel the interview.');
            }
          }}
          onOpenMerge={(candidate) => setMergeTarget(candidate)}
          onRecordOutcome={(candidate, interview) => setOutcomeTarget({ candidate, interview })}
          onSeparate={(candidate) => setSeparationTarget(candidate)}
          onRefreshBoard={() => void loadBoard()}
        />
      )}
    </section>
  );
}
