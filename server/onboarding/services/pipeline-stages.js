// Config-driven pipeline stages. The canonical stage list is a database
// table; callers should always read from this service rather than any
// hard-coded array. Stage keys are stable and immutable; labels + behavior
// are editable from Settings → Pipeline.

const { db } = require('../db');

const ENTRY_MODALS   = new Set(['none', 'interview', 'training_day', 'qc_shifts', 'outcome', 'rejection']);
const SEND_MODES     = new Set(['auto', 'confirm', 'off']);
const VALID_TRACKS   = new Set(['all', 'US', 'TeamB']);

function listStages({ track, activeOnly = true } = {}) {
  const conditions = [];
  const params = [];
  if (activeOnly) conditions.push('active = 1');
  if (track)      { conditions.push('(track = ? OR track = \'all\')'); params.push(track); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return db.prepare(`
    SELECT id, key, label, sort_order AS "order", track, color, is_terminal,
           entry_modal, entry_template_key, send_mode, active,
           updated_by, updated_at
    FROM pipeline_stages
    ${where}
    ORDER BY sort_order ASC, id ASC
  `).all(...params).map(r => ({ ...r, is_terminal: Boolean(r.is_terminal), active: Boolean(r.active) }));
}

// Resolve the config for a single stage key, preferring a track-scoped row
// over 'all' when both exist. Falls back to a minimal shape so callers can
// still drop unknown stages without blowing up.
function getStage(key, { track = 'all' } = {}) {
  if (!key) return null;
  const rows = db.prepare(`
    SELECT id, key, label, sort_order AS "order", track, color, is_terminal,
           entry_modal, entry_template_key, send_mode, active
    FROM pipeline_stages
    WHERE key = ? AND (track = ? OR track = 'all') AND active = 1
    ORDER BY CASE WHEN track = ? THEN 0 ELSE 1 END, id ASC
    LIMIT 1
  `).all(key, track, track);
  const row = rows[0];
  if (!row) return null;
  return { ...row, is_terminal: Boolean(row.is_terminal), active: Boolean(row.active) };
}

function keyExists(key) {
  const row = db.prepare('SELECT 1 FROM pipeline_stages WHERE key = ? LIMIT 1').get(key);
  return Boolean(row);
}

function validatePatch(input) {
  const errors = [];
  if (input.key != null) {
    const k = String(input.key).trim();
    if (!k) errors.push('key cannot be empty');
    if (k.length > 48) errors.push('key must be <= 48 chars');
  }
  if (input.label != null) {
    const l = String(input.label).trim();
    if (!l) errors.push('label cannot be empty');
    if (l.length > 64) errors.push('label must be <= 64 chars');
  }
  if (input.track != null && !VALID_TRACKS.has(String(input.track))) {
    errors.push(`track must be one of: ${[...VALID_TRACKS].join(', ')}`);
  }
  if (input.color != null && !/^#[0-9a-fA-F]{6}$/.test(String(input.color))) {
    errors.push('color must be a #RRGGBB hex');
  }
  if (input.entry_modal != null && !ENTRY_MODALS.has(String(input.entry_modal))) {
    errors.push(`entry_modal must be one of: ${[...ENTRY_MODALS].join(', ')}`);
  }
  if (input.send_mode != null && !SEND_MODES.has(String(input.send_mode))) {
    errors.push(`send_mode must be one of: ${[...SEND_MODES].join(', ')}`);
  }
  return errors;
}

function createStage(input, user) {
  const errors = validatePatch(input);
  if (!input.key) errors.push('key required');
  if (!input.label) errors.push('label required');
  if (errors.length) { const e = new Error(errors.join(' · ')); e.code = 'invalid_input'; throw e; }
  const track = String(input.track || 'all');
  const existing = db.prepare('SELECT id FROM pipeline_stages WHERE key = ? AND track = ?').get(input.key, track);
  if (existing) { const e = new Error(`Stage "${input.key}" already exists for track "${track}"`); e.code = 'duplicate'; throw e; }
  const row = db.prepare(`
    INSERT INTO pipeline_stages
      (key, label, sort_order, track, color, is_terminal, entry_modal,
       entry_template_key, send_mode, active, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    String(input.key).trim(),
    String(input.label).trim(),
    Number(input.order || 0),
    track,
    input.color || '#6b7280',
    input.is_terminal ? 1 : 0,
    input.entry_modal || 'none',
    input.entry_template_key || null,
    input.send_mode || 'off',
    user,
  );
  return getStageById(row.lastInsertRowid);
}

function updateStage(id, patch, user) {
  const stage = getStageById(id);
  if (!stage) { const e = new Error('Stage not found'); e.code = 'not_found'; throw e; }
  const errors = validatePatch(patch);
  if (errors.length) { const e = new Error(errors.join(' · ')); e.code = 'invalid_input'; throw e; }

  // Key changes are dangerous — reject if any candidates reference the current key
  if (patch.key && patch.key !== stage.key) {
    const inUse = db.prepare('SELECT COUNT(*) AS n FROM candidates WHERE stage = ?').get(stage.key);
    if (inUse.n > 0) {
      const e = new Error(`Cannot rename key: ${inUse.n} candidate${inUse.n === 1 ? '' : 's'} reference "${stage.key}"`);
      e.code = 'key_in_use';
      throw e;
    }
  }

  const fields = [];
  const params = [];
  const cols = ['key', 'label', 'sort_order', 'track', 'color', 'is_terminal',
                'entry_modal', 'entry_template_key', 'send_mode', 'active'];
  const colMap = { order: 'sort_order' };
  for (const [k, v] of Object.entries(patch)) {
    const col = colMap[k] || k;
    if (!cols.includes(col)) continue;
    let value = v;
    if (col === 'is_terminal' || col === 'active') value = v ? 1 : 0;
    if (col === 'sort_order') value = Number(v);
    fields.push(`${col} = ?`);
    params.push(value);
  }
  if (!fields.length) return stage;
  fields.push('updated_by = ?', "updated_at = datetime('now')");
  params.push(user, id);
  db.prepare(`UPDATE pipeline_stages SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  return getStageById(id);
}

function deactivateStage(id) {
  const stage = getStageById(id);
  if (!stage) { const e = new Error('Stage not found'); e.code = 'not_found'; throw e; }
  const inUse = db.prepare('SELECT COUNT(*) AS n FROM candidates WHERE stage = ?').get(stage.key);
  if (inUse.n > 0) {
    const e = new Error(`Cannot deactivate: ${inUse.n} candidate${inUse.n === 1 ? '' : 's'} currently in "${stage.label}"`);
    e.code = 'stage_in_use';
    throw e;
  }
  db.prepare("UPDATE pipeline_stages SET active = 0, updated_at = datetime('now') WHERE id = ?").run(id);
}

function reorder(orderedIds, user) {
  if (!Array.isArray(orderedIds)) throw new Error('orderedIds must be an array');
  const tx = db.transaction((ids) => {
    for (let i = 0; i < ids.length; i++) {
      db.prepare("UPDATE pipeline_stages SET sort_order = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run((i + 1) * 10, user, Number(ids[i]));
    }
  });
  tx(orderedIds);
}

function getStageById(id) {
  const row = db.prepare(`
    SELECT id, key, label, sort_order AS "order", track, color, is_terminal,
           entry_modal, entry_template_key, send_mode, active,
           updated_by, updated_at
    FROM pipeline_stages WHERE id = ?
  `).get(id);
  if (!row) return null;
  return { ...row, is_terminal: Boolean(row.is_terminal), active: Boolean(row.active) };
}

module.exports = {
  listStages, getStage, getStageById,
  createStage, updateStage, deactivateStage, reorder,
  keyExists,
  ENTRY_MODALS, SEND_MODES, VALID_TRACKS,
};
