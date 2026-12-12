import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Mail, Search, Save, RotateCcw, Send, Eye, History, AlertTriangle,
  CheckCircle2, Settings as SettingsIcon, Zap, FileText, ShieldCheck, UserCog,
  SlidersHorizontal, Lock,
} from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import OnboardingForms from './OnboardingForms';
import OnboardingPreflight from './OnboardingPreflight';
import OnboardingRoleGrants from './OnboardingRoleGrants';
import TrackSettingsPanel from './TrackSettingsPanel';
import PipelineStagesPanel from './PipelineStagesPanel';

const TRACK_LABELS = { all: 'All tracks', US: 'US' };
const SEND_MODES = ['auto', 'confirm', 'off'];

const TRIGGER_LABELS = {
  stage_interview_set:          'Stage → Interview Set',
  stage_interview_reschedule:   'Interview rescheduled',
  stage_rejected_pre_interview: 'Rejected (before interview)',
  stage_rejected_post_interview:'Rejected (after interview)',
  stage_no_show:                'Stage → No-Show',
  stage_training_scheduled:     'Stage → Training Scheduled',
  stage_hired:                  'Stage → Hired',
  cron_interview_reminder_24h:  'Interview reminder (24h)',
  cron_interview_reminder_1h:   'Interview reminder (1h)',
  cron_application_nudge:       'Application nudge',
  cron_training_reminder_24h:   'Training reminder (24h)',
  manual_tried_to_reach:        'Tried to reach (manual)',
};

export default function OnboardingTemplates() {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'super_admin'
    || (user?.additionalRoles || []).includes('super_admin');

  const [view, setView] = useState('templates'); // templates | triggers | forms
  const [templates, setTemplates] = useState([]);
  const [triggers, setTriggers] = useState([]);
  const [mergeFields, setMergeFields] = useState([]);
  const [search, setSearch] = useState('');
  const [trackFilter, setTrackFilter] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [draft, setDraft] = useState({ name: '', subject: '', body: '', active: 1 });
  const [original, setOriginal] = useState(null);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewCandidateId, setPreviewCandidateId] = useState('');
  const [candidates, setCandidates] = useState([]);
  const [versions, setVersions] = useState([]);
  const [showVersions, setShowVersions] = useState(false);
  const [toast, setToast] = useState(null);
  const [error, setError] = useState('');
  const bodyRef = useRef(null);
  const subjectRef = useRef(null);

  const loadTemplates = useCallback(async () => {
    try {
      const params = {};
      if (trackFilter) params.track = trackFilter;
      if (search) params.q = search;
      const { data } = await api.get('/api/onboarding/templates', { params });
      setTemplates(data.templates || []);
      setMergeFields(data.mergeFields || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load templates.');
    }
  }, [trackFilter, search]);

  const loadTriggers = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/triggers');
      setTriggers(data.triggers || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load triggers.');
    }
  }, []);

  const loadCandidates = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/candidates-list', { params: { exclude: 0 } });
      setCandidates(data.candidates || []);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load candidates.');
    }
  }, []);

  useEffect(() => { void loadTemplates(); }, [loadTemplates]);
  useEffect(() => { void loadTriggers(); void loadCandidates(); }, [loadTriggers, loadCandidates]);

  useEffect(() => {
    if (!selectedId) { setDraft({ name: '', subject: '', body: '', active: 1 }); setOriginal(null); setPreview(null); return; }
    const tmpl = templates.find(t => t.id === selectedId);
    if (!tmpl) return;
    setDraft({ name: tmpl.name, subject: tmpl.subject, body: tmpl.body, active: tmpl.active });
    setOriginal({ name: tmpl.name, subject: tmpl.subject, body: tmpl.body, active: tmpl.active });
    setShowVersions(false);
  }, [selectedId, templates]);

  const dirty = useMemo(() => {
    if (!original) return false;
    return original.subject !== draft.subject
        || original.body !== draft.body
        || original.name !== draft.name
        || original.active !== draft.active;
  }, [original, draft]);

  async function runPreview() {
    if (!selectedId) return;
    try {
      const payload = {};
      if (previewCandidateId) payload.candidateId = Number(previewCandidateId);
      // Apply unsaved changes by sending them through a custom preview
      // using the current template's live DB values. For instant unsaved
      // preview we render client-side with a sample context.
      const { data } = await api.post(`/api/onboarding/templates/${selectedId}/preview`, payload);
      setPreview(data);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Preview failed.');
    }
  }

  useEffect(() => {
    if (!selectedId) return;
    const t = setTimeout(() => { void runPreview(); }, 200);
    return () => clearTimeout(t);
  }, [selectedId, previewCandidateId]);

  async function onSave() {
    if (!selectedId) return;
    setSaving(true);
    setError('');
    try {
      await api.patch(`/api/onboarding/templates/${selectedId}`, {
        subject: draft.subject,
        body: draft.body,
        name: draft.name,
      });
      setToast({ kind: 'ok', msg: 'Saved. New version stored to history.' });
      await loadTemplates();
      await runPreview();
      setTimeout(() => setToast(null), 2500);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  async function onLoadVersions() {
    if (!selectedId) return;
    try {
      const { data } = await api.get(`/api/onboarding/templates/${selectedId}/versions`);
      setVersions(data.versions || []);
      setShowVersions(true);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load version history.');
    }
  }

  async function onRestore(versionId) {
    if (!selectedId) return;
    if (!window.confirm('Restore this version? The current version will be saved to history first.')) return;
    try {
      await api.post(`/api/onboarding/templates/${selectedId}/restore/${versionId}`);
      setToast({ kind: 'ok', msg: 'Version restored.' });
      await loadTemplates();
      await onLoadVersions();
      setTimeout(() => setToast(null), 2500);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Restore failed.');
    }
  }

  async function onSendTest() {
    if (!selectedId) return;
    const tmpl = templates.find(t => t.id === selectedId);
    try {
      // Composer-managed templates render via the MJML pipeline; fire the
      // composer endpoint so the test matches production exactly.
      if (tmpl?.composer_managed) {
        const { data } = await api.post('/api/onboarding/email-test-send', {
          key: tmpl.key,
          to:  user?.email,
        });
        setToast({ kind: 'ok', msg: `Composer test sent to ${data.to}` });
      } else {
        const { data } = await api.post(`/api/onboarding/templates/${selectedId}/send-test`);
        setToast({ kind: 'ok', msg: `Test sent to ${data.to}` });
      }
      setTimeout(() => setToast(null), 2500);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Send test failed.');
    }
  }

  function insertMergeField(field) {
    const token = `{{${field}}}`;
    const el = bodyRef.current;
    if (el) {
      const pos = el.selectionStart ?? draft.body.length;
      const next = draft.body.slice(0, pos) + token + draft.body.slice(el.selectionEnd ?? pos);
      setDraft(d => ({ ...d, body: next }));
      requestAnimationFrame(() => {
        el.focus();
        el.selectionStart = el.selectionEnd = pos + token.length;
      });
    }
  }

  async function onSetTriggerMode(triggerKey, nextMode, trigger) {
    try {
      await api.patch(`/api/onboarding/triggers/${encodeURIComponent(triggerKey)}`, {
        template_key: trigger.template_key,
        send_mode: nextMode,
        delay_minutes: trigger.delay_minutes,
      });
      await loadTriggers();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Trigger update failed.');
    }
  }

  async function onSetTriggerTemplate(triggerKey, nextTemplateKey, trigger) {
    try {
      await api.patch(`/api/onboarding/triggers/${encodeURIComponent(triggerKey)}`, {
        template_key: nextTemplateKey,
        send_mode: trigger.send_mode,
        delay_minutes: trigger.delay_minutes,
      });
      await loadTriggers();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Trigger update failed.');
    }
  }

  const uniqueTemplateKeys = useMemo(() => {
    const set = new Set(templates.map(t => t.key));
    return [...set].sort();
  }, [templates]);

  return (
    <div className="otpl">
      <div className="otpl-subtabs">
        <button
          type="button"
          className={view === 'templates' ? 'is-active' : ''}
          onClick={() => setView('templates')}
        >
          <Mail size={13} /> Templates
        </button>
        <button
          type="button"
          className={view === 'triggers' ? 'is-active' : ''}
          onClick={() => setView('triggers')}
        >
          <Zap size={13} /> Triggers
        </button>
        <button
          type="button"
          className={view === 'forms' ? 'is-active' : ''}
          onClick={() => setView('forms')}
        >
          <FileText size={13} /> Application forms
        </button>
        <button
          type="button"
          className={view === 'preflight' ? 'is-active' : ''}
          onClick={() => setView('preflight')}
        >
          <ShieldCheck size={13} /> Pre-flight
        </button>
        <button
          type="button"
          className={view === 'pipeline' ? 'is-active' : ''}
          onClick={() => setView('pipeline')}
        >
          <SlidersHorizontal size={13} /> Pipeline
        </button>
        <button
          type="button"
          className={view === 'tracks' ? 'is-active' : ''}
          onClick={() => setView('tracks')}
        >
          <SlidersHorizontal size={13} /> Per-track
        </button>
        <button
          type="button"
          className={view === 'users' ? 'is-active' : ''}
          onClick={() => setView('users')}
        >
          <UserCog size={13} /> Users
        </button>
      </div>

      {view === 'forms' && <OnboardingForms />}
      {view === 'preflight' && <OnboardingPreflight />}
      {view === 'pipeline' && <PipelineStagesPanel />}
      {view === 'tracks' && <TrackSettingsPanel />}
      {view === 'users' && <OnboardingRoleGrants />}

      {error && (
        <div className="onboarding-error" role="alert">
          <AlertTriangle size={13} /> {error}
          <button type="button" onClick={() => setError('')} style={{ marginLeft: 'auto', background: 'none', border: 0, cursor: 'pointer', color: 'inherit' }}>×</button>
        </div>
      )}
      {toast && (
        <div className={`otpl-toast is-${toast.kind}`}><CheckCircle2 size={14} /> {toast.msg}</div>
      )}

      {view === 'templates' && (
        <div className="otpl-templates">
          <aside className="otpl-list">
            <div className="otpl-list-filters">
              <div className="people-search">
                <Search size={13} />
                <input placeholder="Filter templates" value={search} onChange={e => setSearch(e.target.value)} />
              </div>
              <select value={trackFilter} onChange={e => setTrackFilter(e.target.value)}>
                <option value="">Any scope</option>
                <option value="all">All tracks</option>
                <option value="US">US only</option>
              </select>
            </div>
            {templates.length === 0 && <div className="otpl-muted">No templates match.</div>}
            {templates.map(t => (
              <button
                key={t.id}
                type="button"
                className={`otpl-list-item${selectedId === t.id ? ' is-selected' : ''}`}
                onClick={() => setSelectedId(t.id)}
              >
                <div>
                  <strong>
                    {t.key}
                    {t.composer_managed && (
                      <Lock size={10} style={{ marginLeft: 6, color: 'var(--text-muted)' }} aria-label="Code-managed" />
                    )}
                  </strong>
                  <span className="otpl-scope">{TRACK_LABELS[t.track] || t.track} · {t.position}</span>
                </div>
                <div className="otpl-muted">
                  {t.composer_managed
                    ? 'Rendered by MJML composer — DB edits have no effect'
                    : (t.subject?.slice(0, 50) || '(no subject)')}
                </div>
              </button>
            ))}
          </aside>

          <section className="otpl-editor">
            {!selectedId && (
              <div className="otpl-empty"><Mail size={32} /> <p>Pick a template to edit</p></div>
            )}

            {selectedId && (
              <>
                <header className="otpl-editor-head">
                  <div>
                    <div className="otpl-muted" style={{ fontSize: 10, fontWeight: 700, letterSpacing: '.08em', textTransform: 'uppercase' }}>
                      Template key: {templates.find(t => t.id === selectedId)?.key}
                      {' · '}version {templates.find(t => t.id === selectedId)?.version}
                    </div>
                    <input
                      className="otpl-name-input"
                      value={draft.name}
                      onChange={e => setDraft(d => ({ ...d, name: e.target.value }))}
                    />
                  </div>
                  <div className="otpl-editor-actions">
                    <button type="button" onClick={onLoadVersions}><History size={12} /> Versions</button>
                    <button type="button" onClick={onSendTest} disabled={!isSuperAdmin} title={isSuperAdmin ? 'Send a test to yourself' : 'Super admin only'}>
                      <Send size={12} /> Send test
                    </button>
                    {!templates.find(t => t.id === selectedId)?.composer_managed && (
                      <button type="button" className="primary" onClick={onSave} disabled={!dirty || saving || !isSuperAdmin}>
                        <Save size={12} /> {saving ? 'Saving…' : 'Save'}
                      </button>
                    )}
                  </div>
                </header>

                {templates.find(t => t.id === selectedId)?.composer_managed && (
                  <div className="otpl-composer-banner">
                    <Lock size={14} />
                    <div>
                      <strong>This template is rendered by the MJML composer.</strong>
                      <div className="otpl-muted" style={{ fontSize: 11.5, marginTop: 2 }}>
                        Changes in this editor are saved but ignored at send time. To change the design, edit{' '}
                        <code>server/onboarding/email/templates-us.js</code>. The <em>Send test</em> button still fires the composer output.
                      </div>
                    </div>
                  </div>
                )}

                <div className="otpl-editor-body">
                  <div className="otpl-editor-fields">
                    <label>Subject
                      <input
                        ref={subjectRef}
                        value={draft.subject}
                        onChange={e => setDraft(d => ({ ...d, subject: e.target.value }))}
                      />
                    </label>
                    <label>Body
                      <textarea
                        ref={bodyRef}
                        rows={18}
                        value={draft.body}
                        onChange={e => setDraft(d => ({ ...d, body: e.target.value }))}
                        style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5 }}
                      />
                    </label>

                    <div className="otpl-merge">
                      <div className="otpl-muted" style={{ fontSize: 11, fontWeight: 600, marginBottom: 5 }}>Click to insert merge field</div>
                      <div className="otpl-merge-pills">
                        {mergeFields.map(f => (
                          <button key={f} type="button" className="otpl-merge-pill" onClick={() => insertMergeField(f)}>
                            {f}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <aside className="otpl-preview">
                    <div className="otpl-preview-head">
                      <strong><Eye size={12} /> Live preview</strong>
                      <select value={previewCandidateId} onChange={e => setPreviewCandidateId(e.target.value)}>
                        <option value="">Sample data</option>
                        {candidates.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    </div>
                    {preview && (
                      <>
                        <div className="otpl-preview-field">
                          <div className="otpl-preview-label">Subject</div>
                          <div className="otpl-preview-value">{preview.subject}</div>
                        </div>
                        <div className="otpl-preview-field">
                          <div className="otpl-preview-label">Body</div>
                          <pre className="otpl-preview-value">{preview.body}</pre>
                        </div>
                        {preview.missing?.length > 0 && (
                          <div className="otpl-missing">
                            <AlertTriangle size={12} /> Missing merge fields: {preview.missing.join(', ')}
                            <div className="otpl-muted" style={{ fontSize: 11, marginTop: 4 }}>
                              Send will be blocked until these are filled (either by selecting a candidate with that data, or changing the template to not reference them).
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </aside>
                </div>

                {showVersions && (
                  <div className="otpl-versions">
                    <div className="otpl-versions-head">
                      <strong><History size={12} /> Version history ({versions.length})</strong>
                      <button type="button" onClick={() => setShowVersions(false)}>Close</button>
                    </div>
                    {versions.length === 0 && <div className="otpl-muted">No previous versions yet.</div>}
                    {versions.map(v => (
                      <div key={v.id} className="otpl-version">
                        <div>
                          <strong>v{v.version}</strong>
                          <div className="otpl-muted">{v.updated_by} · {new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(`${v.updated_at.replace(' ', 'T')}Z`))} ET</div>
                          <div className="otpl-muted" style={{ fontSize: 11, marginTop: 2 }}>{v.subject?.slice(0, 80)}</div>
                        </div>
                        <button type="button" onClick={() => onRestore(v.id)} disabled={!isSuperAdmin}>
                          <RotateCcw size={11} /> Restore
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}

      {view === 'triggers' && (
        <div className="otpl-triggers">
          <table>
            <thead>
              <tr>
                <th>Trigger</th>
                <th>Template</th>
                <th>Mode</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {triggers.map(t => (
                <tr key={t.trigger_key}>
                  <td>
                    <strong>{TRIGGER_LABELS[t.trigger_key] || t.trigger_key}</strong>
                    <div className="otpl-muted" style={{ fontSize: 10, fontFamily: 'var(--font-mono)' }}>{t.trigger_key}</div>
                  </td>
                  <td>
                    <select
                      value={t.template_key}
                      onChange={e => onSetTriggerTemplate(t.trigger_key, e.target.value, t)}
                      disabled={!isSuperAdmin}
                    >
                      {uniqueTemplateKeys.map(k => <option key={k} value={k}>{k}</option>)}
                    </select>
                  </td>
                  <td>
                    <select
                      value={t.send_mode}
                      onChange={e => onSetTriggerMode(t.trigger_key, e.target.value, t)}
                      disabled={!isSuperAdmin}
                      className={`otpl-mode-${t.send_mode}`}
                    >
                      {SEND_MODES.map(m => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </td>
                  <td className="otpl-muted" style={{ fontSize: 11 }}>
                    {t.updated_by || '—'}<br />
                    {t.updated_at && (new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(`${t.updated_at.replace(' ', 'T')}Z`)) + ' ET')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
