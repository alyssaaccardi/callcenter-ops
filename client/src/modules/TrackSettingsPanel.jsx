import { useCallback, useEffect, useState } from 'react';
import {
  Phone, LifeBuoy, Globe, Save, Loader2, AlertTriangle, CheckCircle2, Clock,
  Send, Mail,
} from 'lucide-react';
import api from '../api';
import { useAuth } from '../context/AuthContext';

const TEST_TEMPLATES = [
  { key: 'interview_invite',  label: 'Interview invite' },
  { key: 'training_day1',     label: 'Training Day 1' },
  { key: 'training_day2',     label: 'Training Day 2' },
  { key: 'passed_training',   label: 'Passed Training (QC)' },
];

// US-only for now. Team B is dormant — if/when it comes back, add it to this list.
const TRACKS = [
  { key: 'US', label: 'US' },
];

const EMPTY_FORM = {
  onboarding_phone: '',
  helpline_phone: '',
  staff_site_url: '',
  timezone: 'America/New_York',
  tz_label: 'ET',
};

export default function TrackSettingsPanel() {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'super_admin'
    || (user?.additionalRoles || []).includes('super_admin');

  const [track, setTrack] = useState(TRACKS[0].key);
  const [forms, setForms] = useState({});
  const [original, setOriginal] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [testEmail, setTestEmail] = useState(user?.email || '');
  const [testSending, setTestSending] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/api/onboarding/system/track-settings');
      const map = {};
      for (const t of TRACKS) {
        map[t.key] = { ...EMPTY_FORM, ...(data.tracks?.[t.key] || {}) };
      }
      setForms(map);
      setOriginal(JSON.parse(JSON.stringify(map)));
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not load track settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  function update(field, value) {
    setForms(prev => ({ ...prev, [track]: { ...(prev[track] || EMPTY_FORM), [field]: value } }));
  }

  const current  = forms[track] || EMPTY_FORM;
  const baseline = original[track] || EMPTY_FORM;
  const dirty = Object.keys(EMPTY_FORM).some(k => (current[k] || '') !== (baseline[k] || ''));

  async function sendTest(key) {
    setError('');
    setToast('');
    setTestSending(key);
    try {
      await api.post('/api/onboarding/email-test-send', { key, to: testEmail });
      setToast(`Test "${TEST_TEMPLATES.find(t => t.key === key)?.label}" sent to ${testEmail}.`);
      setTimeout(() => setToast(''), 5000);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not send test email.');
    } finally {
      setTestSending(null);
    }
  }

  async function onSave() {
    setError('');
    setToast('');
    setSaving(true);
    try {
      const { data } = await api.patch(
        `/api/onboarding/system/track-settings/${encodeURIComponent(track)}`,
        current,
      );
      setOriginal(prev => ({ ...prev, [track]: { ...EMPTY_FORM, ...data.settings } }));
      setForms(prev =>    ({ ...prev, [track]: { ...EMPTY_FORM, ...data.settings } }));
      setToast(`Saved ${track} settings.`);
      setTimeout(() => setToast(''), 3000);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not save.');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="tsp-empty">
        <Loader2 size={18} className="spin" /> Loading track settings…
      </div>
    );
  }

  return (
    <div className="tsp">
      <header className="tsp-head">
        <div>
          <h3>Per-track onboarding settings</h3>
          <p className="tsp-sub">
            These values populate merge fields like <code>&#123;&#123;onboarding_phone&#125;&#125;</code>,
            <code>&#123;&#123;helpline_phone&#125;&#125;</code>, and <code>&#123;&#123;staff_site_url&#125;&#125;</code> in every email sent for a candidate on this track.
          </p>
        </div>
        {TRACKS.length > 1 && (
          <div className="tsp-tabs">
            {TRACKS.map(t => (
              <button
                key={t.key}
                type="button"
                className={track === t.key ? 'is-active' : ''}
                onClick={() => setTrack(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
      </header>

      {error && (
        <div className="onboarding-error" role="alert">
          <AlertTriangle size={13} /> {error}
        </div>
      )}
      {toast && (
        <div className="otpl-toast is-ok">
          <CheckCircle2 size={14} /> {toast}
        </div>
      )}

      <fieldset className="tsp-fields" disabled={!isSuperAdmin || saving}>
        <label>
          <span><Phone size={12} /> Onboarding phone</span>
          <input
            type="text"
            value={current.onboarding_phone || ''}
            onChange={e => update('onboarding_phone', e.target.value)}
            placeholder="e.g. 631-892-2004"
          />
          <small>Shown as the direct line for new hires. Leave blank to render as "reply to this email".</small>
        </label>

        <label>
          <span><LifeBuoy size={12} /> Helpline phone</span>
          <input
            type="text"
            value={current.helpline_phone || ''}
            onChange={e => update('helpline_phone', e.target.value)}
            placeholder="e.g. 631-600-1221"
          />
          <small>Operations helpline — shown in post-training emails.</small>
        </label>

        <label>
          <span><Globe size={12} /> Staff site URL</span>
          <input
            type="url"
            value={current.staff_site_url || ''}
            onChange={e => update('staff_site_url', e.target.value)}
            placeholder="https://www.ringsavvystaff.com"
          />
          <small>Must start with http:// or https://</small>
        </label>

        <label>
          <span><Clock size={12} /> Timezone (IANA)</span>
          <input
            type="text"
            value={current.timezone || ''}
            onChange={e => update('timezone', e.target.value)}
            placeholder="America/New_York"
          />
          <small>e.g. <code>America/New_York</code>. Determines how dates/times render in templates.</small>
        </label>

        <label>
          <span><Clock size={12} /> Timezone short label</span>
          <input
            type="text"
            value={current.tz_label || ''}
            onChange={e => update('tz_label', e.target.value)}
            placeholder="ET"
            maxLength={16}
          />
          <small>Shown next to times (e.g. <code>9:00 AM ET</code>).</small>
        </label>
      </fieldset>

      <footer className="tsp-footer">
        {!isSuperAdmin && (
          <div className="tsp-muted">
            Super admin role required to save changes.
          </div>
        )}
        <button
          type="button"
          className="onboarding-add"
          onClick={onSave}
          disabled={!isSuperAdmin || saving || !dirty}
        >
          {saving ? <><Loader2 size={13} className="spin" /> Saving…</> : <><Save size={13} /> Save {track} settings</>}
        </button>
      </footer>

      {isSuperAdmin && (
        <section className="tsp-tests">
          <h4><Mail size={13} /> Send test emails</h4>
          <p className="tsp-muted" style={{ flex: 'none' }}>
            Fires a real email to the address below using the current {track} settings and sample data.
            Subject is prefixed with [TEST] so inbox rules can filter it.
          </p>
          <label>
            <span>Send to</span>
            <input
              type="email"
              value={testEmail}
              onChange={e => setTestEmail(e.target.value)}
              placeholder="you@answeringlegal.com"
            />
          </label>
          <div className="tsp-test-buttons">
            {TEST_TEMPLATES.map(t => (
              <button
                key={t.key}
                type="button"
                className="onboarding-cancel"
                onClick={() => sendTest(t.key)}
                disabled={!testEmail || testSending !== null}
              >
                {testSending === t.key
                  ? <><Loader2 size={12} className="spin" /> Sending…</>
                  : <><Send size={12} /> {t.label}</>}
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
