import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let viteServer;
let browser;
let appUrl;

async function findFreePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

before(async () => {
  const port = await findFreePort();
  appUrl = `http://127.0.0.1:${port}`;
  Object.assign(process.env, {
    PORT: String(port),
    BASE_PATH: '/',
    SITE_ORIGIN: 'https://hablar.example',
  });
  viteServer = await createServer({
    configFile: path.resolve(packageDir, 'vite.config.ts'),
    server: { host: '127.0.0.1', port, strictPort: true },
  });
  await viteServer.listen();

  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || execFileSync('which', ['chromium'], { encoding: 'utf8' }).trim(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close();
  await viteServer?.close();
});

function authenticatedSession() {
  const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  return {
    authenticated: true,
    role: 'superadmin',
    idleExpiresAt: expiry,
    absoluteExpiresAt: expiry,
  };
}

// Made-up signups, one a day from 1 to 25 March 2026, newest first.
const CONTACTS = Array.from({ length: 25 }, (_, index) => {
  const day = String(25 - index).padStart(2, '0');
  return { id: `contact-${day}`, email: `day${day}@example.com`, phone: null, signedUpAt: `2026-03-${day}T06:00:00+00:00` };
});

function viewPage({ page = 1, pageSize = 10, startDate, endDate }) {
  const matches = CONTACTS.filter(({ signedUpAt }) => {
    const date = signedUpAt.slice(0, 10);
    return (!startDate || date >= startDate) && (!endDate || date <= endDate);
  });
  const totalPages = Math.max(1, Math.ceil(matches.length / pageSize));
  const current = Math.min(page, totalPages);
  return { items: matches.slice((current - 1) * pageSize, current * pageSize), total: matches.length, page: current, pageSize, totalPages };
}

async function openWaitlist({ exportResponse } = {}) {
  const page = await browser.newPage({ acceptDownloads: true });
  const exports = [];
  const previews = [];
  const views = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/api/auth/session') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(authenticatedSession()) });
      return;
    }
    if (pathname === '/api/auth/settings') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (pathname === '/api/auth/waitlist/view') {
      const input = JSON.parse(request.postData() || '{}');
      views.push(input);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(viewPage(input)) });
      return;
    }
    if (pathname === '/api/auth/waitlist/export/count') {
      const input = JSON.parse(request.postData() || '{}');
      previews.push(input);
      const { total: count } = viewPage({ ...input, pageSize: 100 });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify({ count }),
      });
      return;
    }
    if (pathname === '/api/auth/waitlist/export') {
      const input = JSON.parse(request.postData() || '{}');
      exports.push(input);
      const response = await exportResponse?.(input, exports.length) ?? {
        status: 200,
        format: input.format,
      };
      if (response.status !== 200) {
        await route.fulfill({
          status: response.status,
          contentType: 'application/json',
          body: response.body ?? '{}',
        });
        return;
      }
      const extension = response.format === 'xlsx' ? 'xlsx' : 'csv';
      await route.fulfill({
        status: 200,
        contentType: extension === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv',
        headers: { 'Content-Disposition': `attachment; filename="hablar-waitlist-2026-12-26.${extension}"` },
        body: `complete ${extension} export`,
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto(`${appUrl}/admin/waitlist`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Waitlist', exact: true }).waitFor();
  return { page, exports, previews, views };
}

const isFocused = (locator) => locator.evaluate((element) => element === document.activeElement);
const fitsViewport = async (page, locator) => {
  const box = await locator.boundingBox();
  const { width } = page.viewportSize();
  assert.ok(box && box.x >= 0 && box.x + box.width <= width, `Stays within ${width}px: ${JSON.stringify(box)}`);
};
const noSideScroll = async (page) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

async function chooseExport(page, scope, format) {
  await page.getByTestId('button-export-waitlist').click();
  await page.getByTestId(`radio-export-${scope}`).check();
  await page.getByTestId(`radio-export-${format}`).check();
  await page.getByTestId('button-confirm-export').click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
}

async function download(page, scope, format) {
  const pending = page.waitForEvent('download');
  await chooseExport(page, scope, format);
  assert.equal((await pending).suggestedFilename(), `hablar-waitlist-2026-12-26.${format}`);
  await page.getByRole('button', { name: 'Export', exact: true }).waitFor();
}

async function applyDates(page, start, end) {
  await page.getByTestId('input-signup-start-date').fill(start);
  await page.getByTestId('input-signup-end-date').fill(end);
  await page.getByTestId('button-apply-signup-dates').click();
}

const total = (page, text) => page.getByTestId('text-waitlist-total').filter({ hasText: new RegExp(`^${text}$`) }).waitFor();

test('the collapsible date filter filters the table and keeps the range through paging', async (t) => {
  const { page, views } = await openWaitlist();
  t.after(() => page.close());

  const toggle = page.getByTestId('button-toggle-waitlist-filters');
  const start = page.getByTestId('input-signup-start-date');
  await total(page, '25 contacts');
  assert.equal(await start.isVisible(), false, 'Dates are hidden by default');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

  await toggle.focus();
  await toggle.press('Enter');
  await start.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');

  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('day15@example.com').waitFor();

  // Typing alone changes nothing; Apply returns to page 1.
  await start.fill('2026-03-05');
  assert.equal(views.length, 2);
  await applyDates(page, '2026-03-05', '2026-03-19');
  await total(page, '15 contacts');
  assert.deepEqual(views.at(-1), { page: 1, pageSize: 10, startDate: '2026-03-05', endDate: '2026-03-19' });
  await page.getByText('day19@example.com').waitFor();
  assert.equal(await page.getByText('day20@example.com').count(), 0);

  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('day05@example.com').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Next' }).isDisabled(), true);
  await page.getByTestId('button-refresh-waitlist').click();
  await page.getByText('day05@example.com').waitFor();
  assert.deepEqual(views.at(-1), { page: 2, pageSize: 10, startDate: '2026-03-05', endDate: '2026-03-19' });

  await page.getByRole('combobox').click();
  await page.getByRole('option', { name: '20', exact: true }).click();
  await page.getByText('day19@example.com').waitFor();
  assert.deepEqual(views.at(-1), { page: 1, pageSize: 20, startDate: '2026-03-05', endDate: '2026-03-19' });

  await toggle.click();
  assert.equal(await start.isVisible(), false);
  assert.equal(await toggle.getAttribute('aria-label'), 'Show filters (filters applied)');
  assert.equal(await toggle.locator('.aw-filter-dot').count(), 1, 'Applied range is shown while collapsed');
  await toggle.click();

  // Either end may be blank.
  await applyDates(page, '2026-03-24', '');
  await total(page, '2 contacts');
  await applyDates(page, '', '2026-03-01');
  await total(page, '1 contact');
  await applyDates(page, '2027-01-01', '');
  await page.getByText('No signups match these dates.').waitFor();
  await total(page, '0 contacts');

  await page.getByTestId('button-clear-signup-dates').click();
  await total(page, '25 contacts');
  assert.equal(await start.inputValue(), '');
  assert.equal(await toggle.locator('.aw-filter-dot').count(), 0);
  assert.deepEqual(views.at(-1), { page: 1, pageSize: 20 });

  // Bad ranges are stopped before anything is requested.
  const requested = views.length;
  await applyDates(page, '2026-03-11', '2026-03-10');
  await page.getByRole('alert').filter({ hasText: 'Start date must be on or before end date.' }).waitFor();
  await page.getByTestId('button-clear-signup-dates').click();
  await start.focus();
  await page.keyboard.type('03');
  await page.getByTestId('button-apply-signup-dates').click();
  await page.getByRole('alert').filter({ hasText: 'Enter complete, valid dates or clear them.' }).waitFor();
  assert.equal(views.length, requested);

  await page.setViewportSize({ width: 320, height: 740 });
  for (const id of ['input-signup-start-date', 'input-signup-end-date', 'button-apply-signup-dates', 'button-clear-signup-dates']) {
    await fitsViewport(page, page.getByTestId(id));
  }
  await noSideScroll(page);
});

test('the export window downloads either scope as CSV or Excel', async (t) => {
  const { page, exports, previews } = await openWaitlist();
  t.after(() => page.close());

  const trigger = page.getByTestId('button-export-waitlist');
  const count = (text) => page.getByTestId('text-export-count').filter({ hasText: `This export will include ${text}.` }).waitFor();
  const dialog = page.getByRole('dialog', { name: 'Export waitlist' });
  const filtered = dialog.getByRole('radio', { name: 'Filtered entries' });
  const all = dialog.getByRole('radio', { name: 'All entries' });

  await trigger.click();
  await dialog.waitFor();
  assert.equal(await filtered.isDisabled(), true, 'Filtered entries needs an applied range');
  assert.equal(await all.isChecked(), true);
  await count('25 contacts');
  assert.deepEqual(previews.at(-1), {});
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'button-export-waitlist');

  await page.getByTestId('button-toggle-waitlist-filters').click();
  await applyDates(page, '2026-03-05', '2026-03-19');
  await total(page, '15 contacts');
  // Typed but not applied dates are not used.
  await page.getByTestId('input-signup-start-date').fill('2026-03-18');

  const range = { startDate: '2026-03-05', endDate: '2026-03-19' };
  // The window counts the chosen scope before anything is downloaded.
  await trigger.click();
  await count('15 contacts');
  assert.deepEqual(previews.at(-1), range);
  await all.check();
  await count('25 contacts');
  assert.deepEqual(previews.at(-1), {});
  await page.getByTestId('button-cancel-export').click();
  await dialog.waitFor({ state: 'hidden' });
  for (const [scope, format] of [['filtered', 'csv'], ['filtered', 'xlsx'], ['all', 'csv'], ['all', 'xlsx']]) {
    await download(page, scope, format);
    assert.deepEqual(exports.at(-1), scope === 'filtered' ? { format, ...range } : { format });
  }

  // Keyboard only, on a narrow screen.
  await page.setViewportSize({ width: 320, height: 740 });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor();
  assert.equal(await isFocused(filtered), true);
  await fitsViewport(page, dialog);
  for (const label of await dialog.locator('.aw-choice').all()) {
    await fitsViewport(page, label);
    assert.ok((await label.boundingBox()).height >= 44);
  }
  await noSideScroll(page);
  await page.keyboard.press('ArrowDown');
  assert.equal(await all.isChecked(), true);
  await page.keyboard.press('Tab');
  await page.keyboard.press('ArrowDown');
  assert.equal(await dialog.getByRole('radio', { name: 'Excel' }).isChecked(), true);
  const pending = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  await pending;
  assert.deepEqual(exports.at(-1), { format: 'xlsx' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'button-export-waitlist');
});

test('export progress, failure feedback, and signed-out response remain intact', async (t) => {
  let releaseFirstExport;
  let firstExportStarted;
  const started = new Promise((resolve) => { firstExportStarted = resolve; });
  const heldExport = new Promise((resolve) => { releaseFirstExport = resolve; });
  const { page, exports } = await openWaitlist({
    exportResponse: async (_input, attempt) => {
      if (attempt === 1) {
        firstExportStarted();
        await heldExport;
        return { status: 200, format: 'csv' };
      }
      return { status: attempt === 2 ? 500 : 401 };
    },
  });
  t.after(() => page.close());

  const trigger = page.getByTestId('button-export-waitlist');
  const firstDownloadPromise = page.waitForEvent('download');
  await chooseExport(page, 'all', 'csv');
  await started;
  await page.getByRole('button', { name: 'Exporting CSV…' }).waitFor();
  assert.equal(await trigger.isDisabled(), true);
  assert.equal(exports.length, 1, 'Only one export request starts while the export is pending');
  releaseFirstExport();
  assert.equal((await firstDownloadPromise).suggestedFilename(), 'hablar-waitlist-2026-12-26.csv');
  await page.getByRole('button', { name: 'Export', exact: true }).waitFor();
  // Focus comes back once the button is usable again.
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'button-export-waitlist');

  await chooseExport(page, 'all', 'csv');
  await page.getByTestId('text-export-error').filter({ hasText: 'We could not export the CSV file. Please try again.' }).waitFor();

  await chooseExport(page, 'all', 'xlsx');
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
  assert.deepEqual(exports.map(({ format }) => format), ['csv', 'csv', 'xlsx']);
});

test('oversized Excel export shows the server guidance without downloading a partial file', async (t) => {
  const detail = 'Excel exports support up to 1,048,575 data rows. Choose CSV or narrow the date range.';
  const { page, exports } = await openWaitlist({
    exportResponse: async () => ({ status: 413, body: JSON.stringify({ detail }) }),
  });
  t.after(() => page.close());

  await chooseExport(page, 'all', 'xlsx');
  await page.getByTestId('text-export-error').filter({ hasText: detail }).waitFor();
  assert.deepEqual(exports, [{ format: 'xlsx' }]);
});
