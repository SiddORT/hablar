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

async function openWaitlist({ exportResponse } = {}) {
  const page = await browser.newPage({ acceptDownloads: true });
  const exports = [];
  const previews = [];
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
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [], total: 0, page: 1, pageSize: 10, totalPages: 0 }),
      });
      return;
    }
    if (pathname === '/api/auth/waitlist/export/count') {
      const input = JSON.parse(request.postData() || '{}');
      previews.push(input);
      const count = input.startDate === '2027-01-01' ? 0
        : input.startDate === '2026-03-11' && input.endDate === '2026-03-12' ? 2 : 4;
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
        await route.fulfill({ status: response.status, contentType: 'application/json', body: '{}' });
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
  return { page, exports, previews };
}

test('one export menu downloads CSV and Excel and supports keyboard at 320px', async (t) => {
  const { page, exports } = await openWaitlist();
  t.after(() => page.close());

  const trigger = page.getByTestId('button-export-waitlist');
  assert.equal(await trigger.count(), 1);
  assert.equal(await page.getByTestId('button-export-csv').count(), 0);
  assert.equal(await page.getByTestId('button-export-xlsx').count(), 0);

  await page.setViewportSize({ width: 320, height: 740 });
  await trigger.focus();
  await trigger.press('Enter');
  const menu = page.getByRole('menu', { name: 'Export', exact: true });
  await menu.waitFor();
  assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['CSV', 'Excel']);

  const menuBounds = await menu.boundingBox();
  assert.ok(menuBounds && menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= 320,
    `Export menu stays within a 320px viewport: ${JSON.stringify(menuBounds)}`);
  for (const item of await menu.getByRole('menuitem').all()) {
    const size = await item.evaluate((element) => ({ width: element.offsetWidth, height: element.offsetHeight }));
    assert.ok(size.height >= 44, `Menu option remains touch-sized: ${JSON.stringify(size)}`);
  }

  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await trigger.evaluate((button) => button === document.activeElement), true,
    'Escape returns keyboard focus to the Export button');

  await trigger.click();
  await menu.waitFor();
  const csvDownloadPromise = page.waitForEvent('download');
  await menu.getByTestId('item-export-csv').click();
  const csvDownload = await csvDownloadPromise;
  assert.equal(csvDownload.suggestedFilename(), 'hablar-waitlist-2026-12-26.csv');
  assert.deepEqual(exports[0], { format: 'csv' });
  await menu.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Export', exact: true }).waitFor();

  await trigger.focus();
  await trigger.press('Space');
  await menu.waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.getByTestId('item-export-xlsx').evaluate((item) => item === document.activeElement), true,
    'ArrowDown moves keyboard focus to Excel');
  const excelDownloadPromise = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  const excelDownload = await excelDownloadPromise;
  assert.equal(excelDownload.suggestedFilename(), 'hablar-waitlist-2026-12-26.xlsx');
  assert.deepEqual(exports[1], { format: 'xlsx' });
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
  await trigger.click();
  const firstDownloadPromise = page.waitForEvent('download');
  await page.getByTestId('item-export-csv').click();
  await started;
  await page.getByRole('button', { name: 'Exporting CSV…' }).waitFor();
  assert.equal(await trigger.isDisabled(), true);
  assert.equal(exports.length, 1, 'Only one export request starts while the export is pending');
  releaseFirstExport();
  const firstDownload = await firstDownloadPromise;
  assert.equal(firstDownload.suggestedFilename(), 'hablar-waitlist-2026-12-26.csv');
  await page.getByRole('button', { name: 'Export', exact: true }).waitFor();
  await page.getByRole('menu').waitFor({ state: 'hidden' });

  await trigger.click();
  await page.getByTestId('item-export-csv').click();
  await page.getByTestId('text-export-error').filter({ hasText: 'We could not export the CSV file. Please try again.' }).waitFor();
  await page.getByRole('menu').waitFor({ state: 'hidden' });

  await trigger.click();
  await page.getByTestId('item-export-xlsx').click();
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
  assert.deepEqual(exports.map(({ format }) => format), ['csv', 'csv', 'xlsx']);
});

test('selected signup dates are sent with the export, and bad ranges are stopped', async (t) => {
  const { page, exports } = await openWaitlist();
  t.after(() => page.close());
  await page.setViewportSize({ width: 320, height: 740 });

  const start = page.getByTestId('input-export-start-date');
  const end = page.getByTestId('input-export-end-date');
  const chooseCsv = async () => {
    await page.getByTestId('button-export-waitlist').click();
    await page.getByTestId('item-export-csv').click();
    await page.getByRole('menu').waitFor({ state: 'hidden' });
  };
  const download = async () => {
    const pending = page.waitForEvent('download');
    await chooseCsv();
    await pending;
  };

  await start.fill('2026-03-11');
  await end.fill('2026-03-10');
  await chooseCsv();
  await page.getByRole('alert').filter({ hasText: 'Start date must be on or before end date.' }).waitFor();
  assert.equal(exports.length, 0);

  await end.fill('2026-03-12');
  await download();
  assert.deepEqual(exports[0], { format: 'csv', startDate: '2026-03-11', endDate: '2026-03-12' });

  await page.getByTestId('button-clear-export-dates').click();
  await start.focus();
  await page.keyboard.type('03');
  await chooseCsv();
  await page.getByRole('alert').filter({ hasText: 'Enter complete, valid dates or clear them.' }).waitFor();
  assert.equal(exports.length, 1);

  await page.getByTestId('button-clear-export-dates').click();
  await download();
  assert.deepEqual(exports[1], { format: 'csv' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});

test('selected signup dates preview the server-matched export count', async (t) => {
  const { page, previews } = await openWaitlist();
  t.after(() => page.close());

  await page.getByTestId('input-export-start-date').fill('2026-03-11');
  await page.getByTestId('text-export-count').filter({ hasText: 'This export will include 4 contacts.' }).waitFor();
  assert.deepEqual(previews[0], { startDate: '2026-03-11' });

  await page.getByTestId('input-export-end-date').fill('2026-03-12');
  await page.getByTestId('text-export-count').filter({ hasText: 'This export will include 2 contacts.' }).waitFor();
  assert.deepEqual(previews[1], { startDate: '2026-03-11', endDate: '2026-03-12' });

  await page.getByTestId('button-clear-export-dates').click();
  await page.getByTestId('text-export-count').filter({ hasText: 'Choose dates to preview' }).waitFor();
  assert.equal(previews.length, 2, 'Clearing dates does not send a stale range for preview');

  await page.getByTestId('input-export-start-date').fill('2027-01-01');
  await page.getByTestId('text-export-count').filter({ hasText: 'This export will include 0 contacts.' }).waitFor();
  assert.deepEqual(previews[2], { startDate: '2027-01-01' });
});
