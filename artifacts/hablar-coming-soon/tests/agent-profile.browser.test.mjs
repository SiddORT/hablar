// Agent portal navigation, My profile and layout, against a real API in a throwaway schema.
// Needs DATABASE_URL.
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
const SHOTS = process.env.AGENT_PROFILE_SCREENSHOTS;
const codes = [];
let api;
let apiExit;
let token;
let viteServer;
let browser;
let appUrl;
const ordinaryNames = ['Feeling stuck', 'Family relationships', 'Work and school', 'Emotional wellbeing'];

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
      if (line.startsWith('CODE ')) codes.push(line.split(' ').slice(1));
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
    api.stdin.end();
    await apiExit;
  }
}, { timeout: 30_000 });

/** Nothing scrolls sideways or sticks out of the screen, and no two controls overlap. */
async function fits(page, where) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${where.replaceAll(' ', '-')}.png`), fullPage: true });
  const problems = await page.evaluate(() => {
    const found = [];
    for (const el of [document.documentElement, ...document.querySelectorAll('.app-scrollport, .lm-dialog')]) {
      if (el.scrollWidth - el.clientWidth > 1) found.push(`sideways scroll in ${el.className}`);
    }
    const root = document.querySelector('.lm-dialog') ?? document.querySelector('.portal-page--panel');
    const controls = [...root.querySelectorAll('a[href], button, input, textarea, select')]
      .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
        && el.getBoundingClientRect().width > 1 && !el.closest('.code-input') && !el.matches('.admin-password-toggle'));
    const name = (el) => el.dataset.testid || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 30) || el.id;
    controls.forEach((el, index) => {
      const a = el.getBoundingClientRect();
      if (a.left < -1 || a.right > window.innerWidth + 1) found.push(`${name(el)} is cut off`);
      for (const other of controls.slice(index + 1)) {
        if (el.contains(other) || other.contains(el)) continue;
        const b = other.getBoundingClientRect();
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
          && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) found.push(`${name(el)} overlaps ${name(other)}`);
      }
    });
    return found;
  });
  assert.deepEqual(problems, [], where);
}

async function signedIn(t, viewport, email = 'asha@example.com') {
  const context = await browser.newContext({ viewport });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${appUrl}/portals/agent-login`);
  await page.getByTestId('input-agent-email').fill(email);
  await page.getByTestId('input-agent-password').fill('a long agent password');
  await page.getByTestId('button-agent-login').click();
  await page.getByTestId('text-agent-welcome').waitFor();
  return { context, page, errors };
}

async function assertIssueCardLayout(page, where) {
  await page.getByTestId('section-profile-issues').scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(75);
  const layout = await page.evaluate((namesToCheck) => {
    const mobile = document.querySelector('[data-testid="section-profile-mobile"]').getBoundingClientRect();
    const issues = document.querySelector('[data-testid="section-profile-issues"]').getBoundingClientRect();
    const choices = [...document.querySelectorAll('[data-testid="section-profile-issues"] .ap-issues .aw-choice')];
    const issueNames = choices.map((choice) => choice.querySelector(':scope > span')?.firstChild?.textContent.trim());
    const rowTops = [];
    for (const choice of choices) {
      const top = choice.getBoundingClientRect().top;
      const row = rowTops.find((entry) => Math.abs(entry.top - top) <= 1);
      if (row) row.count += 1;
      else rowTops.push({ top, count: 1 });
    }
    const brokenWords = [];
    for (const choice of choices) {
      const name = choice.querySelector(':scope > span')?.firstChild;
      if (!name || name.nodeType !== Node.TEXT_NODE || !namesToCheck.includes(name.textContent.trim())) continue;
      for (const match of name.textContent.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(name, match.index);
        range.setEnd(name, match.index + match[0].length);
        if (range.getClientRects().length !== 1) brokenWords.push(match[0]);
      }
    }
    return {
      mobileBottom: mobile.bottom,
      issuesTop: issues.top,
      choiceCount: choices.length,
      issueNames,
      rows: rowTops.map(({ count }) => count),
      brokenWords,
    };
  }, ordinaryNames);
  assert.ok(layout.issuesTop >= layout.mobileBottom - 1, `${where}: issues card must sit under Mobile number`);
  assert.ok(layout.choiceCount >= ordinaryNames.length, `${where}: issue choices should be visible`);
  for (const name of ordinaryNames) assert.ok(layout.issueNames.includes(name), `${where}: missing issue choice ${name}`);
  assert.ok(layout.rows.every((count) => count <= 2), `${where}: at most two issue choices per row, got ${layout.rows}`);
  assert.deepEqual(layout.brokenWords, [], `${where}: issue names must not break inside words`);
}

async function assertIssueReadabilityAtLargeText(page, width, where) {
  await page.setViewportSize({ width, height: 900 });
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = '32px';
    await document.fonts.ready;
  });
  await page.getByTestId('section-profile-issues').scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const layout = await page.evaluate(() => {
    const root = document.documentElement;
    const scrollport = document.querySelector('.app-scrollport');
    const choices = [...document.querySelectorAll('[data-testid="section-profile-issues"] .ap-issues .aw-choice')];
    const issues = document.querySelector('[data-testid="section-profile-issues"]');
    return {
      rootFontSize: getComputedStyle(root).fontSize,
      pageHasHorizontalOverflow: root.scrollWidth > root.clientWidth + 1
        || scrollport.scrollWidth > scrollport.clientWidth + 1
        || issues.scrollWidth > issues.clientWidth + 1,
      widths: {
        root: [root.scrollWidth, root.clientWidth],
        scrollport: [scrollport.scrollWidth, scrollport.clientWidth],
        issues: [issues.scrollWidth, issues.clientWidth],
      },
      choices: choices.map((choice) => {
        const label = choice.querySelector(':scope > span');
        const description = label.querySelector('small');
        const rangeFor = (element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return [...range.getClientRects()].map((rect) => ({
            left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
          }));
        };
        const labelBounds = label.getBoundingClientRect();
        const descriptionBounds = description?.getBoundingClientRect();
        const labelRects = rangeFor(label);
        const descriptionRects = description ? rangeFor(description) : [];
        return {
          text: label.firstChild?.textContent.trim(),
          description: description?.textContent.trim() ?? '',
          labelFontSize: parseFloat(getComputedStyle(label).fontSize),
          descriptionFontSize: description ? parseFloat(getComputedStyle(description).fontSize) : 0,
          labelFits: label.scrollWidth <= label.clientWidth + 1
            && label.scrollHeight <= label.clientHeight + 1
            && labelRects.every((rect) => rect.left >= labelBounds.left - 1 && rect.right <= labelBounds.right + 1),
          descriptionFits: Boolean(description && descriptionBounds.height > 0
            && description.scrollWidth <= description.clientWidth + 1
            && description.scrollHeight <= description.clientHeight + 1
            && descriptionRects.every((rect) => rect.left >= descriptionBounds.left - 1
              && rect.right <= descriptionBounds.right + 1)),
        };
      }),
    };
  });
  assert.equal(layout.rootFontSize, '32px', `${where}: enlarged text setting should be active`);
  assert.equal(layout.pageHasHorizontalOverflow, false, `${where}: profile must not scroll horizontally: ${JSON.stringify(layout.widths)}`);
  assert.ok(layout.choices.length >= ordinaryNames.length, `${where}: issue choices should remain visible`);
  for (let index = 0; index < ordinaryNames.length; index += 1) {
    const choice = layout.choices.find((item) => item.text === ordinaryNames[index]);
    assert.ok(choice, `${where}: missing issue choice ${ordinaryNames[index]}`);
    assert.ok(choice.description, `${where}: ${ordinaryNames[index]} description should remain visible`);
    assert.ok(choice.labelFontSize >= 32, `${where}: issue name did not enlarge: ${JSON.stringify(choice)}`);
    assert.ok(choice.descriptionFontSize >= 27, `${where}: description did not enlarge: ${JSON.stringify(choice)}`);
    assert.ok(choice.labelFits, `${where}: issue name is clipped: ${JSON.stringify(choice)}`);
    assert.ok(choice.descriptionFits, `${where}: issue description is clipped: ${JSON.stringify(choice)}`);
  }
}

const openFromMenu = async (page, item) => {
  await page.getByRole('menu').waitFor({ state: 'detached' });
  await page.getByTestId('button-agent-profile').click();
  await page.getByTestId(item).click();
};

const lastCode = async (to) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = codes.findLast(([recipient]) => recipient === to);
    if (found) return found[1];
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no code for ${to}`);
};

test('signed-out visitors are sent to sign-in from every view', { timeout: 60_000 }, async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  for (const [from, to] of [['', ''], ['/sessions', ''], ['/profile', ''], ['/training', '?next=training'], ['#training', '?next=training']]) {
    await page.goto(`${appUrl}/portals/agent${from}`);
    await page.waitForURL(`${appUrl}/portals/agent-login${to}`);
  }
});

test('the views are reached from the bar and menu, by mouse or keyboard', { timeout: 90_000 }, async (t) => {
  const { context, page, errors } = await signedIn(t, { width: 1366, height: 800 });
  const only = async (present) => {
    for (const id of ['text-agent-welcome', 'section-training', 'list-agent-sessions', 'section-profile-email']) {
      await page.getByTestId(id).waitFor({ state: id === present ? 'visible' : 'detached' });
    }
  };
  await only('text-agent-welcome');
  const training = page.getByTestId('link-agent-training');
  await training.click();
  await only('section-training');
  assert.equal(await training.getAttribute('aria-current'), 'page');
  await page.reload();
  await only('section-training');
  await page.getByTestId('button-agent-profile').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menu').waitFor();
  assert.deepEqual((await page.getByRole('menuitem').allTextContents()).map((text) => text.trim()),
    ['My profile', 'Sessions', 'Change password', 'Sign out']);
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement.dataset.testid === 'menu-agent-sessions');
  await page.keyboard.press('Enter');
  await page.waitForURL(`${appUrl}/portals/agent/sessions`);
  await only('list-agent-sessions');
  assert.equal(await training.getAttribute('aria-current'), null);
  await openFromMenu(page, 'menu-agent-profile');
  await only('section-profile-email');
  await page.goBack();
  await only('list-agent-sessions');
  await page.goBack();
  await only('section-training');
  await page.goForward();
  await only('list-agent-sessions');
  await page.getByTestId('link-agent-home').click();
  await only('text-agent-welcome');
  // An older link to the section on the home page.
  await page.goto('about:blank');
  await page.goto(`${appUrl}/portals/agent#training`);
  await page.waitForURL(`${appUrl}/portals/agent/training`);

  const bell = page.getByTestId('button-agent-notifications');
  assert.equal((await bell.textContent()).trim(), '', 'no unread badge');
  await bell.focus();
  await page.keyboard.press('Enter');
  await page.getByTestId('panel-agent-notifications').getByText('No notifications yet').waitFor();
  await page.keyboard.press('Escape');
  await page.getByTestId('panel-agent-notifications').waitFor({ state: 'detached' });
  assert.equal(await bell.evaluate((el) => el === document.activeElement), true);
  assert.deepEqual(errors, []);
});

test('an agent edits their details, issues, mobile number and email', { timeout: 120_000 }, async (t) => {
  // Issues are added as the superadmin would.
  const adminContext = await browser.newContext();
  t.after(() => adminContext.close());
  await adminContext.addCookies([{ name: 'hablar_admin', value: token, domain: '127.0.0.1', path: '/api/auth' }]);
  const descriptions = {
    'Feeling stuck': 'A steady space to talk through difficult changes and possible next steps.',
    'Family relationships': 'Support with communication, boundaries, and changing family relationships.',
    'Work and school': 'Talk through pressure, motivation, and difficult choices at work or school.',
    'Emotional wellbeing': 'A calm conversation about stress, confidence, and caring for yourself.',
  };
  const issue = await adminContext.request.post(`${appUrl}/api/auth/issues`, {
    headers: { 'X-Hablar-Intent': 'admin', Origin: appUrl },
    data: { name: 'Feeling stuck', description: descriptions['Feeling stuck'] },
  });
  assert.equal(issue.status(), 201, await issue.text());
  const createdFeelingStuck = await issue.json();
  for (const name of ['Family relationships', 'Work and school', 'Emotional wellbeing']) {
    const created = await adminContext.request.post(`${appUrl}/api/auth/issues`, {
      headers: { 'X-Hablar-Intent': 'admin', Origin: appUrl }, data: { name, description: descriptions[name] },
    });
    assert.equal(created.status(), 201, await created.text());
  }

  // Keep both viewport checks in this signed-in session; repeated sign-ins in one test run can hit the sign-in limit.
  const { page, errors } = await signedIn(t, { width: 1366, height: 800 });
  await openFromMenu(page, 'menu-agent-profile');
  await page.getByTestId('section-profile-issues').waitFor();
  await assertIssueCardLayout(page, 'wide profile');
  await page.setViewportSize({ width: 390, height: 800 });
  await assertIssueCardLayout(page, 'narrow profile');
  await page.setViewportSize({ width: 1366, height: 800 });
  await assertIssueCardLayout(page, 'wide profile after resize');
  await assertIssueReadabilityAtLargeText(page, 390, 'phone at enlarged text');
  await assertIssueReadabilityAtLargeText(page, 960, 'narrow desktop at enlarged text');
  await page.evaluate(() => { document.documentElement.style.fontSize = '16px'; });
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.getByTestId('input-agent-name').fill('Asha Rao');
  await page.getByTestId('input-agent-about').fill('');
  await page.getByTestId('button-profile-save').click();
  await page.getByText('Tell us about yourself and why you want to be an agent.', { exact: true }).last().waitFor();
  await page.getByTestId('input-agent-about').fill('I listen with patience.');
  let profileSaveAttempts = 0;
  let firstProfilePayload;
  let retryProfilePayload;
  await page.route('**/api/agent/profile', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    profileSaveAttempts += 1;
    const payload = route.request().postDataJSON();
    if (profileSaveAttempts === 1) {
      firstProfilePayload = payload;
      return route.abort('connectionreset');
    }
    retryProfilePayload = payload;
    return route.continue();
  });
  await page.getByTestId('button-profile-save').click();
  await page.getByTestId('text-agent-form-error')
    .getByText('The connection was interrupted. Please check it and try again.').waitFor();
  assert.equal(await page.getByTestId('input-agent-name').inputValue(), 'Asha Rao',
    'a temporary save failure must preserve the edited name');
  assert.equal(await page.getByTestId('input-agent-about').inputValue(), 'I listen with patience.',
    'a temporary save failure must preserve the edited introduction');
  await page.getByTestId('button-profile-save').click();
  await page.getByTestId('status-profile-saved').waitFor();
  assert.equal(profileSaveAttempts, 2, 'retry should send a second profile save request');
  assert.deepEqual(retryProfilePayload, firstProfilePayload, 'retry should submit the same edited details');
  await page.unroute('**/api/agent/profile');

  const issueCheckbox = page.getByTestId('section-profile-issues').getByRole('checkbox').first();
  const issueChoice = page.locator('.ap-issues .aw-choice').first();
  await page.getByTestId('button-profile-mobile-change').focus();
  await page.keyboard.press('Tab');
  assert.equal(await issueCheckbox.evaluate((element) => element === document.activeElement),
    true, 'Tab should focus the first issue checkbox');
  assert.ok(await issueCheckbox.evaluate((element) => element.labels?.length),
    'the checkbox should have a native label for its accessible name');
  const unselectedStyle = await issueChoice.evaluate((element) => {
    const style = getComputedStyle(element);
    return { backgroundColor: style.backgroundColor, borderColor: style.borderColor };
  });
  await page.keyboard.press('Space');
  assert.equal(await issueCheckbox.isChecked(), true, 'Space should check the native checkbox');
  const selectedStyle = await issueChoice.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      backgroundColor: style.backgroundColor,
      borderColor: style.borderColor,
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
    };
  });
  assert.notEqual(selectedStyle.backgroundColor, unselectedStyle.backgroundColor,
    'the selected issue should have a visible background');
  assert.notEqual(selectedStyle.borderColor, unselectedStyle.borderColor,
    'the selected issue should have a visible border');
  assert.equal(selectedStyle.outlineStyle, 'solid', 'keyboard focus should be visible');
  assert.equal(selectedStyle.outlineWidth, '3px', 'keyboard focus should have a clear outline');
  await page.keyboard.press('Space');
  assert.equal(await issueCheckbox.isChecked(), false, 'Space should uncheck the native checkbox');

  const feelingStuckCheckbox = page.getByRole('checkbox', { name: 'Feeling stuck' });
  const feelingStuckId = (await feelingStuckCheckbox.getAttribute('data-testid')).replace('checkbox-profile-issue-', '');
  let issueSaveAttempts = 0;
  let retriedIssueIds;
  await page.route('**/api/agent/profile/issues', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    issueSaveAttempts += 1;
    retriedIssueIds = route.request().postDataJSON().issueIds;
    if (issueSaveAttempts === 1) {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Service temporarily unavailable.' }),
      });
    }
    return route.continue();
  });
  await feelingStuckCheckbox.check();
  await page.getByTestId('button-profile-issues-save').click();
  await page.getByRole('alert').getByText('Service temporarily unavailable.').waitFor();
  assert.equal(await feelingStuckCheckbox.isChecked(), true, 'a temporary save failure must preserve the selected issue');
  assert.equal(await page.getByTestId('button-profile-issues-save').textContent(), 'Try saving again');
  await page.getByTestId('button-profile-issues-save').click();
  await page.getByTestId('status-profile-issues').waitFor();
  assert.equal(issueSaveAttempts, 2, 'retry should send a second save request');
  assert.deepEqual(retriedIssueIds, [feelingStuckId], 'retry should submit the same selected issue');
  await page.unroute('**/api/agent/profile/issues');
  await page.reload();
  assert.equal(await page.getByRole('checkbox', { name: 'Feeling stuck' }).isChecked(), true,
    'the successfully saved issue remains selected after reload');
  assert.equal(await page.getByTestId('input-agent-name').inputValue(), 'Asha Rao');
  assert.equal(await page.getByTestId('input-agent-about').inputValue(), 'I listen with patience.',
    'the successful retry should persist the edited introduction');
  await page.getByTestId('button-profile-issues-clear').click();
  await page.getByTestId('button-profile-issues-save').click();
  await page.getByTestId('status-profile-issues').waitFor();
  await page.reload();
  assert.equal(await issueCheckbox.isChecked(), false);
  assert.equal(await page.getByRole('checkbox', { name: 'Feeling stuck' }).isChecked(), false);
  await page.getByRole('checkbox', { name: 'Feeling stuck' }).check();
  await page.getByTestId('button-profile-issues-save').click();
  await page.getByTestId('status-profile-issues').waitFor();
  await page.reload();
  assert.equal(await page.getByRole('checkbox', { name: 'Feeling stuck' }).isChecked(), true);
  // A selected issue cannot be deactivated, and Issue Master says why.
  const adminWrite = { 'X-Hablar-Intent': 'admin', Origin: appUrl };
  const setStatus = (master, id, status) => adminContext.request.patch(
    `${appUrl}/api/auth/${master}/${id}/status`, { headers: adminWrite, data: { status } });
  const adminPage = await adminContext.newPage();
  adminPage.setDefaultTimeout(20_000);
  const assertRefused = async (master, noun, record, message) => {
    await adminPage.goto(`${appUrl}/admin/masters/${master}`);
    await adminPage.getByTestId(`input-search-${master}`).fill(record.name);
    await adminPage.getByTestId(`button-toggle-${noun}-${record.id}`).click();
    await adminPage.getByTestId('button-confirm-status').click();
    await adminPage.getByText(message, { exact: true }).first().waitFor();
    await adminPage.getByTestId('dialog-status').waitFor({ state: 'detached' });
    assert.equal(await adminPage.getByTestId(`status-${noun}-${record.id}`).textContent(), 'Active');
  };
  await assertRefused('issues', 'issue', createdFeelingStuck,
    'This issue cannot be deactivated because an agent has selected it.');

  // So does Language Master, once a caller has registered with a language.
  const addedLanguage = await adminContext.request.post(`${appUrl}/api/auth/languages`,
    { headers: adminWrite, data: { name: 'Hindi' } });
  assert.equal(addedLanguage.status(), 201, await addedLanguage.text());
  const language = await addedLanguage.json();
  const caller = {
    firstName: 'Meena', lastName: 'Rao', email: 'meena@example.com', gender: 'Female',
    dateOfBirth: '1990-05-20', languageId: language.id, consent: true,
  };
  const asked = await adminContext.request.post(`${appUrl}/api/listeners/verification`,
    { headers: { Origin: appUrl }, data: caller });
  assert.equal(asked.status(), 202, await asked.text());
  const registered = await adminContext.request.post(`${appUrl}/api/listeners`, {
    headers: { Origin: appUrl },
    data: { ...caller, code: await lastCode(caller.email), password: 'a long caller password' },
  });
  assert.equal(registered.status(), 201, await registered.text());
  await assertRefused('languages', 'language', language,
    'This language cannot be deactivated because a caller has selected it.');
  await adminPage.close();

  // An issue ticked but not yet saved can still be deactivated, leaving a stale choice.
  const staleIssue = page.getByRole('checkbox', { name: 'Family relationships' });
  await staleIssue.check();
  const activeCatalog = await (await adminContext.request.get(
    `${appUrl}/api/auth/issues?status=Active&pageSize=100`,
  )).json();
  const family = activeCatalog.items.find((item) => item.name === 'Family relationships');
  const deactivated = await setStatus('issues', family.id, 'Inactive');
  assert.equal(deactivated.status(), 200, await deactivated.text());
  assert.equal(await staleIssue.isChecked(), true, 'the open profile still holds the now-stale choice');
  await page.getByTestId('button-profile-issues-save').click();
  const issueError = page.getByTestId('section-profile-issues').getByRole('alert');
  await issueError.waitFor();
  assert.equal(await issueError.textContent(),
    'One of the chosen issues is no longer available. Check your choices and save again.');
  await staleIssue.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('checkbox', { name: 'Feeling stuck' }).count(), 1,
    'other active issues remain selectable');
  assert.equal((await setStatus('issues', family.id, 'Active')).status(), 200);

  // A saved choice can only be inactive if it was deactivated before this rule, so report one.
  await page.route('**/api/agent/profile', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), unavailableIssueCount: 1 } });
  });
  await page.reload();
  const unavailableNotice = page.getByTestId('status-profile-issues-unavailable');
  await unavailableNotice.waitFor();
  assert.match(await unavailableNotice.textContent(), /previously selected issue is no longer active and has been removed from your choices/i);
  assert.equal(await unavailableNotice.getAttribute('role'), 'status',
    'the unavailable issue notice is announced politely to assistive technology');
  await page.unroute('**/api/agent/profile');
  await page.getByTestId('button-profile-issues-clear').click();
  await page.getByTestId('button-profile-issues-save').click();
  await page.getByTestId('status-profile-issues').waitFor();
  await unavailableNotice.waitFor({ state: 'detached' });

  // With no choices saved, every issue can be deactivated.
  for (const activeIssue of activeCatalog.items) {
    const response = await setStatus('issues', activeIssue.id, 'Inactive');
    assert.equal(response.status(), 200, await response.text());
  }
  await page.reload();
  await page.getByTestId('text-profile-no-issues').waitFor();
  assert.equal(await page.locator('[data-testid^="checkbox-profile-issue-"]').count(), 0,
    'inactive issues are not offered in the empty state');
  for (const activeIssue of activeCatalog.items) {
    const restored = await setStatus('issues', activeIssue.id, 'Active');
    assert.equal(restored.status(), 200, await restored.text());
  }

  await page.getByTestId('button-profile-mobile-change').click();
  await page.getByTestId('input-profile-mobile').fill('98123 45678');
  await page.getByTestId('button-profile-mobile-submit').click();
  const sent = page.getByTestId('text-profile-mobile-sent');
  await sent.getByText('to your email address, asha@example.com').waitFor();
  assert.doesNotMatch(await page.getByTestId('section-profile-mobile').textContent(), /verif/i);
  const mobileCode = await lastCode('asha@example.com');
  await page.getByTestId('input-profile-mobile-code').fill(mobileCode === '000000' ? '111111' : '000000');
  await page.getByTestId('text-profile-mobile-error').getByText('That code is not correct').waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="input-profile-mobile-code"]').value === '');
  await page.getByTestId('input-profile-mobile-code').fill(mobileCode);
  await page.getByTestId('status-profile-mobile').waitFor();
  assert.match(await page.getByTestId('text-profile-mobile').textContent(), /9812345678/);

  await page.getByTestId('button-profile-email-change').click();
  await page.getByTestId('input-profile-email').fill('asha.rao@example.com');
  let emailCodeRequests = 0;
  let emailChangeRequests = 0;
  let retriedEmailChange;
  await page.route('**/api/agent/profile/email-code', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    emailCodeRequests += 1;
    if (emailCodeRequests === 1) {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Email service temporarily unavailable.' }),
      });
    }
    return route.continue();
  });
  await page.route('**/api/agent/profile/email', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    emailChangeRequests += 1;
    retriedEmailChange = route.request().postDataJSON();
    if (emailChangeRequests === 1) {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Email service temporarily unavailable.' }),
      });
    }
    return route.continue();
  });
  await page.getByTestId('button-profile-email-submit').click();
  await page.getByTestId('text-profile-email-error').getByText('Email service temporarily unavailable.').waitFor();
  assert.equal(await page.getByTestId('input-profile-email').inputValue(), 'asha.rao@example.com',
    'a temporary code-send failure must preserve the entered address');
  await page.getByTestId('button-profile-email-submit').click();
  await page.getByTestId('text-profile-email-sent').waitFor();
  assert.equal(await page.getByTestId('text-profile-email').textContent(), 'asha@example.com');
  const emailCode = await lastCode('asha.rao@example.com');
  await page.getByTestId('input-profile-email-code').fill(emailCode);
  await page.getByTestId('text-profile-email-error').getByText('Email service temporarily unavailable.').waitFor();
  assert.equal(await page.getByTestId('input-profile-email-code').inputValue(), emailCode,
    'a temporary confirmation failure must preserve the entered code');
  assert.equal(await page.getByTestId('button-profile-email-submit').textContent(), 'Try again',
    'the confirmation retry should be clearly labeled');
  await page.getByTestId('button-profile-email-submit').click();
  await page.getByTestId('status-profile-email').waitFor();
  assert.equal(emailCodeRequests, 2, 'retry should request a code for the same address');
  assert.equal(emailChangeRequests, 2, 'retry should repeat the same contact change');
  assert.deepEqual(retriedEmailChange, { email: 'asha.rao@example.com', code: emailCode });
  await page.unroute('**/api/agent/profile/email-code');
  await page.unroute('**/api/agent/profile/email');
  assert.equal(await page.getByTestId('text-profile-email').textContent(), 'asha.rao@example.com');

  const listed = await (await adminContext.request.get(`${appUrl}/api/auth/agents`)).json();
  const asha = listed.items.find((item) => item.email === 'asha.rao@example.com');
  assert.deepEqual([asha.name, asha.mobile, asha.updatedBy], ['Asha Rao', '+919812345678', 'Agent']);
  await page.getByTestId('link-agent-home').click();
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.deepEqual(errors, []);
});

for (const [device, width, height] of [['small-phone', 320, 640], ['phone', 390, 800], ['tablet', 820, 1100], ['desktop-narrow', 960, 1000], ['wide', 1920, 1000]]) {
  test(`every view fits a ${device} screen and uses its width`, { timeout: 90_000 }, async (t) => {
    const { page, errors } = await signedIn(t, { width, height }, 'ravi@example.com');
    const wide = async (where) => {
      for (const selector of ['.ap-bar', '.agent-panel-card']) {
        const box = await page.locator(selector).boundingBox();
        assert.ok(box.width >= width - 40, `${where} ${selector} is ${box.width}px of ${width}px`);
      }
      await fits(page, `${device} ${where}`);
    };
    await wide('home');
    await page.getByTestId('link-agent-training').click();
    await page.getByTestId('section-training').getByRole('heading', { name: 'My training' }).waitFor();
    await page.getByText('Loading your training…').waitFor({ state: 'detached' });
    await wide('training');
    await openFromMenu(page, 'menu-agent-sessions');
    await page.getByTestId('list-agent-sessions').waitFor();
    await wide('sessions');
    await openFromMenu(page, 'menu-agent-profile');
    await page.getByTestId('section-profile-issues').waitFor();
    const issueLayout = await page.locator('.ap-issues').evaluate((fieldset) => {
      const choices = [...fieldset.querySelectorAll('.aw-choice')];
      const span = choices.find((choice) => choice.textContent.includes('Relationships'))?.querySelector('span');
      return {
        columns: new Set(choices.map((choice) => Math.round(choice.getBoundingClientRect().left))).size,
        relationshipsFits: span ? span.scrollWidth <= span.clientWidth + 1 : false,
      };
    });
    assert.equal(issueLayout.columns, width < 360 ? 1 : 2, `${device} issue choices should use the intended column count`);
    assert.equal(issueLayout.relationshipsFits, true, `${device} “Relationships” label should fit without clipping`);
    await page.getByTestId('button-profile-email-change').click();
    await page.getByTestId('button-profile-mobile-change').click();
    await wide('profile');
    await openFromMenu(page, 'menu-agent-change-password');
    await page.getByTestId('dialog-agent-password').waitFor();
    await page.waitForTimeout(300);
    await fits(page, `${device} password`);
    await page.getByTestId('button-agent-cancel-password').click();
    await page.getByTestId('button-agent-notifications').click();
    const panel = await page.getByTestId('panel-agent-notifications').boundingBox();
    assert.ok(panel.x >= 0 && panel.x + panel.width <= width, `${device} notifications panel is cut off`);
    assert.deepEqual(errors, []);
  });
}
