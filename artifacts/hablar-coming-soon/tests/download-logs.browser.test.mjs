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

// Made-up download records, one a day from 1 to 25 March 2026, newest first.
const LOGS = Array.from({ length: 25 }, (_, index) => {
  const day = String(25 - index).padStart(2, '0');
  const old = index === 24;
  return {
    id: `log-${day}`, downloadedAt: `2026-03-${day}T06:00:00+00:00`,
    downloadedBy: Number(day) % 2 ? 'Taylor Listener' : 'Superadmin',
    fileName: old ? null : `hablar-waitlist-2026-03-${day}.csv`, fileType: 'CSV', source: 'Waitlist',
    recordCount: old ? null : Number(day), scope: old ? null : 'All entries', ipAddress: '192.0.2.18', device: 'Firefox on Windows',
  };
});

function viewPage({ page = 1, pageSize = 10, startDate, endDate, search }) {
  const query = search?.trim().toLocaleLowerCase();
  const matches = LOGS.filter((log) => {
    const { downloadedAt } = log;
    const date = downloadedAt.slice(0, 10);
    const matchesSearch = !query || ['downloadedBy', 'fileName', 'source', 'fileType']
      .some((field) => log[field]?.toLocaleLowerCase().includes(query));
    return (!startDate || date >= startDate) && (!endDate || date <= endDate) && matchesSearch;
  });
  const totalPages = Math.max(1, Math.ceil(matches.length / pageSize));
  const current = Math.min(page, totalPages);
  return { items: matches.slice((current - 1) * pageSize, current * pageSize), total: matches.length, page: current, pageSize, totalPages };
}

const json = (route, value) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });

test('the menu opens Download Logs, which filters, pages and exports on wide and narrow screens', async (t) => {
  const page = await browser.newPage({ acceptDownloads: true });
  t.after(() => page.close());
  const views = [];
  const exports = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const input = request.postData() ? JSON.parse(request.postData()) : {};
    if (pathname === '/api/auth/session') return json(route, authenticatedSession());
    if (pathname === '/api/auth/download-logs/view') { views.push(input); return json(route, viewPage(input)); }
    if (pathname === '/api/auth/download-logs/export/count') return json(route, { count: viewPage(input).total });
    if (pathname === '/api/auth/download-logs/export') {
      exports.push(input);
      return route.fulfill({
        status: 200, contentType: 'text/csv', body: 'export',
        headers: { 'Content-Disposition': `attachment; filename="hablar-download-logs-2026-12-26.${input.format}"` },
      });
    }
    return json(route, {});
  });
  await page.goto(`${appUrl}/admin`, { waitUntil: 'networkidle' });

  // Keyboard: the menu item sits directly below Settings.
  await page.getByTestId('button-admin-profile').focus();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('menu').waitFor();
  assert.deepEqual((await page.getByRole('menuitem').allInnerTexts()).map((text) => text.trim()),
    ['Activity Logs', 'Settings', 'Download Logs', 'Sign out']);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Download Logs', exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/admin/download-logs');
  assert.equal(await page.locator('#aw-sidebar').getByText('Download Logs').count(), 0);

  const total = (text) => page.getByTestId('text-download-logs-total').filter({ hasText: new RegExp(`^${text}$`) }).waitFor();
  await total('25 records');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByTestId('row-download-log-15').waitFor();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByTestId('row-download-log-01').waitFor();
  assert.equal((await page.getByTestId('row-download-log-01').getByText('Not recorded').count()), 3);
  const requested = views.length;
  const refreshed = page.waitForRequest('**/api/auth/download-logs/view');
  await page.getByTestId('button-refresh-download-logs').click();
  await refreshed;
  await page.getByTestId('row-download-log-01').waitFor();
  assert.equal(views.length, requested + 1);

  await page.getByTestId('button-toggle-download-filters').click();
  await page.getByTestId('input-download-start-date').fill('2026-03-05');
  await page.getByTestId('input-download-end-date').fill('2026-03-19');
  await page.getByTestId('button-apply-download-dates').click();
  await total('15 records');
  const range = { startDate: '2026-03-05', endDate: '2026-03-19' };
  assert.deepEqual(views.at(-1), { page: 1, pageSize: 10, ...range });

  const searchInput = page.getByTestId('input-search-download-logs');
  const searchRequest = page.waitForRequest((request) => request.url().includes('/api/auth/download-logs/view')
    && request.postData()?.includes('"search":"Taylor Listener"'));
  await searchInput.fill('Taylor Listener');
  await searchRequest;
  await total('8 records');
  assert.deepEqual(views.at(-1), { page: 1, pageSize: 10, ...range, search: 'Taylor Listener' });

  await page.getByTestId('button-export-download-logs').click();
  await page.getByRole('dialog', { name: 'Export download logs' }).waitFor();
  await page.getByTestId('radio-export-filtered').check();
  await page.getByTestId('text-export-count').filter({ hasText: 'include 8 records.' }).waitFor();
  const searchedExport = page.waitForEvent('download');
  await page.getByTestId('button-confirm-export').click();
  await searchedExport;
  assert.deepEqual(exports.at(-1), { format: 'csv', ...range, search: 'Taylor Listener' });

  await page.getByTestId('button-clear-search-download-logs').click();
  await total('15 records');

  for (const [scope, format] of [['filtered', 'csv'], ['filtered', 'xlsx'], ['all', 'csv'], ['all', 'xlsx']]) {
    await page.getByTestId('button-export-download-logs').click();
    await page.getByRole('dialog', { name: 'Export download logs' }).waitFor();
    await page.getByTestId(`radio-export-${scope}`).check();
    await page.getByTestId(`radio-export-${format}`).check();
    await page.getByTestId('text-export-count').filter({ hasText: `include ${scope === 'all' ? 25 : 15} records.` }).waitFor();
    const listed = views.length;
    const reloaded = page.waitForRequest('**/api/auth/download-logs/view');
    const pending = page.waitForEvent('download');
    await page.getByTestId('button-confirm-export').click();
    assert.equal((await pending).suggestedFilename(), `hablar-download-logs-2026-12-26.${format}`);
    assert.deepEqual(exports.at(-1), scope === 'filtered' ? { format, ...range } : { format });
    await reloaded;
    await total('15 records');
    assert.equal(views.length, listed + 1, 'The list reloads to show the new download');
  }

  // Narrow screen: controls stay on screen and only the table scrolls sideways.
  await page.setViewportSize({ width: 320, height: 740 });
  const inside = async (locator) => {
    const box = await locator.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 320, JSON.stringify(box));
  };
  for (const id of ['button-toggle-download-filters', 'button-refresh-download-logs', 'button-export-download-logs',
    'input-download-start-date', 'input-download-end-date', 'button-apply-download-dates']) {
    await inside(page.getByTestId(id));
  }
  await page.getByTestId('button-export-download-logs').focus();
  await page.keyboard.press('Enter');
  await inside(page.getByRole('dialog'));
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const region = page.getByRole('region', { name: 'Download logs table' });
  assert.equal(await region.evaluate((el) => el.scrollWidth > el.clientWidth), true);
  if (process.env.SHOTS) {
    await page.screenshot({ path: `${process.env.SHOTS}/narrow.png` });
    await page.setViewportSize({ width: 1366, height: 800 });
    await page.screenshot({ path: `${process.env.SHOTS}/wide.png` });
  }
});
