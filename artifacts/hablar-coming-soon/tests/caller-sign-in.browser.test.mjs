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

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

test('a caller signs in with an emailed code, sees the balance and signs out', async (t) => {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  t.after(() => page.close());
  let signedIn = false;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50,
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', (route) => route.fulfill(
    json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202)));
  await page.route('**/api/caller/code-login', (route) => {
    if (route.request().postDataJSON().code !== '123456') return route.fulfill(json({ detail: 'That code is not correct or has expired.' }, 401));
    signedIn = true;
    return route.fulfill(json(session));
  });
  await page.route('**/api/caller/logout', (route) => { signedIn = false; return route.fulfill({ status: 204 }); });

  await page.goto(`${appUrl}/portals`);
  await page.getByTestId('link-portal-caller-login').click();
  const illustration = page.locator('.register-art__image');
  assert.match(await illustration.getAttribute('src'), /caller-phone-call\.webp$/);
  assert.equal(
    await illustration.getAttribute('alt'),
    'Illustration of a person seen from behind, talking on a phone in a yellow armchair by an arched sunset window, with speech bubbles, plants and a steaming cup on a small table',
  );
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();
  await page.getByTestId('input-caller-code').fill('000000');
  await page.getByTestId('button-caller-code-submit').click();
  await page.getByTestId('animation-code-error').waitFor({ state: 'attached' });
  assert.equal(await page.getByTestId('text-code-result').innerText(), 'Wrong code.');
  await page.getByTestId('input-caller-code').fill('123456');
  await page.getByTestId('button-caller-code-submit').click();
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  await page.getByTestId('animation-code-success').waitFor({ state: 'attached' });
  assert.match(await page.getByTestId('text-caller-balance').innerText(), /50\s+HABLAR coins/);
  await page.getByTestId('button-caller-logout').click();
  await page.getByTestId('input-caller-email').waitFor();
});
