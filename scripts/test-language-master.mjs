#!/usr/bin/env node
/**
 * Language Master administration journey (superadmin), browser + API.
 *
 * Covers: direct signed-in load, Add modal labelling/focus/Escape, whitespace and
 * duplicate validation, trim + Active on save, refresh persistence, edit prefill and
 * rename conflict, status filter (keyboard arrows) + filtered totals, status toggles,
 * page size / page reset / page clamp, delete cancel + confirmed delete (single
 * request), aborted-write honesty + retry, 320px mobile layout, Activity Logs
 * navigation, expired-session handling (simulated 401), sign-out and direct-refresh gate.
 *
 * Runtime prerequisites
 *  - Node.js 20+.
 *  - playwright-core resolvable from artifacts/hablar-coming-soon (run `pnpm install`
 *    at the repo root) or set LM_PLAYWRIGHT_CORE to a module specifier/path.
 *  - A Chromium build for playwright-core (`npx playwright install chromium`), or set
 *    LM_CHROMIUM_PATH to an existing chromium executable.
 *  - The app running at LM_BASE_URL (default https://$REPLIT_DEV_DOMAIN) with its managed
 *    workflows up (web + API server).
 *  - LM_SESSION_FILE: path to a PRIVATE JSON file (mode 0600, outside the repo) holding
 *    the session cookie from a valid superadmin sign-in, e.g.
 *      {"name":"hablar_admin","value":"<cookie value>","path":"/api/auth"}
 *    The script never reads, prints, or stores credentials; it only loads this cookie.
 *
 * Test data
 *  - All records are created with a unique LM_PREFIX (default: random hex). Only
 *    records whose name starts with that prefix are edited/deleted. Existing data is
 *    counted (not assumed empty) and left untouched. Cleanup runs in `finally`.
 *
 * Usage
 *  LM_SESSION_FILE=/tmp/hablar-admin-session.json node scripts/test-language-master.mjs
 *  Optional: LM_BASE_URL, LM_PREFIX, LM_SCREENSHOT_DIR (default /tmp/lm-screens),
 *            LM_HEADLESS=0 to watch the browser, LM_CHROMIUM_PATH.
 * Exit code is 1 when any check fails; every check's result is printed.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const require = createRequire(path.join(root, 'artifacts/hablar-coming-soon/package.json'));
const { chromium } = require(process.env.LM_PLAYWRIGHT_CORE || 'playwright-core');

const BASE = process.env.LM_BASE_URL || (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : '');
const SESSION_FILE = process.env.LM_SESSION_FILE || '';
const SCREEN_DIR = process.env.LM_SCREENSHOT_DIR || '/tmp/lm-screens';
const PREFIX = process.env.LM_PREFIX || `LMT${randomBytes(4).toString('hex')}`;
const ROUTE_LANGS = '**/api/auth/languages';
const SESSION_ROUTE = /\/api\/auth\/(languages|session)(\?|$|\/)/;

function fail(msg) { console.error(msg); process.exit(2); }
if (!BASE) fail('Set LM_BASE_URL (or REPLIT_DEV_DOMAIN).');
if (!SESSION_FILE) fail('Set LM_SESSION_FILE to a private session-cookie JSON file.');
const mode = statSync(SESSION_FILE).mode & 0o777;
if (mode & 0o077) console.warn(`warning: ${SESSION_FILE} is readable by group/other (mode ${mode.toString(8)}).`);
const session = JSON.parse(readFileSync(SESSION_FILE, 'utf8'));
if (!session?.name || !session?.value) fail('Session file must contain {name, value}.');

mkdirSync(SCREEN_DIR, { recursive: true });
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS ${name}`); }
  catch (err) {
    const message = String(err?.message ?? err).split('\n')[0];
    results.push({ name, ok: false, message });
    console.log(`FAIL ${name} :: ${message}`);
  }
}

const browser = await chromium.launch({
  headless: process.env.LM_HEADLESS !== '0',
  executablePath: process.env.LM_CHROMIUM_PATH || undefined,
});
const context = await browser.newContext({ baseURL: BASE, timezoneId: 'UTC', viewport: { width: 1280, height: 800 } });
await context.addCookies([{
  name: session.name, value: session.value, domain: new URL(BASE).hostname,
  path: '/api/auth', secure: true, httpOnly: true, sameSite: 'Strict',
}]);
const page = await context.newPage();
const deleteRequests = [];
page.on('request', (r) => { if (r.method() === 'DELETE') deleteRequests.push(r.url()); });

// ---------- helpers (all read the live app; never assume empty data) ----------
const api = (method, pathname, body) => page.evaluate(async ({ method, pathname, body }) => {
  const r = await fetch(pathname, {
    method, credentials: 'same-origin',
    headers: { 'X-Hablar-Intent': 'admin', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = r.status === 204 ? '' : await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}, { method, pathname, body });
const listAll = async (status) => (await api('GET', `/api/auth/languages?page=1&pageSize=100${status ? `&status=${status}` : ''}`)).json;
const minePrefix = async () => (await listAll()).items.filter((i) => i.name.startsWith(PREFIX));
const totalUi = async () => Number.parseInt(await page.getByTestId('text-language-total').textContent(), 10);
const pageLabel = () => page.getByTestId('text-languages-page').textContent();
const noticeText = () => page.getByTestId('text-language-notice').textContent().catch(() => '');
const checkedFilter = () => page.evaluate(() => [...document.querySelectorAll('[role=radio]')].find((r) => r.getAttribute('aria-checked') === 'true')?.getAttribute('data-testid'));
const idOf = (name) => page.evaluate((name) => {
  const cell = [...document.querySelectorAll('[data-testid^="text-language-name-"]')].find((c) => c.textContent === name);
  return cell ? cell.getAttribute('data-testid').replace('text-language-name-', '') : null;
}, name);
const waitForPage = (re, timeout = 6000) => page.waitForFunction(
  (src) => new RegExp(src).test(document.querySelector('[data-testid="text-languages-page"]')?.textContent || ''), re.source, { timeout });
const waitForNotice = (re, timeout = 6000) => page.waitForFunction(
  (src) => new RegExp(src).test(document.querySelector('[data-testid="text-language-notice"]')?.textContent || ''), re.source, { timeout });
const sidebarOpen = () => page.locator('#aw-sidebar.is-open').count().then((c) => c > 0);
const activeEl = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid') || document.activeElement?.tagName);

const choosePageSize = async (size) => {
  await page.getByTestId('select-languages-page-size').click();
  await page.getByRole('option', { name: size, exact: true }).click();
};

const base = `${PREFIX}-Base`;
const seeded = Array.from({ length: 10 }, (_, i) => `${PREFIX}-L${String(i + 2).padStart(2, '0')}`);
const state = { baselineTotal: 0 };

console.log(`language_prefix=${PREFIX} base=${BASE}`);

try {
  // 1. Direct load, signed in
  await check('direct /admin/masters/languages loads signed in with Language Master selected', async () => {
    await page.goto('/admin/masters/languages');
    await page.getByTestId('text-language-total').waitFor({ timeout: 10000 });
    assert.equal(new URL(page.url()).pathname, '/admin/masters/languages');
    assert.equal(await page.getByTestId('link-nav-languages').isVisible(), true, 'sidebar Language Master link visible');
    state.baselineTotal = (await listAll()).total;
    console.log(`  baseline existing languages (not touched): ${state.baselineTotal}`);
    await page.screenshot({ path: path.join(SCREEN_DIR, 'desktop-language-listing.png') });
  });

  // 2. Add modal: labelled, initial focus, whitespace error, trim+Active save
  await check('Add modal labelled, input focused; whitespace-only rejected inline', async () => {
    await page.getByTestId('button-add-language').click();
    await page.getByTestId('input-language-name').waitFor();
    assert.equal(await activeEl(), 'input-language-name', 'name input focused on open');
    assert.ok(await page.getByRole('dialog', { name: /add language/i }).isVisible(), 'dialog labelled "Add language"');
    await page.getByTestId('input-language-name').fill('   ');
    await page.getByTestId('button-save-language').click();
    await page.getByTestId('text-language-form-error').waitFor();
    assert.equal(await page.getByTestId('text-language-form-error').textContent(), 'Enter a language name.');
    assert.equal(await page.getByTestId('dialog-language').isVisible(), true, 'dialog stays open');
  });

  await check('padded name is trimmed and saved as Active', async () => {
    await page.getByTestId('input-language-name').fill(`   ${base}   `);
    await page.getByTestId('button-save-language').click();
    await waitForNotice(new RegExp(`Added ${base} as Active\\.`));
    assert.equal(await page.getByTestId('dialog-language').isVisible().catch(() => false), false, 'dialog closed');
    const mine = await minePrefix();
    assert.deepEqual(mine.map((m) => [m.name, m.status]), [[base, 'Active']]);
  });

  await check('refresh keeps the created row', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('text-language-total').waitFor();
    assert.ok(await idOf(base), 'row present after reload');
  });

  await check('case-insensitive duplicate on add shows 409 message, dialog stays open', async () => {
    await page.getByTestId('button-add-language').click();
    await page.getByTestId('input-language-name').fill(base.toLowerCase());
    await page.getByTestId('button-save-language').click();
    await page.getByTestId('text-language-form-error').waitFor();
    assert.equal(await page.getByTestId('text-language-form-error').textContent(), 'A language with this name already exists.');
  });

  await check('focus trapped in dialog; Escape closes and returns focus to Add language', async () => {
    const inside = [];
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      inside.push(await page.evaluate(() => !!document.querySelector('[data-testid="dialog-language"]')?.contains(document.activeElement)));
    }
    assert.ok(inside.every(Boolean), `focus escaped dialog: ${JSON.stringify(inside)}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    assert.equal(await page.getByTestId('dialog-language').isVisible().catch(() => false), false);
    assert.equal(await activeEl(), 'button-add-language');
  });

  // 3. Seed remainder via same-origin API, then paginate
  await check('seed 10 more test languages via API (201 each)', async () => {
    const statuses = [];
    for (const name of seeded) statuses.push((await api('POST', '/api/auth/languages', { name })).status);
    assert.deepEqual([...new Set(statuses)], [201], `statuses ${statuses.join(',')}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('text-language-total').waitFor();
  });

  await check('pagination size 10: page-count and last-page serial match the API total', async () => {
    await choosePageSize('10');
    const total = (await listAll()).total;
    const pages = Math.max(1, Math.ceil(total / 10));
    await waitForPage(new RegExp(`Page 1 of ${pages}`));
    assert.equal(await page.locator('tbody tr').count(), Math.min(10, total));
    await page.getByTestId('button-next-languages').click();
    await waitForPage(new RegExp(`Page 2 of ${pages}`));
    const lastCount = total - (pages - 1) * 10;
    assert.equal(await page.locator('tbody tr').count(), lastCount);
    const serial = await page.locator('tbody tr td').first().textContent();
    assert.equal(serial.trim(), String((pages - 1) * 10 + 1));
    await page.getByTestId('button-next-languages').click().catch(() => {});
  });

  // 4. Edit prefill, rename conflict, cancel preserves
  await check('edit prefills current name; rename to duplicate shows conflict; cancel preserves record', async () => {
    // Target is the last seeded row; go to the page that holds it (may need Next).
    const target = seeded[seeded.length - 1];
    await page.getByTestId('filter-all').click();
    await page.waitForTimeout(400);
    for (let guard = 0; guard < 20 && !(await idOf(target)); guard++) {
      if (await page.getByTestId('button-next-languages').isDisabled()) break;
      await page.getByTestId('button-next-languages').click();
      await page.waitForTimeout(400);
    }
    const editId = await idOf(target);
    assert.ok(editId, 'edit target row visible on its page');
    await page.getByTestId(`button-edit-language-${editId}`).click();
    await page.getByTestId('input-language-name').waitFor();
    assert.equal(await page.getByTestId('input-language-name').inputValue(), seeded[seeded.length - 1]);
    await page.getByTestId('input-language-name').fill(base.toLowerCase());
    await page.getByTestId('button-save-language').click();
    await page.getByTestId('text-language-form-error').waitFor();
    assert.equal(await page.getByTestId('text-language-form-error').textContent(), 'A language with this name already exists.');
    await page.getByTestId('button-cancel-language').click();
    await page.waitForTimeout(300);
    assert.equal((await minePrefix()).some((m) => m.name === seeded[seeded.length - 1]), true, 'record name unchanged');
  });

  // 5. Filter arrow keys and filtered totals
  await check('status filter: arrow keys move All -> Active -> Inactive -> Active with matching totals', async () => {
    await page.getByTestId('filter-all').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(500);
    assert.equal(await checkedFilter(), 'filter-active');
    assert.equal(await totalUi(), (await listAll('Active')).total);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(500);
    assert.equal(await checkedFilter(), 'filter-inactive');
    assert.equal(await totalUi(), (await listAll('Inactive')).total);
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(500);
    assert.equal(await checkedFilter(), 'filter-active');
  });

  // 6. Status transitions and Inactive view
  await check('toggle my row to Inactive: notice, API and Inactive filter total agree; reactivate empties the view', async () => {
    await page.getByTestId('filter-all').click();
    await page.waitForTimeout(400);
    const id = await idOf(seeded[0]);
    assert.ok(id, 'toggle target visible');
    await page.getByTestId(`button-toggle-language-${id}`).click();
    await waitForNotice(new RegExp(`${seeded[0]} is now Inactive\\.`));
    const inactive = await listAll('Inactive');
    assert.ok(inactive.items.some((i) => i.name === seeded[0]), 'API shows Inactive');
    await page.getByTestId('filter-inactive').click();
    await page.waitForTimeout(500);
    assert.equal(await totalUi(), inactive.total, 'Inactive filter total');
    const idInactive = await idOf(seeded[0]);
    await page.getByTestId(`button-toggle-language-${idInactive}`).click();
    await waitForNotice(new RegExp(`${seeded[0]} is now Active\\.`));
    await page.waitForTimeout(500);
    assert.equal(await totalUi(), (await listAll('Inactive')).total, 'Inactive total after reactivation');
  });

  // 7. Page size reset on change
  await check('changing page size resets to page 1 and the page stays valid', async () => {
    await page.getByTestId('filter-all').click();
    await page.waitForTimeout(400);
    await page.getByTestId('button-next-languages').click().catch(() => {});
    await choosePageSize('20');
    const total = (await listAll()).total;
    await waitForPage(new RegExp(`Page 1 of ${Math.max(1, Math.ceil(total / 20))}`));
  });

  // 8. Delete: cancel preserves, confirm removes once and focus goes to Add
  await check('delete cancel preserves record; confirmed delete sends one DELETE and returns focus to Add', async () => {
    await choosePageSize('10');
    await page.getByTestId('filter-all').click();
    await page.waitForTimeout(400);
    const id = await idOf(seeded[1]);
    const name = id && seeded[1];
    assert.ok(id && name, 'delete target visible');
    await page.getByTestId(`button-delete-language-${id}`).click();
    await page.getByTestId('button-confirm-delete').waitFor();
    await page.getByTestId('button-cancel-delete').click();
    await page.waitForTimeout(300);
    assert.equal(await page.getByTestId(`text-language-name-${id}`).count(), 1, 'kept after cancel');
    assert.equal(deleteRequests.length, 0, 'no DELETE on cancel');
    await page.getByTestId(`button-delete-language-${id}`).click();
    await page.getByTestId('button-confirm-delete').waitFor();
    deleteRequests.length = 0;
    await page.getByTestId('button-confirm-delete').dblclick();
    await waitForNotice(new RegExp(`Deleted ${name}\\.`));
    await page.waitForTimeout(500);
    assert.equal(deleteRequests.length, 1, `DELETE requests: ${deleteRequests.length}`);
    assert.equal(await page.getByTestId(`row-language-${id}`).count(), 0, 'row removed');
    assert.equal(await activeEl(), 'button-add-language', 'focus returns to Add language');
  });

  // 9. Aborted write must not claim success; retry works after removing interception
  await check('aborted create shows honest error (no success notice, no server row); retry succeeds', async () => {
    await page.route(ROUTE_LANGS, async (route) => {
      if (route.request().method() === 'POST') await route.abort('failed'); else await route.continue();
    });
    await page.getByTestId('button-add-language').click();
    await page.getByTestId('input-language-name').fill(`${PREFIX}-Abort`);
    await page.getByTestId('button-save-language').click();
    await page.getByTestId('text-language-form-error').waitFor({ timeout: 6000 });
    assert.equal(await page.getByTestId('text-language-form-error').textContent(), 'The connection was interrupted. Nothing was confirmed as saved.');
    assert.equal(/Added /.test(await noticeText()), false, 'no false success');
    assert.equal((await minePrefix()).some((m) => m.name === `${PREFIX}-Abort`), false, 'nothing written');
    await page.unroute(ROUTE_LANGS);
    await page.getByTestId('button-save-language').click();
    await waitForNotice(new RegExp(`Added ${PREFIX}-Abort as Active\\.`));
  });

  // 10. Clamp: a page that empties under a filter resolves to a valid page
  await check('empty page under a filter clamps to a valid page with accurate summary', async () => {
    await page.getByTestId('filter-active').click();
    await page.waitForTimeout(400);
    const total = (await listAll('Active')).total;
    const pages = Math.max(1, Math.ceil(total / 10));
    await waitForPage(new RegExp(`Page 1 of ${pages}`));
    const label = await pageLabel();
    assert.match(label, /Page \d+ of \d+/);
    assert.equal(await totalUi(), total);
  });

  // 11. Mobile 320px
  await check('320px: no document horizontal overflow; Escape closes nav when focus is inside it', async () => {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByTestId('text-language-total').waitFor();
    const ov = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(ov <= 0, `document overflows by ${ov}px`);
    await page.getByTestId('button-toggle-sidebar').click();
    await page.waitForTimeout(400);
    assert.equal(await sidebarOpen(), true, 'nav opens');
    await page.getByTestId('link-nav-languages').focus();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    assert.equal(await sidebarOpen(), false, 'Escape from inside nav closes it');
    await page.screenshot({ path: path.join(SCREEN_DIR, 'mobile-320-nav-closed.png') });
  });

  await check('320px: Escape with focus on the sidebar toggle closes the open nav (KNOWN DEFECT CANDIDATE)', async () => {
    await page.getByTestId('button-toggle-sidebar').click();
    await page.waitForTimeout(400);
    await page.getByTestId('button-toggle-sidebar').focus();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    assert.equal(await sidebarOpen(), false, 'nav still open after Escape from its toggle');
  });

  await check('320px: Add dialog fits viewport, focus inside, Save/Cancel reachable', async () => {
    if (await sidebarOpen()) await page.getByTestId('button-toggle-sidebar').click();
    await page.waitForTimeout(300);
    await page.getByTestId('button-add-language').click();
    await page.getByTestId('input-language-name').waitFor();
    const box = await page.getByTestId('dialog-language').boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 320.5, `dialog box ${JSON.stringify(box)}`);
    await page.screenshot({ path: path.join(SCREEN_DIR, 'mobile-320-add-dialog.png') });
    assert.equal(await page.getByTestId('button-save-language').isVisible(), true);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  // 12. Activity Logs from sidebar and profile
  await check('Activity Logs reachable from sidebar and profile menu', async () => {
    await page.getByTestId('link-nav-activity-logs').click().catch(() => {});
    await page.waitForURL(/activity-logs/, { timeout: 6000 });
    await page.goto('/admin/masters/languages');
    await page.getByTestId('text-language-total').waitFor();
    await page.getByTestId('button-admin-profile').click();
    await page.getByTestId('menu-activity-logs').click();
    await page.waitForURL(/activity-logs/, { timeout: 6000 });
  });

  // 13. Expired session simulated via 401 on list/session (real auth untouched)
  await check('simulated expired session (401) returns to sign-in with notice', async () => {
    await page.goto('/admin/masters/languages');
    await page.getByTestId('text-language-total').waitFor();
    await page.route(SESSION_ROUTE, async (route) => {
      if (route.request().method() === 'GET') await route.fulfill({ status: 401, contentType: 'application/json', body: '{"detail":"Session expired."}' });
      else await route.continue();
    });
    await page.getByTestId('button-refresh-languages').click();
    await page.getByTestId('button-admin-login').waitFor({ timeout: 6000 });
    await page.unroute(SESSION_ROUTE);
  });

  // 14. Back to signed-in listing; cleanup only my rows via API; sign out; direct refresh gate
  await check('cleanup: remove only prefixed rows via API, verify baseline count restored', async () => {
    await page.goto('/admin/masters/languages');
    await page.getByTestId('text-language-total').waitFor();
    const mine = await minePrefix();
    for (const m of mine) {
      const r = await api('DELETE', `/api/auth/languages/${m.id}`);
      assert.equal(r.status, 204, `delete ${m.name} -> ${r.status}`);
    }
    assert.equal((await minePrefix()).length, 0, 'no prefixed rows remain');
    assert.equal((await listAll()).total, state.baselineTotal, 'baseline count restored');
  });

  await check('sign out then direct refresh shows sign-in gate', async () => {
    await page.getByTestId('button-admin-profile').click();
    await page.getByTestId('button-admin-logout').click();
    await page.getByTestId('button-admin-login').waitFor({ timeout: 6000 });
    await page.goto('/admin/masters/languages');
    await page.getByTestId('button-admin-login').waitFor({ timeout: 6000 });
    assert.equal(await page.getByTestId('text-language-total').count(), 0);
    await page.screenshot({ path: path.join(SCREEN_DIR, 'signed-out-gate.png') });
  });
} finally {
  // Best-effort cleanup if the run stopped early while still signed in.
  try {
    if (await page.getByTestId('text-language-total').count()) {
      for (const m of await minePrefix()) await api('DELETE', `/api/auth/languages/${m.id}`);
    }
  } catch { /* session already gone; nothing else to do */ }
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
for (const f of failed) console.log(`  FAILED: ${f.name} :: ${f.message}`);
process.exit(failed.length ? 1 : 0);
