# Onboarding App — Deployment Runbook

This is the end-to-end runbook for deploying, verifying, and rolling back the
Onboarding sub-app on the prod VPS.

Prod host: `root@165.22.11.251`, PM2 process name `ccops`, repo at
`/opt/ccops`, URL `https://ops.answeringlegal.com`.

## 1. Prod `.env` additions

All vars live in `/opt/ccops/.env`. If a var is already set from an earlier
phase, leave it alone.

```ini
# ─── Google / Gmail OAuth ───────────────────────────────────────────────
# Reuse the existing CCOB Web client. Only these two are new per onboarding:
ONBOARDING_SHARED_MAILBOX=recruiting@answeringlegal.com
ONBOARDING_GMAIL_CALLBACK_URL=https://ops.answeringlegal.com/api/onboarding/gmail/callback
# 32-byte hex, generated ON the box (never transit through chat):
#   openssl rand -hex 32
ONBOARDING_TOKEN_ENCRYPTION_KEY=<64-hex-chars>

# ─── Shared Calendar ────────────────────────────────────────────────────
ONBOARDING_CALENDAR_ID=answeringlegal.com_343f4o4tcusdj29ci7b28g3slk@group.calendar.google.com

# ─── Base URL for applicant-facing links ────────────────────────────────
ONBOARDING_APP_BASE_URL=https://ops.answeringlegal.com

# ─── Thresholds (optional; defaults shown) ──────────────────────────────
ONBOARDING_FOLLOWUP_THRESHOLD=3
ONBOARDING_UNRESPONSIVE_DAYS=3
ONBOARDING_APPLY_EXPIRY_DAYS=14

# ─── Jobs (prod must be true; dev should be false) ──────────────────────
ONBOARDING_JOBS_ENABLED=true

# ─── Alerts / Slack (optional) ──────────────────────────────────────────
SLACK_ONBOARDING_URL=   # leave blank to skip Slack alerts

# ─── DB path (only set if separating envs on one box) ───────────────────
ONBOARDING_DB_PATH=/opt/ccops/onboarding.db

# ─── Dev-only. Never set on prod. ───────────────────────────────────────
# ONBOARDING_DEV_EMAIL_OVERRIDE=
```

**iDrive e2 vars** (`IDRIVE_E2_*`) are already in prod `.env` from the call
recording archive — no changes.

## 2. Dev `.env` differences

Keep these different from prod:

```ini
ONBOARDING_JOBS_ENABLED=false          # NO auto emails or stage moves in dev
ONBOARDING_DEV_EMAIL_OVERRIDE=you@me.com  # every outbound mail goes here
ONBOARDING_DB_PATH=~/callcenter-ops/onboarding.db  # separate from prod file
ONBOARDING_GMAIL_CALLBACK_URL=http://localhost:3001/api/onboarding/gmail/callback
```

Jobs-off state shows a yellow "DEV — automations off" banner in the Onboarding
UI, and every outbound send is redirected with subject prefix
`[DEV → original@candidate.tld]`.

## 3. Build + commit + deploy (standard flow)

From a clean working tree on your local:

```bash
# 1) rebuild client — committed in-repo
cd ~/callcenter-ops
npm run build

# 2) stage + commit
git add -A
git commit -m "Onboarding: <short summary>"

# 3) push
git push origin main

# 4) deploy to prod
ssh root@165.22.11.251 \
  "cd /opt/ccops && git pull origin main && npm install --production --no-audit --no-fund && pm2 restart ccops --update-env"

# 5) verify (wait ~5 sec)
ssh root@165.22.11.251 "pm2 list | grep ccops"
```

## 4. Post-deploy verification (every deploy)

### a) Service is up

```bash
ssh root@165.22.11.251 "pm2 list | grep ccops && pm2 logs ccops --lines 20 --nostream | grep -E 'started|error' | tail"
```

Expect `status: online`, `[gmail] sync loop started`, `[reminders] loop
started` (prod) or `loop NOT STARTED` (dev).

### b) Pre-flight check (run as super_admin)

**CLI** (requires prod `.env` loaded):
```bash
ssh root@165.22.11.251 "cd /opt/ccops && npm run onboarding:check"
```

**UI**: go to Onboarding → Settings → Pre-flight tab, click Refresh.
Both are the same check. Expect `10/10 green`.

The 10 items checked:
1. Required env vars present
2. Encryption key valid (AES-256-GCM round-trip)
3. Gmail connected + account matches `ONBOARDING_SHARED_MAILBOX`
4. Sync healthy (no auth error, recent last_sync_at)
5. Calendar writer access on `ONBOARDING_CALENDAR_ID`
6. S3 write test on iDrive e2 bucket
7. Nightly backup last run `ok` within ~24h
8. All templates render cleanly with sample merge data
9. SSE broadcast reachable
10. Scheduled jobs flag (informational — green when on)

### c) Connect shared mailbox (first-time only / after token revoke)

1. Open `https://ops.answeringlegal.com/` in an incognito window
2. Sign in as the shared mailbox Google account (`recruiting@…`) — **not**
   your personal account
3. Navigate: Onboarding → Inbox → Connect shared mailbox
4. Grant all requested scopes
5. Verify inbox threads start appearing within 60s

### d) Smoke-test a candidate flow

See the Dry-Run Journey below.

## 5. Rollback

If the deploy introduces a crash loop or a data issue:

```bash
# 1) pick the last known-good commit
ssh root@165.22.11.251 "cd /opt/ccops && git log --oneline -10"

# 2) hard-reset prod to it
ssh root@165.22.11.251 "cd /opt/ccops && git reset --hard <sha> && pm2 restart ccops"
```

Schema migrations in `server/onboarding/db.js` are additive — never destructive
— so rolling the code back without rolling the DB is safe. If you need to
restore data: backups live in `onboarding/backups/onboarding-YYYY-MM-...db` on
iDrive e2 (last 30 days, SQLite `.backup()` format).

## 6. Dry-Run Journey (one full happy path, use your personal email)

Create a demo candidate and walk them through every stage on prod. Verify each
checkpoint. All checkpoints must be green.

Run `npm run onboarding:check` BEFORE starting, confirm 10/10 green.

| Step | Action | Expected |
|---|---|---|
| 0 | `npm run onboarding:check` | 10/10 green |
| 1 | Onboarding → Add candidate: name "Test Dryrun", email `you@personal.com`, phone, track US, position Telephone Operator | Card in **New** column |
| 2 | Open candidate drawer → upload a dummy PDF resume via Create Candidate modal | Green "Resume" chip on card |
| 3 | Drag card to **Call for Interview** → Log call → outcome "Spoke - scheduling" + note | Call attempt count = 1 on card |
| 4 | Drag card to **Interview Set** → fill interview modal (date tomorrow 2pm, 30 min, interviewer = you, invite candidate ON) → preview email → Confirm & Send | Green banner "Interview scheduled", real Meet link, email arrives in personal inbox from `recruiting@…`, calendar event on shared calendar |
| 5 | Open the test application link from drawer's Application section OR copy the token and visit `/apply/<token>` | Prefilled form renders, no login prompt |
| 6 | Fill and submit the public form (answer work_auth=Yes, 18+=Yes, truthful=Yes, signature) | "Application received" page; card gets green "Application ✓" badge; `application_received` email arrives |
| 7 | Open drawer → Application section shows all answers, Print button works | Print dialog opens, hides chrome |
| 8 | Drag card from Interview Set to any other column → Outcome modal appears → pick Passed | Card moves to **Interview Passed** |
| 9 | Drag card to **Training Scheduled** → Training Session modal → create session: "US Telephone Operator Jan Week 1", start date in 3 days, 5 days, 9am–12pm ET, trainer = you, capacity 10, notes | Session created, calendar event visible on shared calendar, `training_scheduled` email arrives with Meet link |
| 10 | Navigate to Training tab → session appears in Upcoming | Capacity shows 1/10 |
| 11 | Open session detail → mark Day 1 present on roster → add notes | Attendance JSON updated (verify via activity log) |
| 12 | Click Mark completed on the trainee row | Card moves to **Training Completed** |
| 13 | Drag card to **Hired** → `hired_welcome` confirm modal → send | Card lifecycle = hired, hire_date stamped, email arrives |
| 14 | Open drawer → Mark Active | Lifecycle = active |
| 15 | Open drawer → Separate → Separation modal → type "voluntary", rehire eligible "yes", notes | Lifecycle = separated, separation_date stamped |
| 16 | Go to People tab → filter lifecycle = separated → candidate appears | Row shows their separation reason + rehire eligibility |
| 17 | Open the inbox thread the candidate replied to during step 6 (if any) | Thread is linked to the candidate (via `+c{id}` tagging), message count > 0, "Sent by alyssa" chip on outbound replies |

If any checkpoint fails, note the step number, the stage change in
activity_log, and the Gmail/Calendar API error in PM2 logs (`pm2 logs ccops
--lines 100`). Fix before deploy to live recruiting use.

## 7. Day-to-day admin

- **Grant onboarding role to a new user**: Onboarding → Settings → Users →
  search by email → Grant. Logged in activity_log.
- **Edit email copy**: Settings → Templates → pick template → edit → Send
  test to me → Save (auto-versions, restorable).
- **Change a trigger from confirm to auto**: Settings → Triggers → change
  mode dropdown. Changes are immediate.
- **Reprioritize application sections**: Settings → Application forms →
  select the US / Telephone Operator form → up/down arrows → Save.

## 8. iDrive e2 IAM policy for Onboarding uploads + backups

Pre-flight checks `S3 write test` and `Nightly backup` fail with "Access
Denied" when the IAM key scoped to `IDRIVE_E2_ACCESS_KEY_ID` doesn't have
`PutObject` + `DeleteObject` on the bucket under `onboarding/*`.

### Two fixes — pick one

**Option A — fix the IAM policy (recommended if you have console access):**

Attach this policy to the IAM user in iDrive e2 → Access Keys → Edit
permissions (JSON):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "OnboardingReadWrite",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:DeleteObject",
        "s3:ListBucket"
      ],
      "Resource": [
        "arn:aws:s3:::YOUR_BUCKET",
        "arn:aws:s3:::YOUR_BUCKET/onboarding/*"
      ]
    }
  ]
}
```

Replace `YOUR_BUCKET` with the value of `IDRIVE_E2_BUCKET` in prod `.env`.
Save, then re-run pre-flight — both checks flip green within seconds.

**Option B — repoint onboarding at a bucket/prefix the key already writes to:**

If broadening the IAM policy isn't possible, override just the onboarding
storage location in prod `.env`:

```ini
# Either or both; omit to inherit from IDRIVE_E2_*
ONBOARDING_S3_BUCKET=some-other-bucket            # defaults to IDRIVE_E2_BUCKET
ONBOARDING_S3_ROOT_PREFIX=call-recordings/onboarding/  # defaults to 'onboarding/'
```

`resume-storage.js`, `backup.js`, and the public application upload route
all read from these with `IDRIVE_E2_*` as the fallback. The sub-paths under
root (`resumes/`, `backups/`, `applications/`) are preserved. Preflight
tests the actual bucket+prefix in use and reports it in the detail line.

**Option C — dedicated onboarding IAM key** (if you want strict separation
and don't want to change the bucket). Create a new IAM user scoped to the
Option A policy, then add overriding env vars to prod `.env`:

```ini
# Dedicated onboarding IAM key
IDRIVE_E2_ACCESS_KEY_ID=<new-key>
IDRIVE_E2_SECRET_ACCESS_KEY=<new-secret>
```

## 9. Known deferrals

- No visible rich-text WYSIWYG in template editor (plain textarea, HTML
  allowed). Preview renders what candidates will see.
- No admin UI yet for the candidate-side form Preview — use the actual
  `/apply/<token>` URL with a throwaway candidate.
- Retention/archiving cron is seeded off (`retention_months = 0`); enable
  via API PATCH when you have a policy.
