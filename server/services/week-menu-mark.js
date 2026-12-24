/**
 * The note on a plan that says "this client is still owed a week of menus".
 *
 * Week menus are made in the background after a plan is saved, and a server can be stopped
 * half way. The note lives in the plan's own change_log in the Chat DB, and it is written in
 * the same insert as the plan, so it cannot be lost:
 *
 *   { type: 'week_menus', state, at, runs, token, until, menu_ids }
 *
 *   state     'waiting' (owed) · 'running' (a server is on it until `until`) · 'done' · 'gave_up'
 *   token     which run holds it. A run that lost its token must not save.
 *   menu_ids  the extra plans a run is about to insert, so the next run can clear them if the
 *             server stopped between two inserts.
 *
 * Only plans that carry the note are picked up later. A plan from before this feature has no
 * note, so switching the feature on never remakes an old plan by itself.
 */

const { randomUUID } = require('crypto');

const MARK_TYPE = 'week_menus';
const TABLE = 'meal_plans_and_schemas';
/** How long one run may take before another server may take over. */
const LEASE_MS = 15 * 60 * 1000;
/** A new plan's own build starts at once; only look for a lost one after this. */
const GRACE_MS = 3 * 60 * 1000;
/** Runs per plan, so a menu that can never pass its checks does not cost a model call on every visit. */
const MAX_RUNS = 3;

const logOf = (row) => (Array.isArray(row?.change_log) ? row.change_log : []);
const readMark = (row) => logOf(row).find((entry) => entry && entry.type === MARK_TYPE) || null;
const withMark = (row, mark) => [...logOf(row).filter((entry) => !(entry && entry.type === MARK_TYPE)), mark];

const newMark = (at = new Date().toISOString()) => ({ type: MARK_TYPE, state: 'waiting', at, runs: 0 });

const isHeld = (mark, nowMs) => mark?.state === 'running' && Date.parse(mark.until) > nowMs;
const isClosed = (mark) => mark?.state === 'done' || mark?.state === 'gave_up';

/** Is this plan owed a week that nobody is making? */
function isOwed(mark, nowMs) {
  if (!mark || isClosed(mark) || isHeld(mark, nowMs)) return false;
  return mark.state === 'running' || nowMs - Date.parse(mark.at) > GRACE_MS;
}

async function readRow(adminDB, planId) {
  const { data, error } = await adminDB
    .from(TABLE)
    .select('id, user_code, status, schema, change_log, updated_at')
    .eq('id', planId)
    .maybeSingle();
  if (error && error.code !== 'PGRST116') throw error;
  return data || null;
}

/** Writes the note only if the row is still as it was read (updated_at moves on every update). */
async function writeMark(adminDB, row, mark) {
  const { data, error } = await adminDB
    .from(TABLE)
    .update({ change_log: withMark(row, mark), updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('updated_at', row.updated_at)
    .select('id');
  if (error) throw error;
  return Array.isArray(data) && data.length === 1;
}

/** Take the plan for one run. → { token } or { skipped: reason }. `cleanup` runs are not counted. */
async function claim(adminDB, planId, nowMs, { cleanup = false } = {}) {
  const row = await readRow(adminDB, planId);
  if (!row) return { skipped: 'chat_row_missing' };
  const mark = readMark(row) || newMark(new Date(nowMs).toISOString());
  if (isHeld(mark, nowMs)) return { skipped: 'running_elsewhere' };
  if (isClosed(mark)) return { skipped: mark.state === 'done' ? 'already_done' : 'gave_up' };
  if (!cleanup && (mark.runs || 0) >= MAX_RUNS) {
    await writeMark(adminDB, row, { ...mark, state: 'gave_up', token: null, until: null });
    return { skipped: 'gave_up' };
  }
  const token = randomUUID();
  const taken = await writeMark(adminDB, row, {
    ...mark, state: 'running', runs: (mark.runs || 0) + (cleanup ? 0 : 1), token, until: new Date(nowMs + LEASE_MS).toISOString(),
  });
  return taken ? { token } : { skipped: 'running_elsewhere' };
}

/** Change the note while holding it. → false when another run has it now. */
async function updateHeld(adminDB, planId, token, patch) {
  const row = await readRow(adminDB, planId);
  const mark = readMark(row);
  if (!mark || mark.token !== token) return false;
  return writeMark(adminDB, row, { ...mark, ...patch });
}

/** End a run: 'done', or 'waiting' for one more try (then 'gave_up' after MAX_RUNS). */
async function release(adminDB, planId, token, state) {
  const row = await readRow(adminDB, planId);
  const mark = readMark(row);
  if (!mark || mark.token !== token) return false;
  const next = state === 'waiting' && mark.runs >= MAX_RUNS ? 'gave_up' : state;
  return writeMark(adminDB, row, { ...mark, state: next, token: null, until: null, menu_ids: null });
}

module.exports = { MARK_TYPE, LEASE_MS, GRACE_MS, MAX_RUNS, newMark, readMark, isHeld, isClosed, isOwed, readRow, claim, updateHeld, release };
