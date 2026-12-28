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
const emailItem = {
  id: 1, isDefault: true, name: 'Email (SMTP)', host: 'smtp.example.com', port: 587, security: 'starttls',
  username: 'mailer', senderName: 'HABLAR', fromAddress: 'hello@example.com', adminAddress: '', passwordSet: true,
};
const emailSettings = {
  source: 'saved',
  items: [emailItem, { ...emailItem, id: 2, isDefault: false, name: 'Backup server', host: 'backup.example.com' }],
};
const smsSettings = {
  items: [
    {
      id: 1, isDefault: true, name: 'SMS', providerName: 'Example SMS', apiUrl: 'https://sms.example.com',
      senderId: 'HABLAR', apiKeySet: true, apiSecretSet: false,
    },
    {
      id: 2, isDefault: false, name: 'Backup SMS', providerName: 'Other SMS', apiUrl: 'https://backup-sms.example.com',
      senderId: 'HABLAR', apiKeySet: true, apiSecretSet: true,
    },
  ],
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
  let currentEmailSettings = structuredClone(emailSettings);
  let currentSmsSettings = structuredClone(smsSettings);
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
    } else if (pathname === '/api/auth/settings/signup-validity' && method === 'GET') {
      await route.fulfill({ json: { value: null, unit: null, items: [], total: 0, page: 1, pageSize: 10, totalPages: 1 } });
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
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentEmailSettings) });
      }
    } else if (pathname.startsWith('/api/auth/settings/email') && method !== 'GET') {
      requests.push({ pathname, method, body });
      if (method === 'DELETE') {
        currentEmailSettings = { ...currentEmailSettings, items: currentEmailSettings.items.filter((item) => item.id !== Number(pathname.split('/').at(-1))) };
      } else {
        emailSaveAttempts += 1;
      }
      await route.fulfill({ status: method !== 'DELETE' && failEmailSave && emailSaveAttempts === 1 ? 500 : 200,
        contentType: 'application/json', body: JSON.stringify(currentEmailSettings) });
    } else if (pathname === '/api/auth/settings/sms' && method === 'GET') {
      smsLoadAttempts += 1;
      await route.fulfill({ status: failSmsLoad && smsLoadAttempts === 1 ? 500 : 200,
        contentType: 'application/json', body: JSON.stringify(currentSmsSettings) });
    } else if (pathname.startsWith('/api/auth/settings/sms') && method !== 'GET') {
      requests.push({ pathname, method, body });
      if (method === 'DELETE') {
        currentSmsSettings = { ...currentSmsSettings, items: currentSmsSettings.items.filter((item) => item.id !== Number(pathname.split('/').at(-1))) };
      } else {
        smsSaveAttempts += 1;
      }
      await route.fulfill({ status: method !== 'DELETE' && failSmsSave && smsSaveAttempts === 1 ? 500 : 200,
        contentType: 'application/json', body: JSON.stringify(currentSmsSettings) });
    } else if (pathname === '/api/auth/templates' && method === 'GET') {
      templateListAttempts += 1;
      if (failTemplateList && templateListAttempts === 1) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
      } else {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [templateSummary] }) });
      }
    } else if (pathname.endsWith('/email/preview')) {
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ subject: 'Preview', text: 'Preview', html: '', characters: 7 }) });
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

async function assertSidebarTrademarkClear(page, context) {
  await page.waitForTimeout(250);
  const result = await page.evaluate(() => {
    const trademark = document.querySelector('.aw-logo .brand-logo__trademark');
    if (!trademark) return null;
    const rect = trademark.getBoundingClientRect();
    const controls = [...document.querySelectorAll('.aw-side-collapse, .aw-side-close')]
      .filter((control) => {
        const style = getComputedStyle(control);
        return style.display !== 'none' && style.visibility !== 'hidden';
      })
      .map((control) => {
        const box = control.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
      });
    return {
      visible: getComputedStyle(trademark).visibility !== 'hidden' && rect.width > 0 && rect.height > 0,
      trademark: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
      overlaps: controls.filter((box) =>
        rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top),
    };
  });
  assert.ok(result?.visible, `${context}: the trademark is visible`);
  assert.deepEqual(result.overlaps, [], `${context}: the trademark does not overlap a sidebar control`);
}

test('admin sidebar logo leaves controls clear on desktop, phone, and short screens', async (t) => {
  const { page } = await openSettings();
  t.after(() => page.close());

  await page.setViewportSize({ width: 1280, height: 900 });
  const collapse = page.getByTestId('button-collapse-sidebar');
  assert.equal(await collapse.getAttribute('aria-label'), 'Collapse sidebar');
  await assertSidebarTrademarkClear(page, 'expanded desktop sidebar');
  await collapse.click();
  await page.locator('.aw-body--collapsed').waitFor();
  await assertSidebarTrademarkClear(page, 'collapsed desktop sidebar');
  await page.getByTestId('button-collapse-sidebar').click();
  await page.locator('.aw-body--collapsed').waitFor({ state: 'detached' });

  await page.getByTestId('link-nav-agents').click();
  await page.waitForURL('**/admin/agents');
  await page.getByTestId('button-admin-profile').click();
  const accountMenu = page.getByRole('menu', { name: 'Account' });
  await accountMenu.waitFor();
  await page.getByTestId('menu-settings').click();
  await page.waitForURL('**/admin/settings');
  await accountMenu.waitFor({ state: 'detached' });

  await page.setViewportSize({ width: 390, height: 844 });
  const sidebar = page.locator('.aw-side');
  await sidebar.waitFor({ state: 'hidden' });
  await page.getByTestId('button-toggle-sidebar').click();
  await sidebar.waitFor({ state: 'visible' });
  await assertSidebarTrademarkClear(page, 'phone sidebar');
  await page.getByTestId('button-close-sidebar').click();
  await sidebar.waitFor({ state: 'hidden' });
  await page.getByTestId('button-toggle-sidebar').click();
  await sidebar.waitFor({ state: 'visible' });
  await page.getByTestId('link-nav-agents').click();
  await page.waitForURL('**/admin/agents');
  await sidebar.waitFor({ state: 'hidden' });

  await page.setViewportSize({ width: 1280, height: 520 });
  await assertSidebarTrademarkClear(page, 'short desktop sidebar');
  const accountTrigger = page.getByTestId('button-admin-profile');
  const triggerBounds = await accountTrigger.boundingBox();
  assert.ok(triggerBounds && triggerBounds.y >= 0 && triggerBounds.y + triggerBounds.height <= 520,
    `short screen keeps the account menu trigger in view: ${JSON.stringify(triggerBounds)}`);
  await accountTrigger.click();
  const shortMenu = page.getByRole('menu', { name: 'Account' });
  await shortMenu.waitFor();
  const menuBounds = await shortMenu.boundingBox();
  assert.ok(menuBounds && menuBounds.y >= 0 && menuBounds.y + menuBounds.height <= 520,
    `short screen keeps the account menu in view: ${JSON.stringify(menuBounds)}`);
  await page.getByTestId('menu-settings').click();
  await page.waitForURL('**/admin/settings');
});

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
  await page.getByTestId('toast-error').getByText('Settings could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-settings').click();
  await page.getByTestId('toast-success').getByText('Settings saved.').waitFor();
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
  await page.getByTestId('card-email-1').waitFor();
  await page.getByTestId('tab-communication-sms').click();
  await page.getByTestId('card-sms-1').waitFor();
  assert.equal(new URL(page.url()).pathname, '/admin/settings/communication/sms');
  await page.getByTestId('link-settings-email').click();
  await page.getByTestId('card-email-1').waitFor();
  assert.equal(await page.getByTestId('tab-communication-email').getAttribute('aria-selected'), 'true');

  await page.setViewportSize({ width: 390, height: 844 });
  const phoneLayout = await page.evaluate(() => {
    const nav = document.querySelector('.aw-settings-navigation').getBoundingClientRect();
    const panel = document.querySelector('.aw-settings-content').getBoundingClientRect();
    return { navBottom: nav.bottom, panelTop: panel.top, scrollWidth: document.documentElement.scrollWidth, width: innerWidth };
  });
  assert.ok(phoneLayout.navBottom <= phoneLayout.panelTop, 'phone layout stacks navigation above the panel');
  assert.ok(phoneLayout.scrollWidth <= phoneLayout.width, `phone layout has no horizontal overflow: ${JSON.stringify(phoneLayout)}`);

  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  await page.getByTestId('button-card-preview-waitlist_confirmation-email').click();
  await page.getByTestId('button-preview-edit').click();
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
  await page.getByTestId('button-edit-email-1').click();
  assert.equal(await page.getByTestId('input-smtp-password').inputValue(), '', 'the password is never prefilled');
  await page.getByTestId('input-smtp-host').fill('mail.example.com');
  assert.equal(await page.getByTestId('input-smtp-password').getAttribute('required'), '');
  await page.getByTestId('input-smtp-password').fill('example-password-for-test');
  await page.getByTestId('button-save-configuration').click();
  await page.getByTestId('toast-error').getByText('Settings could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-configuration').click();
  await page.getByTestId('toast-success').getByText('Email configuration saved.').waitFor();
  await page.getByTestId('dialog-configuration').waitFor({ state: 'detached' });
  const emailSave = requests.find((request) => request.pathname.endsWith('/email/1'));
  assert.equal(emailSave?.method, 'PUT');
  assert.equal(emailSave?.body.host, 'mail.example.com');
  assert.equal(emailSave?.body.security, 'starttls');

  await page.getByTestId('button-default-email-2').click();
  await page.getByTestId('toast-success').getByText('Default email configuration changed.').waitFor();
  assert.ok(requests.some((request) => request.method === 'POST' && request.pathname.endsWith('/email/2/default')));

  await page.goto(`${appUrl}/admin/settings/communication/sms`, { waitUntil: 'networkidle' });
  await page.getByTestId('button-add-configuration').click();
  for (const [id, value] of [['name', 'Second SMS'], ['provider', 'Updated SMS'], ['url', 'https://sms.example.com/v2'],
    ['sender', 'HABLAR'], ['key', 'example-key-for-test']]) await page.getByTestId(`input-sms-${id}`).fill(value);
  await page.getByTestId('button-save-configuration').click();
  await page.getByTestId('toast-error').getByText('Settings could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-configuration').click();
  await page.getByTestId('toast-success').getByText('SMS configuration saved.').waitFor();
  const smsSave = requests.find((request) => request.pathname.endsWith('/sms'));
  assert.equal(smsSave?.method, 'POST');
  assert.equal(smsSave?.body.providerName, 'Updated SMS');

  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  await page.getByTestId('button-card-preview-waitlist_confirmation-email').click();
  await page.getByTestId('button-preview-edit').click();
  await page.getByTestId('panel-template-editor').waitFor();
  await page.getByTestId('input-template-text').fill('Saved from the new Settings panel.');
  await page.getByTestId('button-save-template').click();
  await page.getByTestId('toast-error').getByText('The template could not be saved. Please try again.').waitFor();
  await page.getByTestId('button-save-template').click();
  await page.getByTestId('toast-success').getByText('Template saved.').waitFor();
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
  await page.getByTestId('button-load-latest').click();
  await page.getByTestId('card-sms-1').waitFor();

  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  await page.getByRole('alert').getByText('We could not load templates.').waitFor();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByTestId('button-card-preview-waitlist_confirmation-email').waitFor();
});

test('the configuration popup works by keyboard and stays within a phone screen', async (t) => {
  const { page, requests } = await openSettings();
  t.after(() => page.close());
  const shots = process.env.SCREENSHOT_DIR;
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
  const columns = () => page.evaluate(() => getComputedStyle(document.querySelector('.cm-dialog .cm-fields')).gridTemplateColumns.split(' ').length);

  await page.goto(`${appUrl}/admin/settings/communication`, { waitUntil: 'networkidle' });
  await page.getByTestId('card-email-1').waitFor();
  await shot('list-desktop');
  await page.getByTestId('tab-communication-email').focus();
  await page.keyboard.press('ArrowRight');
  await page.getByTestId('card-sms-1').waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.getByTestId('card-email-1').waitFor();

  await page.getByTestId('button-edit-email-1').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog', { name: 'View / edit configuration' }).waitFor();
  assert.equal(await columns(), 2);
  await shot('popup-desktop');
  await page.getByTestId('select-smtp-security').focus();
  await page.keyboard.press('Enter');
  // The list moves focus to the selected option just after opening.
  await page.waitForFunction(() => document.activeElement?.textContent === 'STARTTLS');
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.textContent === 'SSL/TLS');
  await page.keyboard.press('Enter');
  await page.getByRole('listbox').waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('select-smtp-security').getAttribute('data-value'), 'tls');
  await page.keyboard.press('Escape');
  await page.getByTestId('dialog-configuration').waitFor({ state: 'detached' });
  // Focus returns a moment after the popup is removed.
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'button-edit-email-1');
  assert.equal(requests.length, 0, 'closing the popup saves nothing');

  await page.setViewportSize({ width: 360, height: 740 });
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  assert.ok(await fits(), 'the card list has no horizontal overflow');
  await page.locator('.aw-side').waitFor({ state: 'hidden' });
  await shot('list-phone');
  await page.getByTestId('card-email-1').scrollIntoViewIfNeeded();
  await shot('cards-phone');
  for (const tab of ['email', 'sms']) {
    await page.getByTestId(`tab-communication-${tab}`).click();
    await page.getByTestId('button-add-configuration').click();
    await page.getByTestId('dialog-configuration').waitFor();
    assert.equal(await columns(), 1);
    const box = await page.getByTestId('dialog-configuration').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, overflow: el.scrollWidth - el.clientWidth };
    });
    assert.ok(box.left >= 0 && box.right <= 360 && box.overflow <= 0, `popup fits: ${JSON.stringify(box)}`);
    await shot(`popup-phone-${tab}`);
    await page.getByTestId('button-cancel-configuration').click();
    await page.getByTestId('dialog-configuration').waitFor({ state: 'detached' });
  }
});

test('email and SMS setups require confirmation before deletion', async (t) => {
  const { page, requests } = await openSettings();
  t.after(() => page.close());

  await page.goto(`${appUrl}/admin/settings/communication/email`, { waitUntil: 'networkidle' });
  await page.getByTestId('card-email-2').waitFor();
  assert.equal(await page.getByTestId('button-delete-email-1').count(), 0, 'the default has no delete action');

  await page.getByTestId('button-delete-email-2').click();
  await page.getByTestId('dialog-delete-configuration').waitFor();
  await page.getByTestId('button-cancel-delete-configuration').click();
  await page.getByTestId('dialog-delete-configuration').waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('card-email-2').isVisible(), true, 'cancel leaves the setup intact');
  await page.getByTestId('button-delete-email-2').click();
  await page.getByTestId('button-confirm-delete-configuration').click();
  await page.getByTestId('card-email-2').waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'button-add-configuration');

  await page.goto(`${appUrl}/admin/settings/communication/sms`, { waitUntil: 'networkidle' });
  await page.getByTestId('card-sms-2').waitFor();
  await page.getByTestId('button-delete-sms-2').click();
  await page.getByTestId('button-confirm-delete-configuration').click();
  await page.getByTestId('card-sms-2').waitFor({ state: 'detached' });

  assert.deepEqual(requests.filter((request) => request.method === 'DELETE').map((request) => request.pathname), [
    '/api/auth/settings/email/2', '/api/auth/settings/sms/2',
  ]);
});

async function openHistory(page, id) {
  await page.getByTestId(`button-${id}-history`).click();
  await page.getByRole('dialog', { name: 'Change history' }).waitFor();
}

async function closeHistory(page, id, how) {
  const drawer = page.getByTestId(`drawer-${id}-history`);
  if (how === 'Escape') await page.keyboard.press('Escape');
  else if (how === 'outside') await page.mouse.click(10, 300);
  else await drawer.getByRole('button', { name: 'Close' }).click();
  await drawer.waitFor({ state: 'detached' });
  await page.waitForFunction((testId) => document.activeElement?.getAttribute('data-testid') === testId, `button-${id}-history`);
}

// Expects an open drawer. Waits out the slide-in, then checks the table scrolls inside it and the dropdown works.
async function checkPhoneHistory(page, id) {
  const drawer = page.getByTestId(`drawer-${id}-history`);
  await drawer.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  const box = await drawer.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const table = el.querySelector('.aw-table-wrap');
    return { left: r.left, right: r.right, width: innerWidth, overflow: el.scrollWidth - el.clientWidth, tableScrolls: table.scrollWidth > table.clientWidth };
  });
  assert.ok(box.left >= 0 && box.right <= box.width && box.overflow <= 0 && box.tableScrolls, `drawer fits a phone: ${JSON.stringify(box)}`);
  await page.getByTestId(`select-${id}-page-size`).click();
  await page.getByRole('option', { name: '20', exact: true }).click();
  await page.waitForFunction((testId) => document.querySelector(`[data-testid="${testId}"]`)?.getAttribute('data-value') === '20', `select-${id}-page-size`);
  assert.equal(await drawer.count(), 1, 'choosing rows per page keeps the drawer open');
}

test('change history drawers page, retry, keep typing, and close', async (t) => {
  for (const [id, field, unit, previous] of [['signup-credit', 'coins', '', '1'], ['talk-time-rate', 'value', ' minutes', 'Not set']]) {
    const { page } = await openSettings();
    t.after(() => page.close());
    const requested = [];
    let fail = false;
    let release;
    let held = null;
    await page.route(`**/api/auth/settings/${id}**`, async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const number = Number(query.get('page') ?? 1);
      requested.push([number, Number(query.get('pageSize'))]);
      if (held) await held;
      if (fail) { await route.fulfill({ status: 500, json: {} }); return; }
      const item = { id: number, previousValue: id === 'talk-time-rate' ? null : 1, newValue: 7, changedBy: null, changedAt: '2026-12-26T10:30:00+00:00' };
      if (id === 'talk-time-rate') Object.assign(item, { previousUnit: null, newUnit: 'minutes' });
      await route.fulfill({ json: { [field]: 7, unit: 'minutes', items: [item], total: 25, page: number, pageSize: 10, totalPages: 3 } });
    });
    await page.getByTestId(`link-settings-${id}`).click();
    const input = page.getByTestId(`input-${id}`);
    await input.fill('999');
    await openHistory(page, id);
    assert.match(await page.getByTestId(`row-${id}-1`).textContent(), new RegExp(`^1${previous}7${unit}Not recorded`));

    held = new Promise((resolve) => { release = resolve; });
    await page.getByTestId(`button-next-${id}`).click();
    await page.locator('.aw-history-drawer [aria-busy="true"]').waitFor();
    held = null;
    release();
    await page.getByTestId(`row-${id}-2`).waitFor();

    fail = true;
    await page.getByTestId(`button-next-${id}`).click();
    await page.getByRole('alert').getByText('We could not load the change history.').waitFor();
    fail = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.getByTestId(`row-${id}-3`).waitFor();
    assert.deepEqual(requested.at(-1), [3, 10]);
    await closeHistory(page, id, 'outside');
    assert.equal(await input.inputValue(), '999', 'history loading leaves typing alone');
  }
});

test('signup credit validates, saves, lists history, and fits a phone', async (t) => {
  const { page } = await openSettings();
  t.after(() => page.close());
  const shots = process.env.SCREENSHOT_DIR;
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); };
  const saves = [];
  let coins = 0;
  const items = [];
  await page.route('**/api/auth/settings/signup-credit**', async (route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const body = request.postDataJSON();
      saves.push(body);
      const changed = body.coins !== coins;
      if (changed) {
        items.unshift({ id: items.length + 1, previousValue: coins, newValue: body.coins,
          changedBy: 'Superadmin', changedAt: '2026-12-26T10:30:00+00:00' });
        coins = body.coins;
      }
      await route.fulfill({ json: { coins, changed } });
    } else {
      await route.fulfill({ json: { coins, items, total: items.length, page: 1, pageSize: 10, totalPages: 1 } });
    }
  });

  const expirySaves = [];
  const expiryItems = [];
  let expiry = { value: null, unit: null };
  let failExpiry = false;
  await page.route('**/api/auth/settings/signup-validity**', async (route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const body = request.postDataJSON();
      expirySaves.push(body);
      if (failExpiry) { await route.fulfill({ status: 500, json: {} }); return; }
      const next = { value: body.value, unit: body.value === null ? null : body.unit };
      expiryItems.unshift({ id: expiryItems.length + 1, previousValue: expiry.value, previousUnit: expiry.unit,
        newValue: next.value, newUnit: next.unit, changedBy: 'Superadmin', changedAt: '2026-12-26T10:30:00+00:00' });
      expiry = next;
      await route.fulfill({ json: { ...next, changed: true } });
    } else {
      await route.fulfill({ json: { ...expiry, items: expiryItems, total: expiryItems.length, page: 1, pageSize: 10, totalPages: 1 } });
    }
  });

  await page.getByTestId('input-settings-search').fill('signup');
  await page.getByTestId('link-settings-signup-credit').click();
  await page.getByTestId('button-signup-credit-history').waitFor();
  assert.equal(await page.getByTestId('drawer-signup-credit-history').count(), 0, 'history is not shown inline');
  assert.equal(await page.getByRole('table').count(), 0);
  await openHistory(page, 'signup-credit');
  await page.getByTestId('text-signup-credit-empty').waitFor();
  await closeHistory(page, 'signup-credit', 'button');
  assert.equal(await page.getByTestId('link-settings-signup-credit').getAttribute('aria-current'), 'page');
  assert.match(await page.getByTestId('text-signup-credit-note').textContent(), /New callers receive these coins on registration/);
  const input = page.getByTestId('input-signup-credit');
  assert.equal(await input.inputValue(), '0');

  for (const [value, message] of [['', /Enter the number/], ['-1', /whole number/], ['1.5', /whole number/],
    ['abc', /whole number/], ['1000001', /no more than 1,000,000/]]) {
    await input.fill(value);
    await page.getByTestId('button-save-signup-credit').click();
    await page.getByRole('alert').filter({ hasText: message }).waitFor();
  }
  assert.equal(saves.length, 0, 'refused values are never sent');

  await input.fill('250');
  await page.getByTestId('button-save-signup-credit').click();
  await page.getByTestId('toast-success').getByText('Signup credit saved.').waitFor();
  await openHistory(page, 'signup-credit');
  await page.getByTestId('row-signup-credit-1').waitFor();
  assert.deepEqual(saves, [{ coins: 250 }]);
  assert.match(await page.getByTestId('row-signup-credit-1').textContent(), /0250Superadmin26 Dec 2026, 10:30:00 am/);
  await shot('signup-credit-desktop');
  await closeHistory(page, 'signup-credit', 'Escape');
  assert.deepEqual(expirySaves, [], 'an untouched expiry is not sent');

  const amount = page.getByTestId('input-signup-validity');
  const save = page.getByTestId('button-save-signup-credit');
  const current = (text) => page.getByTestId('text-signup-validity-current').getByText(`Current expiry: ${text}`).waitFor();
  const chooseUnit = async (name) => {
    await page.getByTestId('select-signup-validity-unit').click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  assert.equal(await amount.inputValue(), '');
  await current('No expiry');
  for (const [unit, over, limit] of [['Days', '3651', '3,650'], ['Months', '121', '120']]) {
    await chooseUnit(unit);
    for (const value of ['0', '1.5', over]) {
      await amount.fill(value);
      await save.click();
      await page.getByRole('alert').filter({ hasText: `whole number of ${unit.toLowerCase()} from 1 to ${limit}` }).waitFor();
    }
  }
  assert.deepEqual(expirySaves, [], 'refused values are never sent');
  await chooseUnit('Days');
  await amount.fill('30');
  await save.click();
  await current('30 days');
  await chooseUnit('Months');
  await amount.fill('1');
  await save.click();
  await current('1 month');
  await amount.fill('');
  await save.click();
  await current('No expiry');
  assert.deepEqual(expirySaves, [{ value: 30, unit: 'days' }, { value: 1, unit: 'months' }, { value: null, unit: 'months' }]);
  assert.deepEqual(saves, [{ coins: 250 }], 'untouched coins are not sent');
  await openHistory(page, 'signup-validity');
  assert.match(await page.getByTestId('row-signup-validity-1').textContent(), /^3No expiry30 daysSuperadmin/);
  assert.match(await page.getByTestId('row-signup-validity-2').textContent(), /^230 days1 monthSuperadmin/);
  assert.match(await page.getByTestId('row-signup-validity-3').textContent(), /^11 monthNo expirySuperadmin/);
  await closeHistory(page, 'signup-validity', 'button');

  failExpiry = true;
  await input.fill('300');
  await amount.fill('6');
  await save.click();
  await page.getByText('The coin amount was saved, but the expiry was not.').first().waitFor();
  assert.equal(await amount.inputValue(), '6', 'the unsaved expiry stays typed');
  assert.deepEqual(saves.at(-1), { coins: 300 });
  failExpiry = false;
  await save.click();
  await current('6 months');
  assert.equal(saves.length, 2, 'retrying sends only what was not saved');

  await page.setViewportSize({ width: 360, height: 740 });
  await page.locator('.aw-side').waitFor({ state: 'hidden' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow');
  await shot('signup-credit-phone');
  const fits = await page.locator('#signup-validity-value, [data-testid="select-signup-validity-unit"]').evaluateAll(
    (controls) => controls.map((el) => el.getBoundingClientRect()).every((r) => r.width > 60 && r.left >= 0 && r.right <= innerWidth));
  assert.ok(fits, 'the expiry number and unit fit a phone');
  await openHistory(page, 'signup-validity');
  await checkPhoneHistory(page, 'signup-validity');
  await closeHistory(page, 'signup-validity', 'button');
  await openHistory(page, 'signup-credit');
  await checkPhoneHistory(page, 'signup-credit');
  await shot('signup-credit-phone-history');
  await closeHistory(page, 'signup-credit', 'button');
});

test('talk time rate starts unset, validates, saves, lists history, and fits a phone', async (t) => {
  const { page } = await openSettings();
  t.after(() => page.close());
  const shots = process.env.SCREENSHOT_DIR;
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); };
  const saves = [];
  let value = null;
  let unit = null;
  const items = [];
  await page.route('**/api/auth/settings/talk-time-rate**', async (route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const body = request.postDataJSON();
      saves.push(body);
      const changed = body.value !== value || body.unit !== unit;
      if (changed) {
        items.unshift({ id: items.length + 1, previousValue: value, previousUnit: unit, newValue: body.value, newUnit: body.unit,
          changedBy: 'Superadmin', changedAt: '2026-12-26T10:30:00+00:00' });
        ({ value, unit } = body);
      }
      await route.fulfill({ json: { value, unit, changed } });
    } else {
      await route.fulfill({ json: { value, unit, items, total: items.length, page: 1, pageSize: 10, totalPages: 1 } });
    }
  });

  await page.getByTestId('input-settings-search').fill('talk');
  await page.getByTestId('link-settings-talk-time-rate').click();
  await page.getByTestId('button-talk-time-rate-history').waitFor();
  assert.equal(await page.getByTestId('drawer-talk-time-rate-history').count(), 0, 'history is not shown inline');
  assert.equal(await page.getByRole('table').count(), 0);
  await openHistory(page, 'talk-time-rate');
  await page.getByTestId('text-talk-time-rate-empty').waitFor();
  await closeHistory(page, 'talk-time-rate', 'button');
  assert.equal(await page.getByTestId('link-settings-talk-time-rate').getAttribute('aria-current'), 'page');
  assert.match(await page.getByTestId('text-talk-time-rate-note').textContent(), /not used yet/);
  assert.match(await page.getByTestId('text-talk-time-rate-current').textContent(), /Not set/);
  const input = page.getByTestId('input-talk-time-rate');
  assert.equal(await input.inputValue(), '');
  await shot('talk-time-rate-unset');

  const select = page.getByTestId('select-talk-time-rate-unit');
  assert.equal(await select.getAttribute('data-value'), 'minutes');
  assert.equal(await page.getByRole('combobox', { name: 'Unit' }).count(), 1, 'the dropdown is named');
  const choose = async (label) => {
    await select.click();
    await page.getByRole('option', { name: label, exact: true }).click();
  };
  const refuse = async (cases) => {
    for (const [text, message] of cases) {
      await input.fill(text);
      await page.getByTestId('button-save-talk-time-rate').click();
      await page.getByRole('alert').filter({ hasText: message }).waitFor();
    }
  };
  await refuse([['', /number of minutes/], ['0', /1 minute or more/], ['-1', /whole number of minutes/],
    ['1.5', /whole number of minutes/], ['abc', /whole number of minutes/], ['1441', /no more than 1,440 minutes/]]);
  await choose('Seconds');
  assert.equal(await page.getByRole('alert').count(), 0, 'changing the unit clears the old message');
  await refuse([['', /number of seconds/], ['0', /1 second or more/], ['1.5', /whole number of seconds/],
    ['86401', /no more than 86,400 seconds/]]);
  assert.equal(saves.length, 0, 'refused values are never sent');

  const save = async (count) => {
    await page.getByTestId('button-save-talk-time-rate').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="button-save-talk-time-rate"]').disabled);
    await openHistory(page, 'talk-time-rate');
    const row = page.getByTestId(`row-talk-time-rate-${count}`);
    await row.waitFor();
    const text = await row.textContent();
    await closeHistory(page, 'talk-time-rate', 'Escape');
    return text;
  };
  const current = page.getByTestId('text-talk-time-rate-current');
  await input.fill('90');
  assert.match(await save(1), /Not set90 secondsSuperadmin26 Dec 2026, 10:30:00 am/);
  assert.match(await current.textContent(), /1 HABLAR coin = 90 seconds of talk time/);
  await input.fill('1');
  assert.match(await save(2), /90 seconds1 second/);
  assert.match(await current.textContent(), /= 1 second of talk time/);

  // By keyboard: from the number box to the dropdown, then pick Minutes.
  await input.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'option' && document.activeElement.textContent === 'Seconds');
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'option' && document.activeElement.textContent === 'Minutes');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-testid="select-talk-time-rate-unit"]').getAttribute('data-value') === 'minutes');
  assert.match(await save(3), /1 second1 minute/);
  await input.fill('60');
  await choose('Seconds');
  assert.match(await save(4), /1 minute60 seconds/);
  assert.deepEqual(saves, [{ value: 90, unit: 'seconds' }, { value: 1, unit: 'seconds' },
    { value: 1, unit: 'minutes' }, { value: 60, unit: 'seconds' }]);
  await shot('talk-time-rate-desktop');

  await page.setViewportSize({ width: 360, height: 740 });
  await page.locator('.aw-side').waitFor({ state: 'hidden' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow');
  const numberBox = await input.boundingBox();
  const unitBox = await select.boundingBox();
  assert.ok(numberBox.x + numberBox.width <= unitBox.x && unitBox.x + unitBox.width <= 360, 'the dropdown sits beside the number');
  assert.ok(unitBox.height >= 44, 'the dropdown is a full-size touch target');
  await shot('talk-time-rate-phone');
  await choose('Minutes');
  assert.equal(await select.getAttribute('data-value'), 'minutes');
  await openHistory(page, 'talk-time-rate');
  await checkPhoneHistory(page, 'talk-time-rate');
  await shot('talk-time-rate-phone-history');
  await closeHistory(page, 'talk-time-rate', 'button');
});

test('the coin design picker marks the saved design, reports save results and keeps the choice after a reload', async (t) => {
  const { page } = await openSettings();
  t.after(() => page.close());
  let saved = 'gold';
  let saves = 0;
  const sent = [];
  await page.route('**/api/auth/settings/signup-credit?*', (route) => route.fulfill({ json: {
    coins: 5, items: [], total: 0, page: 1, pageSize: 10, totalPages: 1 } }));
  await page.route('**/api/auth/settings/coin-design', (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: { design: saved } });
    sent.push({ body: request.postDataJSON(), intent: request.headers()['x-hablar-intent'] });
    saves += 1;
    if (saves === 1) return route.fulfill({ status: 500, json: {} });
    saved = request.postDataJSON().design;
    return route.fulfill({ json: { design: saved, changed: true } });
  });
  const inUse = async (value) => {
    await page.getByTestId(`option-coin-${value}`).getByText('In use').waitFor();
    assert.equal(await page.getByText('In use').count(), 1);
  };

  await page.goto(`${appUrl}/admin/settings/signup-credit`, { waitUntil: 'networkidle' });
  await inUse('gold');
  assert.deepEqual((await page.getByRole('group', { name: 'Coin design' }).locator('.aw-coin-option-name').allInnerTexts()).map((text) => text.trim()),
    ['Current Gold', 'Rainbow Ring', 'Colour Petals', 'Glass Token', 'Rainbow Arrow']);

  await page.getByRole('radio', { name: /Colour Petals/ }).check();
  await page.getByTestId('button-preview-coin-design').click();
  const preview = page.getByRole('dialog', { name: 'Caller welcome preview' });
  await preview.waitFor();
  await preview.locator('[data-testid="hablar-coin"][data-design="petals"] svg').waitFor();
  assert.match(await preview.getByTestId('text-welcome-coins').textContent(), /\+5\s+HABLAR coins/);
  assert.match(await preview.getByTestId('text-coin-preview-note').textContent(), /No settings are saved and no coins are added/);
  assert.equal(saves, 0, 'opening the preview does not save the design');
  await page.getByTestId('button-close-coin-preview').click();
  await preview.waitFor({ state: 'detached' });
  await inUse('gold');
  assert.ok(await page.getByRole('radio', { name: /Colour Petals/ }).isChecked(), 'the unsaved choice remains selected after preview');

  // Arrow keys move through the radio group.
  await page.getByRole('radio', { name: /Current Gold/ }).focus();
  await page.keyboard.press('ArrowRight');
  assert.ok(await page.getByRole('radio', { name: /Rainbow Ring/ }).isChecked());
  await page.getByTestId('button-save-coin-design').click();
  await page.getByTestId('toast-error').getByText('The coin design could not be saved. Please try again.').waitFor();
  await inUse('gold');
  await page.getByTestId('button-save-coin-design').click();
  await page.getByTestId('toast-success').getByText('Coin design saved.').waitFor();
  await inUse('rainbow-ring');
  assert.deepEqual(sent.at(-1), { body: { design: 'rainbow-ring' }, intent: 'admin' });

  await page.reload({ waitUntil: 'networkidle' });
  await inUse('rainbow-ring');
  assert.ok(await page.getByRole('radio', { name: /Rainbow Ring/ }).isChecked());

  await page.getByRole('radio', { name: /Rainbow Arrow/ }).check();
  await page.getByTestId('button-preview-coin-design').click();
  await preview.waitFor();
  await preview.locator('[data-testid="hablar-coin"][data-design="rainbow-arrow"] svg image').waitFor();
  await page.getByTestId('button-close-coin-preview').click();
  await preview.waitFor({ state: 'detached' });
  await inUse('rainbow-ring');
  await page.getByTestId('button-save-coin-design').click();
  await inUse('rainbow-arrow');
  assert.deepEqual(sent.at(-1), { body: { design: 'rainbow-arrow' }, intent: 'admin' });
  await page.reload({ waitUntil: 'networkidle' });
  await inUse('rainbow-arrow');

  const arrow = page.getByTestId('option-coin-rainbow-arrow');
  const motion = () => arrow.evaluate((card) => ['.hablar-coin', 'svg', '.hablar-coin__shine', '.hablar-coin__sparkle']
    .map((selector) => getComputedStyle(card.querySelector(selector)).animationName));
  assert.deepEqual(await motion(), ['coin-flip', 'coin-float', 'coin-shine', 'coin-sparkle']);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await motion(), ['none', 'none', 'none', 'none']);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  for (const width of [1280, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const fit = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth <= innerWidth,
      cards: [...document.querySelectorAll('.aw-coin-option')].every((card) => card.scrollWidth <= card.clientWidth),
    }));
    assert.deepEqual(fit, { page: true, cards: true }, `the five designs fit at ${width}px`);
    if (process.env.SCREENSHOT_DIR) {
      await page.waitForTimeout(1500);
      await page.locator('.aw-coin-picker').screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `coins-${width}.png`) });
    }
  }
});
