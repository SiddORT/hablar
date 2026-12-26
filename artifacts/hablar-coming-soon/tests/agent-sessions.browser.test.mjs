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

const timestamp = new Date().toISOString();
const session = (sessionId, current, userAgent, ip) => ({
  sessionId,
  current,
  startedAt: timestamp,
  lastActivityAt: timestamp,
  idleExpiresAt: timestamp,
  absoluteExpiresAt: timestamp,
  ip,
  userAgent,
});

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

test('agents can end another session without ending the current session', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const currentSession = session(
    'session-current', true,
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/123.0 Safari/537.36 Edg/123.0',
    '203.0.113.10',
  );
  const otherSession = session(
    'session-other', false,
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
    '203.0.113.11',
  );
  const sessions = [currentSession, otherSession];
  let revokePath;

  await page.route('**/api/agent/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/agent/session' && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          authenticated: true,
          role: 'agent',
          name: 'Asha',
          idleExpiresAt: timestamp,
          absoluteExpiresAt: timestamp,
        }),
      });
      return;
    }
    if (pathname === '/api/agent/sessions' && request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: sessions }) });
      return;
    }
    if (pathname.startsWith('/api/agent/sessions/') && request.method() === 'DELETE') {
      revokePath = pathname;
      sessions.splice(sessions.findIndex((item) => item.sessionId === 'session-other'), 1);
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    await route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"Not found"}' });
  });

  await page.goto(`${appUrl}/portals/agent`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Welcome, Asha' }).waitFor();
  await page.getByText('Microsoft Edge on Windows').waitFor();
  await page.getByText('Safari on Mac').waitFor();
  assert.equal(await page.getByText('This session').count(), 1);
  assert.equal(await page.getByTestId('button-agent-end-session-session-current').count(), 0);

  await page.getByTestId('button-agent-end-session-session-other').click();
  await page.getByTestId('item-agent-session-session-other').waitFor({ state: 'detached' });
  assert.equal(revokePath, '/api/agent/sessions/session-other');
  await page.getByTestId('item-agent-session-session-current').waitFor();
  await page.getByRole('heading', { name: 'Welcome, Asha' }).waitFor();
});
