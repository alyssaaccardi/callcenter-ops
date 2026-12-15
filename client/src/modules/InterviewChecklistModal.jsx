import { useEffect, useMemo, useState } from 'react';
import { X, CheckCircle2, AlertTriangle, Save, Check, Trash2 } from 'lucide-react';
import api from '../api';
import { CHECKLIST_ITEMS, QUESTIONS } from './interviewChecklistSpec';

const ANSWER_OPTIONS = [
  { value: 'yes', label: 'Yes' },
  { value: 'no',  label: 'No' },
  { value: 'na',  label: 'N/A' },
];

function AutoSaveState({ state }) {
  if (state === 'saving') return <span className="icl-saveflag is-saving">Saving…</span>;
  if (state === 'saved')  return <span className="icl-saveflag is-saved"><Check size={12} /> Saved</span>;
  if (state === 'error')  return <span className="icl-saveflag is-error">Could not save</span>;
  return <span className="icl-saveflag" />;
}

export default function InterviewChecklistModal({ candidate, checklist, onClose, onSaved }) {
  const [answers, setAnswers] = useState(() => normalizeAnswers(checklist?.answers));
  const [completedAt, setCompletedAt] = useState(checklist?.completed_at || null);
  const [saveState, setSaveState] = useState('idle'); // idle | saving | saved | error
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false); // for Complete/Delete clicks

  // Debounced auto-save on every change.
  useEffect(() => {
    if (!checklist?.id) return;
    const t = setTimeout(async () => {
      setSaveState('saving');
      try {
        await api.patch(`/api/onboarding/interview-checklists/${checklist.id}`, { answers });
        setSaveState('saved');
      } catch (e) {
        setSaveState('error');
        setError(e.response?.data?.error || 'Could not save the checklist.');
      }
    }, 600);
    return () => clearTimeout(t);
  }, [answers, checklist?.id]);

  function setChecklistItem(id, patch) {
    setAnswers(a => ({
      ...a,
      checklist: { ...a.checklist, [id]: { ...(a.checklist?.[id] || {}), ...patch } },
    }));
  }
  function setQuestion(id, value) {
    setAnswers(a => ({ ...a, questions: { ...a.questions, [id]: value } }));
  }

  async function markComplete() {
    if (!checklist?.id) return;
    setBusy(true); setError('');
    try {
      // Flush pending answers first so we don't race the auto-save timer.
      await api.patch(`/api/onboarding/interview-checklists/${checklist.id}`, { answers });
      await api.post(`/api/onboarding/interview-checklists/${checklist.id}/complete`);
      setCompletedAt(new Date().toISOString());
      onSaved?.();
    } catch (e) {
      setError(e.response?.data?.error || 'Could not mark complete.');
    } finally {
      setBusy(false);
    }
  }

  async function deleteChecklist() {
    if (!checklist?.id) return;
    if (!window.confirm('Delete this interview checklist? This cannot be undone.')) return;
    setBusy(true); setError('');
    try {
      await api.delete(`/api/onboarding/interview-checklists/${checklist.id}`);
      onSaved?.();
      onClose?.();
    } catch (e) {
      setError(e.response?.data?.error || 'Could not delete.');
      setBusy(false);
    }
  }

  const completed = Boolean(completedAt);
  const progress = useMemo(() => countProgress(answers), [answers]);

  return (
    <div className="onboarding-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose?.(); }}>
      <div className="onboarding-modal icl-modal" role="dialog" aria-modal="true">
        <header className="icl-head">
          <div>
            <span className="icl-eyebrow">Interview Checklist</span>
            <h2>{candidate?.name || 'Candidate'}</h2>
            <div className="icl-head-meta">
              {completed ? (
                <span className="icl-chip is-ok"><CheckCircle2 size={12} /> Completed</span>
              ) : (
                <span className="icl-chip is-warn"><AlertTriangle size={12} /> Draft</span>
              )}
              <span className="icl-progress">
                {progress.checklistDone}/{CHECKLIST_ITEMS.length} checklist · {progress.questionsDone}/{QUESTIONS.length} questions
              </span>
              <AutoSaveState state={saveState} />
            </div>
          </div>
          <button type="button" aria-label="Close" className="icl-close" onClick={onClose} disabled={busy}><X size={19} /></button>
        </header>

        <div className="icl-body">
          {error && <div className="interview-modal-alert"><AlertTriangle size={14} /> {error}</div>}

          <section className="icl-section">
            <h3>Checklist</h3>
            <p className="icl-help">Mark each item Yes / No / N/A. Add a note if anything needs context.</p>
            <ol className="icl-items">
              {CHECKLIST_ITEMS.map((it, idx) => {
                const v = answers.checklist?.[it.id] || {};
                return (
                  <li key={it.id} className={`icl-item is-${v.answer || 'none'}`}>
                    <div className="icl-item-head">
                      <span className="icl-item-num">{idx + 1}</span>
                      <span className="icl-item-label">{it.label}</span>
                      <div className="icl-item-answers" role="radiogroup" aria-label={it.label}>
                        {ANSWER_OPTIONS.map(opt => (
                          <label key={opt.value} className={`icl-radio is-${opt.value}${v.answer === opt.value ? ' is-selected' : ''}`}>
                            <input
                              type="radio"
                              name={`item-${it.id}`}
                              value={opt.value}
                              checked={v.answer === opt.value}
                              onChange={() => setChecklistItem(it.id, { answer: opt.value })}
                              disabled={completed}
                            />
                            {opt.label}
                          </label>
                        ))}
                      </div>
                    </div>
                    <textarea
                      className="icl-item-note"
                      placeholder="Optional note"
                      value={v.note || ''}
                      onChange={e => setChecklistItem(it.id, { note: e.target.value })}
                      disabled={completed}
                      rows={1}
                    />
                  </li>
                );
              })}
            </ol>
          </section>

          <section className="icl-section">
            <h3>Interview Questions</h3>
            <p className="icl-help">What you observed during the interview. All fields free text.</p>
            <ol className="icl-questions">
              {QUESTIONS.map((q, idx) => {
                const v = answers.questions?.[q.id] ?? '';
                return (
                  <li key={q.id}>
                    <label className="icl-question-label">
                      <span className="icl-item-num">{idx + 1}</span>
                      <span>{q.label}</span>
                    </label>
                    {q.type === 'number' ? (
                      <input
                        type="number"
                        min="0"
                        className="icl-question-input"
                        value={v}
                        onChange={e => setQuestion(q.id, e.target.value)}
                        disabled={completed}
                      />
                    ) : q.type === 'textarea' ? (
                      <textarea
                        className="icl-question-textarea"
                        rows={3}
                        value={v}
                        onChange={e => setQuestion(q.id, e.target.value)}
                        disabled={completed}
                      />
                    ) : (
                      <textarea
                        className="icl-question-textarea"
                        rows={2}
                        value={v}
                        onChange={e => setQuestion(q.id, e.target.value)}
                        disabled={completed}
                      />
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        </div>

        <footer className="icl-foot">
          <button type="button" className="danger" onClick={deleteChecklist} disabled={busy}>
            <Trash2 size={13} /> Delete
          </button>
          <div className="icl-foot-right">
            <button type="button" className="onboarding-cancel" onClick={onClose} disabled={busy}>Close</button>
            {!completed && (
              <button type="button" className="onboarding-add" onClick={markComplete} disabled={busy}>
                <CheckCircle2 size={13} /> {busy ? 'Saving…' : 'Mark complete'}
              </button>
            )}
            {completed && (
              <span className="icl-complete-note"><CheckCircle2 size={14} /> Completed — view only</span>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}

function normalizeAnswers(a) {
  return {
    checklist: (a && a.checklist) || {},
    questions: (a && a.questions) || {},
  };
}

function countProgress(answers) {
  let checklistDone = 0;
  for (const it of CHECKLIST_ITEMS) {
    const v = answers.checklist?.[it.id];
    if (v && (v.answer === 'yes' || v.answer === 'no' || v.answer === 'na')) checklistDone += 1;
  }
  let questionsDone = 0;
  for (const q of QUESTIONS) {
    const v = answers.questions?.[q.id];
    if (v != null && String(v).trim() !== '') questionsDone += 1;
  }
  return { checklistDone, questionsDone };
}
