import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const routes = [
  {
    name: 'caller sign-in',
    path: '/portals/caller-login',
    asset: /caller-phone-call[^/]*\.webp$/,
  },
  {
    name: 'agent registration',
    path: '/portals/agent-registration',
    asset: /agent-register-armchairs[^/]*\.webp$/,
  },
];

let previewServer;
let browser;
let appUrl;
const originalEnv = Object.fromEntries(
  ['PORT', 'BASE_PATH', 'SITE_ORIGIN', 'NODE_ENV'].map((key) => [key, process.env[key]]),
);

before(async () => {
  Object.assign(process.env, {
    PORT: process.env.PORT || '25179',
    BASE_PATH: process.env.BASE_PATH || '/',
    SITE_ORIGIN: process.env.SITE_ORIGIN || 'https://hablar.example',
    NODE_ENV: 'production',
  });

  const configFile = path.join(packageDir, 'vite.config.ts');
  previewServer = await preview({
    configFile,
    logLevel: 'error',
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  appUrl = `http://127.0.0.1:${previewServer.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || execFileSync('which', ['chromium'], { encoding: 'utf8' }).trim(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

after(async () => {
  await browser?.close();
  if (previewServer) {
    await new Promise((resolve, reject) => {
      previewServer.httpServer.close((error) => error ? reject(error) : resolve());
    });
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('production portal pages load their expected illustrations', async (t) => {
  for (const route of routes) {
    await t.test(route.name, async (t) => {
      const page = await browser.newPage();
      t.after(() => page.close());

      if (route.name === 'caller sign-in') {
        await page.route('**/api/caller/session', (request) => request.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Sign in to continue.' }),
        }));
      }

      const documentResponse = await page.goto(`${appUrl}${route.path}`, { waitUntil: 'networkidle' });
      assert.equal(documentResponse?.status(), 200, `${route.name} page should be served from the production build`);
      if (route.name === 'caller sign-in') {
        await page.getByRole('heading', { name: 'Caller sign in' }).waitFor({ state: 'visible' });
      }

      const illustration = page.locator('.register-art__image');
      await illustration.waitFor({ state: 'visible' });
      const image = await illustration.evaluate(async (element) => {
        const response = await fetch(element.currentSrc);
        return {
          src: element.currentSrc,
          status: response.status,
          contentType: response.headers.get('content-type'),
          byteLength: (await response.arrayBuffer()).byteLength,
          naturalWidth: element.naturalWidth,
        };
      });

      assert.match(new URL(image.src).pathname, route.asset, `${route.name} should use its expected built image`);
      assert.equal(image.status, 200, `${route.name} illustration should be served successfully`);
      assert.match(image.contentType || '', /^image\/webp\b/, `${route.name} illustration should be a WebP image`);
      assert.ok(image.byteLength > 0, `${route.name} illustration should not be empty`);
      assert.ok(image.naturalWidth > 0, `${route.name} illustration should decode in the browser`);
    });
  }
});
