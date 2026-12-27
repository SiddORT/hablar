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

test('legal home link announces its full name without repeating the logo', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
  await page.goto(`${appUrl}/privacy`, { waitUntil: 'domcontentloaded' });

  const homeLink = page.getByRole('link', {
    name: 'HABLAR home — Your safe space to express',
    exact: true,
  });
  assert.equal(await homeLink.count(), 1, 'the legal home link must expose the brand and tagline');
  assert.equal(await homeLink.getByRole('img').count(), 0, 'the decorative logo must not be announced separately');
});

test('keyboard users can skip directly to the legal content', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
  await page.goto(`${appUrl}/privacy`, { waitUntil: 'domcontentloaded' });

  await page.locator('#legal-main').waitFor();
  await page.keyboard.press('Tab');
  const skipLink = page.getByRole('link', { name: 'Skip to legal content', exact: true });
  assert.equal(await skipLink.evaluate((element) => element === document.activeElement), true,
    'the skip link must be the first keyboard stop on the legal page');

  await page.keyboard.press('Enter');
  assert.equal(new URL(page.url()).hash, '#legal-main', 'activating the skip link must navigate to the main content');
  assert.equal(await page.locator('#legal-main').evaluate((element) => element === document.activeElement), true,
    'focus must land on the legal main content');
});

test('privacy contents links navigate to and focus their matching sections', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
  await page.goto(`${appUrl}/privacy`, { waitUntil: 'domcontentloaded' });

  const contents = page.getByRole('navigation', { name: 'Privacy Notice contents' });
  const links = await contents.locator('a').evaluateAll((anchors) =>
    anchors.map((anchor) => anchor.getAttribute('href')),
  );
  assert.ok(links.length > 0, 'the privacy contents list should include section links');

  for (const href of links) {
    assert.ok(href?.startsWith('#'), `contents link should target a section: ${href}`);
    const id = href.slice(1);
    const link = contents.locator(`a[href="${href}"]`);
    await link.focus();
    await link.press('Enter');
    await page.waitForFunction(
      ({ expectedHash, expectedId }) =>
        window.location.hash === expectedHash && document.activeElement?.id === expectedId,
      { expectedHash: href, expectedId: id },
    );
    assert.equal(await page.evaluate(() => window.location.hash), href, `${href} should be the navigation target`);
    assert.equal(await page.evaluate(() => document.activeElement?.id), id, `${id} should receive focus`);
  }
});
