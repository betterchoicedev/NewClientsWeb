const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const routes = fs.readFileSync(path.join(__dirname, '../modules/billing/billing.routes.js'), 'utf8');
const lines = routes.split(/\r?\n/).filter((line) => line.startsWith('router.') && line.includes("'/stripe/"));

test('every /stripe route asks who is signed in', () => {
  assert.ok(lines.length >= 6);
  for (const line of lines) assert.match(line, /requireAuth/, line);
});

test('no /stripe route takes an id of a plan or a customer from the caller', () => {
  for (const line of lines) assert.doesNotMatch(line, /'\/stripe\/[^']*:/, line);
});
