// Shared date formatters for the Onboarding app.
// SQLite times come back as 'YYYY-MM-DD HH:MM:SS' in UTC; convert once, format
// against America/New_York for display.

const ET = 'America/New_York';

export function sqlToDate(sqlLike) {
  if (!sqlLike) return null;
  const s = String(sqlLike);
  // Already ISO-shaped?
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return new Date(s);
  return new Date(`${s.replace(' ', 'T')}Z`);
}

const RELATIVE_THRESHOLDS = [
  { ms: 60 * 1000,              label: 'just now' },
  { ms: 60 * 60 * 1000,         fn:    diff => `${Math.floor(diff / (60 * 1000))}m ago` },
  { ms: 24 * 60 * 60 * 1000,    fn:    diff => `${Math.floor(diff / (60 * 60 * 1000))}h ago` },
  { ms: 7 * 24 * 60 * 60 * 1000, fn:   diff => `${Math.floor(diff / (24 * 60 * 60 * 1000))}d ago` },
];

export function fmtRelative(sqlLike) {
  const d = sqlToDate(sqlLike);
  if (!d) return '';
  const diff = Date.now() - d.getTime();
  if (diff < 0) return 'in future';
  for (const t of RELATIVE_THRESHOLDS) {
    if (diff < t.ms) return t.fn ? t.fn(diff) : t.label;
  }
  return new Intl.DateTimeFormat('en-US', { timeZone: ET, month: 'short', day: 'numeric' }).format(d);
}

export function fmtAbsolute(sqlLike) {
  const d = sqlToDate(sqlLike);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: ET,
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(d) + ' ET';
}

export function fmtDay(sqlLike) {
  const d = sqlToDate(sqlLike);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: ET, weekday: 'short', month: 'short', day: 'numeric',
  }).format(d);
}

export function fmtDayTime(sqlLike) {
  const d = sqlToDate(sqlLike);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: ET, weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(d) + ' ET';
}

export function fmtTime(sqlLike) {
  const d = sqlToDate(sqlLike);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: ET, hour: 'numeric', minute: '2-digit',
  }).format(d) + ' ET';
}

export default {
  sqlToDate, fmtRelative, fmtAbsolute, fmtDay, fmtDayTime, fmtTime,
};
