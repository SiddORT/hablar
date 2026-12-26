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
  await page.waitForFunction(() => document.querySelector('[data-testid="input-agent-city"]')?.value === 'Bengaluru');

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
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain after going back`);
  }

  await page.getByTestId('button-agent-next').click();
  await step.getByText('Step 2 of 2').waitFor();
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain after going forward`);
  }
});

test('repeated Enter while agent registration is pending sends one request', async (t) => {
  const page = await browser.newPage();
  t.after(async () => {
    releaseRegistration?.();
    await page.close();
  });

  const registrationRequests = [];
  let releaseRegistration;
  let registrationStarted;
  const started = new Promise((resolve) => { registrationStarted = resolve; });

  await page.route('**/api/pincodes/110001', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ city: 'New Delhi', state: 'Delhi' }),
  }));
  await page.route('**/api/agents/register', async (route) => {
    registrationRequests.push(JSON.parse(route.request().postData() || '{}'));
    registrationStarted();
    await new Promise((resolve) => { releaseRegistration = resolve; });
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Your agent registration has been received.' }),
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
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="input-agent-city"]')?.value === 'New Delhi',
  );
  await page.getByTestId('input-agent-addressLine1').fill('1 Example Street');
  await page.getByTestId('input-agent-consent').check();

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
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="input-agent-city"]')?.value === 'New Delhi',
  );
  const secondStepValues = {
    pincode: '110001',
    city: 'New Delhi',
    state: 'Delhi',
    addressLine1: '1 Example Street',
    addressLine2: 'Apartment 7',
  };
  await page.getByTestId('input-agent-addressLine1').fill(secondStepValues.addressLine1);
  await page.getByTestId('input-agent-addressLine2').fill(secondStepValues.addressLine2);
  await page.getByTestId('input-agent-consent').check();

  const responsePromise = page.waitForResponse((response) =>
    response.url().endsWith('/api/agents/register') && response.request().method() === 'POST',
  );
  await page.getByTestId('button-register-agent').click();
  const response = await responsePromise;

  assert.equal(response.status(), 409);
  assert.deepEqual(await response.json(), { detail: duplicateMessage });
  assert.equal(await page.getByTestId('text-agent-form-error').innerText(), duplicateMessage);
  assert.equal(await page.getByTestId('text-agent-confirmation').count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'Register as an agent' }).count(), 1);
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain after the duplicate response`);
  }

  await page.getByTestId('button-agent-back').click();
  await page.getByTestId('text-agent-step').getByText('Step 1 of 2').waitFor();
  for (const [field, value] of Object.entries(firstStepValues)) {
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain reviewable after the duplicate response`);
  }
  assert.equal(await page.getByTestId('text-agent-form-error').innerText(), duplicateMessage);

  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('text-agent-step').getByText('Step 2 of 2').waitFor();
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain after returning to the address step`);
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
  await page.route('**/api/agents/register', async (route) => {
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
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Your agent registration has been received.' }),
    });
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
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="input-agent-city"]')?.value === 'New Delhi',
  );
  const secondStepValues = {
    pincode: '110001',
    city: 'New Delhi',
    state: 'Delhi',
    addressLine1: '1 Retry Lane',
    addressLine2: 'Apartment 2',
  };
  await page.getByTestId('input-agent-addressLine1').fill(secondStepValues.addressLine1);
  await page.getByTestId('input-agent-addressLine2').fill(secondStepValues.addressLine2);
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
  assert.match(await page.getByTestId('text-agent-form-error').innerText(), /could not be saved/i);
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain after failure`);
  }
  assert.equal(await page.getByTestId('input-agent-consent').isChecked(), true, 'consent should remain checked after failure');
  assert.equal(registrationRequests.length, 1, 'failure must not trigger an automatic retry');

  await page.getByTestId('button-agent-back').click();
  await page.getByTestId('text-agent-step').getByText('Step 1 of 2').waitFor();
  for (const [field, value] of Object.entries(firstStepValues)) {
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain after failure`);
  }
  await page.getByTestId('button-agent-next').click();
  await page.getByTestId('text-agent-step').getByText('Step 2 of 2').waitFor();
  for (const [field, value] of Object.entries(secondStepValues)) {
    assert.equal(await page.getByTestId(`input-agent-${field}`).inputValue(), value, `${field} should remain after revisiting the address`);
  }
  assert.equal(await page.getByTestId('input-agent-consent').isChecked(), true, 'consent should remain checked after revisiting the address');

  await submit.click();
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
  await page.waitForFunction(() => document.querySelector('[data-testid="input-agent-city"]')?.value === 'Bengaluru');
  await page.getByTestId('input-agent-addressLine1').fill('42 Listener Lane');
  await page.getByTestId('input-agent-addressLine2').fill('Apartment 7');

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
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="input-agent-city"]')?.value === 'New Delhi',
      );
      await page.getByTestId('input-agent-addressLine1').fill('1 Example Street');
      await page.getByTestId('input-agent-consent').check();
      await page.getByTestId('button-register-agent').click();
      await page.getByTestId('text-agent-form-error').waitFor({ state: 'visible' });
      await assertCardLayout('step 2 server error');

      await page.getByTestId('button-register-agent').click();
      await page.getByTestId('text-agent-confirmation').waitFor({ state: 'visible' });
      await assertCardLayout('confirmation');
      assert.equal(registrationAttempt, 2, 'the confirmation follows a retry after the error');
    });
  }
});
