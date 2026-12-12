import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Save, History, RotateCcw, Plus, Trash2, ArrowUp, ArrowDown,
  AlertTriangle, CheckCircle2, FileText, Eye, Copy,
} from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';

const FIELD_TYPES = [
  { value: 'text',     label: 'Short text' },
  { value: 'textarea', label: 'Long text' },
  { value: 'email',    label: 'Email' },
  { value: 'tel',      label: 'Phone' },
  { value: 'date',     label: 'Date' },
  { value: 'select',   label: 'Dropdown (single)' },
  { value: 'multi',    label: 'Checkboxes (multi)' },
  { value: 'yes_no',   label: 'Yes / No' },
  { value: 'file',     label: 'File upload' },
];

function moveInArray(arr, from, to) {
  const next = [...arr];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
}

export default function OnboardingForms() {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'super_admin'
    || (user?.additionalRoles || []).includes('super_admin');

  const [forms, setForms] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [form, setForm] = useState(null);
  const [schema, setSchema] = useState(null);
  const [original, setOriginal] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);
  const [versions, setVersions] = useState([]);
  const [showVersions, setShowVersions] = useState(false);

  const loadForms = useCallback(async () => {
    try {
      const { data } = await api.get('/api/onboarding/application-forms');
      setForms(data.forms || []);
    } catch (e) { setError(e.response?.data?.error || 'Could not load forms.'); }
  }, []);

  const loadForm = useCallback(async (id) => {
    try {
      const { data } = await api.get(`/api/onboarding/application-forms/${id}`);
      setForm(data.form);
      setSchema(data.form.schema);
      setOriginal(JSON.parse(JSON.stringify(data.form.schema)));
      setShowVersions(false);
    } catch (e) { setError(e.response?.data?.error || 'Could not load form.'); }
  }, []);

  useEffect(() => { void loadForms(); }, [loadForms]);
  useEffect(() => { if (selectedId) void loadForm(selectedId); }, [selectedId, loadForm]);

  const dirty = useMemo(() => {
    if (!original || !schema) return false;
    return JSON.stringify(original) !== JSON.stringify(schema);
  }, [original, schema]);

  function updateSchema(mutator) {
    setSchema(prev => {
      const next = JSON.parse(JSON.stringify(prev));
      mutator(next);
      return next;
    });
  }

  function addSection() {
    updateSchema(s => {
      s.sections = s.sections || [];
      s.sections.push({
        key: `section_${s.sections.length + 1}`,
        title: 'New section',
        fields: [{ key: 'new_field', label: 'New field', type: 'text', required: false }],
      });
    });
  }

  function removeSection(idx) {
    if (!window.confirm('Delete this section? Any data submitted against this version is unaffected.')) return;
    updateSchema(s => { s.sections.splice(idx, 1); });
  }

  function moveSection(from, dir) {
    const to = from + dir;
    if (to < 0 || to >= (schema?.sections?.length || 0)) return;
    updateSchema(s => { s.sections = moveInArray(s.sections, from, to); });
  }

  function updateSectionField(idx, key, value) {
    updateSchema(s => { s.sections[idx][key] = value; });
  }

  function addField(sectionIdx) {
    updateSchema(s => {
      const fields = s.sections[sectionIdx].fields;
      fields.push({ key: `field_${fields.length + 1}`, label: 'New field', type: 'text', required: false });
    });
  }

  function removeField(sectionIdx, fieldIdx) {
    updateSchema(s => { s.sections[sectionIdx].fields.splice(fieldIdx, 1); });
  }

  function moveField(sectionIdx, from, dir) {
    const section = schema.sections[sectionIdx];
    const to = from + dir;
    if (to < 0 || to >= section.fields.length) return;
    updateSchema(s => {
      s.sections[sectionIdx].fields = moveInArray(s.sections[sectionIdx].fields, from, to);
    });
  }

  function updateField(sectionIdx, fieldIdx, key, value) {
    updateSchema(s => { s.sections[sectionIdx].fields[fieldIdx][key] = value; });
  }

  async function onSave() {
    if (!form || !schema) return;
    setSaving(true);
    setError('');
    try {
      await api.patch(`/api/onboarding/application-forms/${form.id}`, { schema });
      setToast({ kind: 'ok', msg: 'Form saved. Existing submissions keep their original version.' });
      setTimeout(() => setToast(null), 3000);
      await loadForm(form.id);
      await loadForms();
    } catch (e) { setError(e.response?.data?.error || 'Save failed.'); }
    finally { setSaving(false); }
  }

  async function onLoadVersions() {
    try {
      const { data } = await api.get(`/api/onboarding/application-forms/${form.id}/versions`);
      setVersions(data.versions || []);
      setShowVersions(true);
    } catch (e) { setError(e.response?.data?.error || 'Could not load versions.'); }
  }

  async function onRestore(version) {
    if (!window.confirm(`Restore version ${version}? The current version will be preserved in history.`)) return;
    try {
      await api.post(`/api/onboarding/application-forms/${form.id}/restore/${version}`);
      setToast({ kind: 'ok', msg: 'Version restored.' });
      setTimeout(() => setToast(null), 2500);
      await loadForm(form.id);
      await loadForms();
      await onLoadVersions();
    } catch (e) { setError(e.response?.data?.error || 'Restore failed.'); }
  }

  function needsOptions(type) { return type === 'select' || type === 'multi'; }

  return (
    <div className="otpl">
      {error && (
        <div className="onboarding-error" role="alert">
          <AlertTriangle size={13} /> {error}
          <button type="button" onClick={() => setError('')} style={{ marginLeft: 'auto', background: 'none', border: 0, cursor: 'pointer', color: 'inherit' }}>×</button>
        </div>
      )}
      {toast && (
        <div className={`otpl-toast is-${toast.kind}`}><CheckCircle2 size={14} /> {toast.msg}</div>
      )}

      <div className="otpl-templates">
        <aside className="otpl-list">
          <div className="otpl-list-filters">
            <div className="otpl-muted" style={{ fontWeight: 700, fontSize: 10, letterSpacing: '.08em', textTransform: 'uppercase' }}>Application forms</div>
          </div>
          {forms.length === 0 && <div className="otpl-muted" style={{ padding: '14px' }}>No forms yet.</div>}
          {forms.map(f => (
            <button
              key={f.id}
              type="button"
              className={`otpl-list-item${selectedId === f.id ? ' is-selected' : ''}`}
              onClick={() => setSelectedId(f.id)}
            >
              <div>
                <strong>{f.track} / {f.position}</strong>
                <span className="otpl-scope">v{f.version} · {f.active ? 'active' : 'inactive'}</span>
              </div>
              <div className="otpl-muted">updated {new Date(`${f.updated_at.replace(' ', 'T')}Z`).toLocaleDateString()} by {f.updated_by}</div>
            </button>
          ))}
        </aside>

        <section className="otpl-editor">
          {!selectedId && (
            <div className="otpl-empty"><FileText size={32} /><p>Pick a form to edit</p></div>
          )}

          {selectedId && schema && (
            <>
              <header className="otpl-editor-head">
                <div>
                  <div className="otpl-muted" style={{ fontSize: 10, fontWeight: 700, letterSpacing: '.08em', textTransform: 'uppercase' }}>
                    {form?.track} / {form?.position} · version {form?.version}
                  </div>
                  <input
                    className="otpl-name-input"
                    value={schema.title || ''}
                    onChange={e => updateSchema(s => { s.title = e.target.value; })}
                    placeholder="Form title"
                  />
                </div>
                <div className="otpl-editor-actions">
                  <button type="button" onClick={onLoadVersions}><History size={12} /> Versions</button>
                  <a
                    className="otpl-editor-actions"
                    href={`#preview-${form?.id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      window.open(`/apply/sample-preview-${form?.id}`, '_blank');
                    }}
                    title="Preview requires a candidate with the token; see test link in docs"
                    style={{ display: 'none' }}
                  >
                    <Eye size={12} /> Preview
                  </a>
                  <button type="button" className="primary" onClick={onSave} disabled={!dirty || saving || !isSuperAdmin}>
                    <Save size={12} /> {saving ? 'Saving…' : dirty ? 'Save (v' + ((form?.version || 0) + 1) + ')' : 'Saved'}
                  </button>
                </div>
              </header>

              <div className="otpl-editor-body" style={{ gridTemplateColumns: '1fr' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <label>Intro
                    <textarea
                      rows={2}
                      value={schema.intro || ''}
                      onChange={e => updateSchema(s => { s.intro = e.target.value; })}
                    />
                  </label>

                  <div className="otb-sections">
                    {(schema.sections || []).map((section, sIdx) => (
                      <section key={sIdx} className="otb-section">
                        <header className="otb-section-head">
                          <input
                            className="otb-section-title"
                            value={section.title || ''}
                            onChange={e => updateSectionField(sIdx, 'title', e.target.value)}
                            placeholder="Section title"
                          />
                          <div className="otb-section-actions">
                            <button type="button" onClick={() => moveSection(sIdx, -1)} disabled={sIdx === 0}><ArrowUp size={11} /></button>
                            <button type="button" onClick={() => moveSection(sIdx, 1)} disabled={sIdx === schema.sections.length - 1}><ArrowDown size={11} /></button>
                            <button type="button" onClick={() => removeSection(sIdx)} className="danger"><Trash2 size={11} /></button>
                          </div>
                        </header>

                        <div className="otb-section-meta">
                          <label>Key
                            <input
                              value={section.key || ''}
                              onChange={e => updateSectionField(sIdx, 'key', slugify(e.target.value))}
                            />
                          </label>
                          <label className="otb-check">
                            <input
                              type="checkbox"
                              checked={!!section.repeatable}
                              onChange={e => updateSectionField(sIdx, 'repeatable', e.target.checked)}
                            />
                            <span>Repeatable group</span>
                          </label>
                          {section.repeatable && (
                            <>
                              <label>Min
                                <input
                                  type="number"
                                  min="0"
                                  value={section.min_entries ?? ''}
                                  onChange={e => updateSectionField(sIdx, 'min_entries', Number(e.target.value) || 0)}
                                />
                              </label>
                              <label>Max
                                <input
                                  type="number"
                                  min="0"
                                  value={section.max_entries ?? ''}
                                  onChange={e => updateSectionField(sIdx, 'max_entries', Number(e.target.value) || 0)}
                                />
                              </label>
                            </>
                          )}
                        </div>

                        {section.description !== undefined || section.repeatable ? (
                          <label>Description
                            <input
                              value={section.description || ''}
                              onChange={e => updateSectionField(sIdx, 'description', e.target.value)}
                              placeholder="Shown under the section title (optional)"
                            />
                          </label>
                        ) : null}

                        <div className="otb-fields">
                          {(section.fields || []).map((field, fIdx) => (
                            <div key={fIdx} className="otb-field">
                              <div className="otb-field-top">
                                <input
                                  value={field.label || ''}
                                  onChange={e => updateField(sIdx, fIdx, 'label', e.target.value)}
                                  placeholder="Field label"
                                  className="otb-field-label"
                                />
                                <select
                                  value={field.type || 'text'}
                                  onChange={e => updateField(sIdx, fIdx, 'type', e.target.value)}
                                >
                                  {FIELD_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                                </select>
                                <label className="otb-check">
                                  <input
                                    type="checkbox"
                                    checked={!!field.required}
                                    onChange={e => updateField(sIdx, fIdx, 'required', e.target.checked)}
                                  />
                                  <span>Required</span>
                                </label>
                                <button type="button" onClick={() => moveField(sIdx, fIdx, -1)} disabled={fIdx === 0}><ArrowUp size={11} /></button>
                                <button type="button" onClick={() => moveField(sIdx, fIdx, 1)} disabled={fIdx === section.fields.length - 1}><ArrowDown size={11} /></button>
                                <button type="button" onClick={() => removeField(sIdx, fIdx)} className="danger"><Trash2 size={11} /></button>
                              </div>
                              <div className="otb-field-bottom">
                                <input
                                  value={field.key || ''}
                                  onChange={e => updateField(sIdx, fIdx, 'key', slugify(e.target.value))}
                                  placeholder="key (internal)"
                                  className="otb-field-key"
                                />
                                {field.type === 'yes_no' && (
                                  <label className="otb-check">
                                    <input
                                      type="checkbox"
                                      checked={field.knockout_if === 'no'}
                                      onChange={e => updateField(sIdx, fIdx, 'knockout_if', e.target.checked ? 'no' : undefined)}
                                    />
                                    <span>Flag as knockout if answered No</span>
                                  </label>
                                )}
                                {needsOptions(field.type) && (
                                  <textarea
                                    rows={2}
                                    value={(field.options || []).join('\n')}
                                    onChange={e => updateField(sIdx, fIdx, 'options', e.target.value.split('\n').map(s => s.trim()).filter(Boolean))}
                                    placeholder="One option per line"
                                    className="otb-field-options"
                                  />
                                )}
                                {(field.type === 'text' || field.type === 'textarea') && (
                                  <input
                                    value={field.placeholder || ''}
                                    onChange={e => updateField(sIdx, fIdx, 'placeholder', e.target.value)}
                                    placeholder="Placeholder (optional)"
                                  />
                                )}
                                {field.type === 'file' && (
                                  <input
                                    value={field.accept || ''}
                                    onChange={e => updateField(sIdx, fIdx, 'accept', e.target.value)}
                                    placeholder=".pdf,.doc,.docx"
                                  />
                                )}
                              </div>
                            </div>
                          ))}
                          <button type="button" className="otb-add" onClick={() => addField(sIdx)}>
                            <Plus size={12} /> Add field
                          </button>
                        </div>
                      </section>
                    ))}
                    <button type="button" className="otb-add-section" onClick={addSection}>
                      <Plus size={13} /> Add section
                    </button>
                  </div>
                </div>
              </div>

              {showVersions && (
                <div className="otpl-versions">
                  <div className="otpl-versions-head">
                    <strong><History size={12} /> Version history ({versions.length})</strong>
                    <button type="button" onClick={() => setShowVersions(false)}>Close</button>
                  </div>
                  {versions.length === 0 && <div className="otpl-muted">No prior versions.</div>}
                  {versions.map(v => (
                    <div key={v.id} className="otpl-version">
                      <div>
                        <strong>v{v.version}</strong>
                        <div className="otpl-muted">{v.updated_by} · {new Date(`${v.updated_at.replace(' ', 'T')}Z`).toLocaleString()}</div>
                      </div>
                      <button type="button" onClick={() => onRestore(v.version)} disabled={!isSuperAdmin}>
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
    </div>
  );
}
