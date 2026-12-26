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
const RAINBOW = '.rainbow-text, .feelings-heading__rainbow, .listening-moment__rainbow';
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

async function checkVisibleHeadings(page, context, mode) {
  const result = await page.evaluate(({ rainbowSelector, forcedColors }) => {
    const hiddenClasses = ['sr-only', 'visually-hidden'];
    const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')]
      .filter((heading) => {
        if (hiddenClasses.some((className) => heading.classList.contains(className))) return false;
        const style = getComputedStyle(heading);
        const box = heading.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden'
          && box.width > 0 && box.height > 0;
      });
    const failures = [];
    const canvasTextProbe = document.createElement('span');
    canvasTextProbe.style.color = 'CanvasText';
    document.body.append(canvasTextProbe);
    const canvasText = getComputedStyle(canvasTextProbe).color;
    canvasTextProbe.remove();

    for (const heading of headings) {
      const title = heading.innerText.trim().replace(/\s+/g, ' ');
      const wrappers = [...heading.querySelectorAll(rainbowSelector)];
      const textNodes = [];
      const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim()) continue;
        if (node.parentElement.closest('[aria-hidden="true"]')) continue;
        textNodes.push(node);
      }
      const uncovered = textNodes.filter((node) => !node.parentElement.closest(rainbowSelector));
      if (!wrappers.length || uncovered.length) {
        failures.push({ title, issue: !wrappers.length ? 'no rainbow-wrapped title text' : 'some title text is not wrapped' });
        continue;
      }

      for (const wrapper of wrappers) {
        const style = getComputedStyle(wrapper);
        if (forcedColors) {
          if (style.backgroundImage !== 'none' || style.color !== canvasText
            || style.webkitTextFillColor !== canvasText) {
            failures.push({
              title,
              issue: 'high-contrast text is not a solid CanvasText color',
              backgroundImage: style.backgroundImage,
              color: style.color,
              textFill: style.webkitTextFillColor,
              expected: canvasText,
            });
          }
        } else if (!style.backgroundImage.includes('linear-gradient')
          || !style.webkitTextFillColor.includes('0, 0, 0, 0')) {
          failures.push({
            title,
            issue: 'logo-rainbow gradient is not applied',
            backgroundImage: style.backgroundImage,
            textFill: style.webkitTextFillColor,
          });
        }
      }
    }
    return { checked: headings.length, failures };
  }, { rainbowSelector: RAINBOW, forcedColors: mode === 'high-contrast' });

  assert.ok(result.checked > 0, `${context} should render a visible heading`);
  assert.deepEqual(result.failures, [], `${context} headings should use the logo rainbow in ${mode}: ${JSON.stringify(result.failures)}`);
}

const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const adminSession = {
  authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry,
};
const template = {
  event: 'waitlist_confirmation',
  channel: 'email',
  name: 'Waitlist confirmation',
  audience: 'Callers',
  recipient: 'the person who joined the waitlist',
  active: true,
  customized: false,
  subject: 'You are on the list',
  html: '',
  text: 'Thanks for joining, {{date}}.',
  placeholders: [{ name: 'date', description: 'The current date and time.' }],
};
const templateSummary = {
  event: template.event,
  channel: template.channel,
  name: template.name,
  audience: template.audience,
  recipient: template.recipient,
  active: true,
  customized: false,
  subject: template.subject,
};

async function mockAppApis(page, getAdminSession, getAgentSession) {
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    let status = 200;
    let body = {};

    if (pathname === '/api/auth/session') {
      body = getAdminSession() ? adminSession : { authenticated: false };
    } else if (pathname === '/api/agent/session') {
      if (getAgentSession()) body = { name: 'Browser Test Agent' };
      else {
        status = 401;
        body = { detail: 'Not signed in' };
      }
    } else if (pathname === '/api/auth/agents' || pathname === '/api/auth/issues' || pathname === '/api/auth/languages') {
      body = { items: [], total: 0, page: 1, pageSize: 10, totalPages: 1 };
    } else if (pathname === '/api/auth/waitlist/view' || pathname === '/api/auth/download-logs/view') {
      body = { items: [], total: 0, page: 1, pageSize: 10, totalPages: 1 };
    } else if (pathname === '/api/auth/logs') {
      const timestamp = new Date().toISOString();
      body = {
        items: [{
          sessionId: 'session-1', userId: 'admin-1', userName: 'Admin',
          startTime: timestamp, lastActivity: timestamp, idleDeadline: timestamp,
          absoluteDeadline: timestamp, stopTime: null, stopReason: null, processedAt: null,
          events: [{
            id: 'event-1', event: 'login', timestamp, ip: null, userAgent: 'Browser test',
          }],
        }],
        nextCursor: null,
      };
    } else if (pathname === '/api/auth/settings') {
      body = {
        timezone: 'UTC', dateFormat: 'DD MMM YYYY', timeFormat: '12h',
        timezones: ['UTC', 'America/New_York'],
      };
    } else if (pathname === '/api/auth/settings/email') {
      body = { source: 'saved', items: [] };
    } else if (pathname === '/api/auth/settings/sms') {
      body = { items: [] };
    } else if (pathname === '/api/auth/templates') {
      body = { items: [templateSummary] };
    } else if (pathname === `/api/auth/templates/${template.event}/email`) {
      body = template;
    } else if (pathname === `/api/auth/templates/${template.event}/email/preview`) {
      body = { subject: template.subject, text: 'Thanks for joining, SAMPLE.', html: '', characters: 27 };
    }

    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

test('visible public, portal, and admin headings use the rainbow in normal and high-contrast modes', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  let authenticated = false;
  let agentAuthenticated = false;
  await mockAppApis(page, () => authenticated, () => agentAuthenticated);

  const publicRoutes = [
    ['/', 'Your safe space to express', 'public homepage'],
    ['/privacy', 'Privacy Notice', 'privacy page'],
    ['/portals', 'Choose your doorway', 'portal chooser'],
    ['/portals/agent-registration', 'Register as an agent', 'agent registration'],
    ['/portals/agent-set-password', 'Set your password', 'agent password setup'],
    ['/portals/agent-reset-password', 'Reset your password', 'agent password reset'],
    ['/portals/agent-login', 'Agent sign in', 'agent sign-in'],
    ['/this-page-does-not-exist', '404 Page Not Found', 'not-found page'],
  ];
  for (const [route, expectedHeading, label] of publicRoutes) {
    await page.goto(`${appUrl}${route}`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: expectedHeading, exact: true }).waitFor();
    await checkVisibleHeadings(page, label, 'normal');
    await page.emulateMedia({ forcedColors: 'active' });
    await checkVisibleHeadings(page, label, 'high-contrast');
    await page.emulateMedia({ forcedColors: 'none' });
  }

  await page.goto(`${appUrl}/admin`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
  await checkVisibleHeadings(page, 'admin sign-in', 'normal');
  await page.emulateMedia({ forcedColors: 'active' });
  await checkVisibleHeadings(page, 'admin sign-in', 'high-contrast');
  await page.emulateMedia({ forcedColors: 'none' });

  authenticated = true;
  agentAuthenticated = true;
  const adminRoutes = [
    ['/admin/agents', 'Agents', 'agent management'],
    ['/admin/waitlist', 'Waitlist', 'waitlist management'],
    ['/admin/activity-logs', 'Activity Logs', 'activity logs'],
    ['/admin/download-logs', 'Download Logs', 'download logs'],
    ['/admin/masters/languages', 'Language Master', 'language management'],
    ['/admin/masters/issues', 'Issue Master', 'issue management'],
    ['/admin/settings', 'Settings', 'admin settings'],
    ['/admin/settings/communication/email', 'Communication', 'communication settings'],
    ['/admin/settings/templates', 'Message templates', 'message templates'],
    ['/portals/agent', 'Welcome, Browser Test Agent', 'agent home'],
  ];
  for (const [route, expectedHeading, label] of adminRoutes) {
    await page.goto(`${appUrl}${route}`, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: expectedHeading, exact: true }).waitFor();
    await checkVisibleHeadings(page, label, 'normal');
    await page.emulateMedia({ forcedColors: 'active' });
    await checkVisibleHeadings(page, label, 'high-contrast');
    await page.emulateMedia({ forcedColors: 'none' });
  }

  await page.goto(`${appUrl}/admin/settings/communication/email`, { waitUntil: 'networkidle' });
  const addConfiguration = page.getByTestId('button-add-configuration');
  await addConfiguration.waitFor({ state: 'visible' });
  await addConfiguration.click();
  await page.getByTestId('dialog-configuration').waitFor({ state: 'visible' });
  await checkVisibleHeadings(page, 'email configuration popup', 'normal');
  await page.emulateMedia({ forcedColors: 'active' });
  await checkVisibleHeadings(page, 'email configuration popup', 'high-contrast');
  await page.emulateMedia({ forcedColors: 'none' });

  await page.goto(`${appUrl}/admin/masters/languages`, { waitUntil: 'networkidle' });
  await page.getByTestId('button-add-language').click();
  await page.getByTestId('dialog-language').waitFor({ state: 'visible' });
  await checkVisibleHeadings(page, 'language editor popup', 'normal');
  await page.emulateMedia({ forcedColors: 'active' });
  await checkVisibleHeadings(page, 'language editor popup', 'high-contrast');
  await page.emulateMedia({ forcedColors: 'none' });

  await page.goto(`${appUrl}/admin/settings/templates`, { waitUntil: 'networkidle' });
  await page.getByTestId(`button-card-preview-${template.event}-email`).click();
  const drawer = page.getByTestId('drawer-template-preview');
  await drawer.waitFor({ state: 'visible' });
  await checkVisibleHeadings(page, 'template preview drawer', 'normal');
  await page.emulateMedia({ forcedColors: 'active' });
  await checkVisibleHeadings(page, 'template preview drawer', 'high-contrast');
  await page.emulateMedia({ forcedColors: 'none' });

  await page.goto(`${appUrl}/admin/activity-logs`, { waitUntil: 'networkidle' });
  await page.getByTestId('button-events-session-1').click();
  await page.getByTestId('drawer-audit-events').waitFor({ state: 'visible' });
  await checkVisibleHeadings(page, 'audit events drawer', 'normal');
  await page.emulateMedia({ forcedColors: 'active' });
  await checkVisibleHeadings(page, 'audit events drawer', 'high-contrast');
});
