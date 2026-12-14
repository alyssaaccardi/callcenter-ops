import { useCallback, useEffect, useState } from 'react';
import { Phone, Plus, Shuffle, Trash2 } from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import './OutboundTests.css';

const fill = (text, test) => String(text || '')
  .replace(/\{contact\}/g, test.contact || 'the owner')
  .replace(/\{account\}/g, test.account)
  .replace(/\{phone\}/g, test.phone);

const STATUS_LABEL = { assigned: 'To do', submitted: 'Awaiting review', reviewed: 'Reviewed' };
const EVENT_LABEL = {
  assigned: 'Assigned', call_clicked: 'Clicked call', submitted: 'Submitted', reviewed: 'Reviewed', reopened: 'Reopened to agent', kixie_call: 'Kixie call attached', staging_call: 'Staging call found', kixie_dial_requested: 'Kixie dial requested',
};
const when = value => (value ? new Date(`${value.replace(' ', 'T')}Z`).toLocaleString() : '');
const apiError = (err, fallback) => err.response?.data?.error || fallback;

export default function OutboundTests({ isAdmin, readOnly, agents, openTestId, onOpenedTest }) {
  const [tests, setTests] = useState([]);
  const [types, setTypes] = useState([]);
  const [selectedId, setSelectedId] = useState(openTestId || null);
  const [mode, setMode] = useState('list');
  const [agentFilter, setAgentFilter] = useState('');
  const [error, setError] = useState('');
  const [picked, setPicked] = useState([]);
  const [bulkBusy, setBulkBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [t, ty] = await Promise.all([
        api.get('/api/ai-bot-qc/outbound-tests/assignments', { params: readOnly ? { mine: 1 } : {} }),
        api.get('/api/ai-bot-qc/outbound-tests/types'),
      ]);
      setTests(t.data.tests);
      setTypes(ty.data.types);
      setError('');
    } catch (err) { setError(apiError(err, 'Could not load tests')); }
  }, [readOnly]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (openTestId) onOpenedTest?.(); }, [openTestId, onOpenedTest]);

  if (selectedId) {
    return <TestDetail id={selectedId} isAdmin={isAdmin && !readOnly} onBack={() => { setSelectedId(null); load(); }} />;
  }

  const visible = tests.filter(t => !agentFilter || t.agent_email === agentFilter);
  const groups = ['assigned', 'submitted', 'reviewed'];
  const canBulk = isAdmin && !readOnly;
  const togglePick = id => setPicked(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id]);
  const bulk = async action => {
    const word = action === 'delete' ? 'Delete' : 'Mark as completed';
    if (!window.confirm(`${word} ${picked.length} test${picked.length === 1 ? '' : 's'}?${action === 'delete' ? ' This cannot be undone.' : ''}`)) return;
    setBulkBusy(true);
    try {
      await api.post('/api/ai-bot-qc/outbound-tests/assignments/bulk', { ids: picked, action });
      setPicked([]);
      await load();
    } catch (err) { setError(apiError(err, 'Bulk action failed')); }
    setBulkBusy(false);
  };

  return (
    <div className="obt">
      {error && <p className="obt-error">{error}</p>}
      {isAdmin && !readOnly && (
        <div className="obt-toolbar">
          <button className={mode === 'assign' ? 'obt-btn is-primary' : 'obt-btn'} onClick={() => setMode(mode === 'assign' ? 'list' : 'assign')}><Plus size={14} /> Assign tests</button>
          <button className={mode === 'types' ? 'obt-btn is-primary' : 'obt-btn'} onClick={() => setMode(mode === 'types' ? 'list' : 'types')}>Manage test templates</button>
          <select value={agentFilter} onChange={e => setAgentFilter(e.target.value)} aria-label="Filter by agent">
            <option value="">All agents</option>
            {agents.map(a => <option key={a.email} value={a.email}>{a.name}</option>)}
          </select>
        </div>
      )}
      {isAdmin && !readOnly && mode === 'list' && <Summary key={tests.length + tests.filter(t => t.status !== 'assigned').length} />}
      {mode === 'assign' && <AssignForm types={types} agents={agents} onDone={() => { setMode('list'); load(); }} />}
      {mode === 'types' && <TypeManager types={types} onChange={load} />}
      {mode === 'list' && groups.map(status => {
        const rows = visible.filter(t => t.status === status);
        if (status === 'reviewed' && !rows.length) return null;
        return (
          <section key={status} className="obt-group">
            <h3>{STATUS_LABEL[status]} <span>{rows.length}</span>
              {canBulk && rows.length > 0 && (
                <label className="obt-selectall">
                  <input type="checkbox" checked={rows.every(t => picked.includes(t.id))}
                    onChange={e => setPicked(p => e.target.checked ? [...new Set([...p, ...rows.map(t => t.id)])] : p.filter(id => !rows.some(t => t.id === id)))} /> Select all
                </label>
              )}
            </h3>
            {!rows.length && <p className="obt-empty">{status === 'assigned' ? 'Nothing assigned right now.' : 'None.'}</p>}
            {rows.map(t => (
              <div key={t.id} className="obt-rowwrap">
                {canBulk && <input type="checkbox" aria-label="Select test" checked={picked.includes(t.id)} onChange={() => togglePick(t.id)} />}
                <button className="obt-row" onClick={() => setSelectedId(t.id)}>
                <strong>{t.type?.title}</strong>
                <span>{t.account} · {t.phone}</span>
                {isAdmin && !readOnly && <span>{t.agent_name}</span>}
                {t.due_date && <span>Due {t.due_date}</span>}
                <em className={`obt-pill is-${t.status}`}>{STATUS_LABEL[t.status]}</em>
                </button>
              </div>
            ))}
          </section>
        );
      })}
      {canBulk && picked.length > 0 && (
        <div className="obt-bulkbar">
          <strong>{picked.length} selected</strong>
          <button className="obt-btn is-primary" disabled={bulkBusy} onClick={() => bulk('complete')}>Mark completed</button>
          <button className="obt-btn" disabled={bulkBusy} onClick={() => bulk('delete')}>Delete</button>
          <button className="obt-btn" disabled={bulkBusy} onClick={() => setPicked([])}>Clear</button>
        </div>
      )}
    </div>
  );
}

function Summary() {
  const [data, setData] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [range, setRange] = useState({ from: '', to: '' });
  const [insights, setInsights] = useState(null);
  useEffect(() => { api.get('/api/ai-bot-qc/outbound-tests/summary').then(res => setData(res.data)).catch(() => {}); }, []);
  useEffect(() => {
    const params = {};
    if (range.from) params.from = range.from;
    if (range.to) params.to = range.to;
    api.get('/api/ai-bot-qc/outbound-tests/insights', { params }).then(res => setInsights(res.data)).catch(() => {});
  }, [range]);
  const exportCsv = async (today = false) => {
    setExporting(true);
    try {
      const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const params = today ? { day } : { ...(range.from && { from: range.from }), ...(range.to && { to: range.to }) };
      const res = await api.get('/api/ai-bot-qc/outbound-tests/export', { responseType: 'blob', params });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `airi-outbound-tests-${today ? day : new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch { /* the button re-enables; nothing else to do */ } finally { setExporting(false); }
  };
  if (!data) return null;
  const { totals, agents, types } = data;
  return (
    <div className="obt-card obt-summary">
      <div className="obt-summary-head">
        <h3>Progress</h3>
        <div className="obt-range">
          <label>Assigned from <input type="date" value={range.from} max={range.to || undefined} onChange={e => setRange(cur => ({ ...cur, from: e.target.value }))} /></label>
          <label>to <input type="date" value={range.to} min={range.from || undefined} onChange={e => setRange(cur => ({ ...cur, to: e.target.value }))} /></label>
          {(range.from || range.to) && <button type="button" className="obt-btn" onClick={() => setRange({ from: '', to: '' })}>All dates</button>}
          <button type="button" className="obt-btn is-primary" disabled={exporting} onClick={() => exportCsv(true)}>{exporting ? 'Exporting…' : "Export today's results (CSV)"}</button>
          <button type="button" className="obt-btn" disabled={exporting} onClick={() => exportCsv(false)}>{exporting ? 'Exporting…' : 'Export results (CSV)'}</button>
        </div>
      </div>
      <div className="obt-stats">
        <div><b>{totals.assigned}</b><span>To do</span></div>
        <div><b>{totals.submitted}</b><span>Awaiting review</span></div>
        <div><b>{totals.reviewed}</b><span>Reviewed</span></div>
        <div className={totals.overdue ? 'is-alert' : ''}><b>{totals.overdue}</b><span>Overdue</span></div>
        <div><b>{totals.submitted_today}</b><span>Submitted today</span></div>
        <div><b>{totals.avg_days_to_submit ?? '—'}</b><span>Avg days to submit</span></div>
      </div>
      {agents.length > 0 && (
        <table className="obt-table">
          <thead><tr><th>Agent</th><th>To do</th><th>Awaiting review</th><th>Reviewed</th><th>Overdue</th><th>Last submitted</th></tr></thead>
          <tbody>{agents.map(a => (
            <tr key={a.email}><td>{a.name}</td><td>{a.assigned}</td><td>{a.submitted}</td><td>{a.reviewed}</td><td className={a.overdue ? 'is-alert' : ''}>{a.overdue}</td><td>{a.last_submitted_at ? when(a.last_submitted_at) : '—'}</td></tr>
          ))}</tbody>
        </table>
      )}
      {types.length > 0 && <p className="obt-meta">By test: {types.map(t => `${t.title} ${t.done}/${t.total}`).join(' · ')}</p>}
      {insights && insights.tests > 0 && (
        <details className="obt-insights">
          <summary>Question results ({insights.tests} submitted test{insights.tests === 1 ? '' : 's'}{range.from || range.to ? ' in range' : ''})</summary>
          {insights.templates.map(t => (
            <div key={t.title} className="obt-insight-block">
              <h4>{t.title} <span className="obt-meta">· {t.tests} test{t.tests === 1 ? '' : 's'}</span></h4>
              {t.questions.map((q, i) => {
                const n = q.yes + q.no;
                const yesPct = n ? Math.round((q.yes / n) * 100) : 0;
                return (
                  <div key={i} className="obt-insight-row">
                    <span className="obt-insight-q">{i + 1}. {q.text}</span>
                    <span className="obt-bar" title={`${q.yes} yes / ${q.no} no`}><i style={{ width: `${yesPct}%` }} /></span>
                    <span className="obt-meta">{n ? `${yesPct}% yes · ${q.yes}/${n}` : 'No answers'}</span>
                  </div>
                );
              })}
            </div>
          ))}
          <h4>By account <span className="obt-meta">· most "No" answers first</span></h4>
          <table className="obt-table">
            <thead><tr><th>Account</th><th>Tests</th><th>Yes</th><th>No</th></tr></thead>
            <tbody>{insights.accounts.map(a => <tr key={a.account}><td>{a.account}</td><td>{a.tests}</td><td>{a.yes}</td><td className={a.no ? 'is-alert' : ''}>{a.no}</td></tr>)}</tbody>
          </table>
        </details>
      )}
    </div>
  );
}

function AssignForm({ types, agents, onDone }) {
  const [typeId, setTypeId] = useState('');
  const [accounts, setAccounts] = useState(null);
  const [accountError, setAccountError] = useState('');
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState({});
  const [randomCount, setRandomCount] = useState(3);
  const [scenarios, setScenarios] = useState({});
  const [picked, setPicked] = useState([]);
  const [random, setRandom] = useState(false);
  const [manualName, setManualName] = useState('');
  const [manualDid, setManualDid] = useState('');
  const [due, setDue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const type = types.find(t => String(t.id) === String(typeId));

  useEffect(() => {
    api.get('/api/ai-bot-qc/outbound-tests/accounts')
      .then(res => setAccounts(res.data.accounts))
      .catch(err => { setAccounts([]); setAccountError(apiError(err, 'Could not load accounts')); });
  }, []);

  const chooseType = id => {
    setTypeId(id);
    setScenarios(types.find(t => String(t.id) === String(id))?.default_scenarios || {});
  };
  const toggleAgent = email => setPicked(cur => (cur.includes(email) ? cur.filter(e => e !== email) : [...cur, email]));
  const toggleAccount = account => setChosen(cur => {
    const next = { ...cur };
    if (next[account.customer]) delete next[account.customer]; else next[account.customer] = { account, contact: account.contact || '' };
    return next;
  });
  const setDid = (key, did) => setChosen(cur => ({ ...cur, [key]: { ...cur[key], did } }));
  const addManual = () => {
    const name = manualName.trim();
    const did = manualDid.trim();
    if (!name || !did) return;
    setChosen(cur => ({ ...cur, [`manual:${Date.now()}`]: { account: { name, customer: '', did }, contact: '', did, manual: true } }));
    setManualName('');
    setManualDid('');
  };
  const pickRandom = () => {
    const pool = (accounts || []).filter(a => a.did);
    const shuffled = [...pool].sort(() => Math.random() - 0.5).slice(0, Math.max(1, Number(randomCount) || 1));
    setChosen(Object.fromEntries(shuffled.map(a => [a.customer, { account: a, contact: a.contact || '' }])));
  };

  const query = search.trim().toLowerCase();
  const shown = (accounts || []).filter(a => !query || a.name.toLowerCase().includes(query) || (a.did || '').includes(query));
  const chosenEntries = Object.entries(chosen);
  const chosenList = Object.values(chosen);

  const submit = async () => {
    const missing = chosenList.find(({ account, did }) => !(did ?? account.did ?? '').trim());
    if (missing) { setError(`Enter a DID for ${missing.account.name}`); return; }
    setError('');
    setSaving(true);
    try {
      await api.post('/api/ai-bot-qc/outbound-tests/assignments', {
        type_id: Number(typeId), agent_emails: picked, random, due_date: due || undefined,
        targets: chosenList.map(({ account, contact, did }) => ({ account: account.name, phone: (did ?? account.did ?? '').trim(), contact, scenarios })),
      });
      onDone();
    } catch (err) { setError(apiError(err, 'Could not assign')); } finally { setSaving(false); }
  };

  return (
    <div className="obt-card">
      <h3>Assign tests</h3>
      <label>Test<select value={typeId} onChange={e => chooseType(e.target.value)}>
        <option value="">Choose a test…</option>
        {types.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
      </select></label>

      {type && type.variants.map(v => (
        <label key={v}>{type.variants.length > 1 ? `${v} scenario` : 'Scenario for the caller'}
          <input value={scenarios[v] || ''} onChange={e => setScenarios(cur => ({ ...cur, [v]: e.target.value }))} />
        </label>
      ))}

      <fieldset className="obt-accounts"><legend>Accounts to test (live from the staging AI bot){chosenList.length ? ` · ${chosenList.length} selected` : ''}</legend>
        <div className="obt-toolbar">
          <input placeholder="Search by name or DID" value={search} onChange={e => setSearch(e.target.value)} />
          <span className="obt-meta">Pick</span>
          <input type="number" min="1" max="50" className="obt-num" value={randomCount} onChange={e => setRandomCount(e.target.value)} />
          <button type="button" className="obt-btn" disabled={!accounts?.length} onClick={pickRandom}><Shuffle size={13} /> random accounts</button>
          {chosenList.length > 0 && <button type="button" className="obt-btn" onClick={() => setChosen({})}>Clear</button>}
        </div>
        {accounts === null && <p className="obt-meta">Loading accounts…</p>}
        {accountError && <p className="obt-error">{accountError}</p>}
        <div className="obt-account-list">
          {shown.map(a => (
            <label key={a.customer} className="obt-check obt-account-row">
              <input type="checkbox" checked={!!chosen[a.customer]} onChange={() => toggleAccount(a)} />
              <span>{a.name}</span>
              {chosen[a.customer]
                ? <input className="obt-did-input" placeholder="DID to call" value={chosen[a.customer].did ?? a.did ?? ''} onClick={e => e.stopPropagation()} onChange={e => setDid(a.customer, e.target.value)} aria-label={`DID for ${a.name}`} />
                : <span className="obt-meta">{a.did || 'No DID on file'}</span>}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset><legend>Add an account manually (any name, any DID)</legend>
        <div className="obt-toolbar">
          <input list="obt-account-names" placeholder="Account name (type or pick)" value={manualName} onChange={e => {
            setManualName(e.target.value);
            const match = (accounts || []).find(a => a.name === e.target.value);
            if (match?.did) setManualDid(match.did);
          }} />
          <datalist id="obt-account-names">{(accounts || []).map(a => <option key={a.customer} value={a.name} />)}</datalist>
          <input placeholder="DID to call, e.g. 631-555-0100" value={manualDid} onChange={e => setManualDid(e.target.value)} />
          <button type="button" className="obt-btn" disabled={!manualName.trim() || !manualDid.trim()} onClick={addManual}>Add</button>
        </div>
        {chosenEntries.length > 0 && <p className="obt-meta">Selected accounts: edit a DID to override the one on file.</p>}
        {chosenEntries.map(([key, entry]) => (
          <div key={key} className="obt-toolbar">
            <span>{entry.account.name}{entry.manual ? ' (manual)' : ''}</span>
            <input value={entry.did ?? entry.account.did ?? ''} onChange={e => setDid(key, e.target.value)} aria-label={`DID for ${entry.account.name}`} />
            <button type="button" className="obt-btn" onClick={() => setChosen(cur => { const next = { ...cur }; delete next[key]; return next; })}>Remove</button>
          </div>
        ))}
      </fieldset>

      {chosenList.length > 0 && type && /\{contact\}/.test(type.steps.join(' ')) && (
        <fieldset><legend>Who should the agent ask for? (optional, defaults to "the owner")</legend>
          {chosenEntries.map(([key, { account, contact }]) => (
            <label key={key}>{account.name}
              <input value={contact} onChange={e => setChosen(cur => ({ ...cur, [key]: { ...cur[key], contact: e.target.value } }))} />
            </label>
          ))}
        </fieldset>
      )}

      <fieldset><legend>Assign to</legend>
        {agents.map(a => (
          <label key={a.email} className="obt-check"><input type="checkbox" checked={picked.includes(a.email)} onChange={() => toggleAgent(a.email)} /> {a.name}</label>
        ))}
      </fieldset>
      <label className="obt-check"><input type="checkbox" checked={random} onChange={e => setRandom(e.target.checked)} />
        <Shuffle size={13} /> Randomly give each account to one of the selected agents</label>
      <label>Due date (optional)<input type="date" value={due} onChange={e => setDue(e.target.value)} /></label>
      {error && <p className="obt-error">{error}</p>}
      <button className="obt-btn is-primary" disabled={saving || !typeId || !picked.length || !chosenList.length} onClick={submit}>{saving ? 'Assigning…' : `Assign ${chosenList.length || ''} account${chosenList.length === 1 ? '' : 's'}`}</button>
    </div>
  );
}

const blankType = { title: '', objective: '', stepsText: '', call_notes: '', variantsText: 'Call', questionsText: '', improvement_prompt: 'Write one specific example from this call of something that could have been improved, provide as much detail as possible.', scenariosText: '' };
const typeToForm = t => ({
  title: t.title, objective: t.objective, stepsText: t.steps.join('\n'), call_notes: t.call_notes, variantsText: t.variants.join(', '),
  questionsText: t.questions.map(q => (q.type === 'text' ? `[text] ${q.text}` : q.text)).join('\n'),
  improvement_prompt: t.improvement_prompt,
  scenariosText: Object.entries(t.default_scenarios || {}).map(([k, v]) => `${k}: ${v}`).join('\n'),
});

function TypeManager({ types, onChange }) {
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const set = key => e => setForm(cur => ({ ...cur, [key]: e.target.value }));

  const save = async () => {
    const lines = text => text.split('\n').map(l => l.trim()).filter(Boolean);
    const payload = {
      title: form.title, objective: form.objective, steps: lines(form.stepsText), call_notes: form.call_notes,
      variants: form.variantsText.split(',').map(v => v.trim()).filter(Boolean),
      questions: lines(form.questionsText).map(l => (/^\[text\]/i.test(l) ? { text: l.replace(/^\[text\]\s*/i, ''), type: 'text' } : { text: l, type: 'yesno' })),
      improvement_prompt: form.improvement_prompt,
      default_scenarios: Object.fromEntries(lines(form.scenariosText).map(l => { const i = l.indexOf(':'); return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] : null; }).filter(Boolean)),
    };
    try {
      if (editingId === 'new') await api.post('/api/ai-bot-qc/outbound-tests/types', payload);
      else await api.put(`/api/ai-bot-qc/outbound-tests/types/${editingId}`, payload);
      setForm(null); setEditingId(null); setError(''); onChange();
    } catch (err) { setError(apiError(err, 'Could not save')); }
  };
  const remove = async t => {
    if (!window.confirm(`Remove the "${t.title}" template? Existing assignments keep working.`)) return;
    await api.delete(`/api/ai-bot-qc/outbound-tests/types/${t.id}`);
    onChange();
  };

  if (form) {
    return (
      <div className="obt-card">
        <h3>{editingId === 'new' ? 'New test template' : 'Edit test template'}</h3>
        <label>Title<input value={form.title} onChange={set('title')} /></label>
        <label>What you're testing<textarea rows={3} value={form.objective} onChange={set('objective')} /></label>
        <label>How to run this test (one step per line; you can use {'{contact}'}, {'{account}'}, {'{phone}'})<textarea rows={5} value={form.stepsText} onChange={set('stepsText')} /></label>
        <label>Call notes<textarea rows={2} value={form.call_notes} onChange={set('call_notes')} /></label>
        <label>Calls per account (comma separated, e.g. New Client, Existing Client)<input value={form.variantsText} onChange={set('variantsText')} /></label>
        <label>Feedback questions (one per line; start a line with [text] for a free-text answer, otherwise Yes/No plus details)<textarea rows={5} value={form.questionsText} onChange={set('questionsText')} /></label>
        <label>"One thing that could have been better" prompt<textarea rows={2} value={form.improvement_prompt} onChange={set('improvement_prompt')} /></label>
        <label>Default caller scenarios (one per line, e.g. "New Client: Your AC just broke"); admins can change them when assigning<textarea rows={3} value={form.scenariosText} onChange={set('scenariosText')} /></label>
        {error && <p className="obt-error">{error}</p>}
        <div className="obt-toolbar">
          <button className="obt-btn is-primary" disabled={!form.title.trim()} onClick={save}>Save</button>
          <button className="obt-btn" onClick={() => { setForm(null); setEditingId(null); }}>Cancel</button>
        </div>
      </div>
    );
  }
  return (
    <div className="obt-card">
      <h3>Test templates</h3>
      {types.map(t => (
        <div key={t.id} className="obt-row is-static">
          <strong>{t.title}</strong>
          <span>{t.variants.length > 1 ? t.variants.join(' + ') : 'Single call'} · {t.questions.length} questions</span>
          <button className="obt-btn" onClick={() => { setEditingId(t.id); setForm(typeToForm(t)); }}>Edit</button>
          <button className="obt-btn" onClick={() => remove(t)} aria-label={`Remove ${t.title}`}><Trash2 size={13} /></button>
        </div>
      ))}
      <div className="obt-toolbar">
        <button className="obt-btn is-primary" onClick={() => { setEditingId('new'); setForm(blankType); }}><Plus size={14} /> New template</button>
        <button className="obt-btn" onClick={() => setImportOpen(true)} title="Paste a markdown-style doc and auto-fill a new template">
          <Plus size={14} /> Import from doc
        </button>
      </div>
      {importOpen && (
        <ImportTemplateModal
          onClose={() => setImportOpen(false)}
          onImported={() => { setImportOpen(false); onChange(); }}
        />
      )}
    </div>
  );
}

// Paste-a-doc importer. Admin writes (or pastes) markdown-style structured
// text and we parse it into a template server-side. Preview first, then
// Create.
function ImportTemplateModal({ onClose, onImported }) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const SAMPLE = `# Easy caller — basic intake

## Objective
Confirm the bot handles a cooperative caller's intake smoothly and transfers to the paralegal.

## Call notes
Call in as a new client with a slip-and-fall. Be clear and cooperative. Spell your name slowly.

## Steps
- Dial the firm's intake number
- Greet the bot, answer identifying questions
- Request to be transferred when the bot offers

## Variants
- New client
- Existing client

## Scenarios
### New client
You slipped on ice at a grocery store three days ago.
### Existing client
You've been working with the firm for a month; follow up on a document.

## Questions
- Did the bot greet you professionally? (yesno)
- Describe the handoff quality. (text)
- Did it get your name right? (yesno)

## Improvement prompt
Focus on anything that felt robotic or caused the caller to repeat themselves.`;

  async function doPreview() {
    if (!text.trim()) { setErr('Paste something first.'); return; }
    setErr(''); setPreviewing(true); setPreview(null);
    try {
      const { data } = await api.post('/api/ai-bot-qc/outbound-tests/types/import-preview', { text });
      setPreview(data.parsed);
    } catch (e) {
      setErr(apiError(e, 'Could not parse the document'));
    } finally {
      setPreviewing(false);
    }
  }

  async function doImport() {
    if (!preview) { await doPreview(); return; }
    setErr(''); setSaving(true);
    try {
      await api.post('/api/ai-bot-qc/outbound-tests/types/import', { text });
      onImported();
    } catch (e) {
      setErr(apiError(e, 'Could not create the template'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="obt-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div className="obt-modal obt-import-modal" role="dialog" aria-modal="true">
        <header className="obt-modal-head">
          <div>
            <span className="obt-modal-eyebrow">Outbound test template</span>
            <h2>Import from document</h2>
          </div>
          <button type="button" className="obt-modal-close" onClick={onClose} disabled={saving} aria-label="Close">×</button>
        </header>

        <div className="obt-modal-body">
          <div className="obt-import-grid">
            <section>
              <label className="obt-import-label" htmlFor="obt-import-text">
                Paste your doc here (markdown-style headings)
              </label>
              <textarea
                id="obt-import-text"
                value={text}
                onChange={e => { setText(e.target.value); setPreview(null); }}
                placeholder="# Title&#10;&#10;## Objective&#10;…"
                rows={20}
                spellCheck={false}
              />
              <div className="obt-import-tools">
                <button type="button" className="obt-btn" onClick={() => setText(SAMPLE)}>Insert sample</button>
                <button type="button" className="obt-btn" onClick={() => { setText(''); setPreview(null); }}>Clear</button>
              </div>
            </section>

            <section className="obt-import-help">
              <h3>Expected structure</h3>
              <pre>{`# Title
## Objective
prose...
## Call notes
prose...
## Steps
- step one
- step two
## Variants
- New client
- Existing client
## Scenarios
### New client
description
### Existing client
description
## Questions
- Question text (yesno)
- Question text (text)
## Improvement prompt
prose...`}</pre>
              <p className="obt-import-help-note">
                Section aliases: "Script" works for Call notes, "Variations" for Variants, "Procedure" for Steps. Question types default to <code>text</code> when not stated; use <code>(yesno)</code> for yes/no.
              </p>
            </section>
          </div>

          {err && <p className="obt-error" style={{ marginTop: 12 }}>{err}</p>}

          {preview && (
            <div className="obt-import-preview">
              <h3>Preview</h3>
              <div className="obt-import-preview-grid">
                <div><strong>Title</strong><div>{preview.title}</div></div>
                <div><strong>Variants</strong><div>{preview.variants.join(' · ') || '(none)'}</div></div>
                <div><strong>Steps</strong><div>{preview.steps.length} steps</div></div>
                <div><strong>Questions</strong><div>{preview.questions.length} ({preview.questions.filter(q => q.type === 'yesno').length} yes/no, {preview.questions.filter(q => q.type === 'text').length} free-text)</div></div>
                <div><strong>Scenarios</strong><div>{Object.keys(preview.default_scenarios).length} mapped</div></div>
                <div><strong>Objective</strong><div className="obt-import-preview-prose">{preview.objective.slice(0, 160)}{preview.objective.length > 160 ? '…' : ''}</div></div>
              </div>
            </div>
          )}
        </div>

        <footer className="obt-modal-foot">
          <button type="button" className="obt-btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" className="obt-btn" onClick={doPreview} disabled={previewing || saving || !text.trim()}>
            {previewing ? 'Parsing…' : 'Preview'}
          </button>
          <button type="button" className="obt-btn is-primary" onClick={doImport} disabled={saving || !text.trim()}>
            {saving ? 'Creating…' : preview ? 'Create template' : 'Preview + create'}
          </button>
        </footer>
      </div>
    </div>
  );
}

// Shows a quiet one-line prompt (or the saved text) and only opens the text box when clicked.
function NoteField({ value, disabled, label, onChange }) {
  const [open, setOpen] = useState(false);
  if (open) {
    return <textarea autoFocus rows={3} value={value} disabled={disabled} onChange={e => onChange(e.target.value)} onBlur={() => setOpen(false)} />;
  }
  return (
    <button type="button" className={`obt-note${value ? ' has-text' : ''}`} disabled={disabled && !value} onClick={() => !disabled && setOpen(true)}>
      {value || `+ ${label}`}
    </button>
  );
}

const secs = n => (n == null ? '' : `${Math.floor(n / 60)}m ${n % 60}s`);

function StagingCall({ testId, link, openTranscript }) {
  const [call, setCall] = useState(null);
  const [error, setError] = useState('');
  const [showTranscript, setShowTranscript] = useState(Boolean(openTranscript));
  const base = `/api/ai-bot-qc/outbound-tests/assignments/${testId}/staging/${encodeURIComponent(link.call_id)}`;
  useEffect(() => {
    let live = true;
    api.get(base).then(res => { if (live) setCall(res.data.call); }).catch(err => { if (live) setError(apiError(err, 'Could not load this call')); });
    return () => { live = false; };
  }, [base]);
  const diag = call?.diagnostics;
  const intake = Object.entries(call?.intake || {}).filter(([, v]) => v !== null && v !== '');
  return (
    <div className="obt-kixie">
      <p><strong>{link.variant || 'Call'}</strong> · {new Date(link.started_at).toLocaleString()} · from {link.caller_number || 'unknown'}{call ? ` · ${secs(call.billed_duration_seconds)}` : ''}</p>
      {error && <p className="obt-error">{error}</p>}
      {!call && !error && <p className="obt-meta">Loading call details…</p>}
      {call && (
        <>
          {call.has_recording ? <audio controls preload="none" src={`${base}/recording`} /> : <p className="obt-meta">No recording for this call.</p>}
          {call.summary && <p><strong>Summary:</strong> {call.summary}</p>}
          <p className="obt-meta">
            {[call.disposition && `Disposition: ${call.disposition}`, call.classification && `Classification: ${call.classification}`,
              diag?.outcome?.kind && `Ended: ${diag.outcome.kind.replace(/_/g, ' ')}${diag.outcome.fault ? ' (FAULT)' : ''}`,
              diag?.voice_to_voice_p95_ms != null && `Reply wait (p95): ${(diag.voice_to_voice_p95_ms / 1000).toFixed(1)}s`,
              call.failed_action_count ? `${call.failed_action_count} failed action(s)` : ''].filter(Boolean).join(' · ')}
          </p>
          {intake.length > 0 && (
            <details><summary>Intake answers ({intake.length})</summary>
              {intake.map(([k, v]) => <p key={k} className="obt-meta"><strong>{k.replace(/_/g, ' ')}:</strong> {typeof v === 'object' ? JSON.stringify(v) : String(v)}</p>)}
            </details>
          )}
          <button type="button" className="obt-btn" onClick={() => setShowTranscript(v => !v)}>{showTranscript ? 'Hide transcript' : 'Show transcript'}</button>
          {showTranscript && (
            <div className="obt-transcript">
              {call.transcript.length ? call.transcript.map((t, i) => <p key={i}><b>{t.role === 'assistant' ? 'AIRI' : 'Caller'}:</b> {t.content}</p>) : <p className="obt-meta">No transcript for this call.</p>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function TestDetail({ id, isAdmin, onBack }) {
  const [data, setData] = useState(null);
  const [answers, setAnswers] = useState({});
  const [improvement, setImprovement] = useState('');
  const [adminNote, setAdminNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [dialing, setDialing] = useState('');
  const [needsKixieEmail, setNeedsKixieEmail] = useState(false);
  const [kixieEmail, setKixieEmail] = useState('');
  const [callMessage, setCallMessage] = useState('');
  const { user } = useAuth();
  const viewerEmail = String(user?.email || '').toLowerCase();

  const load = useCallback(async () => {
    const res = await api.get(`/api/ai-bot-qc/outbound-tests/assignments/${id}`);
    setData(res.data);
    setAnswers(res.data.test.answers || {});
    setImprovement(res.data.test.improvement || '');
    setAdminNote(res.data.test.admin_note || '');
  }, [id]);
  useEffect(() => { load().catch(() => setMessage('Could not load this test')); }, [load]);

  const refreshStaging = async () => {
    try { await api.post(`/api/ai-bot-qc/outbound-tests/assignments/${id}/staging-refresh`); await load(); } catch { setMessage('Could not check staging'); }
  };

  if (!data) return <div className="obt"><button className="obt-btn" onClick={onBack}>← Back</button><p>{message || 'Loading…'}</p></div>;
  const { test, events } = data;
  const { type } = test;
  const editable = test.status !== 'reviewed' || isAdmin;

  const setAnswer = (variant, index, patch) => setAnswers(cur => ({
    ...cur, [variant]: { ...(cur[variant] || {}), [index]: { choice: '', text: '', ...(cur[variant]?.[index] || {}), ...patch } },
  }));
  const run = async (fn, done) => {
    setBusy(true);
    try { await fn(); setMessage(done); await load(); } catch (err) { setMessage(apiError(err, 'Something went wrong')); } finally { setBusy(false); }
  };
  const base = `/api/ai-bot-qc/outbound-tests/assignments/${id}`;
  const body = { answers, improvement };
  const dial = async variant => {
    setDialing(variant);
    try {
      await api.post(`${base}/call`, { variant, ...(kixieEmail.trim() && { kixie_email: kixieEmail.trim() }) });
      setCallMessage(`Kixie is calling you now. Answer in Kixie and it will dial ${test.phone}.`);
      setNeedsKixieEmail(false);
      await load();
    } catch (err) {
      setNeedsKixieEmail(Boolean(err.response?.data?.needs_kixie_email));
      setCallMessage(`${apiError(err, 'Could not start the call.')} Number: ${test.phone}`);
    } finally { setDialing(''); }
  };

  return (
    <div className="obt obt-detail">
      <button className="obt-btn" onClick={onBack}>← Back to tests</button>
      <div className="obt-card">
        <h2>{type.title} <em className={`obt-pill is-${test.status}`}>{STATUS_LABEL[test.status]}</em></h2>
        <p className="obt-account"><strong>{test.account}</strong> · DID {test.phone}</p>
        <p className="obt-meta">Assigned to {test.agent_name}{test.due_date ? ` · due ${test.due_date}` : ''}</p>
        <h4>What you're testing</h4><p>{type.objective}</p>
        <h4>How to run this test</h4>
        <ol>{type.steps.map((s, i) => <li key={i}>{fill(s, test)}</li>)}</ol>
        {type.call_notes && <><h4>Call notes</h4><p>{fill(type.call_notes, test)}</p></>}
      </div>

      {type.variants.map(variant => (
        <div key={variant} className="obt-card">
          <div className="obt-call-head">
            <h3>{type.variants.length > 1 ? `${variant} call` : 'Call'}</h3>
            <button type="button" className="obt-btn is-primary" disabled={dialing === variant || test.agent_email !== viewerEmail}
              title={test.agent_email !== viewerEmail ? 'Only the assigned agent can place this call' : undefined}
              onClick={() => dial(variant)}><Phone size={14} /> {dialing === variant ? 'Calling…' : `Call ${test.phone} with Kixie`}</button>
          </div>
          {callMessage && dialing === '' && <p className="obt-meta">{callMessage}</p>}
          {needsKixieEmail && dialing === '' && (
            <p className="obt-meta">
              <input type="email" placeholder="Your Kixie login email" value={kixieEmail} onChange={e => setKixieEmail(e.target.value)} />
              {' '}<button type="button" className="obt-btn" disabled={!kixieEmail.trim()} onClick={() => dial(variant)}>Save and call</button>
            </p>
          )}
          {test.scenarios[variant] && <p className="obt-scenario">Scenario: {fill(test.scenarios[variant], test)}</p>}
          {type.questions.map((q, i) => {
            const a = answers[variant]?.[i] || { choice: '', text: '' };
            return (
              <div key={i} className="obt-question">
                <div className="obt-question-row">
                  <p><span className="obt-qnum">{i + 1}.</span> {q.text}</p>
                  {q.type === 'yesno' && (
                    <div className="obt-choices">
                      {['yes', 'no'].map(c => (
                        <button key={c} type="button" disabled={!editable} className={a.choice === c ? 'is-on' : ''} onClick={() => setAnswer(variant, i, { choice: a.choice === c ? '' : c })}>{c === 'yes' ? 'Yes' : 'No'}</button>
                      ))}
                    </div>
                  )}
                </div>
                <NoteField value={a.text} disabled={!editable} label={q.type === 'yesno' ? 'Add details' : 'Write your answer'} onChange={text => setAnswer(variant, i, { text })} />
              </div>
            );
          })}
        </div>
      ))}

      <div className="obt-card">
        <h3>One thing that could have been better</h3>
        <p className="obt-meta">{type.improvement_prompt}</p>
        <textarea rows={4} disabled={!editable} value={improvement} onChange={e => setImprovement(e.target.value)} />
        {editable && (
          <div className="obt-toolbar">
            <button className="obt-btn" disabled={busy} onClick={() => run(() => api.put(`${base}/answers`, body), 'Saved')}>Save draft</button>
            <button className="obt-btn is-primary" disabled={busy} onClick={() => run(() => api.post(`${base}/submit`, body), 'Submitted')}>{test.status === 'assigned' ? 'Submit for review' : 'Save changes'}</button>
          </div>
        )}
        {message && <p className="obt-meta">{message}</p>}
      </div>

      {isAdmin && (
        <div className="obt-card">
          <h3>Admin review</h3>
          <textarea rows={3} placeholder="Review note (optional)" value={adminNote} onChange={e => setAdminNote(e.target.value)} />
          <div className="obt-toolbar">
            <button className="obt-btn is-primary" disabled={busy} onClick={() => run(() => api.post(`${base}/review`, { admin_note: adminNote }), 'Marked completed')}>{test.status === 'assigned' ? 'Mark completed (without agent)' : 'Mark reviewed'}</button>
            <button className="obt-btn" disabled={busy || test.status === 'assigned'} onClick={() => run(() => api.post(`${base}/reopen`), 'Sent back to agent')}>Send back to agent</button>
            <button className="obt-btn" disabled={busy} onClick={async () => { if (window.confirm('Delete this assignment?')) { await api.delete(base); onBack(); } }}>Delete</button>
          </div>
        </div>
      )}
      {test.status === 'reviewed' && !isAdmin && test.admin_note && <div className="obt-card"><h3>Reviewer note</h3><p>{test.admin_note}</p></div>}

      <div className="obt-card obt-staging-side">
        <h3>Staging calls</h3>
        {!test.staging_calls.length && <p className="obt-meta">No staging call found yet. After you call {test.phone} it appears here automatically with the recording, transcript and details.
          {' '}<button type="button" className="obt-btn" onClick={refreshStaging}>Check now</button></p>}
        {test.staging_calls.map(link => <StagingCall key={link.call_id} testId={test.id} link={link} openTranscript />)}
      </div>

      <div className="obt-card">
        <h3>Audit log</h3>
        {events.map(e => (
          <p key={e.id} className="obt-meta">{when(e.created_at)} · {e.actor_name} · {EVENT_LABEL[e.event_type] || e.event_type}
            {e.details?.variant ? ` (${e.details.variant})` : ''}{e.details?.to ? ` → ${e.details.to}` : ''}</p>
        ))}
      </div>
    </div>
  );
}
