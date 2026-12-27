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

test('legal header controls stay visible, separated, and within narrow screens', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  t.after(() => page.close());
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${appUrl}/privacy`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.getByTestId('site-loader').waitFor({ state: 'detached' });

  const tagline = page.locator('.legal-brand-tagline');
  const legalNavigation = page.locator('.legal-top nav');
  const themeControl = page.locator('.legal-top .theme-control');
  const themeSelector = page.locator('#hablar-theme');
  await tagline.waitFor();
  await legalNavigation.getByRole('link', { name: 'Privacy Notice' }).waitFor();
  await themeSelector.waitFor();

  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.locator('.legal-top').scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    for (const [name, locator] of [
      ['tagline', tagline],
      ['legal navigation', legalNavigation],
      ['theme selector', themeControl],
      ['theme selection button', themeSelector],
    ]) {
      assert.equal(await locator.isVisible(), true, `${name} is visible at ${width}px`);
    }

    const layout = await page.locator('.legal-top').evaluate((header) => {
      const bounds = (element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      const taglineBounds = bounds(header.querySelector('.legal-brand-tagline'));
      const navigationBounds = bounds(header.querySelector('nav'));
      const themeBounds = bounds(header.querySelector('.theme-control'));
      const controls = [
        ['tagline', taglineBounds],
        ['legal navigation', navigationBounds],
        ['theme selector', themeBounds],
      ];
      const overlaps = [];
      for (let i = 0; i < controls.length; i += 1) {
        for (let j = i + 1; j < controls.length; j += 1) {
          const [firstName, first] = controls[i];
          const [secondName, second] = controls[j];
          if (first.left < second.right && first.right > second.left
            && first.top < second.bottom && first.bottom > second.top) {
            overlaps.push(`${firstName} and ${secondName}`);
          }
        }
      }
      const headerBounds = header.getBoundingClientRect();
      return {
        width: innerWidth,
        headerWidth: header.clientWidth,
        headerScrollWidth: header.scrollWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        appScrollWidth: document.querySelector('.app-scrollport')?.scrollWidth ?? null,
        appClientWidth: document.querySelector('.app-scrollport')?.clientWidth ?? null,
        controlsFit: controls.every(([, rect]) => rect.left >= headerBounds.left - 1
          && rect.right <= headerBounds.right + 1),
        overlaps,
      };
    });

    const context = `${width}px: ${JSON.stringify(layout)}`;
    assert.ok(layout.headerScrollWidth <= layout.headerWidth, `header has no horizontal overflow at ${context}`);
    assert.ok(layout.documentScrollWidth <= layout.width, `document has no horizontal overflow at ${context}`);
    if (layout.appScrollWidth !== null) {
      assert.ok(layout.appScrollWidth <= layout.appClientWidth, `app viewport has no horizontal overflow at ${context}`);
    }
    assert.ok(layout.controlsFit, `tagline, navigation, and theme selector fit inside the header at ${context}`);
    assert.deepEqual(layout.overlaps, [], `header controls do not overlap at ${context}`);
  }
});
