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
const languageId = '11111111-1111-4111-8111-111111111111';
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

async function registerWithCredit(t, signupCoins) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/api/listeners/languages', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ items: [{ id: languageId, name: 'English' }] }),
  }));
  await page.route('**/api/listeners/verification', (route) => route.fulfill({
    status: 202,
    contentType: 'application/json',
    body: JSON.stringify({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }),
  }));
  await page.route('**/api/listeners', (route) => route.fulfill({
    status: 201,
    contentType: 'application/json',
    body: JSON.stringify({
      message: 'Thank you. Your email is verified and your caller registration is saved.',
      signupCoins,
    }),
  }));

  await page.goto(`${appUrl}/portals/caller-registration`, { waitUntil: 'networkidle' });
  await page.getByTestId('input-listener-firstName').fill('Asha');
  await page.getByTestId('input-listener-lastName').fill('Rao');
  await page.getByTestId('input-listener-email').fill('asha@example.com');
  await page.getByTestId('input-listener-dateOfBirth').fill('1990-05-20');
  await page.getByTestId('input-listener-gender').click();
  await page.getByRole('option', { name: 'Female' }).click();
  await page.getByTestId('input-listener-languageId').click();
  await page.getByRole('option', { name: 'English' }).click();
  await page.getByTestId('button-listener-generate-password').click();
  await page.getByTestId('input-listener-consent').check();
  await page.getByTestId('button-listener-send').click();
  await page.getByTestId('input-listener-code').fill('123456');
  await page.getByTestId('button-listener-verify').click();
  await page.getByTestId('text-listener-confirmation').waitFor({ state: 'visible' });
  await page.getByTestId('animation-code-success').waitFor({ state: 'attached' });
  assert.equal(await page.getByTestId('hablar-coin').count(), signupCoins > 0 ? 1 : 0, 'a coin only when coins were credited');
  return await page.getByTestId('text-listener-confirmation').innerText();
}

test('caller confirmation states a positive signup coin credit', async (t) => {
  const confirmation = await registerWithCredit(t, 75);
  assert.equal(
    confirmation,
    'Thank you. Your email is verified and your caller registration is saved. 75 HABLAR coins have been added to your wallet.',
  );
});

test('caller confirmation uses singular wording for one coin', async (t) => {
  const confirmation = await registerWithCredit(t, 1);
  assert.equal(
    confirmation,
    'Thank you. Your email is verified and your caller registration is saved. 1 HABLAR coin has been added to your wallet.',
  );
});

test('caller confirmation omits coins when signup credit is zero', async (t) => {
  const confirmation = await registerWithCredit(t, 0);
  assert.equal(
    confirmation,
    'Thank you. Your email is verified and your caller registration is saved.',
  );
  assert.doesNotMatch(confirmation, /coins?/i);
});
