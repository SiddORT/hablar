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

async function tabToTestId(page, testId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await page.keyboard.press('Tab');
    const focusedTestId = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    if (focusedTestId === testId) return;
  }
  assert.fail(`Could not reach ${testId} with Tab`);
}

/** What a field holds: typed fields have a value, the dropdowns show theirs. */
async function shown(page, field) {
  const control = page.getByTestId(`input-agent-${field}`);
  return ['country', 'state', 'city'].includes(field) ? (await control.innerText()).trim() : control.inputValue();
}

const waitForCity = (page, city) => page.waitForFunction((expected) =>
  document.querySelector('[data-testid="input-agent-city"]')?.textContent === expected, city);

/** Opens a dropdown, searches and picks the first match with the keyboard. */
async function pick(page, field, search) {
  await page.getByTestId(`input-agent-${field}`).press('Enter');
  const box = page.getByTestId(`input-agent-${field}-search`);
  await box.fill(search);
  await page.locator('[cmdk-item][data-selected="true"]', { hasText: search }).waitFor();
  await box.press('Enter');
  await box.waitFor({ state: 'hidden' });
}

async function fillAboutYou(page) {
  const values = {
    name: 'Alex Morgan', dateOfBirth: '1990-04-15', email: 'alex.morgan@example.com',
    mobile: '9876543210', about: 'I want to help people feel heard.',
  };
  for (const [field, value] of Object.entries(values)) await page.getByTestId(`input-agent-${field}`).fill(value);
  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('text-agent-step').getByText('Step 2 of 2').waitFor();
}

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

const codeSent = (route) => route.fulfill(json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202));
const choosePassword = (page) => page.getByTestId('button-agent-generate-password').click();
async function enterCode(page) {
  await page.getByTestId('input-agent-code').fill('123456');
  await page.getByTestId('button-agent-verify').click();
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

test('public agent registration retains entries when moving back and forward', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/api/pincodes/123456', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ city: 'Bengaluru', state: 'Karnataka', country: 'India' }),
  }));

  await page.goto(`${appUrl}/portals/agent-registration`, { waitUntil: 'networkidle' });
  const illustration = page.locator('.register-art__image');
  assert.match(await illustration.getAttribute('src'), /agent-register-armchairs\.webp$/);
  assert.equal(
    await illustration.getAttribute('alt'),
    'Illustration of two empty armchairs and two steaming cups on a small table by an arched sunset window, with speech bubbles and plants',
  );
  const step = page.getByTestId('text-agent-step');
  assert.equal((await step.innerText()).trim(), 'Step 1 of 2 · About you');

  const firstStepValues = {
    name: 'Alex Morgan',
    dateOfBirth: '1990-04-15',
    email: 'alex.morgan@example.com',
    mobile: '9876543210',
    about: 'I want to help people feel heard.',
  };
  for (const [field, value] of Object.entries(firstStepValues)) {
    await page.getByTestId(`input-agent-${field}`).fill(value);
  }

  await page.getByTestId('button-agent-next').click();
  await step.getByText('Step 2 of 2').waitFor();

  await page.getByTestId('input-agent-pincode').fill('123456');
  await waitForCity(page, 'Bengaluru');

  const secondStepValues = {
    pincode: '123456',
    city: 'Bengaluru',
    state: 'Karnataka',
    addressLine1: '42 Listener Lane',
    addressLine2: 'Apartment 7',
  };
  await page.getByTestId('input-agent-addressLine1').fill(secondStepValues.addressLine1);
  await page.getByTestId('input-agent-addressLine2').fill(secondStepValues.addressLine2);

  await page.getByTestId('button-agent-back').click();
  await step.getByText('Step 1 of 2').waitFor();
  for (const [field, value] of Object.entries(firstStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain after going back`);
  }

  await page.getByTestId('button-agent-next').click();
  await step.getByText('Step 2 of 2').waitFor();
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain after going forward`);
  }
});

test('repeated Enter while agent registration is pending sends one request', async (t) => {
  const page = await browser.newPage();
  t.after(async () => {
    releaseRegistration?.();
    await page.close();
  });

  const registrationRequests = [];
  const codes = [];
  let releaseRegistration;
  let registrationStarted;
  const started = new Promise((resolve) => { registrationStarted = resolve; });

  await page.route('**/api/pincodes/110001', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ city: 'New Delhi', state: 'Delhi' }),
  }));
  await page.route('**/api/agents/register', (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    codes.push(body);
    return route.fulfill(body.code === '123456'
      ? json({ message: 'Your agent registration has been received.' }, 201)
      : json({ detail: 'That code is not correct. Check the email and try again.' }, 422));
  });
  await page.route('**/api/agents/verification', async (route) => {
    registrationRequests.push(JSON.parse(route.request().postData() || '{}'));
    registrationStarted();
    await new Promise((resolve) => { releaseRegistration = resolve; });
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }),
    });
  });

  await page.goto(`${appUrl}/portals/agent-registration`, { waitUntil: 'networkidle' });
  await page.getByTestId('input-agent-name').fill('Browser Test Agent');
  await page.getByTestId('input-agent-dateOfBirth').fill('1990-01-01');
  await page.getByTestId('input-agent-email').fill('agent@example.com');
  await page.getByTestId('input-agent-mobile').fill('9876543210');
  await page.getByTestId('input-agent-about').fill('I want to support people who need someone to listen.');
  await page.getByTestId('button-agent-next').click();

  await page.getByTestId('input-agent-pincode').fill('110001');
  await waitForCity(page, 'New Delhi');
  await page.getByTestId('input-agent-addressLine1').fill('1 Example Street');
  await page.getByTestId('input-agent-password').fill('a long agent password');
  await page.getByTestId('input-agent-confirmPassword').fill('a different password');
  await page.getByTestId('input-agent-consent').check();
  await page.getByTestId('button-register-agent').click();
  await page.getByText('The two passwords do not match.').waitFor();
  await page.getByTestId('button-agent-generate-password').click();
  const password = await page.getByTestId('input-agent-password').inputValue();
  assert.equal(password.length, 16);
  assert.equal(await page.getByTestId('input-agent-confirmPassword').inputValue(), password);
  assert.equal(await page.getByTestId('input-agent-password').getAttribute('type'), 'text', 'the generated password is visible');

  const addressLine = page.getByTestId('input-agent-addressLine1');
  await addressLine.press('Enter');
  await started;
  await addressLine.press('Enter');

  const submit = page.getByTestId('button-register-agent');
  await assert.doesNotReject(() => submit.waitFor({ state: 'visible' }));
  assert.equal(await submit.isDisabled(), true, 'the submit button stays disabled while saving');
  assert.match(await submit.innerText(), /Sending/);
  assert.equal(registrationRequests.length, 1, 'only the first submission reaches the API');

  releaseRegistration();
  await page.getByTestId('input-agent-code').fill('000000');
  assert.equal(registrationRequests[0].password, undefined, 'the password is not sent until the code is');
  await page.getByTestId('button-agent-verify').click();
  await page.getByTestId('animation-code-error').waitFor({ state: 'attached' });
  await page.getByTestId('input-agent-code').fill('123456');
  await page.getByTestId('button-agent-verify').click();
  await page.getByTestId('animation-code-success').waitFor({ state: 'attached' });
  assert.equal(codes.at(-1).password, password);
  assert.equal(await page.getByTestId('hablar-coin').count(), 0, 'agents get no coins');
  await page.getByTestId('text-agent-confirmation').waitFor({ state: 'visible' });
  assert.equal(
    await page.getByTestId('text-agent-confirmation').innerText(),
    'Your agent registration has been received.',
  );
  assert.equal(await page.getByTestId('button-register-agent').count(), 0, 'success replaces the pending form');
  assert.equal(registrationRequests.length, 1);
});

test('duplicate agent registration shows the API error and preserves applicant details', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());

  const duplicateMessage = 'An agent with this email or mobile number is already registered.';
  await page.route('**/api/pincodes/110001', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ city: 'New Delhi', state: 'Delhi' }),
  }));
  await page.route('**/api/agents/verification', codeSent);
  await page.route('**/api/agents/register', (route) => route.fulfill({
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ detail: duplicateMessage }),
  }));

  await page.goto(`${appUrl}/portals/agent-registration`, { waitUntil: 'networkidle' });
  const firstStepValues = {
    name: 'Browser Test Agent',
    dateOfBirth: '1990-01-01',
    email: 'agent@example.com',
    mobile: '9876543210',
    about: 'I want to support people who need someone to listen.',
  };
  for (const [field, value] of Object.entries(firstStepValues)) {
    await page.getByTestId(`input-agent-${field}`).fill(value);
  }
  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('input-agent-pincode').fill('110001');
  await waitForCity(page, 'New Delhi');
  const secondStepValues = {
    pincode: '110001',
    city: 'New Delhi',
    state: 'Delhi',
    addressLine1: '1 Example Street',
    addressLine2: 'Apartment 7',
  };
  await page.getByTestId('input-agent-addressLine1').fill(secondStepValues.addressLine1);
  await page.getByTestId('input-agent-addressLine2').fill(secondStepValues.addressLine2);
  await choosePassword(page);
  await page.getByTestId('input-agent-consent').check();

  const responsePromise = page.waitForResponse((response) =>
    response.url().endsWith('/api/agents/register') && response.request().method() === 'POST',
  );
  await page.getByTestId('button-register-agent').click();
  await enterCode(page);
  const response = await responsePromise;

  assert.equal(response.status(), 409);
  assert.deepEqual(await response.json(), { detail: duplicateMessage });
  assert.equal(await page.getByTestId('text-agent-register-error').innerText(), duplicateMessage);
  assert.equal(await page.getByTestId('text-agent-confirmation').count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'Register as an agent' }).count(), 1);
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain after the duplicate response`);
  }

  await page.getByTestId('button-agent-back').click();
  await page.getByTestId('text-agent-step').getByText('Step 1 of 2').waitFor();
  for (const [field, value] of Object.entries(firstStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain reviewable after the duplicate response`);
  }
  assert.equal(await page.getByTestId('text-agent-register-error').innerText(), duplicateMessage);

  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('text-agent-step').getByText('Step 2 of 2').waitFor();
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain after returning to the address step`);
  }
  assert.equal(await page.getByTestId('input-agent-consent').isChecked(), true);
});

test('failed registration can be deliberately retried without losing details or consent', async (t) => {
  const page = await browser.newPage();
  t.after(async () => {
    releaseFirstRequest?.();
    await page.close();
  });

  const registrationRequests = [];
  let releaseFirstRequest;
  let registrationStarted;
  const firstRequestStarted = new Promise((resolve) => { registrationStarted = resolve; });

  await page.route('**/api/pincodes/110001', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ city: 'New Delhi', state: 'Delhi' }),
  }));
  await page.route('**/api/agents/register', (route) => route.fulfill(json({ message: 'Your agent registration has been received.' }, 201)));
  await page.route('**/api/agents/verification', async (route) => {
    registrationRequests.push(JSON.parse(route.request().postData() || '{}'));
    if (registrationRequests.length === 1) {
      registrationStarted();
      await new Promise((resolve) => { releaseFirstRequest = resolve; });
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Registration is temporarily unavailable.' }),
      });
      return;
    }
    await codeSent(route);
  });

  await page.goto(`${appUrl}/portals/agent-registration`, { waitUntil: 'networkidle' });
  const firstStepValues = {
    name: 'Retry Test Agent',
    dateOfBirth: '1990-01-01',
    email: 'retry.agent@example.com',
    mobile: '9876543210',
    about: 'I want to support people who need someone to listen.',
  };
  for (const [field, value] of Object.entries(firstStepValues)) {
    await page.getByTestId(`input-agent-${field}`).fill(value);
  }
  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('input-agent-pincode').fill('110001');
  await waitForCity(page, 'New Delhi');
  const secondStepValues = {
    pincode: '110001',
    city: 'New Delhi',
    state: 'Delhi',
    addressLine1: '1 Retry Lane',
    addressLine2: 'Apartment 2',
  };
  await page.getByTestId('input-agent-addressLine1').fill(secondStepValues.addressLine1);
  await page.getByTestId('input-agent-addressLine2').fill(secondStepValues.addressLine2);
  await choosePassword(page);
  await page.getByTestId('input-agent-consent').check();

  const submit = page.getByTestId('button-register-agent');
  await submit.click();
  await firstRequestStarted;
  assert.equal(await submit.isDisabled(), true, 'the submit button is disabled while the request is pending');
  assert.equal(registrationRequests.length, 1, 'the pending request is sent only once');

  releaseFirstRequest();
  await page.getByTestId('text-agent-form-error').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-register-agent"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  assert.match(await page.getByTestId('text-agent-form-error').innerText(), /temporarily unavailable/i);
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain after failure`);
  }
  assert.equal(await page.getByTestId('input-agent-consent').isChecked(), true, 'consent should remain checked after failure');
  assert.equal(registrationRequests.length, 1, 'failure must not trigger an automatic retry');

  await page.getByTestId('button-agent-back').click();
  await page.getByTestId('text-agent-step').getByText('Step 1 of 2').waitFor();
  for (const [field, value] of Object.entries(firstStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain after failure`);
  }
  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('text-agent-step').getByText('Step 2 of 2').waitFor();
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await shown(page, field), value, `${field} should remain after revisiting the address`);
  }
  assert.equal(await page.getByTestId('input-agent-consent').isChecked(), true, 'consent should remain checked after revisiting the address');

  await submit.click();
  await enterCode(page);
  await page.getByTestId('text-agent-confirmation').waitFor({ state: 'visible' });
  assert.equal(registrationRequests.length, 2, 'the second request follows the deliberate retry');
  assert.equal(registrationRequests[1].consent, true, 'the retry retains consent');
  assert.equal(registrationRequests[1].name, firstStepValues.name);
  assert.equal(registrationRequests[1].email, firstStepValues.email);
  assert.equal(
    await page.getByTestId('text-agent-confirmation').innerText(),
    'Your agent registration has been received.',
  );
});

test('keyboard users can complete public agent registration and recover from validation', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  let submittedBody;
  await page.route('**/api/pincodes/123456', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ city: 'Bengaluru', state: 'Karnataka', country: 'India' }),
  }));
  await page.route('**/api/agents/verification', codeSent);
  await page.route('**/api/agents/register', async (route) => {
    submittedBody = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Your registration was received.' }),
    });
  });

  await page.goto(`${appUrl}/portals/agent-registration`, { waitUntil: 'networkidle' });
  const step = page.getByTestId('text-agent-step');
  assert.equal((await step.innerText()).trim(), 'Step 1 of 2 · About you');

  await tabToTestId(page, 'button-agent-next');
  await page.keyboard.press('Enter');
  const error = page.getByRole('alert');
  await error.waitFor();
  assert.match(await error.innerText(), /Enter the full name/);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'input-agent-name');
  assert.equal(await page.getByTestId('input-agent-name').getAttribute('aria-invalid'), 'true');
  assert.equal(await page.getByTestId('input-agent-name').getAttribute('aria-describedby'), 'agent-form-error');

  const firstStepValues = {
    name: 'Alex Morgan',
    dateOfBirth: '1990-04-15',
    email: 'alex.morgan@example.com',
    mobile: '9876543210',
    about: 'I want to help people feel heard.',
  };
  for (const [field, value] of Object.entries(firstStepValues)) {
    await page.getByTestId(`input-agent-${field}`).fill(value);
  }

  await tabToTestId(page, 'button-agent-next');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'text-agent-step');
  assert.equal((await step.innerText()).trim(), 'Step 2 of 2 · Address');

  await page.getByTestId('input-agent-pincode').fill('123456');
  await waitForCity(page, 'Bengaluru');
  await page.getByTestId('input-agent-addressLine1').fill('42 Listener Lane');
  await page.getByTestId('input-agent-addressLine2').fill('Apartment 7');

  await tabToTestId(page, 'button-agent-generate-password');
  await page.keyboard.press('Enter');

  await tabToTestId(page, 'input-agent-consent');
  await page.keyboard.press('Space');
  assert.equal(await page.getByTestId('input-agent-consent').isChecked(), true);

  await tabToTestId(page, 'button-agent-back');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'text-agent-step');
  assert.equal((await step.innerText()).trim(), 'Step 1 of 2 · About you');

  await tabToTestId(page, 'button-agent-next');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'text-agent-step');
  assert.equal((await step.innerText()).trim(), 'Step 2 of 2 · Address');

  await tabToTestId(page, 'button-register-agent');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.tagName === 'H1');
  await tabToTestId(page, 'input-agent-code');
  await page.keyboard.type('123456');
  await page.keyboard.press('Enter');
  await page.getByTestId('text-agent-confirmation').waitFor();
  assert.equal(await page.getByTestId('text-agent-confirmation').innerText(), 'Your registration was received.');
  assert.equal(submittedBody.consent, true);
});

test('registration card fits desktop, laptop, tablet, and phone layouts in every form state', async (t) => {
  const viewports = [
    { name: 'desktop', width: 1440, height: 900, stacked: false },
    { name: 'short laptop', width: 1280, height: 640, stacked: false },
    { name: 'tablet', width: 768, height: 900, stacked: true },
    { name: 'phone', width: 390, height: 844, stacked: true },
    { name: 'narrow phone', width: 320, height: 740, stacked: true },
  ];

  for (const viewport of viewports) {
    await t.test(viewport.name, async (t) => {
      const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
      t.after(() => page.close());

      let registrationAttempt = 0;
      await page.route('**/api/pincodes/110001', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ city: 'New Delhi', state: 'Delhi' }),
      }));
      await page.route('**/api/agents/verification', codeSent);
      await page.route('**/api/agents/register', (route) => {
        registrationAttempt += 1;
        return route.fulfill({
          status: registrationAttempt === 1 ? 409 : 201,
          contentType: 'application/json',
          body: JSON.stringify(registrationAttempt === 1
            ? { detail: 'This registration needs review.' }
            : { message: 'Your agent registration has been received.' }),
        });
      });

      await page.goto(`${appUrl}/portals/agent-registration`, { waitUntil: 'networkidle' });

      const assertCardLayout = async (state) => {
        const layout = await page.evaluate(() => {
          const split = document.querySelector('.register-split');
          const art = document.querySelector('.register-art');
          const card = document.querySelector('.agent-card');
          const splitBox = split.getBoundingClientRect();
          const artBox = art.getBoundingClientRect();
          const cardBox = card.getBoundingClientRect();
          return {
            viewportWidth: document.documentElement.clientWidth,
            documentWidth: document.documentElement.scrollWidth,
            splitWidth: splitBox.width,
            splitLeft: splitBox.left,
            art: { left: artBox.left, right: artBox.right, top: artBox.top, bottom: artBox.bottom, width: artBox.width },
            card: { left: cardBox.left, right: cardBox.right, top: cardBox.top, bottom: cardBox.bottom, width: cardBox.width },
          };
        });

        assert.ok(
          layout.documentWidth <= layout.viewportWidth + 1,
          `${state}: document scrolls sideways (${layout.documentWidth}px > ${layout.viewportWidth}px)`,
        );
        assert.ok(layout.splitWidth <= layout.viewportWidth, `${state}: card is wider than the viewport`);

        if (viewport.stacked) {
          assert.ok(
            layout.art.bottom <= layout.card.top + 1,
            `${state}: illustration panel should be above the form on narrow screens`,
          );
          assert.ok(Math.abs(layout.art.left - layout.card.left) <= 1, `${state}: stacked panels should align`);
        } else {
          assert.ok(
            Math.abs(layout.art.width - layout.card.width) <= 1,
            `${state}: desktop illustration and form halves should be equal`,
          );
          assert.ok(Math.abs(layout.art.left - layout.splitLeft) <= 1, `${state}: illustration starts at the card edge`);
          assert.ok(Math.abs(layout.art.right - layout.card.left) <= 1, `${state}: desktop halves should meet without a gap`);
        }
      };

      await assertCardLayout('step 1');
      await page.getByTestId('button-agent-next').click();
      await page.getByTestId('text-agent-form-error').waitFor({ state: 'visible' });
      await assertCardLayout('step 1 validation error');

      const firstStepValues = {
        name: 'Layout Test Agent',
        dateOfBirth: '1990-01-01',
        email: 'layout@example.com',
        mobile: '9876543210',
        about: 'I want to support people who need someone to listen.',
      };
      for (const [field, value] of Object.entries(firstStepValues)) {
        await page.getByTestId(`input-agent-${field}`).fill(value);
      }

      await page.getByTestId('button-agent-next').click();
      await page.getByTestId('text-agent-step').getByText('Step 2 of 2').waitFor();
      await assertCardLayout('step 2');

      await page.getByTestId('input-agent-pincode').fill('110001');
      await waitForCity(page, 'New Delhi');
      await page.getByTestId('input-agent-addressLine1').fill('1 Example Street');
      await choosePassword(page);
      await assertCardLayout('step 2 with a generated password');
      const [first, second] = await Promise.all(['password', 'confirmPassword'].map(async (name) => ({
        input: await page.getByTestId(`input-agent-${name}`).boundingBox(),
        toggle: await page.getByTestId(`button-agent-${name}-toggle`).boundingBox(),
      })));
      assert.ok(Math.abs(first.input.y - second.input.y) <= 1, 'the two password fields share a row');
      assert.ok(first.input.x + first.input.width <= second.input.x, 'the two password fields do not overlap');
      for (const { input, toggle } of [first, second]) {
        assert.ok(toggle.x >= input.x && toggle.x + toggle.width <= input.x + input.width + 1, 'each field has its own show/hide button');
      }
      await page.getByTestId('input-agent-consent').check();
      await page.getByTestId('button-register-agent').click();
      await assertCardLayout('code step');
      await enterCode(page);
      await page.getByTestId('text-agent-register-error').waitFor({ state: 'visible' });
      await assertCardLayout('step 2 server error');

      await page.getByTestId('button-register-agent').click();
      await enterCode(page);
      await page.getByTestId('text-agent-confirmation').waitFor({ state: 'visible' });
      await assertCardLayout('confirmation');
      assert.equal(registrationAttempt, 2, 'the confirmation follows a retry after the error');
    });
  }
});

/** Opens the address step with the API mocked, recording lookups and registrations. */
async function openAddressStep(t, { place, viewport } = {}) {
  const page = await browser.newPage({ viewport });
  t.after(() => page.close());
  const lookups = [];
  const submitted = [];
  await page.route('**/api/pincodes/*', (route) => {
    lookups.push(route.request().url().split('/').at(-1));
    return route.fulfill(json(place ?? { city: 'Bengaluru', state: 'Karnataka', country: 'India' }));
  });
  await page.route('**/api/agents/verification', codeSent);
  await page.route('**/api/agents/register', (route) => {
    submitted.push(route.request().postDataJSON());
    return route.fulfill(json({ message: 'Received.' }, 201));
  });
  await page.goto(`${appUrl}/portals/agent-registration`, { waitUntil: 'networkidle' });
  await fillAboutYou(page);
  return { page, lookups, submitted };
}

async function submitAddress(page) {
  await page.getByTestId('input-agent-addressLine1').fill('1 Example Street');
  await choosePassword(page);
  await page.getByTestId('input-agent-consent').check();
  await page.getByTestId('button-register-agent').click();
  await enterCode(page);
}

test('an Indian pincode selects state and city, even with India Post names not in the list', async (t) => {
  const { page, lookups, submitted } = await openAddressStep(t, {
    place: { city: 'Bangalore North', state: 'Pondicherry', country: 'India' },
  });
  assert.equal(await shown(page, 'country'), 'India');
  // Reopening a long list and pressing Enter keeps the current choice.
  await page.getByTestId('input-agent-country').press('Enter');
  await page.locator('[cmdk-item][data-selected="true"]', { hasText: 'India' }).waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.country-popover').waitFor({ state: 'hidden' });
  assert.equal(await shown(page, 'country'), 'India');
  await page.getByTestId('input-agent-pincode').fill('605001');
  await waitForCity(page, 'Bangalore North');
  // The state takes the list's spelling, so its cities are offered.
  await page.waitForFunction(() => document.querySelector('[data-testid="input-agent-state"]')?.textContent === 'Puducherry');
  await submitAddress(page);
  await page.getByTestId('text-agent-confirmation').waitFor();
  assert.deepEqual(lookups, ['605001']);
  const [body] = submitted;
  assert.deepEqual([body.country, body.pincode, body.state, body.city], ['India', '605001', 'Puducherry', 'Bangalore North']);
});

test('an address outside India uses the dropdowns, a typed city and no lookup', async (t) => {
  const { page, lookups, submitted } = await openAddressStep(t);
  await page.getByTestId('input-agent-pincode').fill('560001');
  await waitForCity(page, 'Bengaluru');

  await pick(page, 'country', 'United Kingdom');
  assert.equal(await shown(page, 'state'), 'Choose a state');
  assert.equal(await shown(page, 'city'), 'Choose a state first');
  assert.equal(await page.getByTestId('input-agent-city').isDisabled(), true);
  assert.equal(await page.locator('label[for="agent-pincode"]').innerText().then((text) => /postal code/i.test(text)), true);
  await page.getByTestId('input-agent-pincode').fill('SW1A 1AA');

  await page.getByTestId('input-agent-addressLine1').fill('1 Example Street');
  await choosePassword(page);
  await page.getByTestId('input-agent-consent').check();
  await page.getByTestId('button-register-agent').click();
  assert.equal(await page.getByTestId('text-agent-form-error').innerText(), 'Choose the state.');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'input-agent-state');

  await pick(page, 'state', 'England');
  await pick(page, 'city', 'Little Nowhere');
  assert.equal(await shown(page, 'city'), 'Little Nowhere');
  // A new state clears the city.
  await pick(page, 'state', 'Scotland');
  assert.equal(await shown(page, 'city'), 'Choose a city');
  await pick(page, 'city', 'Little Nowhere');

  // Both steps keep the values.
  await page.getByTestId('button-agent-back').click();
  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('text-agent-step').getByText('Step 2 of 2').waitFor();
  assert.deepEqual(await Promise.all(['country', 'state', 'city', 'pincode'].map((field) => shown(page, field))),
    ['United Kingdom', 'Scotland', 'Little Nowhere', 'SW1A 1AA']);

  await page.getByTestId('button-register-agent').click();
  await enterCode(page);
  await page.getByTestId('text-agent-confirmation').waitFor();
  assert.deepEqual(lookups, ['560001']);
  const [body] = submitted;
  assert.deepEqual([body.country, body.state, body.city, body.pincode], ['United Kingdom', 'Scotland', 'Little Nowhere', 'SW1A 1AA']);
});

test('a country without states or cities and no postal code can be submitted on a phone', async (t) => {
  const { page, lookups, submitted } = await openAddressStep(t, { viewport: { width: 320, height: 640 } });
  await pick(page, 'country', 'Vatican');
  await page.waitForFunction(() => document.querySelector('[data-testid="input-agent-state"]')?.textContent === 'No states listed');
  await page.getByTestId('input-agent-country').click();
  const box = await page.locator('.country-popover').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 320, 'the list stays on screen');
  await page.keyboard.press('Escape');
  await page.locator('.country-popover').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'input-agent-country');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 321), 'no sideways scrolling');
  await submitAddress(page);
  await page.getByTestId('text-agent-confirmation').waitFor();
  assert.deepEqual(lookups, []);
  const [body] = submitted;
  assert.deepEqual([body.state, body.city, body.pincode], ['', '', '']);
});

test('the admin edits existing agents with their saved location intact', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const base = {
    dateOfBirth: '1990-04-15', addressLine1: '1 Main Road', addressLine2: '', mobileCountry: 'in',
    about: '', source: 'admin', status: 'Active', createdAt: expiry, createdBy: 'Admin', updatedBy: null,
    updatedAt: null, lastInvitedAt: null, passwordSetAt: null,
  };
  // A district spelling that the list does not have.
  const indian = { ...base, id: 'a1', name: 'Asha', email: 'asha@example.com', mobile: '+919876543210',
    country: 'India', state: 'Karnataka', city: 'Bangalore', pincode: '560001' };
  const abroad = { ...base, id: 'a2', name: 'Bea', email: 'bea@example.com', mobile: '+919876543211',
    country: 'United Kingdom', state: 'England', city: 'Little Nowhere', pincode: '' };
  const saved = [];
  const lookups = [];
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/auth/session') {
      return route.fulfill(json({ authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry }));
    }
    if (pathname.startsWith('/api/pincodes/')) {
      lookups.push(pathname);
      return route.fulfill(json({ city: 'Mysuru', state: 'Karnataka', country: 'India' }));
    }
    if (pathname === '/api/auth/agents') {
      return route.fulfill(json({ items: [indian, abroad], total: 2, page: 1, pageSize: 10, totalPages: 1 }));
    }
    if (request.method() === 'PUT') {
      saved.push(request.postDataJSON());
      return route.fulfill(json(pathname.endsWith('a1') ? indian : abroad));
    }
    return route.fulfill(json({}, 404));
  });
  await page.goto(`${appUrl}/admin/agents`, { waitUntil: 'networkidle' });
  const location = () => Promise.all(['country', 'state', 'city', 'pincode'].map((field) => shown(page, field)));
  const save = async () => {
    await page.getByTestId('button-save-agent').click();
    await page.getByTestId('dialog-agent').waitFor({ state: 'hidden' });
  };

  const chooseEdit = async (id) => {
    await page.getByTestId(`button-actions-agent-${id}`).click();
    await page.getByTestId(`button-edit-agent-${id}`).click();
  };

  for (const agent of [indian, abroad]) {
    await chooseEdit(agent.id);
    await page.getByTestId('input-agent-state').waitFor();
    await page.waitForLoadState('networkidle');
    assert.deepEqual(await location(), [agent.country, agent.state, agent.city, agent.pincode]);
    await save();
    const body = saved.at(-1);
    assert.deepEqual([body.country, body.state, body.city, body.pincode], [agent.country, agent.state, agent.city, agent.pincode]);
  }
  assert.deepEqual(lookups, []);

  await chooseEdit('a2');
  // The list opens above the dialog, scrolls, and Escape closes only the list.
  await page.getByTestId('input-agent-country').click();
  const list = page.locator('.country-options');
  await list.hover();
  await page.mouse.wheel(0, 400);
  await page.waitForFunction(() => document.querySelector('.country-options').scrollTop > 0);
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'hidden' });
  assert.equal(await page.getByTestId('dialog-agent').isVisible(), true);
  await pick(page, 'country', 'India');
  await page.getByTestId('input-agent-pincode').fill('570001');
  await waitForCity(page, 'Mysuru');
  await save();
  assert.deepEqual([saved.at(-1).country, saved.at(-1).state, saved.at(-1).city], ['India', 'Karnataka', 'Mysuru']);
});

test('agent invitation deadlines use the selected admin timezone and exclude password-reset deadlines', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const shared = {
    mobile: '+919876543210', mobileCountry: 'in', dateOfBirth: '1990-04-15',
    addressLine1: '1 Main Road', addressLine2: '', country: 'India', state: 'Karnataka',
    city: 'Bengaluru', pincode: '560001', about: '', source: 'admin', status: 'Active',
    createdAt: expiry, createdBy: 'Admin', updatedBy: null, updatedAt: null,
    lastInvitedAt: null, passwordSetAt: null, invitationExpired: false,
  };
  const invitationDeadline = '2026-01-01T02:30:00+00:00';
  const passwordResetDeadline = '2030-07-08T09:10:11+00:00';
  const agents = [
    { ...shared, id: 'invited', name: 'Asha', email: 'asha@example.com',
      invitationExpiresAt: invitationDeadline, passwordResetExpiresAt: passwordResetDeadline },
    { ...shared, id: 'reset-only', name: 'Bea', email: 'bea@example.com',
      invitationExpiresAt: null, passwordResetExpiresAt: passwordResetDeadline },
  ];
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/auth/session') {
      return route.fulfill(json({ authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry }));
    }
    if (pathname === '/api/auth/settings') {
      return route.fulfill(json({
        timezone: 'America/Los_Angeles', dateFormat: 'DD MMM YYYY', timeFormat: '12h',
        timezones: ['UTC', 'America/Los_Angeles'],
      }));
    }
    if (pathname === '/api/auth/agents') {
      return route.fulfill(json({ items: agents, total: agents.length, page: 1, pageSize: 10, totalPages: 1 }));
    }
    return route.fulfill(json({}, 404));
  });

  await page.goto(`${appUrl}/admin/agents`, { waitUntil: 'networkidle' });
  const shownDeadline = page.getByTestId('invitation-expiry-invited');
  await shownDeadline.waitFor();
  assert.equal((await shownDeadline.innerText()).replace(/\s+/g, ' ').trim(),
    'Invitation expires: 31 Dec 2025, 06:30:00 pm');
  assert.equal(await page.getByTestId('invitation-expiry-reset-only').count(), 0);
  assert.doesNotMatch(await page.getByTestId('row-agent-reset-only').innerText(), /2030|09:10:11/,
    'a password-reset deadline is not displayed as an invitation deadline');
});

test('the admin agent row menu runs each action, shows progress and keeps focus', async (t) => {
  const page = await browser.newPage();
  const releases = [];
  t.after(async () => {
    releases.forEach((release) => release());
    await page.close();
  });
  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const active = {
    id: 'a1', name: 'Asha', email: 'asha@example.com', mobile: '+919876543210', mobileCountry: 'in', dateOfBirth: '1990-04-15',
    addressLine1: '1 Main Road', addressLine2: '', country: 'India', state: 'Karnataka', city: 'Bengaluru', pincode: '560001',
    about: '', source: 'admin', status: 'Active', createdAt: expiry, createdBy: 'Admin', updatedBy: null, updatedAt: null, lastInvitedAt: null, passwordSetAt: null,
    invitationExpiresAt: expiry, invitationExpired: false, invitationExpiringSoon: true,
  };
  const inactive = { ...active, id: 'a2', name: 'Bea', email: 'bea@example.com', status: 'Inactive', invitationExpired: false, invitationExpiringSoon: false };
  const actions = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/auth/session') {
      return route.fulfill(json({ authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry }));
    }
    if (pathname === '/api/auth/agents') {
      return route.fulfill(json({ items: [active, inactive], total: 2, page: 1, pageSize: 10, totalPages: 1 }));
    }
    if (request.method() === 'GET') return route.fulfill(json({}, 404));
    actions.push(pathname);
    await new Promise((resolve) => releases.push(resolve));
    return route.fulfill(json(pathname.endsWith('invitation') ? { sent: true, message: 'Invitation sent.' } : active));
  });
  await page.goto(`${appUrl}/admin/agents`, { waitUntil: 'networkidle' });
  await page.getByTestId('status-invitation-expiring-a1').waitFor();
  assert.equal(await page.getByTestId('status-invitation-expiring-a1').innerText(), 'INVITATION EXPIRES SOON');
  assert.equal(await page.getByTestId('status-invitation-expiring-a2').count(), 0);
  assert.equal(await page.getByTestId('invitation-expiry-a1').isVisible(), true);

  const trigger = page.getByTestId('button-actions-agent-a1');
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
  const waitForFocus = (id) => page.waitForFunction((expected) => document.activeElement?.getAttribute('data-testid') === expected, id);
  const idle = () => page.waitForFunction(() => document.querySelector('[data-testid="button-actions-agent-a1"]')?.getAttribute('aria-disabled') === 'false');

  // Two actions stay inline; three are grouped.
  assert.equal(await page.getByTestId('button-actions-agent-a2').count(), 0);
  assert.equal(await page.getByTestId('button-edit-agent-a2').isVisible(), true);
  assert.equal(await page.getByTestId('button-toggle-agent-a2').isVisible(), true);
  assert.equal(await page.getByTestId('button-edit-agent-a1').count(), 0);

  await trigger.press('Enter');
  assert.deepEqual(await page.getByRole('menuitem').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label'))),
    ['Send invitation to Asha', 'Assign training to Asha', 'Edit Asha', 'Deactivate Asha']);
  await page.keyboard.press('Escape');
  await waitForFocus('button-actions-agent-a1');

  for (const [testId, progress, endpoint] of [
    ['button-invite-agent-a1', 'Sending…', '/invitation'],
    ['button-toggle-agent-a1', 'Saving…', '/status'],
  ]) {
    await trigger.press('Enter');
    await page.getByTestId(testId).press('Enter');
    await trigger.getByText(progress).waitFor();
    assert.equal(await trigger.getAttribute('aria-disabled'), 'true');
    assert.equal(await focused(), 'button-actions-agent-a1');
    await page.keyboard.press('Enter');
    assert.equal(await page.getByRole('menu').count(), 0, 'a busy row does not open its menu');
    assert.ok(actions.at(-1).endsWith(endpoint));
    releases.at(-1)();
    await idle();
  }
  assert.equal(actions.length, 2, 'each action is sent once');

  await trigger.press('Enter');
  await page.getByTestId('button-edit-agent-a1').press('Enter');
  await page.getByTestId('dialog-agent').waitFor();
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="dialog-agent"]')), 'focus moves into the dialog');
  await page.keyboard.press('Escape');
  await waitForFocus('button-actions-agent-a1');

  // The menu is not clipped on a phone, where progress text stays visible.
  await page.setViewportSize({ width: 360, height: 700 });
  await trigger.click();
  const box = await page.getByRole('menu').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 700, 'the menu fits the screen');
});

test('the admin invitation filter preserves status and search and updates the result state', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const agents = [
    {
      id: 'a1', name: 'Asha', email: 'asha@example.com', mobile: '+919876543210', mobileCountry: 'in', dateOfBirth: '1990-04-15',
      addressLine1: '1 Main Road', addressLine2: '', country: 'India', state: 'Karnataka', city: 'Bengaluru', pincode: '560001',
      about: '', source: 'admin', status: 'Active', createdAt: expiry, createdBy: 'Admin', updatedBy: null, updatedAt: null,
      lastInvitedAt: null, passwordSetAt: null, invitationExpiresAt: expiry, invitationExpired: true,
    },
    {
      id: 'a2', name: 'Bea', email: 'bea@example.com', mobile: '+919876543211', mobileCountry: 'in', dateOfBirth: '1990-04-15',
      addressLine1: '2 Main Road', addressLine2: '', country: 'India', state: 'Karnataka', city: 'Bengaluru', pincode: '560002',
      about: '', source: 'admin', status: 'Active', createdAt: expiry, createdBy: 'Admin', updatedBy: null, updatedAt: null,
      lastInvitedAt: null, passwordSetAt: null, invitationExpiresAt: null, invitationExpired: false,
    },
    {
      id: 'a3', name: 'Bea Inactive', email: 'bea.inactive@example.com', mobile: '+919876543212', mobileCountry: 'in', dateOfBirth: '1990-04-15',
      addressLine1: '3 Main Road', addressLine2: '', country: 'India', state: 'Karnataka', city: 'Bengaluru', pincode: '560003',
      about: '', source: 'admin', status: 'Inactive', createdAt: expiry, createdBy: 'Admin', updatedBy: null, updatedAt: null,
      lastInvitedAt: null, passwordSetAt: null, invitationExpiresAt: expiry, invitationExpired: true,
    },
  ];
  const agentRequests = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/auth/session') {
      return route.fulfill(json({ authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry }));
    }
    if (pathname === '/api/auth/agents' && request.method() === 'GET') {
      const query = Object.fromEntries(searchParams.entries());
      agentRequests.push(query);
      const matching = agents.filter((agent) =>
        (!query.status || agent.status === query.status)
        && (!query.search || `${agent.name} ${agent.email}`.toLowerCase().includes(query.search.toLowerCase()))
        && (query.invitationExpired === undefined || agent.invitationExpired === (query.invitationExpired === 'true')));
      return route.fulfill(json({
        items: matching, total: matching.length, page: 1, pageSize: 10, totalPages: 1,
      }));
    }
    return route.fulfill(json({}, 404));
  });

  await page.goto(`${appUrl}/admin/agents`, { waitUntil: 'networkidle' });
  await page.getByTestId('text-agent-total').getByText('3 agents').waitFor();

  const statusResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/auth/agents' && url.searchParams.get('status') === 'Active';
  });
  await page.getByTestId('filter-active').click();
  await statusResponse;
  await page.getByTestId('text-agent-total').getByText('2 agents').waitFor();

  const searchResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/auth/agents'
      && url.searchParams.get('status') === 'Active' && url.searchParams.get('search') === 'Bea';
  });
  await page.getByTestId('input-search-agents').fill('Bea');
  await searchResponse;
  await page.getByTestId('text-agent-total').getByText('1 agent').waitFor();
  await page.getByTestId('row-agent-a2').waitFor();
  assert.equal(await page.getByTestId('row-agent-a3').count(), 0, 'the active status filter excludes the inactive match');

  const invitationOn = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/auth/agents'
      && url.searchParams.get('invitationExpired') === 'true';
  });
  await page.getByTestId('filter-invitation-expired').click();
  await invitationOn;
  const onRequest = agentRequests.at(-1);
  assert.equal(onRequest.status, 'Active');
  assert.equal(onRequest.search, 'Bea');
  assert.equal(onRequest.invitationExpired, 'true');
  assert.equal(await page.getByTestId('filter-invitation-expired').getAttribute('aria-pressed'), 'true');
  await page.getByTestId('text-agents-empty').getByText('No agents match these filters.').waitFor();
  await page.getByTestId('text-agent-total').getByText('0 agents').waitFor();

  const invitationOff = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/auth/agents'
      && url.searchParams.get('status') === 'Active' && url.searchParams.get('search') === 'Bea'
      && !url.searchParams.has('invitationExpired');
  });
  await page.getByTestId('filter-invitation-expired').click();
  await invitationOff;
  const offRequest = agentRequests.at(-1);
  assert.equal(offRequest.status, 'Active');
  assert.equal(offRequest.search, 'Bea');
  assert.equal(offRequest.invitationExpired, undefined);
  assert.equal(await page.getByTestId('filter-invitation-expired').getAttribute('aria-pressed'), 'false');
  await page.getByTestId('text-agent-total').getByText('1 agent').waitFor();
  await page.getByTestId('row-agent-a2').waitFor();
  assert.equal(await page.getByTestId('text-agents-empty').count(), 0);
});

test('admins confirm selected expired invitations and see every individual result', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const makeAgent = (id, name, status = 'Active', invitationExpired = true) => ({
    id, name, email: `${name.toLowerCase()}@example.com`, mobile: '+919876543210', mobileCountry: 'in',
    dateOfBirth: '1990-04-15', addressLine1: '1 Main Road', addressLine2: '', country: 'India',
    state: 'Karnataka', city: 'Bengaluru', pincode: '560001', about: '', source: 'admin', status,
    createdAt: expiry, createdBy: 'Admin', updatedBy: null, updatedAt: null, lastInvitedAt: expiry,
    passwordSetAt: null, invitationExpiresAt: expiry, invitationExpired,
  });
  const agents = [
    makeAgent('a1', 'Asha'),
    makeAgent('a2', 'Dev'),
    makeAgent('a3', 'Inactive', 'Inactive'),
    makeAgent('a4', 'Current invitation', 'Active', false),
  ];
  let bulkRequest;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/auth/session') {
      return route.fulfill(json({ authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry }));
    }
    if (pathname === '/api/auth/agents') {
      return route.fulfill(json({ items: agents, total: 4, page: 1, pageSize: 10, totalPages: 1 }));
    }
    if (pathname === '/api/auth/agents/invitations/resend') {
      bulkRequest = request.postDataJSON();
      return route.fulfill(json({ results: [
        { id: 'a1', sent: true, message: 'Invitation accepted by the mail server.' },
        { id: 'a2', sent: false, message: 'The mail server refused the agent’s email address.' },
      ] }));
    }
    if (request.method() === 'GET') return route.fulfill(json({}, 404));
    return route.fulfill(json({}, 404));
  });

  await page.goto(`${appUrl}/admin/agents`, { waitUntil: 'networkidle' });
  await page.getByTestId('filter-invitation-expired').click();
  await page.getByTestId('checkbox-resend-agent-a1').waitFor();
  assert.equal(await page.getByTestId('checkbox-resend-agent-a3').count(), 0, 'inactive agents cannot be selected');
  assert.equal(await page.getByTestId('checkbox-resend-agent-a4').count(), 0, 'current invitations cannot be selected');
  await page.getByTestId('checkbox-resend-agent-a1').check();
  await page.getByTestId('checkbox-resend-agent-a2').check();
  await page.getByTestId('button-resend-selected-invitations').click();
  const dialog = page.getByTestId('dialog-bulk-invitations');
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /2 invitation emails/);
  assert.equal(bulkRequest, undefined, 'no mail request starts before confirmation');
  await page.getByTestId('button-confirm-bulk-invitations').click();
  await page.getByTestId('bulk-invitation-results').waitFor();
  assert.deepEqual(bulkRequest, { ids: ['a1', 'a2'] });
  assert.match(await page.getByTestId('text-agent-notice').innerText(), /1 of 2 invitation emails were accepted/);
  assert.match(await page.getByTestId('bulk-invitation-result-a1').innerText(), /Asha: Sent/);
  assert.match(await page.getByTestId('bulk-invitation-result-a2').innerText(), /Dev: Failed/);
});

test('the password step fits without scrolling with a validation message and the copy button', async (t) => {
  const sizes = [[1680, 920], [1440, 780], [1366, 650], [1280, 720], [1280, 640], [1024, 640], [768, 1024], [430, 932], [390, 844], [390, 664], [375, 667], [320, 740]];
  for (const [width, height] of sizes) {
    await t.test(`${width}x${height}`, async (t) => {
      const { page } = await openAddressStep(t, { viewport: { width, height } });
      await page.getByTestId('input-agent-pincode').fill('560001');
      await waitForCity(page, 'Bengaluru');
      await page.getByTestId('input-agent-addressLine1').fill('1 Example Street');
      // Both the generator's message and a validation message are showing.
      await choosePassword(page);
      await page.getByTestId('button-register-agent').click();
      await page.getByTestId('text-agent-form-error').waitFor();
      await page.getByTestId('button-agent-copy-password').waitFor();
      // The app scrolls inside its own container, not the document.
      const overflow = await page.locator('.app-scrollport').evaluate((element) => element.scrollHeight - element.clientHeight);
      assert.ok(overflow <= 0, `the step scrolls by ${overflow}px`);
    });
  }
});
