/**
 * A client's own edits to a meal plan, mirrored into the Chat DB (meal_plans_and_schemas).
 *
 * The plan the client sees lives in client_meal_plans. Its Chat DB twin is the row whose id is
 * client_meal_plans.original_meal_plan_id (AI plans use the same id in both; plans activated
 * on the dietitian site point back to the dietitian's row). That original row is never changed
 * or deleted here. An edit (by hand or by the AI) retires it and adds one active copy that
 * carries the edited menu and a change_log entry { type: 'client_edit', edit_of: <original id> }.
 * "Reset" deletes that copy and brings the original back.
 */

const { randomUUID } = require('crypto');

const PLAN_COLUMNS =
  'id, user_code, original_meal_plan_id, meal_plan_name, dietitian_id, daily_total_calories, macros_target, active_days';

/** The client_meal_plans row, only when it belongs to this user; otherwise null. */
async function loadOwnPlan(clientDB, planId, userCode, extraColumns = '') {
  if (!planId || !userCode) return null;
  const columns = extraColumns ? `${PLAN_COLUMNS}, ${extraColumns}` : PLAN_COLUMNS;
  const { data, error } = await clientDB.from('client_meal_plans').select(columns).eq('id', planId).maybeSingle();
  if (error || !data) return null;
  return data.user_code === userCode ? data : null;
}

function isCopyOf(row, originalId) {
  const log = Array.isArray(row?.change_log) ? row.change_log : [];
  return log.some((entry) => entry && entry.type === 'client_edit' && entry.edit_of === originalId);
}

/**
 * The Chat DB rows that belong to this client plan:
 *   original  the row with the original id (any status), or null
 *   copies    active edit copies of it (normally one)
 * Copies made before the change_log marker existed are recognised only when the original is
 * retired and exactly one other active row has the same name and no marker.
 */
async function findChatRows(adminDB, plan) {
  const originalId = plan.original_meal_plan_id || plan.id;
  const { data: original } = await adminDB
    .from('meal_plans_and_schemas')
    .select('id, user_code, status, schema, meal_plan_name')
    .eq('id', originalId)
    .eq('record_type', 'meal_plan')
    .maybeSingle();
  const ownOriginal = original && original.user_code === plan.user_code ? original : null;

  const { data: active } = await adminDB
    .from('meal_plans_and_schemas')
    .select('id, meal_plan_name, change_log, status')
    .eq('user_code', plan.user_code)
    .eq('record_type', 'meal_plan')
    .eq('status', 'active');
  const rows = (active || []).filter((r) => r.id !== originalId);

  let copies = rows.filter((r) => isCopyOf(r, originalId));
  if (!copies.length && ownOriginal && ownOriginal.status !== 'active') {
    const unmarked = rows.filter(
      (r) => r.meal_plan_name === plan.meal_plan_name && !(Array.isArray(r.change_log) && r.change_log.length),
    );
    if (unmarked.length === 1) copies = unmarked;
  }
  return { originalId, original: ownOriginal, copies };
}

/**
 * Put the client's edited menu into the Chat DB: update the existing copy, or retire the
 * original and add a copy. Does nothing when the original row can't be found (never guesses).
 * Returns 'updated' | 'copied' | 'skipped'.
 */
async function saveClientEditToChat({ adminDB, plan, menu, now = new Date().toISOString() }) {
  if (!adminDB || !plan || !menu) return 'skipped';
  const { originalId, original, copies } = await findChatRows(adminDB, plan);

  if (copies.length) {
    const { error } = await adminDB
      .from('meal_plans_and_schemas')
      .update({ meal_plan: menu, updated_at: now })
      .eq('id', copies[0].id);
    if (error) throw error;
    return 'updated';
  }
  if (!original) return 'skipped';

  const copyId = randomUUID();
  const { error: insertError } = await adminDB.from('meal_plans_and_schemas').insert({
    id: copyId,
    record_type: 'meal_plan',
    dietitian_id: plan.dietitian_id || null,
    user_code: plan.user_code,
    meal_plan_name: plan.meal_plan_name || original.meal_plan_name || 'Meal Plan',
    schema: original.schema || null,
    meal_plan: menu,
    status: 'active',
    active_from: now,
    active_days: plan.active_days || null,
    daily_total_calories: plan.daily_total_calories || null,
    macros_target: plan.macros_target || null,
    change_log: [{ type: 'client_edit', edit_of: originalId, at: now }],
    created_at: now,
    updated_at: now,
  });
  if (insertError) throw insertError;

  if (original.status === 'active') {
    const { error: retireError } = await adminDB
      .from('meal_plans_and_schemas')
      .update({ status: 'expired', active_until: now, updated_at: now })
      .eq('id', originalId);
    if (retireError) {
      // Two active menus would be worse than none mirrored: take the copy back out.
      await adminDB.from('meal_plans_and_schemas').delete().eq('id', copyId);
      throw retireError;
    }
  }
  return 'copied';
}

/**
 * Undo the client's edits in the Chat DB: delete the edit copies and bring the original back.
 * When the original row is missing, the newest retired row with the plan's name comes back
 * (the old behaviour). Returns 'restored' | 'skipped'.
 */
async function clearClientEditInChat({ adminDB, plan, now = new Date().toISOString() }) {
  if (!adminDB || !plan) return 'skipped';
  const { originalId, original, copies } = await findChatRows(adminDB, plan);

  for (const copy of copies) {
    const { error } = await adminDB.from('meal_plans_and_schemas').delete().eq('id', copy.id);
    if (error) throw error;
  }

  if (original) {
    if (original.status !== 'active') {
      const { error } = await adminDB
        .from('meal_plans_and_schemas')
        .update({ status: 'active', active_from: now, active_until: null, updated_at: now })
        .eq('id', originalId);
      if (error) throw error;
    }
    return 'restored';
  }

  if (!copies.length) return 'skipped';
  const { data: previous } = await adminDB
    .from('meal_plans_and_schemas')
    .select('id')
    .eq('user_code', plan.user_code)
    .eq('record_type', 'meal_plan')
    .eq('meal_plan_name', plan.meal_plan_name)
    .neq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (previous?.id) {
    await adminDB
      .from('meal_plans_and_schemas')
      .update({ status: 'active', active_from: now, active_until: null, updated_at: now })
      .eq('id', previous.id);
  }
  return 'restored';
}

module.exports = { loadOwnPlan, findChatRows, saveClientEditToChat, clearClientEditInChat, isCopyOf };
