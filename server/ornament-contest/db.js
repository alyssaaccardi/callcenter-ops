// Ornament Contest — SQLite data layer.
// Separate DB file so the contest can be archived or dropped independently.

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.ORNAMENT_CONTEST_DB_PATH
  || path.join(__dirname, '..', '..', 'ornament-contest.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS ornaments (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  photo_url TEXT NOT NULL,
  video_url TEXT,
  has_sound INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ballots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voter_name TEXT NOT NULL,
  voter_email TEXT NOT NULL,
  email_normalized TEXT NOT NULL UNIQUE,
  first_pick_id INTEGER NOT NULL REFERENCES ornaments(id),
  second_pick_id INTEGER NOT NULL REFERENCES ornaments(id),
  third_pick_id INTEGER NOT NULL REFERENCES ornaments(id),
  status TEXT NOT NULL DEFAULT 'pending',
  verify_code_hash TEXT,
  verify_expires_at TEXT,
  verify_attempts INTEGER NOT NULL DEFAULT 0,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_ballots_status ON ballots(status);
CREATE INDEX IF NOT EXISTS idx_ballots_created ON ballots(created_at);
CREATE INDEX IF NOT EXISTS idx_ballots_ip ON ballots(ip);

CREATE TABLE IF NOT EXISTS contest_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  voting_open INTEGER NOT NULL DEFAULT 1,
  closes_at TEXT
);

INSERT OR IGNORE INTO contest_settings (id, voting_open, closes_at) VALUES (1, 1, NULL);

CREATE TABLE IF NOT EXISTS code_send_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_normalized TEXT NOT NULL,
  ip TEXT,
  sent_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_code_send_email ON code_send_log(email_normalized, sent_at);
CREATE INDEX IF NOT EXISTS idx_code_send_ip ON code_send_log(ip, sent_at);
`);

// Seed ornaments from the bundled JSON once. Idempotent: existing rows keep
// their current fields except photo/video URLs, which stay in lockstep with
// the on-disk assets.
function seedOrnaments() {
  const seedPath = path.join(__dirname, '..', '..', 'public', 'ornament-contest-assets', 'ornaments.json');
  if (!fs.existsSync(seedPath)) {
    console.warn('[ornament-contest] seed file missing:', seedPath);
    return;
  }
  const data = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  const upsert = db.prepare(`
    INSERT INTO ornaments (id, slug, name, photo_url, video_url, has_sound, active, sort_order)
    VALUES (@id, @slug, @name, @photo_url, @video_url, @has_sound, 1, @sort_order)
    ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug,
      name = excluded.name,
      photo_url = excluded.photo_url,
      video_url = excluded.video_url,
      has_sound = excluded.has_sound,
      sort_order = excluded.sort_order
  `);
  const tx = db.transaction((rows) => {
    for (const r of rows) upsert.run(r);
  });
  tx(data.map((o, i) => ({
    id: o.id,
    slug: o.slug,
    name: o.name,
    photo_url: `/ornament-contest-assets/${o.photo}`,
    video_url: o.video ? `/ornament-contest-assets/${o.video}` : null,
    has_sound: o.hasSound ? 1 : 0,
    sort_order: i + 1,
  })));
}

seedOrnaments();

module.exports = { db, seedOrnaments };
