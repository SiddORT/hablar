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
const LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==';
const HTML = '<h1>Saved at {{signup_time}}</h1><img src="cid:hablar-email-logo" alt="HABLAR">'
  + '<a href="https://outside.example/link">A link</a><img src="https://outside.example/pixel.png">'
  + '<meta http-equiv="refresh" content="0;url=https://outside.example/refresh">'
  + '<form action="https://outside.example/form"><button>Go</button></form><script>parent.document.title="ran"</script>';
const sms = {
  event: 'waitlist_confirmation', channel: 'sms', name: 'Waitlist confirmation', audience: 'Callers',
  recipient: 'The person signing up', active: false, customized: true, subject: '',
  html: '', text: 'Text {{signup_time}}', placeholders: [{ name: 'signup_time', description: 'When the signup was saved' }],
};
const template = {
  event: 'waitlist_confirmation', channel: 'email', name: 'Waitlist confirmation', audience: null,
  recipient: 'The person signing up', active: true, customized: false, subject: 'Saved {{signup_time}}',
  html: HTML, text: 'Plain {{signup_time}}', placeholders: [{ name: 'signup_time', description: 'When the signup was saved' }],
};
let viteServer;
let browser;
let appUrl;

before(async () => {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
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

async function openList(viewport) {
  const page = await browser.newPage({ viewport });
  const sent = [];
  const outside = [];
  const answers = {
    test: { status: 200, body: { sent: true, message: 'Test email accepted by the mail server.' } },
    preview: null,
  };
  page.on('request', (request) => { if (request.url().includes('outside.example')) outside.push(request.url()); });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const expiry = new Date(Date.now() + 3_600_000).toISOString();
    let status = 200;
    let body = {};
    if (pathname === '/api/auth/session') body = { authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry };
    else if (pathname === '/api/auth/templates') body = { items: [template, sms] };
    else if (pathname === '/api/auth/templates/waitlist_confirmation/email') body = template;
    else if (pathname === '/api/auth/templates/waitlist_confirmation/sms') body = sms;
    else if (pathname.endsWith('/active')) body = { ...(pathname.includes('/sms/') ? sms : template), active: request.postDataJSON().active };
    else if (pathname.endsWith('/preview')) {
      if (answers.preview) ({ status, body } = answers.preview);
      else {
        const input = request.postDataJSON();
        const fill = (value) => value.replaceAll('{{signup_time}}', 'SAMPLE');
        body = { subject: fill(input.subject), text: fill(input.text), html: fill(input.html).replaceAll('cid:hablar-email-logo', LOGO), characters: 1 };
      }
    } else if (pathname.endsWith('/test')) {
      sent.push(request.postDataJSON());
      ({ status, body } = answers.test);
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  return { page, sent, outside, answers };
}

async function openEditor(viewport) {
  const opened = await openList(viewport);
  await opened.page.getByTestId('button-card-preview-waitlist_confirmation-email').click();
  await opened.page.getByTestId('button-preview-edit').click();
  await opened.page.getByTestId('input-template-subject').waitFor();
  // The card's drawer is still sliding out; the editor has a drawer of its own.
  await opened.page.getByTestId('drawer-template-preview').waitFor({ state: 'detached' });
  return opened;
}

const focused = (locator) => locator.evaluate((el) => el === document.activeElement);

test('cards preview, test send and switch the saved template without the editor', async (t) => {
  const { page, sent } = await openList({ width: 1440, height: 900 });
  t.after(() => page.close());
  const drawer = page.getByTestId('drawer-template-preview');
  await page.getByRole('heading', { name: 'Message templates' }).waitFor();

  const preview = page.getByTestId('button-card-preview-waitlist_confirmation-email');
  assert.equal(await page.getByTestId('button-card-edit-waitlist_confirmation-email').count(), 0, 'working cards do not show Edit');
  await preview.press('Enter');
  await drawer.waitFor();
  assert.equal(await page.getByTestId('button-card-edit-waitlist_confirmation-email').count(), 0, 'successful previews do not add an Edit button');
  assert.equal(await page.getByTestId('text-preview-subject').textContent(), 'Saved SAMPLE');
  assert.equal((await drawer.boundingBox()).width, 960, 'the preview drawer is wide on desktop');
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  assert.ok(await focused(preview), 'focus returns to the card');

  await page.getByTestId('button-card-test-waitlist_confirmation-email').click();
  const recipient = page.getByTestId('input-preview-recipient');
  await recipient.waitFor();
  await drawer.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  assert.ok(await focused(recipient), 'the recipient is asked for first');
  await recipient.fill('reader@example.com');
  await recipient.press('Enter');
  await page.getByTestId('text-preview-test-result').filter({ hasText: 'Test email accepted' }).waitFor();
  assert.deepEqual(sent[0], { subject: template.subject, html: HTML, text: template.text, recipient: 'reader@example.com' });
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });

  const toggle = page.getByTestId('switch-template-waitlist_confirmation-email');
  await toggle.press('Space');
  await page.locator('[data-testid="switch-template-waitlist_confirmation-email"][aria-checked="false"]').waitFor();
  assert.ok(await focused(toggle), 'focus stays on the switch');

  await page.getByRole('tab', { name: 'SMS templates' }).click();
  await page.getByTestId('text-sms-not-sent').waitFor();
  await page.getByText('Edited', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Send test email' }).count(), 0);
  const smsPreview = page.getByTestId('button-card-preview-waitlist_confirmation-sms');
  await smsPreview.click();
  await page.getByTestId('dialog-sms-preview').getByText('Text SAMPLE').waitFor();
  await page.keyboard.press('Escape');
  await page.getByTestId('dialog-sms-preview').waitFor({ state: 'hidden' });
  assert.ok(await focused(smsPreview));
});

test('a failed card preview offers a direct route to edit the template', async (t) => {
  const { page, answers } = await openList({ width: 1280, height: 800 });
  t.after(() => page.close());
  answers.preview = { status: 500, body: { detail: 'Preview unavailable' } };

  await page.getByTestId('button-card-preview-waitlist_confirmation-email').click();
  const edit = page.getByTestId('button-card-edit-waitlist_confirmation-email');
  await edit.waitFor();
  await page.getByText('Preview unavailable.', { exact: true }).waitFor();
  await edit.click();
  await page.getByTestId('input-template-subject').waitFor();
  assert.equal(await page.getByTestId('input-template-subject').inputValue(), template.subject);
});

test('returning from the editor keeps filters and warns about unsaved changes', async (t) => {
  const { page } = await openList({ width: 1280, height: 800 });
  t.after(() => page.close());
  await page.getByRole('tab', { name: 'SMS templates' }).click();
  await page.getByTestId('input-template-search').fill('wait');
  await page.getByTestId('select-template-audience').click();
  await page.getByRole('option', { name: 'Callers' }).click();
  const preview = page.getByTestId('button-card-preview-waitlist_confirmation-sms');
  assert.equal(await page.getByRole('button', { name: 'Edit', exact: true }).count(), 0, 'cards have no Edit button');
  await preview.click();
  await page.getByTestId('button-preview-edit').click();
  await page.getByTestId('input-template-text').fill('Unsaved');

  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByTestId('button-back-to-templates').click();
  assert.equal(await page.getByTestId('input-template-text').inputValue(), 'Unsaved');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByTestId('button-back-to-templates').click();
  await preview.waitFor();
  assert.ok(await focused(preview), 'focus returns to the Preview button');
  assert.equal(await page.getByRole('tab', { name: 'SMS templates' }).getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByTestId('input-template-search').inputValue(), 'wait');
  assert.equal(await page.getByTestId('select-template-audience').getAttribute('data-value'), 'Callers');

  await page.getByTestId('input-template-search').fill('nothing');
  await page.getByTestId('text-templates-empty').waitFor();
});

test('the drawer shows unsaved content in every view and returns to the editor intact', async (t) => {
  const { page, outside } = await openEditor({ width: 1280, height: 800 });
  t.after(() => page.close());
  const subject = page.getByTestId('input-template-subject');
  const drawer = page.getByTestId('drawer-template-preview');
  const shownSubject = page.getByTestId('text-preview-subject');
  const frame = page.frameLocator('iframe[title="Email preview"]');

  await page.getByTestId('button-preview-template').click();
  await drawer.waitFor();
  assert.match(await page.getByTestId('text-preview-status').textContent(), /^Saved · Event: Waitlist confirmation$/);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });

  await subject.fill('Changed {{signup_time}}');
  await page.getByTestId('button-preview-template').click();
  await drawer.waitFor();
  assert.match(await page.getByTestId('text-preview-status').textContent(), /^Unsaved changes/);
  assert.equal(await shownSubject.textContent(), 'Changed {{signup_time}}');
  assert.match(await page.getByTestId('text-preview-tokens').textContent(), /\{\{signup_time\}\}/);
  assert.equal(await page.getByRole('button', { name: 'Tokens', exact: true }).getAttribute('aria-pressed'), 'true');

  for (const [mode, value] of [['Tokens', '{{signup_time}}'], ['Sample data', 'SAMPLE']]) {
    await page.getByRole('button', { name: mode, exact: true }).click();
    assert.equal(await shownSubject.textContent(), `Changed ${value}`);
    await page.getByRole('tab', { name: 'Email', exact: true }).click();
    await frame.getByRole('heading', { name: `Saved at ${value}` }).waitFor();
    assert.equal(await frame.getByAltText('HABLAR').getAttribute('src'), LOGO);
    assert.equal(await frame.locator('[href], meta[http-equiv="refresh"]').count(), 0);
    await frame.getByText('A link').click();
    await frame.getByRole('button', { name: 'Go' }).click();
    await page.getByRole('tab', { name: 'Plain text' }).click();
    assert.equal(await page.getByTestId('text-preview-plain').textContent(), `Plain ${value}`);
    await page.getByRole('tab', { name: 'HTML' }).click();
    const source = await page.getByTestId('text-preview-html').textContent();
    assert.ok(source.includes(`Saved at ${value}`) && source.includes('cid:hablar-email-logo'));
  }
  assert.deepEqual(outside, []);
  assert.notEqual(await page.title(), 'ran');

  await page.getByRole('tab', { name: 'HTML' }).press('ArrowRight');
  await page.getByRole('tab', { name: 'Email', exact: true, selected: true }).waitFor();

  await page.getByTestId('button-preview-edit').click();
  await drawer.waitFor({ state: 'hidden' });
  assert.equal(await subject.inputValue(), 'Changed {{signup_time}}');
  assert.equal(await subject.evaluate((el) => el === document.activeElement), true);

  await page.getByTestId('button-preview-template').click();
  await drawer.getByRole('button', { name: 'Close' }).click();
  await drawer.waitFor({ state: 'hidden' });
  assert.equal(await subject.inputValue(), 'Changed {{signup_time}}');
  assert.equal(await page.getByTestId('button-preview-template').evaluate((el) => el === document.activeElement), true);
});

test('a test send from the drawer works on a narrow screen with a keyboard', async (t) => {
  const { page, sent, answers } = await openEditor({ width: 320, height: 640 });
  t.after(() => page.close());
  await page.getByTestId('input-template-subject').fill('Narrow {{signup_time}}');
  await page.getByTestId('button-preview-template').press('Enter');
  const drawer = page.getByTestId('drawer-template-preview');
  await drawer.waitFor();
  // Measure only after the drawer has finished sliding in.
  await drawer.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  await page.getByTestId('button-preview-send-test').press('Enter');
  const recipient = page.getByTestId('input-preview-recipient');
  assert.equal(await recipient.evaluate((el) => el === document.activeElement), true);
  await recipient.fill('reader@example.com');
  await recipient.press('Enter');
  const result = page.getByTestId('text-preview-test-result');
  await result.filter({ hasText: 'Test email accepted by the mail server.' }).waitFor();
  assert.deepEqual(sent[0], { subject: 'Narrow {{signup_time}}', html: HTML, text: template.text, recipient: 'reader@example.com' });

  answers.test = { status: 429, body: { detail: 'Too many test emails. Wait a few minutes and try again.' } };
  await recipient.press('Enter');
  await result.filter({ hasText: 'Too many test emails.' }).waitFor();

  const overflow = await drawer.evaluate((el) => [el, ...el.querySelectorAll('.aw-drawer-head, .aw-drawer-body')]
    .map((node) => node.scrollWidth - node.clientWidth));
  assert.deepEqual(overflow, [0, 0, 0]);
  for (const button of await drawer.getByRole('button').all()) {
    const box = await button.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 320, `Button stays on screen: ${JSON.stringify(box)}`);
  }

  // Tabbing forwards from the rendered message must not get stuck in it.
  const close = drawer.getByRole('button', { name: 'Close' });
  await page.getByRole('tab', { name: 'Email', exact: true }).focus();
  let wrapped = false;
  for (let i = 0; i < 12 && !wrapped; i += 1) {
    await page.keyboard.press('Tab');
    wrapped = await close.evaluate((el) => el === document.activeElement);
  }
  assert.ok(wrapped, 'Tab returns to the close button');

  answers.test = { status: 401, body: {} };
  await recipient.press('Enter');
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
});
