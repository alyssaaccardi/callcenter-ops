import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import publicApi from '../publicApi';
import './PublicOrnamentContest.css';

const FORTUNES = [
  'Your taste in ornaments is impeccable.',
  'A lucky number in your future: 1st place.',
  'You will be rewarded with lo mein.',
  'The best dumpling of the season has your name on it.',
  'Snow way you could have picked better.',
  'A warm bowl of ramen is in your near future.',
  'Your holiday cheer level is off the charts.',
  'The next fortune cookie you crack will have the winning numbers.',
  'Expect a sparkle of good luck by sundown.',
  'Someone will call you jolly today. Lean into it.',
  'The ornament tree whispers your name.',
  'Your lucky color this week is gold.',
];

const BAUBLE_COLORS = ['#E5484D', '#FFC83D', '#7FD3F7', '#5DD39E', '#FF9EB5', '#CFE6F7'];

const FOOTER_FORTUNE_SVG = '/ornament-contest-assets/brand/fortune-cookie.svg';
const EMBLEM_SRC = '/ornament-contest-assets/brand/emblem.png';

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function vibrate(ms) {
  try { navigator.vibrate?.(ms); } catch { /* ignore */ }
}

function Snow({ enabled }) {
  const canvasRef = useRef(null);
  useEffect(() => {
    if (!enabled) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let raf;
    const flakes = [];
    function resize() {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    }
    resize();
    window.addEventListener('resize', resize);
    const count = Math.min(80, Math.floor(window.innerWidth / 10));
    for (let i = 0; i < count; i++) {
      flakes.push({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        r: Math.random() * 2 + 1,
        d: Math.random() * 1 + 0.3,
        s: Math.random() * 0.6 + 0.2,
      });
    }
    function tick() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      for (const f of flakes) {
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
        f.y += f.d;
        f.x += Math.sin(f.y / 30) * f.s;
        if (f.y > canvas.height + 5) { f.y = -5; f.x = Math.random() * canvas.width; }
      }
      raf = requestAnimationFrame(tick);
    }
    tick();
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', resize); };
  }, [enabled]);
  if (!enabled) return null;
  return <canvas ref={canvasRef} className="oc-snow-canvas" aria-hidden="true" />;
}

function Baubles({ onJingle }) {
  const [wobbling, setWobbling] = useState({});
  function tap(i) {
    setWobbling(w => ({ ...w, [i]: true }));
    onJingle();
    vibrate(10);
    setTimeout(() => setWobbling(w => ({ ...w, [i]: false })), 600);
  }
  return (
    <div className="oc-baubles" aria-hidden="true">
      {BAUBLE_COLORS.map((c, i) => (
        <div
          key={i}
          className={`oc-bauble b${i + 1}${wobbling[i] ? ' jingle' : ''}`}
          onClick={() => tap(i)}
        >
          <div className="oc-bauble-string" />
          <div className="oc-bauble-cap" />
          <div className="oc-bauble-ball" style={{ background: c }} />
        </div>
      ))}
    </div>
  );
}

function Confetti({ run }) {
  if (!run) return null;
  const pieces = Array.from({ length: 80 }, (_, i) => i);
  const colors = ['#FFC83D', '#E5484D', '#7FD3F7', '#5DD39E', '#FF9EB5', '#FFF8EC'];
  return (
    <div className="oc-confetti" aria-hidden="true">
      {pieces.map(i => {
        const style = {
          left: `${Math.random() * 100}%`,
          background: colors[i % colors.length],
          animationDelay: `${Math.random() * 1.2}s`,
          animationDuration: `${2 + Math.random() * 2}s`,
          transform: `rotate(${Math.random() * 360}deg)`,
        };
        return <div key={i} className="oc-confetti-piece" style={style} />;
      })}
    </div>
  );
}

function Countdown({ closesAt }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!closesAt) return;
    const t = setInterval(() => setTick(x => x + 1), 1000);
    return () => clearInterval(t);
  }, [closesAt]);
  if (!closesAt) return null;
  const ms = new Date(closesAt).getTime() - Date.now();
  if (ms <= 0) return <span className="oc-countdown">Kitchen's closed</span>;
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return <span className="oc-countdown">⏱️ Closes in {String(h).padStart(2, '0')}:{String(m).padStart(2, '0')}:{String(s).padStart(2, '0')}</span>;
}

function HypeTicker({ confirmedCount }) {
  const [bump, setBump] = useState(false);
  const last = useRef(confirmedCount);
  useEffect(() => {
    if (confirmedCount !== last.current) {
      setBump(true);
      last.current = confirmedCount;
      const t = setTimeout(() => setBump(false), 650);
      return () => clearTimeout(t);
    }
  }, [confirmedCount]);
  return (
    <span className="oc-hype">
      🎄 <span className={bump ? 'bump' : ''}>{confirmedCount}</span> vote{confirmedCount === 1 ? '' : 's'} cast so far!
    </span>
  );
}

function Lightbox({ ornaments, index, onClose, onNav, picks, onRank }) {
  const o = ornaments[index];
  const [tab, setTab] = useState('photo');
  const touchStart = useRef(null);

  useEffect(() => {
    setTab(o?.hasSound ? 'video' : 'photo');
  }, [o?.id, o?.hasSound]);

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft') onNav(-1);
      if (e.key === 'ArrowRight') onNav(1);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, onNav]);

  if (!o) return null;
  const myRank = picks.first === o.id ? 1 : picks.second === o.id ? 2 : picks.third === o.id ? 3 : 0;
  return (
    <div
      className="oc-lightbox"
      role="dialog"
      aria-modal="true"
      onTouchStart={e => { touchStart.current = e.touches[0].clientX; }}
      onTouchEnd={e => {
        if (touchStart.current == null) return;
        const dx = e.changedTouches[0].clientX - touchStart.current;
        if (Math.abs(dx) > 40) onNav(dx < 0 ? 1 : -1);
        touchStart.current = null;
      }}
    >
      <div className="oc-lb-top">
        <h3>{o.name}</h3>
        <button className="oc-lb-close" onClick={onClose} aria-label="Close">×</button>
      </div>
      {o.hasSound && o.videoUrl && (
        <div className="oc-lb-tabs">
          <button className={tab === 'photo' ? 'active' : ''} onClick={() => setTab('photo')}>Photo</button>
          <button className={tab === 'video' ? 'active' : ''} onClick={() => setTab('video')}>Watch it 🔊</button>
        </div>
      )}
      <div className="oc-lb-body">
        <button className="oc-lb-nav prev" onClick={() => onNav(-1)} aria-label="Previous">‹</button>
        {tab === 'video' && o.videoUrl ? (
          <video
            key={o.id}
            className="oc-lb-video"
            src={o.videoUrl}
            poster={o.photoUrl}
            controls
            autoPlay
            playsInline
          />
        ) : (
          <img className="oc-lb-media" src={o.photoUrl} alt={o.name} />
        )}
        <button className="oc-lb-nav next" onClick={() => onNav(1)} aria-label="Next">›</button>
      </div>
      <div className="oc-lb-bottom">
        <div className="oc-lb-hint">⟵ swipe or use ← → arrow keys to browse ⟶</div>
        <div className="oc-rank-row">
          <button className={`oc-rank-btn r1${myRank === 1 ? ' assigned' : ''}`} onClick={() => onRank(o.id, 1)}>{myRank === 1 ? '🥇 1st ✓ ($300)' : '🥇 Pick 1st ($300)'}</button>
          <button className={`oc-rank-btn r2${myRank === 2 ? ' assigned' : ''}`} onClick={() => onRank(o.id, 2)}>{myRank === 2 ? '🥈 2nd ✓ ($200)' : '🥈 Pick 2nd ($200)'}</button>
          <button className={`oc-rank-btn r3${myRank === 3 ? ' assigned' : ''}`} onClick={() => onRank(o.id, 3)}>{myRank === 3 ? '🥉 3rd ✓ ($100)' : '🥉 Pick 3rd ($100)'}</button>
        </div>
      </div>
    </div>
  );
}

function FortuneCookie({ fortune }) {
  return (
    <div className="oc-cookie-wrap open">
      <img className="oc-cookie-half left" src={FOOTER_FORTUNE_SVG} alt="" aria-hidden="true" />
      <img className="oc-cookie-half right" src={FOOTER_FORTUNE_SVG} alt="" aria-hidden="true" />
      <div className="oc-cookie-slip">
        <strong>Your fortune:</strong> {fortune}
      </div>
    </div>
  );
}

function CookieRain() {
  const pieces = Array.from({ length: 30 }, (_, i) => i);
  return (
    <div className="oc-cookies-rain" aria-hidden="true">
      {pieces.map(i => (
        <span key={i} style={{
          left: `${Math.random() * 100}%`,
          animationDelay: `${Math.random() * 1.5}s`,
          animationDuration: `${2 + Math.random() * 1.5}s`,
          fontSize: `${18 + Math.random() * 18}px`,
        }}>🥠</span>
      ))}
    </div>
  );
}

export default function PublicOrnamentContest() {
  const [config, setConfig] = useState(null);
  const [ornaments, setOrnaments] = useState([]);
  const [shuffled, setShuffled] = useState([]);
  const [picks, setPicks] = useState({ first: null, second: null, third: null });
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [step, setStep] = useState('vote'); // vote | code | done
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [codeValue, setCodeValue] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [isRevote, setIsRevote] = useState(false);
  const [lbIndex, setLbIndex] = useState(-1);
  const [snowOn, setSnowOn] = useState(!prefersReducedMotion());
  const [soundOn, setSoundOn] = useState(false);
  const [confetti, setConfetti] = useState(false);
  const [fortune, setFortune] = useState('');
  const [emblemSpin, setEmblemSpin] = useState(false);
  const [emblemTaps, setEmblemTaps] = useState(0);
  const [cookieRain, setCookieRain] = useState(false);

  const audioCtxRef = useRef(null);

  function playJingle(freq = 1200) {
    if (!soundOn) return;
    try {
      if (!audioCtxRef.current) audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      const ctx = audioCtxRef.current;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.type = 'triangle';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.12, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.4);
      o.start();
      o.stop(ctx.currentTime + 0.4);
    } catch { /* ignore */ }
  }

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [cfg, orns] = await Promise.all([
          publicApi.get('/api/public/ornament-contest/config'),
          publicApi.get('/api/public/ornament-contest/ornaments'),
        ]);
        if (!alive) return;
        setConfig(cfg.data);
        setOrnaments(orns.data);
        setShuffled(shuffle(orns.data));
      } catch (err) {
        setError('Could not load the contest. Refresh to try again.');
      }
    })();
    return () => { alive = false; };
  }, []);

  // Poll confirmed count every 20s for the live hype ticker.
  useEffect(() => {
    if (!config) return;
    const t = setInterval(async () => {
      try {
        const r = await publicApi.get('/api/public/ornament-contest/config');
        setConfig(c => ({ ...c, confirmedCount: r.data.confirmedCount, votingOpen: r.data.votingOpen, closesAt: r.data.closesAt }));
      } catch { /* ignore */ }
    }, 20000);
    return () => clearInterval(t);
  }, [config?.votingOpen]);

  // Resend cooldown ticker.
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setInterval(() => setResendCooldown(c => Math.max(0, c - 1)), 1000);
    return () => clearInterval(t);
  }, [resendCooldown]);

  function assignRank(ornamentId, rank) {
    setPicks(p => {
      const next = { ...p };
      // Remove this ornament from any other slot it currently holds.
      for (const k of ['first', 'second', 'third']) if (next[k] === ornamentId) next[k] = null;
      const slotKey = rank === 1 ? 'first' : rank === 2 ? 'second' : 'third';
      next[slotKey] = ornamentId;
      return next;
    });
    playJingle(rank === 1 ? 1400 : rank === 2 ? 1100 : 900);
    vibrate(10);
  }

  function clearRank(rank) {
    const slotKey = rank === 1 ? 'first' : rank === 2 ? 'second' : 'third';
    setPicks(p => ({ ...p, [slotKey]: null }));
  }

  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
  const nameValid = name.trim().length > 0;
  const pickCount = [picks.first, picks.second, picks.third].filter(Boolean).length;
  const allPicked = pickCount === 3 && nameValid && emailValid;

  // What's the voter's next action? Used for ballot-bar guidance + submit-disabled reason.
  const nextStep =
    pickCount < 3                 ? { stage: 'picks', msg: `Pick ${3 - pickCount} more ornament${3 - pickCount === 1 ? '' : 's'}` } :
    !nameValid                    ? { stage: 'name',  msg: 'Add your name below' } :
    !emailValid                   ? { stage: 'email', msg: 'Add a valid email' } :
                                    { stage: 'ready', msg: 'Order up! Ready to submit 🎉' };

  const byId = useMemo(() => {
    const m = new Map();
    for (const o of ornaments) m.set(o.id, o);
    return m;
  }, [ornaments]);

  async function submitBallot() {
    setError('');
    setSubmitting(true);
    try {
      const resp = await publicApi.post('/api/public/ornament-contest/ballot', {
        voterName: name.trim(),
        voterEmail: email.trim(),
        firstPickId: picks.first,
        secondPickId: picks.second,
        thirdPickId: picks.third,
      });
      setIsRevote(!!resp.data.isRevote);
      if (resp.data.needsCode) {
        setStep('code');
        setResendCooldown(60);
      } else {
        finishSuccess();
      }
    } catch (err) {
      const code = err.response?.data?.error;
      if (code === 'voting-closed') setError("Kitchen's closed! Results coming soon.");
      else if (code === 'too-many-codes-email') setError('Too many codes sent to this email. Try again in 15 minutes.');
      else if (code === 'too-many-codes-ip') setError('Too many requests from this location. Try again shortly.');
      else if (code === 'email-send-failed') setError("We couldn't send your code. Try again in a minute.");
      else setError('Something went wrong. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function verifyCode() {
    setError('');
    setSubmitting(true);
    try {
      const resp = await publicApi.post('/api/public/ornament-contest/verify', {
        voterEmail: email.trim(),
        code: codeValue.trim(),
      });
      if (resp.data.confirmed) finishSuccess();
    } catch (err) {
      const code = err.response?.data?.error;
      if (code === 'wrong-code') {
        const left = err.response?.data?.attemptsRemaining ?? 0;
        setError(`Code didn't match. ${left} attempt${left === 1 ? '' : 's'} left.`);
      } else if (code === 'code-expired') setError('Code expired. Tap Resend for a new one.');
      else if (code === 'too-many-attempts') setError('Too many wrong attempts. Tap Resend for a new code.');
      else setError('Could not verify that code.');
    } finally {
      setSubmitting(false);
    }
  }

  async function resend() {
    setError('');
    try {
      await publicApi.post('/api/public/ornament-contest/resend', { voterEmail: email.trim() });
      setResendCooldown(60);
    } catch (err) {
      const code = err.response?.data?.error;
      if (code === 'cooldown') setResendCooldown(60);
      else setError('Could not resend. Try again in a moment.');
    }
  }

  function finishSuccess() {
    setFortune(FORTUNES[Math.floor(Math.random() * FORTUNES.length)]);
    setStep('done');
    setConfetti(true);
    playJingle(1600);
    setTimeout(() => playJingle(1300), 180);
    setTimeout(() => playJingle(1000), 360);
    setTimeout(() => setConfetti(false), 4500);
  }

  function openLightbox(i) { setLbIndex(i); }
  function closeLightbox() { setLbIndex(-1); }
  function navLightbox(dir) { setLbIndex(i => (i + dir + shuffled.length) % shuffled.length); }

  function onEmblemTap() {
    const next = emblemTaps + 1;
    setEmblemTaps(next);
    if (next >= 5) {
      setEmblemSpin(true);
      setCookieRain(true);
      setEmblemTaps(0);
      setTimeout(() => setEmblemSpin(false), 1300);
      setTimeout(() => setCookieRain(false), 3200);
    }
  }

  if (!config) {
    return (
      <div className="oc-root">
        <div className="oc-bg" />
        <div className="oc-page" style={{ textAlign: 'center', paddingTop: 200 }}>
          <div style={{ fontFamily: "'Bagel Fat One', cursive", fontSize: 32, color: '#FFC83D' }}>Loading ornaments…</div>
          {error && <p style={{ color: '#FFF8EC' }}>{error}</p>}
        </div>
      </div>
    );
  }

  const votingClosed = !config.votingOpen;

  return (
    <div className="oc-root">
      <div className="oc-bg" />
      <Snow enabled={snowOn} />
      <Baubles onJingle={() => playJingle(1500)} />
      <Confetti run={confetti} />
      {cookieRain && <CookieRain />}

      <div className="oc-controls">
        <button onClick={() => setSnowOn(s => !s)} title="Toggle snow" aria-label="Toggle snow">❄️</button>
        <button onClick={() => setSoundOn(s => !s)} title="Toggle sound" aria-label="Toggle sound">{soundOn ? '🔔' : '🔕'}</button>
      </div>

      <header className="oc-header oc-page">
        <div className="oc-emblem-wrap" onClick={onEmblemTap}>
          <div className="oc-emblem-halo" />
          <div className="oc-emblem-cap" />
          <img className={`oc-emblem${emblemSpin ? ' spin' : ''}`} src={EMBLEM_SRC} alt="Answering Legal" />
        </div>
        <div><span className="oc-pill">A SAVVY WINTER LUNCHEON</span></div>
        <h1 className="oc-h1">Ornament Contest</h1>
        <p className="oc-sub">Fortune favors the festive. Pick your top 3!</p>
        <div className="oc-grinch" aria-hidden="true">
          <img className="oc-grinch-face" src="/ornament-contest-assets/brand/baby-grinch.png?v=3" alt="" />
          <span>Don't be a baby grinch — make sure you vote!</span>
        </div>
        <div className="oc-hype-row">
          <HypeTicker confirmedCount={config.confirmedCount} />
          <Countdown closesAt={config.closesAt} />
        </div>
        {votingClosed && (
          <div style={{ marginTop: 20, padding: '14px 18px', background: 'var(--oc-red)', color: 'white', borderRadius: 14, display: 'inline-block', fontWeight: 700 }}>
            Kitchen's closed! Results coming soon.
          </div>
        )}

        {!votingClosed && (
          <div className="oc-howto" role="note" aria-label="How to vote">
            <div className="oc-howto-step">
              <div className="oc-howto-num">1</div>
              <div>
                <strong>Browse the ornaments</strong>
                <span>Tap any photo to zoom in. Look for the 🔊 badge — one makes noise!</span>
              </div>
            </div>
            <div className="oc-howto-step">
              <div className="oc-howto-num">2</div>
              <div>
                <strong>Rank your top 3</strong>
                <span>Tap <b>🥇 Pick 1st</b>, <b>🥈 2nd</b>, and <b>🥉 3rd</b> under your favorites.</span>
              </div>
            </div>
            <div className="oc-howto-step">
              <div className="oc-howto-num">3</div>
              <div>
                <strong>Add your info &amp; submit</strong>
                <span>Enter your name and email in the bar at the bottom, then hit Submit.</span>
              </div>
            </div>
          </div>
        )}
      </header>

      <main className="oc-page" style={{ paddingTop: 0 }}>
        <div className="oc-gallery">
          {shuffled.map((o, i) => {
            const myRank = picks.first === o.id ? 1 : picks.second === o.id ? 2 : picks.third === o.id ? 3 : 0;
            return (
              <div key={o.id} className="oc-card" style={{ animationDelay: `${i * 60}ms` }}>
                <div className="oc-card-string" />
                <div className="oc-card-cap" />
                <div className="oc-card-photo-wrap">
                  <img className="oc-card-photo" src={o.photoUrl} alt={o.name} loading="lazy" onClick={() => openLightbox(i)} />
                  {o.hasSound && <div className="oc-sound-badge">🔊 It makes noise!</div>}
                  {o.hasSound && o.videoUrl && (
                    <button className="oc-play-btn" onClick={() => openLightbox(i)} aria-label={`Play ${o.name} video`}>▶</button>
                  )}
                  {myRank > 0 && (
                    <div className={`oc-card-rank-badge r${myRank}`} title={`Your #${myRank} pick`}>
                      {myRank === 1 ? '🥇' : myRank === 2 ? '🥈' : '🥉'}
                    </div>
                  )}
                </div>
                <div className="oc-card-name">{o.name}</div>
                <div className="oc-rank-row">
                  <button
                    className={`oc-rank-btn r1${myRank === 1 ? ' assigned' : ''}`}
                    onClick={() => assignRank(o.id, 1)}
                    disabled={votingClosed}
                    title={myRank === 1 ? 'Your 1st-place pick' : 'Vote this as 1st place'}
                  >{myRank === 1 ? '🥇 1st ✓' : '🥇 Pick 1st'}</button>
                  <button
                    className={`oc-rank-btn r2${myRank === 2 ? ' assigned' : ''}`}
                    onClick={() => assignRank(o.id, 2)}
                    disabled={votingClosed}
                    title={myRank === 2 ? 'Your 2nd-place pick' : 'Vote this as 2nd place'}
                  >{myRank === 2 ? '🥈 2nd ✓' : '🥈 Pick 2nd'}</button>
                  <button
                    className={`oc-rank-btn r3${myRank === 3 ? ' assigned' : ''}`}
                    onClick={() => assignRank(o.id, 3)}
                    disabled={votingClosed}
                    title={myRank === 3 ? 'Your 3rd-place pick' : 'Vote this as 3rd place'}
                  >{myRank === 3 ? '🥉 3rd ✓' : '🥉 Pick 3rd'}</button>
                </div>
              </div>
            );
          })}
        </div>

        <footer className="oc-footer">
          <div className="oc-footer-hdr">Snow way you're missing this!</div>
          <div className="oc-fortunes">
            <img className="oc-fortune-cookie" src={FOOTER_FORTUNE_SVG} alt="" aria-hidden="true" />
            <div className="oc-fortune-slip"><strong>Your fortune:</strong> a winning ornament is in your future. Lucky numbers: 1, 2, 3.</div>
            <img className="oc-fortune-cookie flip" src={FOOTER_FORTUNE_SVG} alt="" aria-hidden="true" />
          </div>
          <p style={{ marginTop: 20, fontSize: 12, opacity: .7 }}>Fri Dec 18 · Prizes: 1st $300 · 2nd $200 · 3rd $100</p>
        </footer>
        <div className="oc-snowy-wave" aria-hidden="true" />
      </main>

      {!votingClosed && (
        <div className="oc-ballot-bar" role="region" aria-label="Your ballot">
          <div className="oc-bb-inner">
            <div className="oc-bb-title">
              <span className="oc-bb-progress">Your ballot · {pickCount} of 3 picks</span>
              <span className={`oc-bb-copy oc-bb-next-${nextStep.stage}`}>{nextStep.msg}</span>
            </div>
            <div className="oc-bb-slots">
              {[1, 2, 3].map(rank => {
                const key = rank === 1 ? 'first' : rank === 2 ? 'second' : 'third';
                const id = picks[key];
                const orn = id ? byId.get(id) : null;
                const medal = rank === 1 ? '🥇' : rank === 2 ? '🥈' : '🥉';
                const label = rank === 1 ? '1st' : rank === 2 ? '2nd' : '3rd';
                return (
                  <div className="oc-bb-slot-wrap" key={rank}>
                    <div
                      className={`oc-bb-slot s${rank}${orn ? ' filled' : ''}`}
                      onClick={() => orn && clearRank(rank)}
                      title={orn ? `Tap to remove ${orn.name}` : `Your ${label} pick will appear here`}
                    >
                      <div className="hook" />
                      {orn ? <img src={orn.photoUrl} alt={orn.name} /> : medal}
                      <div className="medal">{medal}</div>
                    </div>
                    <div className="oc-bb-slot-label">
                      {orn ? <span title={orn.name}>{orn.name}</span> : <span className="muted">{label} pick</span>}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="oc-bb-form">
              <label className="oc-bb-field">
                <span>Name</span>
                <input type="text" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Taylor Smith" autoComplete="name" />
              </label>
              <label className="oc-bb-field">
                <span>Email (one ballot per email)</span>
                <input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" />
              </label>
            </div>
            <div className="oc-bb-submit-row">
              <button
                className={`oc-bb-submit${allPicked ? ' ready' : ''}`}
                disabled={!allPicked || submitting}
                onClick={submitBallot}
                title={allPicked ? 'Submit your ballot' : nextStep.msg}
              >
                {submitting ? 'Submitting…' : 'Submit my ballot 🎄'}
              </button>
            </div>
            {error && step === 'vote' && <div className="oc-error" style={{ width: '100%', textAlign: 'center' }}>{error}</div>}
          </div>
        </div>
      )}

      {lbIndex >= 0 && (
        <Lightbox
          ornaments={shuffled}
          index={lbIndex}
          onClose={closeLightbox}
          onNav={navLightbox}
          picks={picks}
          onRank={(id, rank) => assignRank(id, rank)}
        />
      )}

      {step === 'code' && (
        <div className="oc-overlay">
          <div className="box">
            <h2>Check your email</h2>
            <p>We sent a 6-digit code to <strong>{email}</strong>.</p>
            {isRevote && <p style={{ color: 'var(--oc-red)' }}>Looks like you already voted. Confirming will replace your earlier picks.</p>}
            <input
              className="oc-code-input"
              type="text"
              inputMode="numeric"
              pattern="\d*"
              maxLength={6}
              value={codeValue}
              onChange={e => setCodeValue(e.target.value.replace(/\D/g, '').slice(0, 6))}
              autoFocus
            />
            {error && <div className="oc-error">{error}</div>}
            <div>
              <button className="oc-primary" onClick={verifyCode} disabled={codeValue.length !== 6 || submitting}>Confirm vote</button>
            </div>
            <button
              className="oc-secondary"
              onClick={resend}
              disabled={resendCooldown > 0}
            >
              {resendCooldown > 0 ? `Resend code (${resendCooldown}s)` : 'Resend code'}
            </button>
          </div>
        </div>
      )}

      {step === 'done' && (
        <div className="oc-overlay">
          <div className="box">
            <FortuneCookie fortune={fortune} />
            <h2 style={{ marginTop: 20 }}>Your vote is in the wok! 🥢</h2>
            <p>Thanks, {name.split(/\s+/)[0]}! Winners get announced at the luncheon.</p>
            {(picks.first || picks.second || picks.third) && (
              <div className="oc-done-summary">
                <div className="oc-done-title">Your ballot:</div>
                <ol className="oc-done-list">
                  {['first', 'second', 'third'].map((k, i) => {
                    const orn = byId.get(picks[k]);
                    if (!orn) return null;
                    const medal = ['🥇', '🥈', '🥉'][i];
                    return (
                      <li key={k}>
                        <img src={orn.photoUrl} alt="" />
                        <span>{medal} <strong>{orn.name}</strong></span>
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}
            {isRevote && <p style={{ fontSize: 12, opacity: .7 }}>Your earlier ballot was replaced.</p>}
            <p style={{ fontSize: 12, opacity: .6, marginTop: 14 }}>Changed your mind? You can revisit this page and submit again with the same email to replace your picks.</p>
          </div>
        </div>
      )}
    </div>
  );
}
