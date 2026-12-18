import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '../api';
import './OrnamentContest.css';

const STATUS_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'confirmed', label: 'Confirmed' },
  { key: 'pending', label: 'Pending' },
  { key: 'disqualified', label: 'Disqualified' },
];

function fmt(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts.replace(' ', 'T') + 'Z');
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch { return ts; }
}

function Confetti({ run }) {
  if (!run) return null;
  const pieces = Array.from({ length: 70 }, (_, i) => i);
  const colors = ['#FFC83D', '#E5484D', '#7FD3F7', '#5DD39E', '#FF9EB5', '#FFF8EC'];
  return (
    <div style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 10000, overflow: 'hidden' }}>
      {pieces.map(i => (
        <div key={i} style={{
          position: 'absolute', top: '-20px', width: 10, height: 14, borderRadius: 2,
          background: colors[i % colors.length],
          left: `${Math.random() * 100}%`,
          animation: `ocConfetti ${2 + Math.random() * 2}s linear ${Math.random() * 1.2}s forwards`,
          transform: `rotate(${Math.random() * 360}deg)`,
        }} />
      ))}
    </div>
  );
}

function RevealFullscreen({ topFour, onClose }) {
  // Honorable Mention → 3rd → 2nd → 1st reveal, drumroll-style pause.
  // Shape: [honorableMention, 1st, 2nd, 3rd] — matches scored results slice(0,4).
  const [shown, setShown] = useState([false, false, false, false]); // [HM, 3rd, 2nd, 1st]
  const [confetti, setConfetti] = useState(false);
  const hm = topFour[3];
  const first = topFour[0];
  const second = topFour[1];
  const third = topFour[2];

  useEffect(() => {
    const tHm = setTimeout(() => setShown([true, false, false, false]), 1500);
    const t3 = setTimeout(() => setShown([true, true, false, false]), 4000);
    const t2 = setTimeout(() => setShown([true, true, true, false]), 6500);
    const t1 = setTimeout(() => { setShown([true, true, true, true]); setConfetti(true); }, 9000);
    const tc = setTimeout(() => setConfetti(false), 13000);
    return () => { clearTimeout(tHm); clearTimeout(t3); clearTimeout(t2); clearTimeout(t1); clearTimeout(tc); };
  }, []);

  return (
    <div className="ocadm-reveal">
      <button className="close" onClick={onClose}>Close ×</button>
      <div className="ocadm-reveal-title">Ornament Contest Winners</div>
      <div className="ocadm-reveal-intro">A Savvy Winter Luncheon · 2026</div>

      {hm && (
        <div className={`ocadm-reveal-hm${shown[0] ? ' show' : ''}`}>
          <div className="hm-ribbon">⭐ Honorable Mention</div>
          <img src={hm.photoUrl} alt={hm.name} />
          <div className="hm-name">{hm.name}</div>
        </div>
      )}

      <div className="ocadm-reveal-stage">
        <div className={`ocadm-reveal-slot p3${shown[1] ? ' show' : ''}`}>
          <div className="rank">🥉 3rd</div>
          {third && (
            <>
              <img src={third.photoUrl} alt={third.name} />
              <div className="name">{third.name}</div>
              <div className="prize">$100</div>
            </>
          )}
        </div>
        <div className={`ocadm-reveal-slot p1${shown[3] ? ' show' : ''}`} style={{ marginBottom: 0 }}>
          <div className="rank">🥇 1st</div>
          {first && (
            <>
              <img src={first.photoUrl} alt={first.name} style={{ width: 300, height: 300 }} />
              <div className="name">{first.name}</div>
              <div className="prize">$300</div>
            </>
          )}
        </div>
        <div className={`ocadm-reveal-slot p2${shown[2] ? ' show' : ''}`}>
          <div className="rank">🥈 2nd</div>
          {second && (
            <>
              <img src={second.photoUrl} alt={second.name} />
              <div className="name">{second.name}</div>
              <div className="prize">$200</div>
            </>
          )}
        </div>
      </div>
      <Confetti run={confetti} />
    </div>
  );
}

export default function OrnamentContest() {
  const [overview, setOverview] = useState(null);
  const [ballots, setBallots] = useState([]);
  const [flags, setFlags] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [savingCloses, setSavingCloses] = useState(false);
  const [closesLocal, setClosesLocal] = useState('');
  const [showReveal, setShowReveal] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    setErr('');
    try {
      const [ov, bl] = await Promise.all([
        api.get('/api/ornament-contest/overview'),
        api.get('/api/ornament-contest/ballots'),
      ]);
      setOverview(ov.data);
      setBallots(bl.data.ballots);
      setFlags(bl.data.flags);
      if (ov.data.settings.closesAt && !closesLocal) {
        const d = new Date(ov.data.settings.closesAt);
        setClosesLocal(new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
      }
    } catch (e) {
      setErr('Could not load contest data.');
    } finally {
      setLoading(false);
    }
  }, [closesLocal]);

  useEffect(() => { load(); }, [load]);

  async function toggleVoting() {
    const next = !overview.settings.votingOpen;
    try {
      const resp = await api.post('/api/ornament-contest/settings', { votingOpen: next });
      setOverview(o => ({ ...o, settings: resp.data.settings }));
    } catch { setErr('Could not update voting state.'); }
  }

  async function saveClosesAt() {
    setSavingCloses(true);
    try {
      const closesAt = closesLocal ? new Date(closesLocal).toISOString() : null;
      const resp = await api.post('/api/ornament-contest/settings', { closesAt });
      setOverview(o => ({ ...o, settings: resp.data.settings }));
    } catch { setErr('Could not save auto-close.'); } finally { setSavingCloses(false); }
  }

  async function clearClosesAt() {
    setSavingCloses(true);
    try {
      const resp = await api.post('/api/ornament-contest/settings', { closesAt: null });
      setOverview(o => ({ ...o, settings: resp.data.settings }));
      setClosesLocal('');
    } catch { setErr('Could not clear auto-close.'); } finally { setSavingCloses(false); }
  }

  async function act(id, action) {
    try {
      await api.post(`/api/ornament-contest/ballots/${id}/${action}`);
      load();
    } catch { setErr(`Could not ${action} ballot ${id}.`); }
  }

  async function wipeAll() {
    if (!window.confirm('DELETE ALL ballots? This cannot be undone.')) return;
    if (!window.confirm('Really? This wipes every ballot in the database.')) return;
    try {
      await api.post('/api/ornament-contest/ballots/wipe?confirm=yes');
      load();
    } catch { setErr('Could not wipe ballots.'); }
  }

  function exportCsv() {
    window.location.href = '/api/ornament-contest/export.csv';
  }

  const filtered = useMemo(() => {
    if (filter === 'all') return ballots;
    return ballots.filter(b => b.status === filter);
  }, [filter, ballots]);

  if (loading) return <div className="ocadm-wrap">Loading ornament contest…</div>;
  if (!overview) return <div className="ocadm-wrap">{err || 'No data'}</div>;

  const settings = overview.settings;
  const counts = overview.counts;
  const results = overview.results;
  const topThree = results.slice(0, 3);
  // Honorable mention = rank #4. Scored results are already sorted with tie
  // breaks applied in the API, so position [3] is deterministic.
  const honorableMention = results[3] && results[3].points > 0 ? results[3] : null;
  const topFour = [...topThree, honorableMention].filter(Boolean);
  const emailModeLabel = overview.emailMode === 'gmail'
    ? '6-digit code via recruiting@ Gmail'
    : 'No code — ballots auto-confirmed';

  return (
    <div className="ocadm-wrap">
      <div className="ocadm-head">
        <h1>🎄 Ornament Contest</h1>
        <span className={`ocadm-pill ${settings.votingOpen ? 'open' : 'closed'}`}>
          {settings.votingOpen ? 'Voting OPEN' : 'Voting CLOSED'}
        </span>
        <span className="ocadm-pill">Email mode: {emailModeLabel}</span>
        <div className="spacer" />
        <button className="ocadm-btn" onClick={load}>↻ Refresh</button>
      </div>

      {err && <div style={{ background: '#FEE2E2', color: '#7F1D1D', padding: 10, borderRadius: 8, marginBottom: 12 }}>{err}</div>}

      <div className="ocadm-grid">
        <div className="ocadm-stat"><div className="n">{counts.confirmed || 0}</div><div className="l">Confirmed</div></div>
        <div className="ocadm-stat"><div className="n">{counts.pending || 0}</div><div className="l">Pending</div></div>
        <div className="ocadm-stat"><div className="n">{counts.disqualified || 0}</div><div className="l">Disqualified</div></div>
        <div className="ocadm-stat"><div className="n">{results.length}</div><div className="l">Ornaments</div></div>
      </div>

      <div className="ocadm-section">
        <div className="ocadm-section-head">
          <h2>Controls</h2>
        </div>
        <div className="ocadm-section-body">
          <div className="ocadm-controls-row">
            <button className="ocadm-btn primary" onClick={toggleVoting}>
              {settings.votingOpen ? 'Close voting' : 'Open voting'}
            </button>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              Auto-close at:
              <input
                type="datetime-local"
                value={closesLocal}
                onChange={e => setClosesLocal(e.target.value)}
                style={{ padding: 6, border: '1px solid var(--border, #ccc)', borderRadius: 6 }}
              />
            </label>
            <button className="ocadm-btn" onClick={saveClosesAt} disabled={savingCloses}>Save close time</button>
            <button className="ocadm-btn ghost" onClick={clearClosesAt} disabled={savingCloses}>Clear</button>
            <button className="ocadm-btn" onClick={exportCsv}>Export ballots CSV</button>
            <button className="ocadm-btn" onClick={() => setShowReveal(true)} disabled={results.every(r => r.points === 0)}>Reveal winners 🎉</button>
            <button className="ocadm-btn danger" onClick={wipeAll}>Wipe all ballots</button>
          </div>
          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--muted)' }}>
            Public URL: <code>/letswok</code>
          </div>
        </div>
      </div>

      {topThree.length > 0 && results.some(r => r.points > 0) && (
        <div className="ocadm-section">
          <div className="ocadm-section-head"><h2>Podium</h2></div>
          <div className="ocadm-section-body">
            <div className="ocadm-podium">
              {topThree[1] && (
                <div className="step p2">
                  <img src={topThree[1].photoUrl} alt={topThree[1].name} />
                  <div className="name">🥈 {topThree[1].name}</div>
                  <div className="bar">$200</div>
                  <div className="pts">{topThree[1].points} pts</div>
                </div>
              )}
              {topThree[0] && (
                <div className="step p1">
                  <img src={topThree[0].photoUrl} alt={topThree[0].name} style={{ width: 160, height: 160 }} />
                  <div className="name">🥇 {topThree[0].name}</div>
                  <div className="bar">$300</div>
                  <div className="pts">{topThree[0].points} pts</div>
                </div>
              )}
              {topThree[2] && (
                <div className="step p3">
                  <img src={topThree[2].photoUrl} alt={topThree[2].name} />
                  <div className="name">🥉 {topThree[2].name}</div>
                  <div className="bar">$100</div>
                  <div className="pts">{topThree[2].points} pts</div>
                </div>
              )}
            </div>
            {honorableMention && (
              <div className="ocadm-hm-card" title="4th place — Honorable Mention">
                <img src={honorableMention.photoUrl} alt={honorableMention.name} />
                <div className="hm-body">
                  <div className="hm-label">⭐ Honorable Mention · 4th place</div>
                  <div className="hm-name">{honorableMention.name}</div>
                  <div className="hm-pts">{honorableMention.points} pts · {honorableMention.v1}×🥇 · {honorableMention.v2}×🥈 · {honorableMention.v3}×🥉</div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="ocadm-section">
        <div className="ocadm-section-head"><h2>Results (scored, confirmed ballots only)</h2></div>
        <div className="ocadm-section-body" style={{ overflowX: 'auto' }}>
          <table className="ocadm-results-table">
            <thead>
              <tr>
                <th className="center" style={{ width: 50 }}>Rank</th>
                <th>Ornament</th>
                <th className="center">Points</th>
                <th className="center">🥇 1st</th>
                <th className="center">🥈 2nd</th>
                <th className="center">🥉 3rd</th>
              </tr>
            </thead>
            <tbody>
              {results.map(r => {
                const isHm = honorableMention && r.id === honorableMention.id;
                return (
                  <tr key={r.id} className={isHm ? 'oc-hm-row' : undefined}>
                    <td className="center"><strong>{r.rank}</strong>{isHm && <div style={{ fontSize: 10, color: '#8B4513', fontWeight: 700 }}>⭐ HM</div>}</td>
                    <td><img src={r.photoUrl} alt={r.name} />{r.name}</td>
                    <td className="center"><strong>{r.points}</strong></td>
                    <td className="center">{r.v1}</td>
                    <td className="center">{r.v2}</td>
                    <td className="center">{r.v3}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="ocadm-section">
        <div className="ocadm-section-head">
          <h2>Ballots ({filtered.length})</h2>
          <div style={{ display: 'flex', gap: 6 }}>
            {STATUS_FILTERS.map(f => (
              <button
                key={f.key}
                className={`ocadm-btn${filter === f.key ? ' primary' : ''}`}
                style={{ padding: '4px 10px', fontSize: 12 }}
                onClick={() => setFilter(f.key)}
              >{f.label}</button>
            ))}
          </div>
        </div>
        <div className="ocadm-section-body" style={{ overflowX: 'auto' }}>
          <table className="ocadm-ballots-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Picks (1 / 2 / 3)</th>
                <th>Status</th>
                <th>Submitted</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(b => (
                <tr key={b.id}>
                  <td>{b.voterName}</td>
                  <td>{b.voterEmail}</td>
                  <td style={{ fontSize: 12 }}>
                    🥇 {b.firstPick.name || '—'}<br />
                    🥈 {b.secondPick.name || '—'}<br />
                    🥉 {b.thirdPick.name || '—'}
                  </td>
                  <td><span className={`ocadm-status ${b.status}`}>{b.status}</span></td>
                  <td>{fmt(b.createdAt)}</td>
                  <td>
                    {b.status !== 'disqualified' && <button className="ocadm-btn danger" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => act(b.id, 'disqualify')}>Disqualify</button>}
                    {b.status === 'disqualified' && <button className="ocadm-btn primary" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => act(b.id, 'restore')}>Restore</button>}
                  </td>
                </tr>
              ))}
              {filtered.length === 0 && (
                <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--muted)', padding: 20 }}>No ballots in this view.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {flags.length > 0 && (
        <div className="ocadm-section">
          <div className="ocadm-section-head"><h2>Flags ({flags.length})</h2></div>
          <div className="ocadm-section-body">
            <ul className="ocadm-flags">
              {flags.map((f, i) => (
                <li key={i}><span className="kind">{f.kind}</span>{f.detail}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {showReveal && <RevealFullscreen topFour={topFour} onClose={() => setShowReveal(false)} />}
    </div>
  );
}
