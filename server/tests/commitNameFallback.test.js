const test = require('node:test');
const assert = require('node:assert');
const { withSavedName } = require('../modules/onboarding/onboarding.service');

function fakeClientDB(row, calls = []) {
  return {
    from(table) {
      const q = {
        select() { return q; },
        eq(k, v) { calls.push([table, k, v]); return q; },
        maybeSingle: async () => {
          if (row instanceof Error) throw row;
          return { data: row, error: null };
        },
      };
      return q;
    },
  };
}

test('answers with a name are left alone (no database read)', async () => {
  const calls = [];
  const answers = { first_name: 'Dana', last_name: 'Levi', language: 'he' };
  const out = await withSavedName(answers, 'u1', { clientDB: fakeClientDB({ first_name: 'X', last_name: 'Y' }, calls) });
  assert.strictEqual(out, answers);
  assert.deepEqual(calls, []);
});

test('a missing name comes from this login\'s clients row', async () => {
  const calls = [];
  const out = await withSavedName({ language: 'he', goal: 'lose' }, 'u1', {
    clientDB: fakeClientDB({ first_name: 'Eitan', last_name: 'R' }, calls),
  });
  assert.deepEqual(out, { language: 'he', goal: 'lose', first_name: 'Eitan', last_name: 'R' });
  assert.deepEqual(calls, [['clients', 'user_id', 'u1']]);
});

test('only the missing half is filled', async () => {
  const out = await withSavedName({ first_name: 'Typed', last_name: '' }, 'u1', {
    clientDB: fakeClientDB({ first_name: 'Saved', last_name: 'Name' }),
  });
  assert.equal(out.first_name, 'Typed');
  assert.equal(out.last_name, 'Name');
});

test('no row or a failing read keeps the answers as they were', async () => {
  assert.deepEqual(await withSavedName({ language: 'en' }, 'u1', { clientDB: fakeClientDB(null) }), { language: 'en' });
  assert.deepEqual(await withSavedName({ language: 'en' }, 'u1', { clientDB: fakeClientDB(new Error('db down')) }), { language: 'en' });
});
