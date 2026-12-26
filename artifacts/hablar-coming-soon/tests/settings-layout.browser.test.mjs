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

const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const session = { authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry };
const baseDisplay = {
  timezone: 'UTC', dateFormat: 'DD MMM YYYY', timeFormat: '12h',
  timezones: ['UTC', 'America/New_York'],
};
const emailSettings = {
  source: 'saved', host: 'smtp.example.com', port: 587, username: 'mailer',
  fromAddress: 'hello@example.com', adminAddress: '', passwordSet: true,
};
const smsSettings = {
  providerName: 'Example SMS', apiUrl: 'https://sms.example.com',
  senderId: 'HABLAR', apiKeySet: true, apiSecretSet: false,
};
const templateSummary = {
  event: 'waitlist_confirmation', channel: 'email', name: 'Waitlist confirmation',
  audience: 'Callers', recipient: 'the person who joined the waitlist',
  active: true, customized: false, subject: 'You are on the list',
};
const templateDetail = {
  ...templateSummary, html: '', text: 'Thanks for joining, {{date}}.',
  placeholders: [{ name: 'date', description: 'The current date and time.' }],
};

async function openSettings({
  failGeneralSave = false, failEmailLoad = false, failEmailSave = false,
  failSmsLoad = false, failSmsSave = false, failTemplateList = false, failTemplateSave = false,
} = {}) {
  const page = await browser.newPage();
  const requests = [];
  let display = { ...baseDisplay };
  let emailLoadAttempts = 0;
  let emailSaveAttempts = 0;
  let smsLoadAttempts = 0;
  let smsSaveAttempts = 0;
  let templateListAttempts = 0;
  let templateSaveAttempts = 0;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    const body = request.postData() ? JSON.parse(request.postData()) : undefined;

    if (pathname === '/api/auth/session') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(session) });
    } else if (pathname === '/api/auth/settings' && method === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(display) });
    } else if (pathname === '/api/auth/settings' && method === 'PUT') {
      requests.push({ pathname, method, body });
      if (failGeneralSave && requests.filter((item) => item.pathname === pathname).length === 1) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
      } else {
        display = { ...display, ...body };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(display) });
      }
    } else if (pathname === '/api/auth/settings/email' && method === 'GET') {
      emailLoadAttempts += 1;
      if (failEmailLoad && emailLoadAttempts === 1) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
      } else {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(emailSettings) });
      }
    } else if (pathname === '/api/auth/settings/email' && method === 'PUT') {
      requests.push({ pathname, method, body });
      emailSaveAttempts += 1;
      await route.fulfill({ status: failEmailSave && emailSaveAttempts === 1 ? 500 : 200,
        contentType: 'application/json', body: JSON.stringify(emailSettings) });
    } else if (pathname === '/api/auth/settings/sms' && method === 'GET') {
      smsLoadAttempts += 1;
      await route.fulfill({ status: failSmsLoad && smsLoadAttempts === 1 ? 500 : 200,
        contentType: 'application/json', body: JSON.stringify(smsSettings) });
    } else if (pathname === '/api/auth/settings/sms' && method === 'PUT') {
      requests.push({ pathname, method, body });
      smsSaveAttempts += 1;
      await route.fulfill({ status: failSmsSave && smsSaveAttempts === 1 ? 500 : 200,
        contentType: 'application/json', body: JSON.stringify(smsSettings) });
    } else if (pathname === '/api/auth/templates' && method === 'GET') {
      templateListAttempts += 1;
      if (failTemplateList && templateListAttempts === 1) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
      } else {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [templateSummary] }) });
      }
    } else if (pathname === '/api/auth/templates/waitlist_confirmation/email' && method === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(templateDetail) });
    } else if (pathname === '/api/auth/templates/waitlist_confirmation/email' && method === 'PUT') {
      requests.push({ pathname, method, body });
      templateSaveAttempts += 1;
      await route.fulfill({ status: failTemplateSave && templateSaveAttempts === 1 ? 500 : 200,
        contentType: 'application/json', body: JSON.stringify({ ...templateDetail, ...body, customized: true }) });
    } else {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
  });
  await page.goto(`${appUrl}/admin/settings`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  return { page, requests };
}

test('settings navigation, General save errors, and narrow-screen layout work', async (t) => {
  const { page, requests } = await openSettings({ failGeneralSave: true });
  t.after(() => page.close());

  await page.getByTestId('select-date-format').waitFor();
  assert.equal(await page.getByTestId('link-settings-general').getAttribute('aria-current'), 'page');
  assert.equal(await page.getByTestId('text-settings-preview').isVisible(), true);

  const desktopLayout = await page.evaluate(() => {
    const nav = document.querySelector('.aw-settings-navigation').getBoundingClientRect();
    const panel = document.querySelector('.aw-settings-content').getBoundingClientRect();
    return { navRight: nav.right, panelLeft: panel.left, scrollWidth: document.documentElement.scrollWidth, width: innerWidth };
  });
  assert.ok(desktopLayout.navRight < desktopLayout.panelLeft, 'settings navigation sits beside the content panel');
  assert.ok(desktopLayout.scrollWidth <= desktopLayout.width, 'desktop layout does not overflow horizontally');

  await page.setViewportSize({ width: 820, height: 900 });
  const tabletLayout = await page.evaluate(() => {
    const nav = document.querySelector('.aw-settings-navigation').getBoundingClientRect();
    const panel = document.querySelector('.aw-settings-content').getBoundingClientRect();
    return { navRight: nav.right, panelLeft: panel.left, scrollWidth: document.documentElement.scrollWidth, width: innerWidth };
  });
  assert.ok(tabletLayout.navRight < tabletLayout.panelLeft, 'tablet layout keeps navigation beside the content panel');
  assert.ok(tabletLayout.scrollWidth <= tabletLayout.width, 'tablet layout does not overflow horizontally');

  await page.getByTestId('select-date-format').click();
  await page.getByRole('option', { name: 'MM/DD/YYYY' }).click();
  await page.getByTestId('button-save-settings').click();
  await page.getByText('Settings could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-settings').click();
  await page.getByText('Settings saved.').waitFor();
  assert.deepEqual(requests.find((request) => request.pathname === '/api/auth/settings')?.body, {
    timezone: 'UTC', dateFormat: 'MM/DD/YYYY', timeFormat: '12h',
  });

  const search = page.getByTestId('input-settings-search');
  await search.fill('no matching section');
  await page.getByTestId('text-settings-search-empty').waitFor();
  await search.fill('sms');
  await page.getByTestId('link-settings-sms').waitFor();
  assert.equal(await page.getByTestId('link-settings-email').count(), 0);
  await page.getByTestId('link-settings-sms').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'SMS', exact: true }).waitFor();
  assert.equal(await page.getByTestId('link-settings-sms').getAttribute('aria-current'), 'page');
  await search.fill('');

  await page.getByTestId('link-settings-communication').click();
  await page.getByRole('heading', { name: 'Communication', exact: true }).waitFor();
  await page.getByTestId('link-communication-email').click();
  await page.getByRole('heading', { name: 'Email', exact: true }).waitFor();
  await page.getByTestId('text-email-source').waitFor();
  await page.getByTestId('link-settings-sms').click();
  await page.getByRole('heading', { name: 'SMS', exact: true }).waitFor();
  await page.getByTestId('input-sms-provider').waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  const phoneLayout = await page.evaluate(() => {
    const nav = document.querySelector('.aw-settings-navigation').getBoundingClientRect();
    const panel = document.querySelector('.aw-settings-content').getBoundingClientRect();
    return { navBottom: nav.bottom, panelTop: panel.top, scrollWidth: document.documentElement.scrollWidth, width: innerWidth };
  });
  assert.ok(phoneLayout.navBottom <= phoneLayout.panelTop, 'phone layout stacks navigation above the panel');
  assert.ok(phoneLayout.scrollWidth <= phoneLayout.width, `phone layout has no horizontal overflow: ${JSON.stringify(phoneLayout)}`);

  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  await page.getByTestId('button-template-waitlist_confirmation-email').click();
  await page.getByTestId('input-template-text').waitFor();
  assert.equal(await page.getByTestId('link-settings-templates').getAttribute('aria-current'), 'page');
  const templatePhone = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, width: innerWidth }));
  assert.ok(templatePhone.scrollWidth <= templatePhone.width,
    `template editor has no horizontal overflow on a phone: ${JSON.stringify(templatePhone)}`);
});

test('Email, SMS, and template settings retain save and error feedback', async (t) => {
  const { page, requests } = await openSettings({ failEmailSave: true, failSmsSave: true, failTemplateSave: true });
  t.after(() => page.close());

  await page.goto(`${appUrl}/admin/settings/communication/email`, { waitUntil: 'networkidle' });
  await page.getByTestId('text-email-source').waitFor();
  await page.getByTestId('input-smtp-host').fill('mail.example.com');
  await page.getByTestId('input-smtp-password').fill('example-password-for-test');
  await page.getByTestId('button-save-email').click();
  await page.getByText('Settings could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-email').click();
  await page.getByText('Email settings saved.').waitFor();
  assert.equal(requests.find((request) => request.pathname.endsWith('/email'))?.body.host, 'mail.example.com');

  await page.goto(`${appUrl}/admin/settings/communication/sms`, { waitUntil: 'networkidle' });
  await page.getByTestId('input-sms-provider').waitFor();
  await page.getByTestId('input-sms-provider').fill('Updated SMS');
  await page.getByTestId('button-save-sms').click();
  await page.getByText('Settings could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-sms').click();
  await page.getByText('SMS settings saved.').waitFor();
  assert.equal(requests.find((request) => request.pathname.endsWith('/sms'))?.body.providerName, 'Updated SMS');

  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  await page.getByTestId('button-template-waitlist_confirmation-email').click();
  await page.getByTestId('panel-template-editor').waitFor();
  await page.getByTestId('input-template-text').fill('Saved from the new Settings panel.');
  await page.getByTestId('button-save-template').click();
  await page.getByText('The template could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-template').click();
  await page.getByText('Template saved.').waitFor();
  const savedTemplate = requests.find((request) => request.pathname.endsWith('/waitlist_confirmation/email'));
  assert.equal(savedTemplate?.body.text, 'Saved from the new Settings panel.');
});

test('Email, SMS, and template load failures remain retryable', async (t) => {
  const { page } = await openSettings({ failEmailLoad: true, failSmsLoad: true, failTemplateList: true });
  t.after(() => page.close());

  await page.goto(`${appUrl}/admin/settings/communication/email`, { waitUntil: 'networkidle' });
  await page.getByRole('alert').getByText('We could not load settings.').waitFor();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByTestId('text-email-source').waitFor();

  await page.goto(`${appUrl}/admin/settings/communication/sms`, { waitUntil: 'networkidle' });
  await page.getByRole('alert').getByText('We could not load settings.').waitFor();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByTestId('input-sms-provider').waitFor();

  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  await page.getByRole('alert').getByText('We could not load templates.').waitFor();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByTestId('button-template-waitlist_confirmation-email').waitFor();
});
