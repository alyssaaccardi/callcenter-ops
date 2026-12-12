import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import publicApi from '../publicApi';
import './PublicApplyPage.css';

function Spinner() {
  return <div className="pa-spinner" aria-label="Loading" />;
}

function Field({ field, value, onChange, error }) {
  const common = {
    id: `f-${field.key}`,
    'aria-invalid': error ? 'true' : 'false',
    'aria-describedby': error ? `e-${field.key}` : undefined,
  };
  switch (field.type) {
    case 'textarea':
      return (
        <textarea
          {...common}
          rows={4}
          value={value || ''}
          onChange={e => onChange(e.target.value)}
          placeholder={field.placeholder}
        />
      );
    case 'select':
      return (
        <select {...common} value={value || ''} onChange={e => onChange(e.target.value)}>
          <option value="">Select…</option>
          {(field.options || []).map(opt => <option key={opt} value={opt}>{opt}</option>)}
        </select>
      );
    case 'multi':
      return (
        <div className="pa-checks">
          {(field.options || []).map(opt => (
            <label key={opt} className="pa-check">
              <input
                type="checkbox"
                checked={Array.isArray(value) && value.includes(opt)}
                onChange={e => {
                  const curr = Array.isArray(value) ? value : [];
                  onChange(e.target.checked ? [...curr, opt] : curr.filter(v => v !== opt));
                }}
              />
              <span>{opt}</span>
            </label>
          ))}
        </div>
      );
    case 'yes_no':
      return (
        <div className="pa-yesno">
          {['yes', 'no'].map(v => (
            <label key={v} className={`pa-yesno-btn${value === v ? ' is-selected' : ''}`}>
              <input
                type="radio"
                name={field.key}
                value={v}
                checked={value === v}
                onChange={() => onChange(v)}
              />
              <span>{v === 'yes' ? 'Yes' : 'No'}</span>
            </label>
          ))}
        </div>
      );
    case 'date':
      return <input {...common} type="date" value={value || ''} onChange={e => onChange(e.target.value)} />;
    case 'email':
      return <input {...common} type="email" value={value || ''} onChange={e => onChange(e.target.value)} autoComplete="email" />;
    case 'tel':
      return <input {...common} type="tel" value={value || ''} onChange={e => onChange(e.target.value)} autoComplete="tel" />;
    case 'file':
      // File handled separately at the section level
      return null;
    default:
      return <input {...common} type="text" value={value || ''} onChange={e => onChange(e.target.value)}
        maxLength={field.maxLength} placeholder={field.placeholder} />;
  }
}

function RepeatableGroup({ section, entries, onEntriesChange }) {
  function updateEntry(index, key, val) {
    const next = [...entries];
    next[index] = { ...(next[index] || {}), [key]: val };
    onEntriesChange(next);
  }
  function addEntry() {
    if (section.max_entries && entries.length >= section.max_entries) return;
    onEntriesChange([...entries, {}]);
  }
  function removeEntry(index) {
    if (section.min_entries && entries.length <= section.min_entries) return;
    const next = entries.filter((_, i) => i !== index);
    onEntriesChange(next);
  }
  return (
    <div className="pa-repeatable">
      {entries.map((entry, idx) => (
        <div key={idx} className="pa-repeatable-entry">
          <div className="pa-repeatable-head">
            <span>#{idx + 1}</span>
            {entries.length > (section.min_entries || 0) && (
              <button type="button" onClick={() => removeEntry(idx)}>Remove</button>
            )}
          </div>
          {section.fields.map(field => (
            <label key={field.key} className="pa-field">
              <span className="pa-label">{field.label}{field.required ? <em>*</em> : null}</span>
              <Field
                field={field}
                value={entry?.[field.key]}
                onChange={v => updateEntry(idx, field.key, v)}
              />
            </label>
          ))}
        </div>
      ))}
      {(!section.max_entries || entries.length < section.max_entries) && (
        <button type="button" className="pa-add-entry" onClick={addEntry}>+ Add another</button>
      )}
    </div>
  );
}

export default function PublicApplyPage() {
  const { token } = useParams();
  const [state, setState] = useState('loading');
  const [bootstrap, setBootstrap] = useState(null);
  const [draft, setDraft] = useState({});
  const [sectionIdx, setSectionIdx] = useState(0);
  const [errors, setErrors] = useState([]);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [resumeKey, setResumeKey] = useState(null);
  const [resumeName, setResumeName] = useState('');
  const [savedAt, setSavedAt] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null);
  const saveDebounceRef = useRef(null);
  const signatureRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const { data } = await publicApi.get(`/api/public/apply/${encodeURIComponent(token)}/bootstrap`);
      if (data.status === 'submitted') {
        setState('already-submitted');
        return;
      }
      setBootstrap(data);
      setDraft(data.draft || {});
      setSectionIdx(data.currentSection || 0);
      setSavedAt(data.lastSavedAt || null);
      setState('ready');
    } catch (requestError) {
      const code = requestError.response?.data?.code || requestError.response?.status;
      if (code === 'expired' || requestError.response?.status === 410) setState('expired');
      else setState('not-found');
    }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  const schema = bootstrap?.form?.schema;
  const sections = schema?.sections || [];
  const section = sections[sectionIdx];

  // Autosave on draft change
  useEffect(() => {
    if (state !== 'ready') return;
    if (saveDebounceRef.current) clearTimeout(saveDebounceRef.current);
    saveDebounceRef.current = setTimeout(async () => {
      try {
        const { data } = await publicApi.post(`/api/public/apply/${encodeURIComponent(token)}/draft`, {
          draft, currentSection: sectionIdx,
        });
        setSavedAt(data.savedAt);
      } catch (_) { /* best-effort */ }
    }, 900);
    return () => { if (saveDebounceRef.current) clearTimeout(saveDebounceRef.current); };
  }, [draft, sectionIdx, state, token]);

  function updateField(sectionKey, fieldKey, value) {
    setDraft(d => ({
      ...d,
      [sectionKey]: { ...(d[sectionKey] || {}), [fieldKey]: value },
    }));
    if (errors.length) setErrors([]);
  }

  function updateRepeatable(sectionKey, entries) {
    setDraft(d => ({ ...d, [sectionKey]: entries }));
  }

  function validateSection(sec) {
    const problems = [];
    if (sec.repeatable) {
      const entries = draft[sec.key] || [];
      if (sec.min_entries && entries.length < sec.min_entries) {
        problems.push(`At least ${sec.min_entries} entries required.`);
      }
      entries.forEach((entry, i) => {
        sec.fields.forEach(f => {
          if (f.required && !entry?.[f.key]) problems.push(`#${i + 1}: ${f.label} is required.`);
        });
      });
    } else {
      const bucket = draft[sec.key] || {};
      sec.fields.forEach(f => {
        if (f.required && !bucket[f.key]) problems.push(`${f.label} is required.`);
      });
    }
    return problems;
  }

  function nextSection() {
    const problems = validateSection(section);
    if (problems.length) { setErrors(problems); return; }
    setErrors([]);
    setSectionIdx(i => Math.min(sections.length - 1, i + 1));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function prevSection() {
    setErrors([]);
    setSectionIdx(i => Math.max(0, i - 1));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function onUpload(file) {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setErrors(['File is larger than 10MB.']);
      return;
    }
    setUploadBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const { data } = await publicApi.post(
        `/api/public/apply/${encodeURIComponent(token)}/upload`,
        form,
        { headers: { 'Content-Type': 'multipart/form-data' } },
      );
      setResumeKey(data.key);
      setResumeName(data.filename);
      setErrors([]);
    } catch (requestError) {
      setErrors([requestError.response?.data?.error || 'Upload failed.']);
    } finally {
      setUploadBusy(false);
    }
  }

  async function onSubmit() {
    const signature = signatureRef.current?.value?.trim() || draft.attestation?.signature || '';
    const allProblems = [];
    sections.forEach(sec => {
      if (sec.key === 'resume') return; // optional, uploaded separately
      allProblems.push(...validateSection(sec).map(p => `${sec.title}: ${p}`));
    });
    if (!signature) allProblems.push('Signature is required.');
    if (allProblems.length) { setErrors(allProblems); return; }
    setErrors([]);
    setSubmitting(true);
    try {
      const { data } = await publicApi.post(`/api/public/apply/${encodeURIComponent(token)}/submit`, {
        answers: draft,
        signature,
        resumeKey,
      });
      setResult(data);
      setState('submitted');
    } catch (requestError) {
      setErrors([
        requestError.response?.data?.error || 'Submission failed.',
        ...(requestError.response?.data?.fields || []),
      ]);
      setSubmitting(false);
    }
  }

  const sharedInbox = bootstrap?.sharedInbox || 'recruiting@answeringlegal.com';

  if (state === 'loading') {
    return <div className="pa-wrap"><div className="pa-card"><Spinner /></div></div>;
  }
  if (state === 'not-found') {
    return (
      <div className="pa-wrap">
        <div className="pa-card pa-center">
          <h1>Application link not found</h1>
          <p>The link you followed may be incorrect or has been replaced. Reach out to us at <a href={`mailto:${sharedInbox}`}>{sharedInbox}</a> and we'll send a fresh one.</p>
        </div>
      </div>
    );
  }
  if (state === 'expired') {
    return (
      <div className="pa-wrap">
        <div className="pa-card pa-center">
          <h1>Application link expired</h1>
          <p>This link expired. Email us at <a href={`mailto:${sharedInbox}`}>{sharedInbox}</a> if you'd still like to apply and we'll send a fresh link.</p>
        </div>
      </div>
    );
  }
  if (state === 'already-submitted') {
    return (
      <div className="pa-wrap">
        <div className="pa-card pa-center">
          <h1>Application received</h1>
          <p>Thanks — we already have your application on file. We'll be in touch if we're moving forward.</p>
        </div>
      </div>
    );
  }
  if (state === 'submitted') {
    return (
      <div className="pa-wrap">
        <div className="pa-card pa-center pa-success">
          <div className="pa-check-mark">✓</div>
          <h1>Thanks, {result?.candidateName || 'friend'}!</h1>
          <p>We got your application. Our recruiting team will review it shortly — if we're moving forward, you'll hear from us within a few business days.</p>
          <p className="pa-muted">You can close this tab.</p>
        </div>
      </div>
    );
  }

  const progressPct = Math.round(((sectionIdx + 1) / sections.length) * 100);
  const isLastSection = sectionIdx === sections.length - 1;

  return (
    <div className="pa-wrap">
      {bootstrap?.demo && (
        <div style={{
          background: '#FFF8E6', color: '#92400E', padding: '10px 16px',
          font: '600 13px -apple-system, Arial, sans-serif', textAlign: 'center',
          borderBottom: '2px solid #F0DDA4',
        }}>
          Sample preview — this is what your applicants see. Entries are not saved.
        </div>
      )}
      <header className="pa-topbar">
        <div className="pa-brand">ANSWERING LEGAL</div>
      </header>

      <div className="pa-progress">
        <div className="pa-progress-fill" style={{ width: `${progressPct}%` }} />
      </div>

      <main className="pa-card">
        <div className="pa-progress-label">
          Step {sectionIdx + 1} of {sections.length}
          {savedAt && <span className="pa-saved"> · saved {new Date(savedAt).toLocaleTimeString()}</span>}
        </div>

        <h1 className="pa-section-title">{section.title}</h1>
        {section.description && <p className="pa-section-desc">{section.description}</p>}

        {errors.length > 0 && (
          <ul className="pa-errors" role="alert">
            {errors.map((e, i) => <li key={i}>{e}</li>)}
          </ul>
        )}

        <div className="pa-fields">
          {section.repeatable ? (
            <RepeatableGroup
              section={section}
              entries={draft[section.key] || Array.from({ length: section.min_entries || 1 }, () => ({}))}
              onEntriesChange={entries => updateRepeatable(section.key, entries)}
            />
          ) : (
            section.fields.map(field => (
              <label key={field.key} className="pa-field">
                <span className="pa-label">
                  {field.label}
                  {field.required ? <em>*</em> : null}
                </span>
                {field.description && <span className="pa-field-desc">{field.description}</span>}
                {field.type === 'file' ? (
                  <div className="pa-upload">
                    <input
                      type="file"
                      accept={field.accept || '.pdf,.doc,.docx,.jpg,.jpeg,.png'}
                      onChange={e => onUpload(e.target.files?.[0])}
                      disabled={uploadBusy}
                    />
                    {uploadBusy && <span className="pa-saved">Uploading…</span>}
                    {resumeKey && <span className="pa-saved">✓ {resumeName}</span>}
                  </div>
                ) : (
                  <Field
                    field={field}
                    value={draft[section.key]?.[field.key]}
                    onChange={v => updateField(section.key, field.key, v)}
                  />
                )}
              </label>
            ))
          )}
        </div>

        {isLastSection && (
          <div className="pa-signature-hint">
            Your signature above confirms this application. Click Submit when everything looks right.
          </div>
        )}

        <div className="pa-nav">
          <button type="button" onClick={prevSection} disabled={sectionIdx === 0 || submitting}>
            Back
          </button>
          {isLastSection ? (
            <button type="button" className="pa-primary" onClick={onSubmit} disabled={submitting}>
              {submitting ? 'Submitting…' : 'Submit application'}
            </button>
          ) : (
            <button type="button" className="pa-primary" onClick={nextSection}>
              Next
            </button>
          )}
        </div>
      </main>

      <footer className="pa-footer">
        Questions? <a href={`mailto:${sharedInbox}`}>{sharedInbox}</a>
      </footer>
    </div>
  );
}
