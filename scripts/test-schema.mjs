// Exercises supabase/schema.sql end-to-end inside PGlite (an in-process
// Postgres) — no Supabase project needed. Loads the schema, seeds a small team,
// walks a task through the approval workflow and calls every aggregate RPC.
// Any SQL syntax/semantic error surfaces here before it can reach production.
//   npm run test-schema
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

const db = new PGlite({ extensions: { pg_trgm, pgcrypto } });
const ok = (s) => console.log(`  ✓ ${s}`);
const fail = (s) => {
  console.error(`  ✗ ${s}`);
  process.exitCode = 1;
};
const assert = (cond, msg) => (cond ? ok(msg) : fail(msg));

// Supabase has these roles; PGlite doesn't — create them so the lockdown
// section (REVOKE … FROM anon, authenticated) runs exactly as in production.
await db.exec("create role anon; create role authenticated; create role service_role;");

console.log("\n— schema.sql —");
const schema = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
await db.exec(schema);
ok("loaded without errors");
// Re-run to prove idempotence (every statement is IF NOT EXISTS / OR REPLACE).
await db.exec(schema);
ok("re-ran cleanly (idempotent)");

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const json = async (sql, params) => {
  const row = await one(sql, params);
  const v = row[Object.keys(row)[0]];
  return typeof v === "string" ? JSON.parse(v) : v;
};

console.log("\n— seed —");
const admin = await one(
  "insert into users (email, password_hash, role, first_name, last_name, department) values ('admin@x.com','h','admin','Asha','Patel','management') returning id"
);
const dev = await one(
  "insert into users (email, password_hash, role, first_name, last_name, department, color) values ('dev@x.com','h','member','Rahul','Shah','android','#0ea5e9') returning id"
);
const qa = await one(
  "insert into users (email, password_hash, role, first_name, department) values ('qa@x.com','h','member','Meera','qa') returning id"
);
const app = await one(
  "insert into apps (name, has_android, has_ios, android_package, created_by) values ('SwapMyFace', true, true, 'com.example.swap', $1) returning id",
  [admin.id]
);
await db.query("insert into app_members (app_id, user_id, app_role) values ($1,$2,'developer'), ($1,$3,'qa')", [app.id, dev.id, qa.id]);
const rel = await one(
  "insert into releases (app_id, platform, version_name, build_number, status, planned_date, created_by) values ($1,'android','2.4.0','240','testing', current_date + 3, $2) returning id",
  [app.id, admin.id]
);
const t1 = await one(
  "insert into tasks (app_id, platform, title, description, type, priority, due_date, created_by, labels) values ($1,'android','Fix crash on share sheet','Repro: tap share twice','bug','high', current_date + 2, $2, array['crash','p1']) returning id, number",
  [app.id, dev.id]
);
await db.query("insert into task_targets (task_id, app_id, platform, release_id) values ($1,$2,'android',$3)", [t1.id, app.id, rel.id]);
const t2 = await one(
  "insert into tasks (title, type, priority, created_by) values ('Prepare Q4 marketing deck','marketing','medium',$1) returning id, number",
  [admin.id]
);
await db.query("insert into task_assignees (task_id, user_id, assigned_by) values ($1,$2,$3), ($4,$3,$3)", [t1.id, dev.id, admin.id, t2.id]);
assert(t1.number === 1 && t2.number === 2, `task numbers are sequential (T-${t1.number}, T-${t2.number})`);
const rev0 = await json("select value from app_settings where key = 'rev'");
assert(rev0 > 0, `rev counter bumped by triggers (rev=${rev0})`);
// A string-valued counter (as a careless manual edit could leave it) must not block writes.
await db.query("update app_settings set value = '\"7\"'::jsonb where key = 'rev'");
await db.query("update tasks set priority = 'low' where id = $1", [t2.id]);
assert((await json("select value from app_settings where key = 'rev'")) === 8, "rev trigger tolerates a string-valued counter");
// 022: what a screen paints moves the counter; sign-ins and preferences do not.
await db.query("update users set last_login_at = now(), prefs = '{\"x\":1}'::jsonb where id = $1", [dev.id]);
assert((await json("select value from app_settings where key = 'rev'")) === 8, "a sign-in / preference change leaves the counter alone (022)");
await db.query("update users set title = 'Senior Developer' where id = $1", [dev.id]);
assert((await json("select value from app_settings where key = 'rev'")) === 9, "a changed title moves the counter (022)");
await db.query("update app_settings set value = '{\"mode\":\"always\"}'::jsonb where key = 'approval_policy'");
assert((await json("select value from app_settings where key = 'rev'")) === 10, "a settings change moves the counter once, without re-triggering itself (022)");
await db.query("update app_settings set value = '{\"mode\":\"done_only\"}'::jsonb where key = 'approval_policy'");

console.log("\n— workflow —");
// member starts work
let r = await one("select * from task_apply_status($1,'in_progress',$2,'change',null,null)", [t1.id, dev.id]);
assert(r.status === "in_progress" && r.started_at, "todo → in_progress sets started_at");
// pretend 2 hours passed in progress
await db.query("update tasks set status_since = now() - interval '2 hours', started_at = now() - interval '2 hours' where id = $1", [t1.id]);
// member requests done
r = await one("select * from task_request_status($1,'done',$2,'Tested on Pixel 7')", [t1.id, dev.id]);
assert(r.requested_status === "done" && r.status === "in_progress", "request parks requested_status without changing status");
// admin rejects
r = await one("select * from task_clear_request($1,$2,'reject','Also test on Android 10')", [t1.id, admin.id]);
assert(r.requested_status === null && r.status === "in_progress", "reject clears the request");
// member requests again, admin approves (back-dated to request time)
await db.query("update tasks set status_since = now() - interval '3 hours' where id = $1", [t1.id]);
const since = (await one("select status_since from tasks where id = $1", [t1.id])).status_since;
r = await one("select * from task_request_status($1,'done',$2,null)", [t1.id, dev.id]);
const requestedAt = r.requested_at;
// the admin approves an hour later: that hour is review time, not work (026)
await db.query("update tasks set requested_at = requested_at - interval '1 hour' where id = $1", [t1.id]);
const reqAt = (await one("select requested_at from tasks where id = $1", [t1.id])).requested_at;
r = await one("select * from task_apply_status($1,'done',$2,'approve','LGTM',$3)", [t1.id, admin.id, reqAt]);
assert(r.status === "done" && r.completed_at && r.approved_at && r.approved_by === admin.id, "approve applies done + approved_by");
const expectActive = Number((await one("select work_seconds($1::timestamptz, $2::timestamptz) as s", [since, reqAt])).s);
assert(requestedAt && Number(r.active_seconds) === expectActive, `approval banks WORKING time up to the request (${r.active_seconds}s = ${expectActive}s)`);
// reopen clears completion
r = await one("select * from task_apply_status($1,'todo',$2,'change','reopened',null)", [t1.id, admin.id]);
assert(r.completed_at === null && r.approved_at === null, "reopen clears completed/approved");
r = await one("select * from task_apply_status($1,'done',$2,'change',null,null)", [t1.id, admin.id]);
assert(r.status === "done", "direct done by admin");
const log = await db.query("select kind, from_status, to_status from task_status_log where task_id = $1 order by created_at", [t1.id]);
assert(log.rows.length === 7, `status log has ${log.rows.length} entries (expected 7)`);
try {
  await one("select * from task_apply_status(gen_random_uuid(),'done',$1,'change',null,null)", [admin.id]);
  fail("unknown task should raise");
} catch (e) {
  assert(/task not found/.test(String(e.message)), "unknown task raises 'task not found'");
}

try {
  await one("select * from task_clear_request($1,$2,'reject',null)", [t1.id, admin.id]);
  fail("reject without a pending request should raise");
} catch (e) {
  assert(/no pending request/.test(String(e.message)), "task_clear_request refuses when nothing is pending (023)");
}
await one("select * from task_request_status($1,'done',$2,null)", [t1.id, dev.id]);
try {
  await one("select * from task_request_status($1,'done',$2,null)", [t1.id, dev.id]);
  fail("the same request twice should raise");
} catch (e) {
  assert(/already requested/.test(String(e.message)), "task_request_status refuses a duplicate request (023)");
}
await one("select * from task_clear_request($1,$2,'withdraw',null)", [t1.id, dev.id]);

console.log("\n— RPCs —");
const card = await json("select task_card(t) from tasks t where t.id = $1", [t1.id]);
assert(card.number === 1 && card.assignees.length === 1 && card.app.name === "SwapMyFace" && card.release === undefined, "task_card embeds app/assignees (no dead release key, 023)");
assert(card.targets.length === 1 && card.targets[0].platform === "android" && card.targets[0].release.version_name === "2.4.0" && card.release_progress.total === 1 && card.release_progress.released === 0, "task_card: targets carry the release with progress");
assert(JSON.stringify(await json("select app_ids from tasks where id = $1", [t1.id])) === JSON.stringify([app.id]), "tasks.app_ids kept by the statement-level trigger (023)");
assert(Array.isArray(card.labels) && card.labels[0] === "crash", "task_card labels as JSON array");

const dash = await json("select dashboard_pack($1, true)", [admin.id]);
assert(dash.counts.team_done_week >= 1 && dash.counts.team_open === 1, `dashboard_pack counts (open=${dash.counts.team_open}, done_week=${dash.counts.team_done_week})`);
assert(dash.my_tasks.length === 1 && dash.my_tasks[0].number === 2, "dashboard_pack my_tasks (admin owns T-2)");
assert(dash.releases.length === 1 && dash.releases[0].version_name === "2.4.0", "dashboard_pack releases");
const dashDev = await json("select dashboard_pack($1, false)", [dev.id]);
assert(dashDev.approvals.length === 0 && dashDev.counts.my_done_week === 1, "dashboard_pack for a member");

const apps = await json("select apps_overview()");
assert(apps.length === 1 && apps[0].members.length === 2 && apps[0].next_release.version_name === "2.4.0", "apps_overview members + next_release");

const team = await json("select team_overview()");
assert(team.length === 3 && team.find((u) => u.id === dev.id).done_week === 1, "team_overview per-person counts");

// Meetings: last week's meeting, then this week's. T-2 was created before
// last week's meeting → it is carried once; T-1 is done this week.
await db.query("update tasks set created_at = now() - interval '10 days' where id = $1", [t2.id]);
// T-2 is a general task: it reaches the weekly meetings only because it is attached to their series.
const weekly = await one("insert into meeting_series (name) values ('Weekly test series') returning id");
await db.query("update tasks set series_id = $1 where id = $2", [weekly.id, t2.id]);
const m1 = await one("insert into meetings (title, held_at, status, series_id, created_by) values ('Weekly sync', now() - interval '7 days', 'finalized', $1, $2) returning id", [weekly.id, admin.id]);
const m2 = await one("insert into meetings (title, held_at, series_id, created_by) values ('Weekly sync', now(), $1, $2) returning id", [weekly.id, admin.id]);
await db.query("insert into meeting_notes (meeting_id, task_id, kind, body, link_url, link_label, created_by) values ($1,$2,'blocker','Waiting on content from marketing','https://example.com/finding','Crash report',$3)", [m2.id, t2.id, admin.id]);
try {
  await db.query("insert into meeting_notes (meeting_id, kind, body, link_url) values ($1,'note','x','ftp://nope')", [m2.id]);
  fail("a non-http note link should be rejected");
} catch (e) {
  assert(/link_url|check/i.test(String(e.message)), "meeting_notes.link_url must be http(s) (018)");
}
const pack = await json("select meeting_pack($1)", [m2.id]);
assert(pack.done.length === 1 && pack.done[0].number === 1, "meeting_pack: done this week");
assert(pack.carried.length === 1 && pack.pending.find((t) => t.id === pack.carried[0])?.number === 2 && pack.pending.find((t) => t.id === pack.carried[0])?.carry === 1, "meeting_pack: T-2 carried forward once (ids, 023)");
assert(pack.on_hold === undefined && Array.isArray(pack.overdue) && pack.overdue.every((x) => typeof x === "string"), "meeting_pack: overdue/new/carried are id lists, on_hold gone (023)");
assert(pack.new.length === 0 && pack.pending.length === 1, "meeting_pack: pending/new split");
assert(pack.notes.length === 1 && pack.notes[0].task.number === 2, "meeting_pack: notes joined to tasks");
assert(pack.notes[0].link_url === "https://example.com/finding" && pack.notes[0].link_label === "Crash report", "meeting_pack: notes carry their link (018)");
// 021: people of a series, and the closing rule
await db.query("insert into meeting_series_members (series_id, user_id, added_by) values ($1,$2,$3)", [weekly.id, dev.id, admin.id]);
assert((await db.query("select count(*)::int as n from meeting_series_members where series_id = $1 and user_id = $2", [weekly.id, dev.id])).rows[0].n === 1, "meeting_series_members: a person added to a series (021)");
try {
  await db.query("insert into meeting_series_members (series_id, user_id) values ($1,$2)", [weekly.id, dev.id]);
  fail("the same person twice in a series should be rejected");
} catch (e) {
  assert(/duplicate|unique|primary/i.test(String(e.message)), "meeting_series_members: one row per person (021)");
}
assert((await db.query("select auto_close from meeting_series where id = $1", [weekly.id])).rows[0].auto_close === true, "meeting_series.auto_close defaults to true (021)");
assert((await db.query("select auto_close from meetings where id = $1", [m2.id])).rows[0].auto_close === null, "meetings.auto_close defaults to null = follow the series (021)");
await db.query("delete from meeting_series_members where series_id = $1 and user_id = $2", [weekly.id, dev.id]);
// 019: recordings live on the meeting; shares are one row per e-mail.
const recRow = await one("insert into meeting_recordings (meeting_id, name, size_bytes, duration_sec, status, drive_file_id, recorded_by) values ($1,'Weekly sync.webm',4200000,95,'ready','drive-file-1',$2) returning id, status", [m2.id, admin.id]);
assert(recRow.status === "ready", "meeting_recordings: row stored (019)");
await db.query("insert into recording_shares (recording_id, email, permission_id, shared_by) values ($1,'guest@example.com','perm-1',$2)", [recRow.id, admin.id]);
try {
  await db.query("insert into recording_shares (recording_id, email, shared_by) values ($1,'guest@example.com',$2)", [recRow.id, admin.id]);
  fail("the same e-mail twice on one recording should be rejected");
} catch (e) {
  assert(/unique|duplicate/i.test(String(e.message)), "recording_shares: one row per e-mail (019)");
}
try {
  await db.query("insert into meeting_recordings (meeting_id, name, status) values ($1,'x','done')", [m2.id]);
  fail("an unknown recording status should be rejected");
} catch (e) {
  assert(/check|status/i.test(String(e.message)), "meeting_recordings: status is uploading/ready/failed (019)");
}
const m3 = await one("insert into meetings (title, held_at, created_by) values ('Throwaway', now(), $1) returning id", [admin.id]);
await db.query("insert into meeting_recordings (meeting_id, name, status) values ($1,'gone.webm','failed')", [m3.id]);
await db.query("delete from meetings where id = $1", [m3.id]);
assert((await db.query("select count(*)::int as n from meeting_recordings where meeting_id = $1", [m3.id])).rows[0].n === 0, "meeting_recordings: cascade with the meeting (019)");
await db.query("delete from meeting_recordings where id = $1", [recRow.id]);
assert(pack.people.find((p) => p.id === dev.id).done === 1, "meeting_pack: per-person done");
const packDev = await json("select meeting_pack($1, $2)", [m2.id, dev.id]);
assert(packDev.people.length === 0 && packDev.approvals.length === 0 && packDev.done.length === 1 && packDev.pending.every((t) => t.number !== 2), "meeting_pack(p_user): a member's view — no workload, no approvals, only their tasks (023)");
const ids = (await db.query("select meeting_task_ids($1) as id", [m2.id])).rows.map((r) => r.id);
assert(ids.includes(t1.id) && ids.includes(t2.id), "meeting_task_ids: the agenda's ids without cards (023)");
assert((await json("select cron_lease('t', 60)")) === true && (await json("select cron_lease('t', 60)")) === false, "cron_lease: one run at a time (023)");
await db.query("update users set prefs = '{}'::jsonb where id = $1", [dev.id]);
await db.query("select prefs_merge($1, '{\"a\":1}'::jsonb)", [dev.id]);
await db.query("select prefs_merge($1, '{\"b\":\"x\"}'::jsonb)", [dev.id]);
assert(JSON.stringify(await json("select prefs from users where id = $1", [dev.id])) === JSON.stringify({ a: 1, b: "x" }), "prefs_merge composes keys (023)");
await db.query("select prefs_merge($1, '{\"a\":null}'::jsonb)", [dev.id]);
assert((await json("select user_delete_guarded($1)", [admin.id])) === false, "user_delete_guarded keeps the last active admin (023)");
for (let i = 0; i < 25; i++) await db.query("insert into task_attachments (task_id, uploaded_by, file_name, mime, size_bytes, storage_path) values ($1,$2,'f.png','image/png',1,$3)", [t2.id, admin.id, "k" + i]);
try {
  await db.query("insert into task_attachments (task_id, uploaded_by, file_name, mime, size_bytes, storage_path) values ($1,$2,'f.png','image/png',1,'k25')", [t2.id, admin.id]);
  fail("the 26th attachment should be refused");
} catch (e) {
  assert(/attachment limit/.test(String(e.message)), "task_attachments_cap refuses the 26th file (023)");
}
await db.query("delete from task_attachments where task_id = $1", [t2.id]);
assert(JSON.stringify(await json("select prefs from users where id = $1", [dev.id])) === JSON.stringify({ b: "x" }), "prefs_merge removes a null key (023)");
assert(pack.releases.length === 1 && pack.releases[0].tasks.length === 1 && pack.releases[0].tasks[0].number === 1, "meeting_pack: upcoming release listed with its tasks");
// As of last week's (finalized) meeting only T-2 existed, it was pending and
// had been through no earlier meeting; T-1 was created this week.
const packOld = await json("select meeting_pack($1)", [m1.id]);
assert(packOld.pending.length === 1 && packOld.pending[0].number === 2 && packOld.pending[0].carry === 0 && packOld.done.length === 0,
  "meeting_pack (finalized, as-of its time): only T-2 pending, carry 0, nothing done");

// Series: a second series' meeting the day before must NOT shorten the weekly
// window, and carry-forward counts only meetings of the same series. A task
// pinned to a scoped meeting shows up even though its app is out of scope.
const ser = await one("insert into meeting_series (name) values ('Release review') returning id");
const other = await one("insert into meetings (title, held_at, series_id, app_ids, created_by) values ('Review', now() - interval '1 day', $1, '{}', $2) returning id", [ser.id, admin.id]);
const packSame = await json("select meeting_pack($1)", [m2.id]);
assert(packSame.done.length === 1 && packSame.carried.length === 1, "meeting_pack: other-series meeting does not change the weekly window");
const packOther = await json("select meeting_pack($1)", [other.id]);
assert(!packOther.pending.some((t) => t.number === 2), "meeting_pack: an attached general task stays in its own series");
// (017) An open meeting follows its SERIES' scope, so the narrow scope lives on a series of its own.
const serScoped = await one("insert into meeting_series (name, app_ids) values ('Scoped review', array[gen_random_uuid()]) returning id, app_ids");
const scoped = await one("insert into meetings (title, held_at, series_id, app_ids, created_by) values ('Scoped', now(), $1, $2, $3) returning id", [serScoped.id, serScoped.app_ids, admin.id]);
const packScoped = await json("select meeting_pack($1)", [scoped.id]);
assert(packScoped.pending.length === 0 && packScoped.done.length === 0 && packScoped.apps.length === 0, "meeting_pack: scope filters tasks, done and apps");
await db.query("insert into meeting_tasks (meeting_id, task_id, added_by) values ($1, $2, $3)", [scoped.id, t2.id, admin.id]);
const packPinned = await json("select meeting_pack($1)", [scoped.id]);
assert(packPinned.pending.length === 1 && packPinned.pending[0].pinned === true && packPinned.pinned.length === 1, "meeting_pack: pinned task appears in a scoped meeting");
const gen = await one("insert into tasks (title, type, priority, created_by) values ('Renew Play console billing', 'bug', 'low', $1) returning id", [admin.id]);
const packNoGen = await json("select meeting_pack($1)", [scoped.id]);
assert(packNoGen.pending.length === 1, "meeting_pack: a general task is not swept into a meeting by scope");
assert((await db.query("select count(*)::int as n from information_schema.columns where column_name = 'include_general'")).rows[0].n === 0, "include_general columns are gone (024)");
await db.query("update tasks set series_id = $1 where id = $2", [serScoped.id, gen.id]);
const packGen = await json("select meeting_pack($1)", [scoped.id]);
assert(packGen.pending.length === 2 && packGen.pending.some((t) => !t.app && t.series?.id === serScoped.id), "meeting_pack: a general task attached to the series joins its meetings");
assert((await json("select meeting_pack($1)", [m2.id])).pending.every((t) => t.id !== gen.id), "meeting_pack: attachment is per series");
await db.query("update tasks set series_id = null where id = $1", [gen.id]);

// Visibility: an outsider (no app membership, nothing assigned) sees only general tasks.
const outsider = await one("insert into users (email, password_hash, first_name, last_name, role) values ('out@x.test', 'x', 'Out', 'Sider', 'member') returning id");
const visOut = (await db.query("select visible_task_ids($1) as id", [outsider.id])).rows.map((r) => r.id);
assert(!visOut.includes(t1.id) && !visOut.includes(t2.id), "visibility: outsider sees neither another app's task nor someone else's general task");
assert((await one("select task_visible($1, $2) as v", [t2.id, admin.id])).v === true, "visibility: a general task is visible to its assignee");
await db.query("update tasks set created_by = $1 where id = $2", [outsider.id, t2.id]);
assert((await one("select task_visible($1, $2) as v", [t2.id, outsider.id])).v === true, "visibility: a general task is visible to its creator");
await db.query("update tasks set created_by = $1 where id = $2", [admin.id, t2.id]);
assert((await one("select task_visible($1, $2) as v", [t1.id, dev.id])).v === true, "visibility: app member sees the app's task");
await db.query("delete from app_members where user_id = $1 and app_id = $2", [dev.id, app.id]);
assert((await one("select task_visible($1, $2) as v", [t1.id, dev.id])).v === false, "visibility: assignee taken off the app no longer sees its task");
await db.query("insert into app_members (app_id, user_id, app_role) values ($1, $2, 'developer')", [app.id, dev.id]);
const dashOut = await json("select dashboard_pack($1, false)", [outsider.id]);
assert(dashOut.counts.team_open === visOut.length - (await one("select count(*)::int as n from tasks where id = any($1::uuid[]) and status in ('done','cancelled')", [visOut])).n, "dashboard_pack: member team counts are scoped");
const anOut = await json("select analytics_pack((ist_today() - 180)::date, ist_today(), $1)", [outsider.id]);
assert(anOut.by_app.length === 0 && anOut.totals.done === 0, "analytics_pack: member sees no app they do not belong to");
await db.query("delete from users where id = $1", [outsider.id]);

const an = await json("select analytics_pack((ist_today() - 180)::date, ist_today())");
assert(an.range.bucket === "month" && an.periods.length >= 6 && an.totals.done === 1 && an.by_app.length === 1 && an.by_person.length === 3 && typeof an.by_app[0].periods === "object" && Array.isArray(an.cycle_buckets) && Array.isArray(an.aging) && typeof an.releases.released === "number", "analytics_pack range/periods/by_app/by_person/buckets");
const anWeek = await json("select analytics_pack((ist_today() - 27)::date, ist_today())");
assert(anWeek.range.bucket === "week" && anWeek.periods.length >= 4 && anWeek.periods.length <= 5, "analytics_pack: short ranges bucket by week");
await db.query("select apps_reorder(array[$1]::uuid[])", [apps[0].id]);
assert((await json("select apps_overview()"))[0].id === apps[0].id, "apps_reorder keeps the app first");

const hit1 = await one("select throttle_hit('rl:test:u1:1') n");
const hit2 = await one("select throttle_hit('rl:test:u1:1') n");
assert(Number(hit1.n) === 1 && Number(hit2.n) === 2, "throttle_hit increments atomically");

// 009: arrays follow targets / assignees
const arr = await one("select app_ids, assignee_ids from tasks where id = $1", [t1.id]);
assert(arr.app_ids.length === 1 && arr.app_ids[0] === app.id && arr.assignee_ids.includes(dev.id), "tasks.app_ids / assignee_ids kept by triggers");
await db.query("delete from task_assignees where task_id = $1 and user_id = $2", [t1.id, dev.id]);
assert((await one("select assignee_ids from tasks where id = $1", [t1.id])).assignee_ids.length === 0, "assignee_ids shrinks on delete");
await db.query("insert into task_assignees (task_id, user_id, assigned_by) values ($1,$2,$2)", [t1.id, dev.id]);
assert((await one("select count(*)::int as n from tasks where app_ids = '{}'", [])).n >= 1, "general tasks have an empty app_ids");
// approve guard: an approval must match the live request
await db.query("select task_request_status($1,'done',$2,'please')", [t2.id, dev.id]);
try {
  await one("select * from task_apply_status($1,'cancelled',$2,'approve',null,null)", [t2.id, admin.id]);
  fail("approving a different status than requested should raise");
} catch (e) {
  assert(/request changed/.test(String(e.message)), "approve of a changed request raises P0003");
}
const ap = await one("select * from task_apply_status($1,'done',$2,'approve',null,null)", [t2.id, admin.id]);
assert(ap.status === "done" && ap.requested_status === null && ap.completed_at !== null, "approve applies the live request, completed at request time");
await one("select * from task_apply_status($1,'todo',$2,'change','reopen',null)", [t2.id, admin.id]);

const search = await db.query("select number from tasks where title ilike '%crash%'");
assert(search.rows.length === 1, "trigram-indexed ILIKE search");

// Lockdown: anon must see nothing.
await db.exec("set role anon");
try {
  await db.query("select count(*) from tasks");
  fail("anon can read tasks (lockdown broken)");
} catch {
  ok("anon has no access to tasks");
}
await db.exec("reset role");

// (016) renumbering closes gaps and the sequence continues from the top
{
  await db.query("update tasks set number = number + 40 where number = (select max(number) from tasks)");
  const moved = (await one("select tasks_renumber() as n", [])).n;
  const nums = await json("select jsonb_agg(number order by number) from tasks");
  assert(moved >= 1 && nums.every((v, i) => v === i + 1), `tasks_renumber closes gaps (${nums.join(",")})`);
  const fresh = await one("insert into tasks (title, created_by) values ('after renumber', $1) returning number", [admin.id]);
  assert(fresh.number === nums.length + 1, "task_sequence_reset: the next task continues the series");
  const cols = await json("select jsonb_agg(column_name) from information_schema.columns where table_name = 'apps' and column_name in ('icon_android_url','icon_ios_url')");
  assert(cols.length === 2, "apps carry a store icon per platform");
}
console.log("\n— working time (025/026) —");
{
  const ws = async (a, b) => Number((await one("select work_seconds($1::timestamptz, $2::timestamptz) as s", [a, b])).s);
  const cases = [
    ["2026-10-26T18:30:00+05:30", "2026-10-27T10:00:00+05:30", 4500, "6:30 pm Mon → 10:00 am Tue = 1h15m"],
    ["2026-10-27T09:00:00+05:30", "2026-10-27T18:45:00+05:30", 32400, "a full working day = 9h"],
    ["2026-10-27T12:30:00+05:30", "2026-10-27T14:00:00+05:30", 2700, "across lunch: 30m + 15m"],
    ["2026-10-30T17:00:00+05:30", "2026-11-02T10:00:00+05:30", 9900, "Fri 5 pm → Mon 10 am: 1h45m + 1h"],
    ["2026-10-31T10:00:00+05:30", "2026-11-01T17:00:00+05:30", 0, "weekend only = 0"],
    ["2026-10-27T13:10:00+05:30", "2026-10-27T13:40:00+05:30", 0, "inside lunch = 0"],
    ["2026-10-27T20:00:00+05:30", "2026-10-28T08:00:00+05:30", 0, "overnight = 0"],
    ["2026-10-27T10:00:00+05:30", "2026-10-27T09:00:00+05:30", 0, "reversed = 0"],
    ["2026-10-26T09:00:00+05:30", "2026-11-02T09:00:00+05:30", 162000, "one week = 45h"],
  ];
  for (const [a, b, want, label] of cases) {
    const got = await ws(a, b);
    assert(got === want, `work_seconds: ${label} (${got})`);
  }
  // The closed form equals walking the days, on random spans of up to a year.
  const walk = `select coalesce(sum(greatest(0, extract(epoch from (least($2::timestamptz, w.e) - greatest($1::timestamptz, w.b))))), 0)::bigint as s
    from generate_series(($1::timestamptz at time zone 'Asia/Kolkata')::date, ($2::timestamptz at time zone 'Asia/Kolkata')::date, interval '1 day') g(day)
    cross join (values (time '09:00', time '13:00'), (time '13:45', time '18:45')) s(b_t, e_t)
    cross join lateral (select (g.day::date + s.b_t) at time zone 'Asia/Kolkata' as b, (g.day::date + s.e_t) at time zone 'Asia/Kolkata' as e) w
    where $2::timestamptz > $1::timestamptz and extract(isodow from g.day) < 6`;
  let same = 0;
  const N = 300;
  for (let i = 0; i < N; i++) {
    const a = Date.UTC(2026, 0, 1) + Math.floor(Math.random() * 300 * 86400) * 1000;
    const b = a + Math.floor(Math.random() * (i % 3 ? 3 : 365) * 86400) * 1000;
    const A = new Date(a).toISOString(), B = new Date(b).toISOString();
    if ((await ws(A, B)) === Number((await one(walk, [A, B])).s)) same++;
  }
  assert(same === N, `work_seconds closed form = day walk on ${same}/${N} random spans`);
}

console.log("\n— double submit (026) —");
{
  const t = await one("insert into tasks (title, created_by) values ('double submit', $1) returning id", [admin.id]);
  await one("select * from task_apply_status($1,'in_progress',$2,'change',null,null)", [t.id, admin.id]);
  let code = null;
  try {
    await one("select * from task_apply_status($1,'in_progress',$2,'change',null,null)", [t.id, admin.id]);
  } catch (e) {
    code = e.code;
  }
  const rows = (await one("select count(*)::int as n from task_status_log where task_id = $1", [t.id])).n;
  assert(code === "P0004" && rows === 1, `same-status change raises P0004 and logs once (code ${code}, ${rows} row)`);
  await db.query("delete from tasks where id = $1", [t.id]);
}

console.log("\n— function privileges (026/030) —");
{
  // A function created AFTER the lockdown (as a later migration would) must not be executable by anon.
  await db.exec("create or replace function zz_after_lockdown() returns int language sql as $$ select 1 $$;");
  const p = await one("select has_function_privilege('anon', 'zz_after_lockdown()', 'execute') as anon, has_function_privilege('service_role', 'zz_after_lockdown()', 'execute') as svc");
  assert(p.anon === false && p.svc === true, `a function added later is service_role-only (anon ${p.anon}, service_role ${p.svc})`);
  await db.exec("drop function zz_after_lockdown();");
}

console.log("\n— migrations match schema.sql —");
{
  // The newest definition of every function across the migrations must equal schema.sql's,
  // so live (built from migrations) and these tests (built from schema.sql) are the same code.
  const { readdirSync } = await import("node:fs");
  const norm = (sql) => sql.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const fns = (sql) => {
    const out = new Map();
    const re = /create or replace function\s+([a-z_][a-z0-9_]*)\s*\(/gi;
    for (let m; (m = re.exec(sql)); ) {
      // The body runs from its opening $$ to the next $$ ("end $$;" on one line or $$; on its own).
      const open = sql.indexOf("$$", m.index);
      const close = open > 0 ? sql.indexOf("$$", open + 2) : -1;
      if (close > 0) out.set(m[1].toLowerCase(), norm(sql.slice(m.index, close + 2)));
    }
    return out;
  };
  const dir = new URL("../supabase/migrations/", import.meta.url);
  const latest = new Map();
  const dropped = new Set();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n");
    for (const [k, v] of fns(sql)) {
      latest.set(k, { body: v, file: f });
      dropped.delete(k);
    }
    for (const m of sql.matchAll(/drop function if exists\s+([a-z_][a-z0-9_]*)/gi)) if (!fns(sql).has(m[1].toLowerCase())) dropped.add(m[1].toLowerCase());
  }
  const master = fns(schema.replace(/\r\n/g, "\n"));
  const differ = [];
  for (const [k, { body, file }] of latest) {
    if (dropped.has(k)) continue;
    if (master.has(k) && master.get(k) !== body) differ.push(`${k} (${file})`);
  }
  assert(differ.length === 0, `every function's newest migration equals schema.sql${differ.length ? ": " + differ.join(", ") : ""}`);
}
console.log("\n— 043: same output before and after (equivalence snapshots) —");
await (async () => {
  // The schema as it was before migration 043 (the commit that added 043's parent, or HEAD while
  // 043 is uncommitted). Seed a varied workspace on it, snapshot every aggregate RPC, apply 043,
  // snapshot again, apply today's schema.sql on top, snapshot again — all inside ONE transaction,
  // so now() is the same instant for every snapshot — and require byte-identical JSON text.
  const { execSync } = await import("node:child_process");
  const root = new URL("..", import.meta.url);
  const git = (cmd) => execSync(`git ${cmd}`, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  let baseSql;
  try {
    const added = git("log -1 --format=%H --diff-filter=A -- supabase/migrations/043_performance.sql").trim();
    baseSql = git(`show ${added ? added + "^" : "HEAD"}:supabase/schema.sql`);
  } catch {
    console.log("  (skipped: no git history to load the pre-043 schema from)");
    return;
  }
  const mig = readFileSync(new URL("../supabase/migrations/043_performance.sql", import.meta.url), "utf8")
    .replace(/^\s*(begin|commit);\s*$/gim, ""); // the test holds its own transaction
  const pg = new PGlite({ extensions: { pg_trgm, pgcrypto } });
  await pg.exec("create role anon; create role authenticated; create role service_role;");
  await pg.exec(baseSql);
  const q1 = async (sql, params) => (await pg.query(sql, params)).rows[0];

  // ---- deterministic seed (mulberry32) ----
  let seed = 0x5eed043;
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const some = (a, max) => { const c = [...a], out = []; const k = Math.floor(rnd() * (max + 1)); while (out.length < k && c.length) out.push(c.splice(Math.floor(rnd() * c.length), 1)[0]); return out; };
  const depts = ["android", "ios", "flutter", "design", "qa", "backend"];
  const names = ["Asha", "Bhavin", "Chirag", "Divya", "Esha", "Farhan", "Gita", "Harsh", "Isha", "Jay", null, "Kiran"];
  const users = [];
  for (let i = 0; i < names.length; i++) {
    const role = i < 2 ? "admin" : "member";
    const u = await q1(
      "insert into users (email, password_hash, role, first_name, last_name, department, color, is_active, meetings_only, created_at) values ($1,'h',$2,$3,$4,$5,$6,$7,$8, now() - make_interval(days => $9)) returning id",
      [`u${i}@x.test`, role, names[i], i % 3 ? `L${i}` : null, depts[i % depts.length], `#0000${(10 + i).toString(16)}`, i !== 9, i === 8, 100 - i]
    );
    users.push({ id: u.id, role });
  }
  const members = users.filter((u) => u.role === "member");
  const apps = [];
  const order = [3, 1, 4, 0, 2];
  for (let i = 0; i < 5; i++) {
    const a = await q1(
      "insert into apps (name, has_android, has_ios, status, sort_order, color) values ($1,$2,$3,$4,$5,'#123456') returning id, has_android, has_ios",
      [`App ${i}`, i !== 2, i % 2 === 0, i === 4 ? "archived" : i === 3 ? "maintenance" : "active", order[i]]
    );
    apps.push({ id: a.id, plats: [a.has_android && "android", a.has_ios && "ios"].filter(Boolean) });
  }
  for (const u of users.slice(1)) for (const a of some(apps, 3)) await pg.query("insert into app_members (app_id, user_id, app_role) values ($1,$2,$3)", [a.id, u.id, pick(["lead", "developer", "designer", "qa", "backend"])]);
  const rels = [];
  let ri = 0;
  for (const a of apps) for (const p of a.plats) for (let v = 0; v < 3; v++) {
    const status = pick(["released", "released", "testing", "planned", "in_progress", "cancelled", "submitted"]);
    ri++;
    const r = await q1(
      `insert into releases (app_id, platform, version_name, status, planned_date, released_at, created_at)
       values ($1,$2,$3,$4, current_date + $5::int, case when $4 = 'released' then now() - make_interval(hours => $6::int) end, now() - make_interval(hours => $7::int)) returning id, app_id, platform`,
      [a.id, p, `1.${v}.${ri}`, status, ri * 3 - 60, ri * 29, ri * 41]
    );
    rels.push(r);
  }
  await pg.query("update releases set marked_released_at = released_at + interval '2 hours' where status = 'released' and (abs(hashtext(id::text)) % 2) = 0");
  const serA = await q1("insert into meeting_series (name) values ('Weekly A') returning id");
  const serB = await q1("insert into meeting_series (name, app_ids, app_order) values ('Scoped B', $1, $2) returning id", [[apps[0].id, apps[1].id], [apps[1].id, apps[0].id]]);
  for (const u of members.slice(0, 5)) await pg.query("insert into meeting_series_members (series_id, user_id) values ($1,$2)", [serA.id, u.id]);
  for (const u of [members[2], members[5]]) await pg.query("insert into meeting_series_members (series_id, user_id) values ($1,$2)", [serB.id, u.id]);

  const statuses = ["todo", "in_progress", "in_review", "on_hold", "partial", "done", "done", "cancelled"];
  const tasks = [];
  for (let i = 1; i <= 160; i++) {
    const kind = rnd();
    const status = pick(statuses);
    const series = kind >= 0.6 && rnd() < 0.5 ? pick([serA.id, serB.id]) : kind < 0.6 && rnd() < 0.08 ? serA.id : null;
    const req = !["done", "cancelled"].includes(status) && rnd() < 0.15;
    const t = await q1(
      `insert into tasks (title, description, type, priority, status, due_date, created_by, labels, series_id, estimate_hours, active_seconds,
                          created_at, status_since, completed_at, requested_status, requested_by, requested_at, request_note)
       values ($1, $2, $3, $4, $5, case when $6::int is null then null else current_date + $6::int end, $7, $8, $9, $10, $11,
               now() - make_interval(mins => $12::int), now() - make_interval(mins => $12::int),
               case when $5 = 'done' then now() - make_interval(mins => $12::int) + (make_interval(mins => $12::int) * $13::float8) + make_interval(secs => $14::float8 / 1000) end,
               case when $15 then 'done' end, case when $15 then $7::uuid end, case when $15 then now() - make_interval(mins => $14::int) end, case when $15 then 'please' end)
       returning id`,
      [`Task ${i} ${pick(["crash", "login", "share", "deck", "policy"])}`, rnd() < 0.5 ? "x".repeat(700) : null, pick(["feature", "bug", "improvement", "qa", "other"]),
        pick(["low", "medium", "high", "urgent"]), status, rnd() < 0.3 ? null : Math.floor(rnd() * 41) - 20, pick(users).id, some(["p1", "ux", "api"], 2), series,
        rnd() < 0.3 ? Math.floor(rnd() * 40) : null, Math.floor(rnd() * 90000), 30 + i * 577, (i % 7 + 1) / 9, i, req]
    );
    tasks.push(t.id);
    if (kind < 0.6) {
      const targets = some(apps, 2);
      for (const a of targets) for (const p of some(a.plats, 2)) {
        const rel = rnd() < 0.6 ? rels.find((r) => r.app_id === a.id && r.platform === p && rnd() < 0.7) : null;
        await pg.query("insert into task_targets (task_id, app_id, platform, release_id) values ($1,$2,$3,$4)", [t.id, a.id, p, rel?.id ?? null]);
      }
      if (targets.length) await pg.query("update tasks set app_id = $2, platform = 'android' where id = $1", [t.id, targets[0].id]);
    } else if (kind < 0.75) {
      for (const a of some(apps, 2)) await pg.query("insert into task_general_apps (task_id, app_id) values ($1,$2)", [t.id, a.id]);
    }
    for (const u of some(users, 3)) await pg.query("insert into task_assignees (task_id, user_id) values ($1,$2)", [t.id, u.id]);
    for (let c = Math.floor(rnd() * 3); c > 0; c--) await pg.query("insert into task_comments (task_id, user_id, body) values ($1,$2,'c')", [t.id, pick(users).id]);
    for (let c = Math.floor(rnd() * 3); c > 0; c--) await pg.query("insert into task_attachments (task_id, file_name, mime, size_bytes, storage_path) values ($1,'f','image/png',1,$2)", [t.id, `k${i}-${c}`]);
  }
  // Distinct updated_at per task (lists order by it), without the touch trigger rewriting it.
  await pg.exec(`alter table tasks disable trigger user;
    update tasks set updated_at = created_at + ((number * 7919) % 1000) * interval '1 minute' + number * interval '1 millisecond';
    alter table tasks enable trigger user;`);

  const meetings = [];
  const mk = async (title, series, heldDays, finalized, appIds = []) => {
    const m = await q1(
      `insert into meetings (title, series_id, held_at, status, finalized_at, app_ids) values ($1,$2, now() + make_interval(hours => $3::int), $4,
        case when $4 = 'finalized' then now() + make_interval(hours => $3::int + 1) end, $5) returning id`,
      [title, series, heldDays, finalized ? "finalized" : "open", appIds]
    );
    meetings.push(m.id);
    return m.id;
  };
  for (const d of [-28, -21, -14, -7]) await mk(`Weekly ${d}`, serA.id, d * 24, true);
  await mk("Weekly now", serA.id, -2, false);
  await mk("Scoped old", serB.id, -240, true, [apps[0].id, apps[1].id]);
  await mk("Scoped now", serB.id, -24, false);
  const one1 = await mk("One-time past", null, -120, true, [apps[2].id]);
  const one2 = await mk("One-time next", null, 30, false);
  for (const u of [members[1], members[6]]) await pg.query("insert into meeting_members (meeting_id, user_id) values ($1,$2)", [one1, u.id]);
  await pg.query("insert into meeting_members (meeting_id, user_id) values ($1,$2)", [one2, members[3].id]);
  let ni = 0;
  for (const m of meetings) {
    await pg.query("insert into meeting_tasks (meeting_id, task_id) values ($1,$2)", [m, pick(tasks)]);
    for (let k = 0; k < 3; k++) {
      ni++;
      await pg.query(
        "insert into meeting_notes (meeting_id, task_id, user_id, kind, body, created_by, created_at) values ($1,$2,$3,$4,'n',$5, now() - make_interval(mins => $6::int))",
        [m, rnd() < 0.6 ? pick(tasks) : null, rnd() < 0.5 ? pick(users).id : null, pick(["note", "decision", "action", "blocker"]), pick(users).id, ni * 13]
      );
    }
    if (rnd() < 0.6) await pg.query("insert into meeting_recordings (meeting_id, name, status, created_at) values ($1,'r','ready', now() - make_interval(mins => $2::int))", [m, ni]);
  }
  await pg.exec("analyze;");

  // ---- snapshots ----
  const snap = async () => {
    const out = new Map();
    const put = async (key, sql, params) => out.set(key, (await pg.query(sql, params)).rows[0].v);
    for (const u of users) await put(`dashboard_pack ${u.id}`, "select dashboard_pack($1, $2)::text v", [u.id, u.role === "admin"]);
    await put("dashboard_pack admin-as-member", "select dashboard_pack($1, false)::text v", [users[0].id]);
    await put("apps_overview", "select apps_overview()::text v");
    await put("team_overview", "select team_overview()::text v");
    for (const m of meetings) {
      await put(`meeting_pack ${m}`, "select meeting_pack($1)::text v", [m]);
      for (const u of members) await put(`meeting_pack ${m} ${u.id}`, "select meeting_pack($1, $2)::text v", [m, u.id]);
      await put(`meeting_task_ids ${m}`, "select coalesce(array_agg(x order by x), '{}')::text v from meeting_task_ids($1) x", [m]);
    }
    for (const u of users) {
      await put(`member_meetings ${u.id}`, "select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]')::text v from member_meetings($1) x", [u.id]);
      await put(`member_recordings ${u.id}`, "select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]')::text v from member_recordings($1) x", [u.id]);
      await put(`visible_task_ids ${u.id}`, "select coalesce(array_agg(x order by x), '{}')::text v from visible_task_ids($1) x", [u.id]);
    }
    for (const [a, b] of [[27, 0], [180, 0], [90, 30], [400, 0]]) {
      await put(`analytics_pack ${a}-${b}`, "select analytics_pack(ist_today() - $1::int, ist_today() - $2::int)::text v", [a, b]);
      for (const u of members) await put(`analytics_pack ${a}-${b} ${u.id}`, "select analytics_pack(ist_today() - $1::int, ist_today() - $2::int, $3)::text v", [a, b, u.id]);
    }
    await put("task_card *", "select jsonb_agg(task_card(t) order by t.number)::text v from tasks t");
    await put("task_visible *", "select string_agg(task_visible(t.id, u.id)::text, ',' order by t.number, u.email) v from tasks t, users u");
    return out;
  };
  const compare = (label, a, b) => {
    const bad = [...a.keys()].filter((k) => a.get(k) !== b.get(k));
    for (const k of bad.slice(0, 3)) {
      const x = a.get(k) ?? "", y = b.get(k) ?? "";
      let i = 0;
      while (i < x.length && x[i] === y[i]) i++;
      console.error(`    ${k} differs at ${i}:\n      before …${x.slice(Math.max(0, i - 80), i + 120)}\n      after  …${y.slice(Math.max(0, i - 80), i + 120)}`);
    }
    assert(bad.length === 0, `${label}: ${a.size - bad.length}/${a.size} snapshots byte-identical`);
  };
  await pg.exec("begin");
  const before = await snap();
  const counts = await q1("select (select count(*) from tasks)::int t, (select count(*) from task_targets)::int tt, (select count(*) from meetings)::int m, (select count(*) from releases)::int r");
  const sizable = JSON.parse(before.get("meeting_pack " + meetings[4])).pending.length > 5 && JSON.parse(before.get(`dashboard_pack ${users[0].id}`)).my_tasks.length > 0;
  assert(sizable, `seed: ${counts.t} tasks, ${counts.tt} targets, ${counts.r} releases, ${counts.m} meetings — the packs have content`);
  await pg.exec(mig);
  compare("043 migration on the old schema", before, await snap());
  await pg.exec(schema);
  // Fields added AFTER 043 (empty / default on these old rows) are left out of the comparison:
  // task_card zoho_ids (063); a recording row's keep / cleanup_warned_at / video_removed_at (065).
  const LATER = [/"zoho_ids": \[\], /g, /, "zoho_ids": \[\]/g, /"keep": false, /g, /, "keep": false/g, /"cleanup_warned_at": null, /g, /, "cleanup_warned_at": null/g, /"video_removed_at": null, /g, /, "video_removed_at": null/g];
  const later = (m) => new Map([...m].map(([k, v]) => [k, LATER.reduce((x, re) => x.replace(re, ""), v ?? "")]));
  compare("schema.sql re-run on top", before, later(await snap()));
  await pg.exec("commit");
  const idx = (await pg.query("select indexname from pg_indexes where schemaname = 'public'")).rows.map((r) => r.indexname);
  assert(idx.includes("notifications_user_created_idx") && !idx.includes("notifications_user_idx") && !idx.includes("tasks_created_idx") && idx.includes("app_errors_at_idx"), "043 indexes in place (and the redundant ones gone)");
  const ae = await q1("select relrowsecurity r, has_table_privilege('anon', 'app_errors', 'select') a, has_table_privilege('service_role', 'app_errors', 'insert') s from pg_class where relname = 'app_errors'");
  assert(ae.r === true && ae.a === false && ae.s === true, "app_errors: RLS on, anon locked out, service_role can write");
  try {
    await pg.query("insert into app_errors (source, message) values ('browser', 'x')");
    fail("app_errors.source should be server/client only");
  } catch {
    ok("app_errors.source is 'server' | 'client'");
  }
  try {
    await pg.query("update meeting_recordings set size_bytes = -1 where id = (select id from meeting_recordings limit 1)");
    fail("a negative recording size should be rejected");
  } catch (e) {
    assert(/meeting_recordings_size_chk/.test(String(e.message)), "043 check constraints are enforced");
  }
  const t0 = tasks[0];
  const before2 = await q1("select updated_at::text u, (select value from app_settings where key = 'rev')::text r from tasks where id = $1", [t0]);
  await pg.query("update task_assignees set assigned_by = assigned_by where task_id = $1", [t0]);
  const after2 = await q1("select updated_at::text u from tasks where id = $1", [t0]);
  assert(before2.u === after2.u, "assignee_ids trigger leaves a task alone when its list did not change (043)");
  await pg.close();
})();

console.log("\n— chat (049) —");
{
  const mk = async (email, first) => (await one("insert into users (email, password_hash, first_name) values ($1,'h',$2) returning id", [email, first])).id;
  const [ca, cb, cc] = [await mk("chat-a@x.com", "Asha"), await mk("chat-b@x.com", "Bina"), await mk("chat-c@x.com", "Chirag")];
  const capp = (await one("insert into apps (name, created_by) values ('ChatApp', $1) returning id", [ca])).id;
  const appChat = await one("select id, kind from chats where app_id = $1", [capp]);
  assert(appChat?.kind === "app", "an app gets its group when it is made");
  await db.query("insert into app_members (app_id, user_id) values ($1,$2), ($1,$3)", [capp, ca, cb]);
  const am = await one("select count(*)::int n from chat_members where chat_id = $1", [appChat.id]);
  assert(am.n === 2, "app members join the app group");
  await db.query("delete from app_members where app_id = $1 and user_id = $2", [capp, cb]);
  assert((await one("select count(*)::int n from chat_members where chat_id = $1", [appChat.id])).n === 1, "leaving the app leaves its group");
  await db.query("update apps set status = 'archived' where id = $1", [capp]);
  assert((await one("select archived_at is not null a from chats where id = $1", [appChat.id])).a, "an archived app's group is read-only");

  const d1 = (await one("select chat_open_dm($1,$2) id", [ca, cb])).id;
  const d2 = (await one("select chat_open_dm($1,$2) id", [cb, ca])).id;
  assert(d1 === d2, "the chat of two people is made once, whoever starts it");

  const cid = "11111111-1111-4111-8111-111111111111";
  const s1 = await json("select chat_send($1,$2,'Hello @Bina',null,$3,array[$4]::uuid[],array[126],'{}') j", [d1, ca, cid, cb]);
  const s2 = await json("select chat_send($1,$2,'Hello again',null,$3,'{}','{}','{}') j", [d1, ca, cid]);
  assert(s1.message.seq === 1 && s2.duplicate === true && s2.message.id === s1.message.id, "a re-sent message (same client id) is stored once");
  await json("select chat_send($1,$2,'Second',null,null,'{}','{}','{}') j", [d1, ca]);
  try {
    await json("select chat_send($1,$2,'x',null,null,'{}','{}','{}') j", [d1, cc]);
    fail("a non-member must not send");
  } catch (e) {
    assert(/Not in this chat/.test(String(e.message)), "only members can send");
  }
  let lb = (await json("select chat_list($1) j", [cb])).find((c) => c.id === d1);
  assert(lb.unread === 2 && lb.mentioned === true && lb.other.first_name === "Asha", "the list counts unread, flags a mention and names the other person");
  const la = (await json("select chat_list($1) j", [ca])).find((c) => c.id === d1);
  assert(la.unread === 0, "your own messages are never unread");
  await one("select chat_mark_read($1,$2,999) s", [d1, cb]);
  lb = (await json("select chat_list($1) j", [cb])).find((c) => c.id === d1);
  assert(lb.unread === 0 && lb.last_read_seq === 2, "reading stops at the newest message");
  const page = await json("select chat_messages_page($1,null,null,1) j", [d1]);
  assert(page.messages.length === 1 && page.messages[0].seq === 2 && page.has_more === true, "pages come newest-first with has_more");
  const older = await json("select chat_messages_page($1,2,null,50) j", [d1]);
  assert(older.messages.length === 1 && older.messages[0].body === "Hello @Bina" && older.has_more === false, "an older page loads before a number");

  const g = (await one("select chat_create_group($1,'Release crew',array[$2,$3]::uuid[],null) id", [ca, cb, cc])).id;
  const gm = await one("select count(*)::int n, max(role) filter (where user_id = $2) r from chat_members where chat_id = $1", [g, ca]);
  assert(gm.n === 3 && gm.r === "owner", "a group: creator owns it, members added");
  await db.query("select chat_remove_member($1,$2,$2)", [g, ca]);
  const owner = await one("select count(*)::int n from chat_members where chat_id = $1 and role = 'owner'", [g]);
  assert(owner.n === 1, "the last owner leaving hands the group on");
  const sys = await one("select string_agg(body, ' | ' order by seq) b from chat_messages where chat_id = $1 and kind = 'system'", [g]);
  assert(/created the group/.test(sys.b) && /Asha left/.test(sys.b), "group events are written as system lines");
  await db.query("update users set is_active = false where id = $1", [cc]);
  assert(!(await one("select 1 x from chat_members where chat_id = $1 and user_id = $2", [g, cc])), "a deactivated person leaves their groups");

  await db.query("insert into chat_attachments (chat_id, uploaded_by, file_name, mime, size_bytes, drive_file_id, created_at) values ($1,$2,'x.png','image/png',1,'drv-orphan', now() - interval '2 days')", [d1, ca]);
  await db.query("update chat_messages set created_at = now() - interval '100 days' where chat_id = $1 and seq = 1", [d1]);
  const tr = await json("select chat_trim(90, 500) j");
  assert(tr.deleted === 1 && tr.files.includes("drv-orphan"), "the nightly trim removes 90-day-old messages and unsent files");
  const priv = await one("select has_table_privilege('anon','chat_messages','select') a, has_function_privilege('anon','chat_list(uuid)','execute') f");
  assert(priv.a === false && priv.f === false, "chat tables and functions are closed to anon");
}

console.log("\n— chat phase 2 (050) —");
{
  const mk = async (email, first) => (await one("insert into users (email, password_hash, first_name) values ($1,'h',$2) returning id", [email, first])).id;
  const [pa, pb, pc] = [await mk("p2-a@x.com", "Pia"), await mk("p2-b@x.com", "Ravi"), await mk("p2-c@x.com", "Out")];
  const g = (await one("select chat_create_group($1,'P2',array[$2]::uuid[],null) id", [pa, pb])).id;
  const root = (await json("select chat_send($1,$2,'Release notes ready? ગુજરાતી નોંધ',null,null,'{}','{}','{}') j", [g, pa])).message;
  const r1 = (await json("select chat_send($1,$2,'Yes, in the doc',$3,null,'{}','{}','{}') j", [g, pb, root.id])).message;
  const r2 = (await json("select chat_send($1,$2,'Shipping now',$3,null,'{}','{}','{}',true) j", [g, pa, root.id])).message;
  const th = await json("select chat_thread_page($1,$2,null,null) j", [g, root.id]);
  assert(th.root.reply_count === 2 && th.replies.length === 2 && th.root.repliers[0] === pa && th.root.repliers.length === 2, "a thread: replies, count and repliers (newest first)");
  const main = await json("select chat_messages_page($1,null,null,50) j", [g]);
  const seqs = main.messages.map((m) => m.seq);
  assert(seqs.includes(r2.seq) && !seqs.includes(r1.seq), "the chat shows a reply only when it is also sent to the chat");
  const lb = (await json("select chat_list($1) j", [pb])).find((c) => c.id === g);
  assert(lb.unread === 2 && lb.last_message.body === "Shipping now", "unread and the last message count replies also sent to the chat");

  const ed = await json("select chat_edit($1,$2,'Release notes ready now?','{}','{}') j", [root.id, pa]);
  assert(ed.body === "Release notes ready now?" && ed.edited_at, "you can edit your own message");
  try { await json("select chat_edit($1,$2,'hack','{}','{}') j", [root.id, pb]); fail("editing someone else's message must fail"); }
  catch (e) { assert(/own messages/.test(String(e.message)), "only the sender edits a message"); }
  await db.query("update chat_messages set created_at = now() - interval '25 hours' where id = $1", [r1.id]);
  try { await json("select chat_edit($1,$2,'late','{}','{}') j", [r1.id, pb]); fail("editing after 24 h must fail"); }
  catch (e) { assert(/24 hours/.test(String(e.message)), "edits close after 24 hours"); }

  await json("select chat_react($1,$2,'👍') j", [root.id, pb]);
  let rx = await json("select chat_react($1,$2,'👍') j", [root.id, pa]);
  assert(rx.reactions[0].emoji === "👍" && rx.reactions[0].user_ids.length === 2, "reactions collect who reacted");
  rx = await json("select chat_react($1,$2,'👍') j", [root.id, pa]);
  assert(rx.reactions[0].user_ids.length === 1, "reacting again takes it back");
  try { await json("select chat_react($1,$2,'👍') j", [root.id, pc]); fail("outsiders must not react"); }
  catch (e) { assert(/Not in this chat/.test(String(e.message)), "only members react"); }

  const pin = await json("select chat_pin($1,$2,true) j", [root.id, pb]);
  assert(pin.pinned_at && pin.pinned_by === pb, "any member pins a message");

  const hits = await json("select chat_search($1,'notes now',null,30) j", [pb]);
  assert(hits.length === 1 && hits[0].id === root.id, "search: every word must appear");
  assert((await json("select chat_search($1,'ગુજરાતી',null,30) j", [pb])).length === 0, "search sees the edited text, not the old one");
  await json("select chat_send($1,$2,'નવું વર્ઝન તૈયાર છે',null,null,'{}','{}','{}') j", [g, pb]);
  assert((await json("select chat_search($1,'વર્ઝન',null,30) j", [pa])).length === 1, "search finds Gujarati words");
  assert((await json("select chat_search($1,'%',null,30) j", [pb])).length === 0, "a % in the search is a plain character");
  assert((await json("select chat_search($1,'notes',null,30) j", [pc])).length === 0, "search only looks in your own chats");

  for (let i = 0; i < 6; i++) await json("select chat_send($1,$2,$3,null,null,'{}','{}','{}') j", [g, pa, "filler " + i]);
  const ar = await json("select chat_messages_around($1,$2,2) j", [g, root.seq]);
  assert(ar.messages.some((m) => m.id === root.id) && ar.has_newer === true, "jump to a message: the window around it, newer ones still to load");

  await db.query("insert into chat_attachments (chat_id, message_id, uploaded_by, file_name, mime, size_bytes, drive_file_id, preview_file_id) values ($1,$2,$3,'a.docx','x',1,'drv-del','drv-prev')", [g, r2.id, pa]);
  await json("select chat_react($1,$2,'🎉') j", [r2.id, pb]);
  const del = await json("select chat_delete($1,$2) j", [r2.id, pa]);
  assert(del.message.deleted_at && del.message.body === "" && del.message.reactions.length === 0 && del.files.includes("drv-del") && del.files.includes("drv-prev"), "delete: text, files and reactions go; stored files are handed back");
  const th2 = await json("select chat_thread_page($1,$2,null,null) j", [g, root.id]);
  assert(th2.root.reply_count === 1, "a deleted reply leaves the thread count");
  try { await json("select chat_delete($1,$2) j", [root.id, pb]); fail("deleting someone else's message must fail"); }
  catch (e) { assert(/own messages/.test(String(e.message)), "only the sender deletes a message"); }
  const priv = await one("select has_function_privilege('anon','chat_search(uuid, text, uuid, int)','execute') f");
  assert(priv.f === false, "phase 2 functions are closed to anon");
}

console.log("\n— live channel people (073) —");
{
  // Supabase's auth.jwt(), stood in for: the claims come from a setting.
  await db.exec("create schema if not exists auth; create or replace function auth.jwt() returns jsonb language sql stable as $f$ select nullif(current_setting('test.jwt', true), '')::jsonb $f$;");
  const p = (await one("insert into users (email, password_hash, first_name) values ('live-p@x.com','h','Pia') returning id")).id;
  const as = async (sub) => { await db.query("select set_config('test.jwt', $1, false)", [JSON.stringify({ sub, role: "authenticated" })]); return (await one("select ft_live_person() ok")).ok; };
  assert((await as(p)) === true, "an active person's live channel opens");
  assert((await as("00000000-0000-4000-8000-00000000dead")) === false, "someone registered outside the panel gets nothing");
  await db.query("update users set is_active = false where id = $1", [p]);
  assert((await as(p)) === false, "a deactivated person's live channel stays closed");
  await db.query("select set_config('test.jwt', '', false)");
  const g = await one("select has_function_privilege('anon','ft_live_person()','execute') a, has_function_privilege('authenticated','ft_live_person()','execute') b");
  assert(g.a === false && g.b === true, "only the live-channel role may run the check");
}

console.log("\n— chat live send (051) —");
{
  const u1 = (await one("insert into users (email, password_hash, first_name) values ('live-a@x.com','h','Lia') returning id")).id;
  const u2 = (await one("insert into users (email, password_hash, first_name) values ('live-b@x.com','h','Leo') returning id")).id;
  const lg = (await one("select chat_create_group($1,'Live',array[$2]::uuid[],null) id", [u1, u2])).id;
  const cid = "00000000-0000-4000-8000-0000000005a1";
  const r1 = await json("select chat_send_live($1,$2,'Fast hello',null,$3,'{}','{}','{}') j", [lg, u1, cid]);
  assert(r1.message?.body === "Fast hello" && r1.duplicate === false, "chat_send_live stores the message like chat_send");
  assert(r1.live === false, "no realtime.send here: live = false, so the server broadcasts instead");
  const r2 = await json("select chat_send_live($1,$2,'Fast hello',null,$3,'{}','{}','{}') j", [lg, u1, cid]);
  assert(r2.duplicate === true && r2.message.id === r1.message.id, "a retried live send is stored once");
  try { await json("select chat_send_live($1,$2,'x',null,null,'{}','{}','{}') j", [lg, (await one("insert into users (email, password_hash, first_name) values ('live-c@x.com','h','Out') returning id")).id]); fail("an outsider's live send must fail"); }
  catch (e) { assert(/Not in this chat/.test(String(e.message)), "chat_send_live keeps chat_send's checks"); }
  const lp = await one("select has_function_privilege('anon','chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid)','execute') f");
  assert(lp.f === false, "chat_send_live is closed to anon");
}

console.log("\n— chat meeting groups (052) —");
{
  const a = (await one("insert into users (email, password_hash, first_name) values ('mtg-a@x.com','h','Mia') returning id")).id;
  const b = (await one("insert into users (email, password_hash, first_name) values ('mtg-b@x.com','h','Max') returning id")).id;
  const c = (await one("insert into users (email, password_hash, first_name) values ('mtg-c@x.com','h','Moe') returning id")).id;
  const mt = (await one("insert into meetings (title, held_at, created_by) values ('Sprint review', now(), $1) returning id", [a])).id;
  const g1 = await json("select chat_meeting_group($1,$2,'Sprint review',array[$3]::uuid[],null) j", [mt, a, b]);
  assert(g1.created === true && !!g1.id, "the first Discuss in chat makes the meeting's group");
  const owner = await one("select role from chat_members where chat_id = $1 and user_id = $2", [g1.id, a]);
  assert(owner.role === "owner", "the person who opened it owns the group");
  const g2 = await json("select chat_meeting_group($1,$2,'Sprint review',array[$3]::uuid[],null) j", [mt, b, a]);
  assert(g2.id === g1.id && g2.created === false, "a second Discuss in chat opens the same group");
  const g3 = await json("select chat_meeting_group($1,$2,'Sprint review','{}'::uuid[],null) j", [mt, c]);
  assert(g3.id === g1.id, "someone not yet in it gets the same group");
  const joined = await one("select count(*)::int n from chat_members where chat_id = $1 and user_id = $2", [g1.id, c]);
  assert(joined.n === 1, "and is added to it");
  const sys = await one("select count(*)::int n from chat_messages where chat_id = $1 and kind = 'system' and body like '%joined'", [g1.id]);
  assert(sys.n === 1, "their joining is shown in the chat");
  const shape = await one("select kind, meeting_id from chats where id = $1", [g1.id]);
  assert(shape.kind === "group" && shape.meeting_id === mt, "it is a group tied to the meeting");
  try { await db.query("insert into chats (kind, title, meeting_id) values ('group','Dup',$1)", [mt]); fail("a second group for one meeting must be refused"); }
  catch (e) { assert(/chats_meeting_uidx|duplicate|unique/.test(String(e.message)), "one group per meeting (unique)"); }
  await db.query("delete from meetings where id = $1", [mt]);
  const kept = await one("select meeting_id from chats where id = $1", [g1.id]);
  assert(kept.meeting_id === null, "deleting the meeting keeps the chat, unlinked");
  const p = await one("select has_function_privilege('anon','chat_meeting_group(uuid, uuid, text, uuid[], text)','execute') f");
  assert(p.f === false, "chat_meeting_group is closed to anon");
}

console.log("\n— chat read time (053) —");
{
  const a = (await one("insert into users (email, password_hash, first_name) values ('rt-a@x.com','h','Ria') returning id")).id;
  const b = (await one("insert into users (email, password_hash, first_name) values ('rt-b@x.com','h','Rex') returning id")).id;
  const dm = (await one("select chat_open_dm($1,$2) id", [a, b])).id;
  await json("select chat_send($1,$2,'One',null,$3,'{}','{}','{}') j", [dm, a, "00000000-0000-4000-8000-0000000000a1"]);
  const before = await one("select last_read_at from chat_members where chat_id = $1 and user_id = $2", [dm, b]);
  assert(before.last_read_at === null, "no read time before reading");
  const seq = (await one("select chat_mark_read($1,$2,99) s", [dm, b])).s;
  const r1 = await one("select last_read_seq, last_read_at from chat_members where chat_id = $1 and user_id = $2", [dm, b]);
  assert(Number(seq) === 1 && Number(r1.last_read_seq) === 1 && r1.last_read_at !== null, "reading sets the read time (never past the newest message)");
  await db.query("update chat_members set last_read_at = '2020-01-01' where chat_id = $1 and user_id = $2", [dm, b]);
  await one("select chat_mark_read($1,$2,1) s", [dm, b]);
  const r2 = await one("select extract(year from last_read_at)::int y from chat_members where chat_id = $1 and user_id = $2", [dm, b]);
  assert(r2.y === 2020, "reading nothing new keeps the read time");
  const p = await one("select has_function_privilege('anon','chat_mark_read(uuid, uuid, bigint)','execute') f");
  assert(p.f === false, "chat_mark_read is closed to anon");
}

console.log("\n— chat receipts + replies (054) —");
{
  const a = (await one("insert into users (email, password_hash, first_name) values ('rc-a@x.com','h','Ann') returning id")).id;
  const b = (await one("insert into users (email, password_hash, first_name) values ('rc-b@x.com','h','Ben') returning id")).id;
  const dm = (await one("select chat_open_dm($1,$2) id", [a, b])).id;
  const other = (await one("select chat_open_dm($1,(select id from users where email = 'rt-a@x.com')) id", [a])).id;
  const m1 = (await json("select chat_send($1,$2,'First',null,$3,'{}','{}','{}') j", [dm, a, "00000000-0000-4000-8000-0000000000b1"])).message;
  const m2 = (await json("select chat_send($1,$2,'Answer',null,$3,'{}','{}','{}',false,$4) j", [dm, b, "00000000-0000-4000-8000-0000000000b2", m1.id])).message;
  assert(m2.reply_to && m2.reply_to.id === m1.id && m2.reply_to.body === "First" && m2.reply_to.sender_id === a, "a reply carries the quoted message's preview");
  const elsewhere = (await json("select chat_send($1,$2,'Elsewhere',null,$3,'{}','{}','{}') j", [other, a, "00000000-0000-4000-8000-0000000000b3"])).message;
  const m3 = (await json("select chat_send($1,$2,'Odd',null,$3,'{}','{}','{}',false,$4) j", [dm, a, "00000000-0000-4000-8000-0000000000b4", elsewhere.id])).message;
  assert(m3.reply_to === null, "quoting a message of another chat is dropped");
  const live = await json("select chat_send_live($1,$2,'Live quote',null,$3,'{}','{}','{}',false,$4) j", [dm, a, "00000000-0000-4000-8000-0000000000b5", m2.id]);
  assert(live.message.reply_to && live.message.reply_to.id === m2.id, "chat_send_live passes the quote on");
  const nine = await one("select count(*)::int n from pg_proc where proname = 'chat_send' and pronargs <> 10");
  assert(nine.n === 0, "only the 10-argument chat_send is left (calls by name find one)");
  // Ben's own message (2) means he has received up to 2; Ann's messages 3 and 4 are new to him.
  const before = await json("select chat_mark_delivered($1, array[$2]::uuid[], array[4]::bigint[]) j", [b, dm]);
  assert(before.length === 1 && Number(before[0].seq) === 4 && before[0].senders.includes(a) && !before[0].senders.includes(b), "delivery moves forward and names whose messages arrived");
  const again = await json("select chat_mark_delivered($1, array[$2]::uuid[], array[4]::bigint[]) j", [b, dm]);
  assert(again.length === 0, "delivering the same again changes nothing");
  const outsider = await json("select chat_mark_delivered($1, array[$2]::uuid[], array[9]::bigint[]) j", [b, other]);
  assert(outsider.length === 0, "a chat you're not in is never marked");
  let info = await json("select chat_message_receipts($1) j", [m3.id]);
  assert(info.length === 1 && info[0].user_id === b && info[0].delivered === true && !!info[0].delivered_at && info[0].read === false && info[0].read_at === null, "message info: delivered with a time, not read yet");
  await one("select chat_mark_read($1,$2,3) s", [dm, b]);
  info = await json("select chat_message_receipts($1) j", [m3.id]);
  assert(info[0].read === true && !!info[0].read_at, "message info: read with a time");
  const info4 = await json("select chat_message_receipts($1) j", [live.message.id]);
  assert(info4[0].delivered === true && info4[0].read === false, "a later message: delivered, not read yet");
  const sent = await json("select chat_send($1,$2,'Newest',null,$3,'{}','{}','{}') j", [dm, a, "00000000-0000-4000-8000-0000000000b6"]);
  const info5 = await json("select chat_message_receipts($1) j", [sent.message.id]);
  assert(info5[0].delivered === false && info5[0].read === false, "a message just sent is neither delivered nor read");
  const dmark = await one("select last_delivered_seq d, last_read_seq r from chat_members where chat_id = $1 and user_id = $2", [dm, a]);
  assert(Number(dmark.d) === Number(dmark.r) && Number(dmark.d) >= 4, "the sender's own messages count as received and read");
  const p = await one("select has_function_privilege('anon','chat_mark_delivered(uuid, uuid[], bigint[])','execute') f");
  assert(p.f === false, "chat_mark_delivered is closed to anon");
}

console.log("\n— series groups drop people, Inbox links (060) —");
{
  const mk = async (email, first, role = "member") => (await one("insert into users (email, password_hash, first_name, role) values ($1,'h',$2,$3) returning id", [email, first, role])).id;
  const [sa, sb2, sc] = [await mk("ser-a@x.com", "Sara"), await mk("ser-b@x.com", "Bhavin"), await mk("ser-c@x.com", "Chetna", "admin")];
  const ser = (await one("insert into meeting_series (name) values ('Chat series 060') returning id")).id;
  await db.query("insert into meeting_series_members (series_id, user_id) values ($1,$2), ($1,$3), ($1,$4)", [ser, sa, sb2, sc]);
  const g = (await json("select chat_series_group($1,$2,'Chat series 060',array[$3,$4]::uuid[],null) j", [ser, sa, sb2, sc])).id;
  const count = async () => (await one("select count(*)::int n from chat_members where chat_id = $1", [g])).n;
  assert((await count()) === 3, "a series group holds the series' people");
  await db.query("delete from meeting_series_members where series_id = $1 and user_id = $2", [ser, sb2]);
  assert(!(await one("select 1 x from chat_members where chat_id = $1 and user_id = $2", [g, sb2])), "taken off the series: out of its group (060)");
  await db.query("delete from meeting_series_members where series_id = $1 and user_id = $2", [ser, sa]);
  const own = await one("select count(*)::int n from chat_members where chat_id = $1 and role = 'owner'", [g]);
  assert((await count()) === 1 && own.n === 1, "the owner taken off hands the group on (060)");
  await db.query("delete from meeting_series_members where series_id = $1 and user_id = $2", [ser, sc]);
  assert((await count()) === 1, "an admin stays in the group (they see every meeting) (060)");
  await db.query("insert into meeting_series_members (series_id, user_id) values ($1,$2)", [ser, sb2]);
  await db.query("insert into chat_members (chat_id, user_id) values ($1,$2)", [g, sb2]);
  await db.query("delete from meeting_series where id = $1", [ser]);
  assert((await count()) === 2 && (await one("select series_id from chats where id = $1", [g])).series_id === null, "deleting the series keeps its group as it is (060)");
  const n = await one("insert into notifications (user_id, kind, message, url) values ($1,'my.day','Today: 1 due','/approvals') returning url", [sc]);
  assert(n.url === "/approvals", "notifications keep where a row leads (060)");
}

console.log("\n— read marks, read-only chats, trim (064) —");
{
  const a = (await one("insert into users (email, password_hash, first_name) values ('f64-a@x.com','h','Asha') returning id")).id;
  const b = (await one("insert into users (email, password_hash, first_name) values ('f64-b@x.com','h','Bimal') returning id")).id;
  const dm = (await one("select chat_open_dm($1,$2) id", [a, b])).id;
  const msgs = [];
  for (let i = 0; i < 4; i++) msgs.push((await json("select chat_send($1,$2,$3,null,null,'{}','{}','{}') j", [dm, a, "m" + i])).message);
  await one("select chat_mark_read($1,$2,4) x", [dm, b]);
  await one("select chat_mark_read($1,$2,2) x", [dm, b]);
  const mark = await one("select last_read_seq::int s from chat_members where chat_id = $1 and user_id = $2", [dm, b]);
  assert(mark.s === 4, "a read mark never moves back (064)");
  await db.query("update chats set archived_at = now() where id = $1", [dm]);
  let code = null;
  try { await one("select chat_react($1,$2,'👍') x", [msgs[0].id, b]); } catch (e) { code = e.code; }
  assert(code === "P0011", "no reactions in a read-only chat (064)");
  code = null;
  try { await one("select chat_pin($1,$2,true) x", [msgs[0].id, b]); } catch (e) { code = e.code; }
  assert(code === "P0011", "no pins in a read-only chat (064)");
  await db.query("update chats set archived_at = null where id = $1", [dm]);
  const reply = (await json("select chat_send($1,$2,'fresh reply',$3,null,'{}','{}','{}') j", [dm, b, msgs[0].id])).message;
  await db.query("update chat_messages set created_at = now() - interval '100 days' where id = any($1::uuid[])", [msgs.map((m) => m.id)]);
  await one("select chat_trim(90, 500) x");
  const kept = await one("select count(*)::int n from chat_messages where id = any($1::uuid[])", [[msgs[0].id, reply.id]]);
  const gone = await one("select count(*)::int n from chat_messages where id = any($1::uuid[])", [msgs.slice(1).map((m) => m.id)]);
  assert(kept.n === 2 && gone.n === 0, "trim keeps a thread with a recent reply, drops the rest (064)");
  const att = { chat: dm, by: a };
  await db.query("insert into chat_attachments (chat_id, uploaded_by, file_name, mime, size_bytes, drive_file_id) values ($1,$2,'a.png','image/png',1,'drive-064')", [att.chat, att.by]);
  code = null;
  try { await db.query("insert into chat_attachments (chat_id, uploaded_by, file_name, mime, size_bytes, drive_file_id) values ($1,$2,'a.png','image/png',1,'drive-064')", [att.chat, att.by]); } catch (e) { code = e.code; }
  assert(code === "23505", "one attachment row per stored file (064)");
}

console.log("\n— storage cleanup (065) —");
{
  const st = await one("select value from app_settings where key = 'storage_cleanup'");
  assert(st.value.enabled === false && st.value.video_months === 6, "cleanup starts switched off, 6-month videos (065)");
  const c1 = await one("select storage_claim('storage_cleanup_day', '2026-12-11') ok");
  const c2 = await one("select storage_claim('storage_cleanup_day', '2026-12-11') ok");
  const c3 = await one("select storage_claim('storage_cleanup_day', '2026-12-12') ok");
  assert(c1.ok === true && c2.ok === false && c3.ok === true, "the nightly run is claimed once per day (065)");
  let code = null;
  try { await one("select storage_claim('approval_policy', 'x') ok"); } catch (e) { code = e.code; }
  assert(code === "P0001", "the claim can't overwrite other settings (065)");
  const cols = await one("select count(*)::int n from information_schema.columns where table_name = 'meeting_recordings' and column_name in ('keep','cleanup_warned_at','video_removed_at')");
  assert(cols.n === 3, "recordings carry keep / notice / removed (065)");
  const t = await one("select count(*)::int n from information_schema.columns where table_name = 'task_removed_files'");
  assert(t.n >= 7, "removed task files are remembered (065)");
}

console.log("\n— panel posts (066) —");
{
  const m = await one("select cm.chat_id, cm.user_id from chat_members cm limit 1");
  await db.query("update chat_members set last_read_seq = (select last_seq from chats where id = $1) where chat_id = $1 and user_id = $2", [m.chat_id, m.user_id]);
  const unread = async () => (await json("select chat_list($1) j", [m.user_id])).find((c) => c.id === m.chat_id).unread;
  await db.query("select chat_system($1, 'Someone added Someone')", [m.chat_id]);
  assert((await unread()) === 0, "a membership line stays quiet (066)");
  await db.query("select chat_post($1, '📊 App · Week of 7 Dec', array[1,1,0])", [m.chat_id]);
  assert((await unread()) === 1, "a panel post counts as unread (066)");
  const p = await one("select kind, post, task_numbers from chat_messages where chat_id = $1 order by seq desc limit 1", [m.chat_id]);
  assert(p.kind === "system" && p.post === true && p.task_numbers.length === 1, "a post is a system line with its T-numbers (066)");
}

console.log("\n— release requests (067) —");
{
  const app = await one("select a.id, m.user_id from apps a join app_members m on m.app_id = a.id limit 1");
  const rel = await one("select id from releases where app_id = $1 limit 1", [app.id]);
  const ins = (kind, releaseId, version) => db.query("insert into release_requests (kind, app_id, release_id, platform, version_name, requested_by) values ($1, $2, $3, 'android', $4, $5)", [kind, app.id, releaseId, version, app.user_id]);
  await ins("create", null, "9.9.9-req");
  let code = null;
  try { await ins("create", null, "9.9.9-req"); } catch (e) { code = e.code; }
  assert(code === "23505", "one waiting new version per app, platform and name (067)");
  code = null;
  try { await ins("create", rel?.id ?? null, "9.9.8-req"); } catch (e) { code = e.code; }
  assert(code === "23514" || !rel, "a new-version request has no release (067)");
  if (rel) {
    await ins("edit", rel.id, "x");
    code = null;
    try { await ins("edit", rel.id, "x"); } catch (e) { code = e.code; }
    assert(code === "23505", "one waiting task change per release (067)");
  }
  const priv = await one("select has_table_privilege('anon','release_requests','select') a");
  assert(priv.a === false, "release requests are closed to the public API (067)");
  await db.query("delete from release_requests");
}

{
  // The one-per-version index is partial, so ON CONFLICT (release_id) can't use it: the app must not upsert on it.
  let code = null;
  try { await db.query("insert into release_requests (kind, app_id, release_id, platform, version_name, requested_by) select 'edit', r.app_id, r.id, r.platform, r.version_name, u.id from releases r, users u limit 1 on conflict (release_id) do nothing"); } catch (e) { code = e.code; }
  assert(code === "42P10", "release_requests: ON CONFLICT (release_id) is refused (partial index) — the code updates, else inserts (067)");
}
console.log("\n— task edit requests (068) —");
{
  const t = await one("select id, created_by from tasks where created_by is not null limit 1");
  await db.query("insert into task_edit_requests (task_id, patch, requested_by) values ($1, '{\"title\":\"x\"}', $2)", [t.id, t.created_by]);
  let code = null;
  try { await db.query("insert into task_edit_requests (task_id, patch, requested_by) values ($1, '{}', $2)", [t.id, t.created_by]); } catch (e) { code = e.code; }
  assert(code === "23505", "one waiting edit per task (068)");
  const priv = await one("select has_table_privilege('anon','task_edit_requests','select') a");
  assert(priv.a === false, "task edits are closed to the public API (068)");
  await db.query("delete from task_edit_requests");
}

console.log("\n— team features (069) —");
{
  const first = await one("select job_claim('test_job', '2026-12-18') c");
  const again = await one("select job_claim('test_job', '2026-12-18') c");
  const next = await one("select job_claim('test_job', '2026-12-19') c");
  assert(first.c === true && again.c === false && next.c === true, "job_claim wins once per period (069)");
  await db.query("delete from app_settings where key = 'test_job'");
  const u = await one("select id from users limit 1");
  await db.query("insert into standups (user_id, day, today_note) values ($1, '2026-12-18', 'x')", [u.id]);
  let code = null;
  try { await db.query("insert into standups (user_id, day) values ($1, '2026-12-18')", [u.id]); } catch (e) { code = e.code; }
  assert(code === "23505", "one standup per person per day (069)");
  await db.query("delete from standups");
  const a = await one("select id from apps limit 1");
  await db.query("insert into store_reviews (app_id, platform, review_id, rating) values ($1, 'android', 'r1', 4)", [a.id]);
  code = null;
  try { await db.query("insert into store_reviews (app_id, platform, review_id, rating) values ($1, 'android', 'r1', 5)", [a.id]); } catch (e) { code = e.code; }
  assert(code === "23505", "a store review is stored once (069)");
  await db.query("delete from store_reviews");
  const priv = await one("select has_table_privilege('anon','share_links','select') s, has_table_privilege('anon','standups','select') t, has_table_privilege('anon','app_vitals','select') v, has_table_privilege('anon','recording_clips','select') c");
  assert(priv.s === false && priv.t === false && priv.v === false && priv.c === false, "069 and 071 tables are closed to the public API");
  // (072) A link to the whole recording may never hold a file: turning it off deletes the file a row holds.
  const check = await one("select pg_get_constraintdef(oid) d from pg_constraint where conname = 'recording_clips_whole_file'");
  assert(/NOT whole/i.test(check?.d ?? "") && /drive_file_id IS NULL/i.test(check.d), "a whole-recording link can't hold a file (072)");
  const rec = await one("select id from meeting_recordings limit 1") ?? await one("insert into meeting_recordings (meeting_id, name, mime) select id, 'r', 'video/webm' from meetings limit 1 returning id");
  code = null;
  try { await db.query("insert into recording_clips (recording_id, title, from_sec, to_sec, mime, token_hash, whole, drive_file_id) values ($1, 't', 0, 9, 'video/webm', 'h1', true, 'f')", [rec.id]); } catch (e) { code = e.code; }
  assert(code === "23514", "the database refuses a file on a whole-recording link (072)");
  await db.query("insert into recording_clips (recording_id, title, from_sec, to_sec, mime, token_hash, whole) values ($1, 't', 0, 9, 'video/webm', 'h2', true)", [rec.id]);
  await db.query("delete from recording_clips where token_hash = 'h2'");
}

console.log(process.exitCode ? "\nFAILED" : "\nAll schema checks passed.");
await db.close();
