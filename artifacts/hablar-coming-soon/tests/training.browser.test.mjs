// Assigning to completing, on desktop and phone, against a real API in a throwaway schema.
// Needs DATABASE_URL. YouTube is replaced by a stand-in player, so no internet is needed.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(packageDir, '../..');
const SHOTS = process.env.TRAINING_SCREENSHOTS;
const emails = [];
let api;
let apiExit;
let token;
let viteServer;
let browser;
let appUrl;

// A player whose clock runs in real time, with the parts of the YouTube API the portal uses.
const FAKE_YOUTUBE = `
  window.YT = { Player: class {
    constructor(target, options) {
      this.events = options.events; this.time = options.playerVars.start || 0; this.playing = false;
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = 'Play stand-in video';
      button.dataset.testid = 'button-fake-play';
      button.style.cssText = 'position:absolute;inset:40% 30%;min-height:44px';
      button.onclick = () => this.set(true);
      this.skip = document.createElement('button');
      this.skip.type = 'button'; this.skip.textContent = 'Skip to end';
      this.skip.dataset.testid = 'button-fake-skip';
      this.skip.style.cssText = 'position:absolute;right:8px;bottom:8px;min-height:44px';
      this.skip.onclick = () => { this.base = 7.5; this.at = performance.now(); };
      // Like the real player, nothing can be pressed until it is ready.
      setTimeout(() => { target.replaceWith(button); button.after(this.skip); this.events.onReady(); }, 50);
    }
    set(playing) {
      this.base = this.getCurrentTime(); this.at = performance.now(); this.playing = playing;
      this.events.onStateChange({ data: playing ? 1 : 2 });
    }
    getCurrentTime() {
      const now = this.playing ? this.base + (performance.now() - this.at) / 1000 : (this.base ?? this.time);
      if (now >= 8 && this.playing) { this.playing = false; this.base = 8; setTimeout(() => this.events.onStateChange({ data: 0 })); }
      return Math.min(8, now);
    }
    getDuration() { return 8; }
    seekTo(time) { this.time = time; this.base = time; this.at = performance.now(); }
    setPlaybackRate() {}
    destroy() {}
  } };
  window.onYouTubeIframeAPIReady();
`;

function pdf(text) {
  const stream = `BT /F1 24 Tf 40 700 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 6\n0000000000 65535 f \n${offsets.map((value) => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}

async function findFreePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

before(async () => {
  const [apiPort, port] = [await findFreePort(), await findFreePort()];
  appUrl = `http://127.0.0.1:${port}`;
  api = spawn('uv', ['run', '--project', workspace, '--locked', 'python',
    path.join(packageDir, 'tests/training-api-server.py'), String(apiPort)], {
    env: { ...process.env, AUTH_COOKIE_SECURE: 'false', AUTH_ALLOWED_ORIGINS: appUrl },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  apiExit = once(api, 'exit');
  token = await new Promise((resolve, reject) => {
    createInterface({ input: api.stdout }).on('line', (line) => {
      if (line.startsWith('TOKEN ')) resolve(line.slice(6));
      if (line.startsWith('EMAIL ')) emails.push(line.split(' ').slice(1));
    });
    api.once('exit', () => reject(new Error('the test API did not start')));
  });
  for (let attempt = 0; ; attempt += 1) {
    try { await fetch(`http://127.0.0.1:${apiPort}/api/healthz`); break; }
    catch (error) { if (attempt > 100) throw error; await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  Object.assign(process.env, { PORT: String(port), BASE_PATH: '/', SITE_ORIGIN: 'https://hablar.example' });
  viteServer = await createServer({
    configFile: path.resolve(packageDir, 'vite.config.ts'),
    server: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': { target: `http://127.0.0.1:${apiPort}` } } },
  });
  await viteServer.listen();
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || execFileSync('which', ['chromium'], { encoding: 'utf8' }).trim(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}, { timeout: 90_000 });

after(async () => {
  await browser?.close();
  await viteServer?.close();
  if (api) {
    // Closing its input tells the API to drop its schema and stop.
    api.stdin.end();
    await apiExit;
  }
}, { timeout: 30_000 });

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function noSidewaysScroll(page, where) {
  const extra = await page.evaluate(() => Math.max(0, ...[document.documentElement,
    ...document.querySelectorAll('.app-scrollport, .tr-viewer, .lm-dialog')].map((el) => el.scrollWidth - el.clientWidth)));
  assert.ok(extra <= 1, `${where} scrolls sideways by ${extra}px`);
}

async function open(viewport, admin = false) {
  const context = await browser.newContext({ viewport, hasTouch: viewport.width < 500 });
  await context.route('https://www.youtube.com/iframe_api', (route) => route.fulfill({ contentType: 'text/javascript', body: FAKE_YOUTUBE }));
  if (admin) await context.addCookies([{ name: 'hablar_admin', value: token, domain: '127.0.0.1', path: '/api/auth' }]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { context, page, errors };
}

const DESKTOP = { width: 1366, height: 800 };
const PHONE = { width: 375, height: 740 };

test('the superadmin adds material and assigns it from the Agents list', { timeout: 90_000 }, async (t) => {
  const { context, page, errors } = await open(DESKTOP, true);
  t.after(() => context.close());
  await page.goto(`${appUrl}/admin/training`);
  await page.getByTestId('text-progress-empty').waitFor();
  await page.getByTestId('button-training-view-materials').click();

  await page.getByTestId('button-add-video').click();
  await page.getByTestId('input-material-title').fill('Listening video');
  await page.getByTestId('input-material-url').fill('https://youtu.be/abcdefghijk');
  await page.getByTestId('button-fake-play').waitFor();
  await page.waitForTimeout(700);
  await page.getByTestId('button-save-material').click();
  await page.getByRole('cell', { name: /^Listening video/ }).waitFor();

  await page.getByTestId('button-add-document').click();
  await page.getByTestId('input-material-title').fill('Listening guide');
  await page.getByTestId('input-material-order').fill('2');
  await page.getByTestId('input-material-file').setInputFiles({ name: 'guide.pdf', mimeType: 'application/pdf', buffer: pdf('Listen first') });
  await page.getByTestId('button-save-material').click();
  await page.getByRole('cell', { name: /^Listening guide/ }).waitFor();
  await shot(page, 'admin-materials');
  await noSidewaysScroll(page, 'materials');

  await page.getByRole('button', { name: 'Actions for Listening guide' }).click();
  await page.getByRole('menuitem', { name: 'Preview Listening guide' }).click();
  await page.locator('.tr-page canvas').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Actions for Listening guide' }).click();
  await page.getByRole('menuitem', { name: 'Change history of Listening guide' }).click();
  await page.getByTestId('drawer-material-history').getByText('Material: Listening guide').waitFor();
  await page.keyboard.press('Escape');

  await page.goto(`${appUrl}/admin/agents`);
  await page.getByRole('checkbox', { name: 'Select Bea' }).waitFor();
  assert.equal(await page.getByRole('checkbox', { name: 'Select Bea' }).isDisabled(), true);
  await page.getByText('Only Active agents can be assigned, because Inactive agents cannot sign in.').waitFor();
  await page.getByRole('checkbox', { name: 'Select Asha' }).check();
  await page.getByRole('checkbox', { name: 'Select Ravi' }).check();
  await page.getByTestId('button-assign-selected-training').click();
  const dialog = page.getByTestId('dialog-assign-training');
  await dialog.getByRole('checkbox', { name: /Listening video/ }).check();
  await dialog.getByRole('checkbox', { name: /Listening guide/ }).check();
  await shot(page, 'admin-assign');
  await dialog.getByTestId('button-confirm-assign').click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(emails.map(([to]) => to).sort(), ['asha@example.com', 'ravi@example.com']);
  assert.equal(emails[0][1], 'https://hablar.example/portals/agent-login?next=training');
  assert.deepEqual(errors, []);
});

for (const [device, viewport, agent] of [['desktop', DESKTOP, 'asha'], ['phone', PHONE, 'ravi']]) {
  test(`an agent follows the emailed link and completes training on ${device}`, { timeout: 90_000 }, async (t) => {
    const { context, page, errors } = await open(viewport);
    t.after(() => context.close());
    const link = new URL(emails[0][1]);
    await page.goto(`${appUrl}${link.pathname}${link.search}`);
    await page.getByTestId('input-agent-email').fill(`${agent}@example.com`);
    await page.getByTestId('input-agent-password').fill('a long agent password');
    await page.getByTestId('button-agent-login').click();
    await page.waitForURL(`${appUrl}/portals/agent#training`);
    await page.getByText('0 of 2 completed').waitFor();
    await shot(page, `${device}-portal`);

    await page.getByRole('button', { name: 'Start Listening video' }).click();
    await page.getByTestId('button-fake-play').click();
    await page.getByTestId('button-fake-skip').click();
    await page.waitForTimeout(1500);
    await page.getByTestId('button-training-close').click();
    // Skipping to the end does not complete it.
    await page.getByText('0 of 2 completed').waitFor();
    await page.getByRole('button', { name: 'Continue Listening video' }).click();
    await page.getByTestId('button-fake-play').waitFor();
    await noSidewaysScroll(page, `${device} video`);
    await shot(page, `${device}-video`);
    await page.getByTestId('button-fake-play').click();
    await page.getByTestId('status-training-completed').waitFor({ timeout: 40_000 });
    await page.getByTestId('button-training-close').click();
    await page.getByText('1 of 2 completed').waitFor();

    await page.getByRole('button', { name: 'Start Listening guide' }).click();
    await page.locator('.tr-page canvas').waitFor();
    await noSidewaysScroll(page, `${device} document`);
    await shot(page, `${device}-document`);
    await page.getByTestId('button-training-confirm').click();
    await page.getByTestId('status-training-completed').waitFor();
    await page.getByTestId('button-training-close').click();
    await page.getByText('2 of 2 completed').waitFor();
    await noSidewaysScroll(page, `${device} portal`);
    assert.deepEqual(errors, []);
  });
}

test('the superadmin sees each agent’s progress and history', { timeout: 60_000 }, async (t) => {
  const { context, page, errors } = await open(DESKTOP, true);
  t.after(() => context.close());
  await page.goto(`${appUrl}/admin/training`);
  const row = page.getByRole('row').filter({ hasText: 'asha@example.com' });
  await row.getByText('2 of 2').waitFor();
  await row.getByText('Completed').waitFor();
  await row.getByText('Sent').waitFor();
  await shot(page, 'admin-progress');
  await noSidewaysScroll(page, 'progress');
  await row.getByRole('button', { name: 'Asha', exact: true }).click();
  const drawer = page.getByTestId('drawer-training-progress');
  await drawer.getByText('Self-confirmed, not measured').waitFor();
  await drawer.getByText('Completed: Listening video').waitFor();
  await shot(page, 'admin-drawer');
  await drawer.getByRole('button', { name: 'Remove Listening guide' }).click();
  await page.getByTestId('button-confirm-remove').click();
  await drawer.getByText('Assignment removed: Listening guide').waitFor();
  assert.deepEqual(errors, []);
});
