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
const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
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
  Object.assign(process.env, { PORT: String(port), BASE_PATH: '/', SITE_ORIGIN: 'https://hablar.example' });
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

async function openAdmin({ width = 1366, height = 900, collapsed = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.addInitScript((value) => {
    localStorage.setItem('hablar-admin-sidebar', value);
  }, collapsed ? 'collapsed' : 'open');
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const body = pathname === '/api/auth/session'
      ? { authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry }
      : pathname === '/api/auth/settings'
        ? { timezone: 'UTC', dateFormat: 'DD MMM YYYY', timeFormat: '12h', timezones: ['UTC'] }
        : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`${appUrl}/admin`, { waitUntil: 'networkidle' });
  await page.getByTestId(width <= 900 ? 'button-toggle-sidebar' : 'button-nav-masters').waitFor({ state: 'visible' });
  return page;
}

async function assertCoinPlanMenuStructure(page) {
  const result = await page.locator('#aw-sidebar nav[aria-label="Admin navigation"]').evaluate((nav) => {
    const masters = nav.querySelector('[data-testid="button-nav-masters"]');
    const mastersItem = masters?.closest('li');
    const coinPlan = nav.querySelector('[data-testid="link-nav-coin-plans"]');
    const coinPlanItem = coinPlan?.closest('li');
    const children = mastersItem?.querySelectorAll('#aw-masters-sub > li a');
    return {
      mastersAndCoinPlanAreSiblings: mastersItem?.parentElement === coinPlanItem?.parentElement,
      coinPlanImmediatelyFollowsMasters: mastersItem?.nextElementSibling === coinPlanItem,
      mastersChildren: [...(children ?? [])].map((link) => link.textContent.trim()),
    };
  });
  assert.equal(result.mastersAndCoinPlanAreSiblings, true, 'Coin Plan Master should be a top-level item');
  assert.equal(result.coinPlanImmediatelyFollowsMasters, true, 'Coin Plan Master should sit directly below Masters');
  assert.deepEqual(result.mastersChildren, ['Language Master', 'Issue Master'], 'Masters should contain only its two master pages');
}

async function openCoinPlan(page, { phone = false } = {}) {
  if (phone) {
    await page.getByTestId('button-toggle-sidebar').click();
    await page.getByTestId('button-close-sidebar').waitFor({ state: 'visible' });
  }
  await page.getByTestId('link-nav-coin-plans').click();
  await page.waitForURL('**/admin/masters/coin-plans');
  await page.getByRole('heading', { name: 'Coin Plan Master', exact: true }).waitFor();
  if (phone) {
    await page.getByTestId('button-toggle-sidebar').click();
    await page.getByTestId('button-nav-masters').waitFor({ state: 'visible' });
  }
}

async function assertCoinPlanDoesNotSelectMasters(page) {
  const masters = page.getByTestId('button-nav-masters');
  const coinPlan = page.getByTestId('link-nav-coin-plans');
  assert.equal(await masters.getAttribute('aria-expanded'), 'false', 'Coin Plan Master should not expand Masters');
  assert.equal(await masters.getAttribute('aria-current'), null, 'Masters should not be marked as the current page');
  assert.equal(await masters.evaluate((element) => element.classList.contains('is-within') || element.classList.contains('is-active')), false,
    'Masters should not receive active styling');
  assert.equal(await coinPlan.getAttribute('aria-current'), 'page', 'Coin Plan Master should be the current page');
  assert.equal(await coinPlan.evaluate((element) => element.classList.contains('is-active')), true,
    'Coin Plan Master should receive active styling');
}

test('expanded sidebar keeps Coin Plan Master separate from the Masters section', async (t) => {
  const page = await openAdmin();
  t.after(() => page.close());
  await assertCoinPlanMenuStructure(page);
  await openCoinPlan(page);
  await assertCoinPlanMenuStructure(page);
  await assertCoinPlanDoesNotSelectMasters(page);
});

test('collapsed sidebar keeps Coin Plan Master separate from the Masters section', async (t) => {
  const page = await openAdmin({ collapsed: true });
  t.after(() => page.close());
  assert.equal(await page.locator('.aw-body').evaluate((element) => element.classList.contains('aw-body--collapsed')), true);
  await assertCoinPlanMenuStructure(page);
  await openCoinPlan(page);
  await assertCoinPlanMenuStructure(page);
  await assertCoinPlanDoesNotSelectMasters(page);
});

test('phone navigation keeps Coin Plan Master separate from the Masters section', async (t) => {
  const page = await openAdmin({ width: 390, height: 844 });
  t.after(() => page.close());
  await assertCoinPlanMenuStructure(page);
  await openCoinPlan(page, { phone: true });
  await assertCoinPlanMenuStructure(page);
  await assertCoinPlanDoesNotSelectMasters(page);
});
