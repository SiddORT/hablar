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
const languageId = '11111111-1111-4111-8111-111111111111';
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

const json = (body, status = 200, headers = {}) => ({
  status, contentType: 'application/json', headers, body: JSON.stringify(body),
});

async function fillAbout(page) {
  await page.getByTestId('input-listener-firstName').fill('Asha');
  await page.getByTestId('input-listener-lastName').fill('Rao');
  await page.getByTestId('input-listener-email').fill('asha@example.com');
  await page.getByTestId('input-listener-dateOfBirth').fill('1990-05-20');
  await page.getByTestId('input-listener-gender').click();
  await page.getByRole('option', { name: 'Female' }).click();
}

async function fillAccount(page) {
  await page.getByTestId('input-listener-languageId').click();
  await page.getByRole('option', { name: 'English' }).click();
  await page.getByTestId('button-listener-generate-password').click();
  await page.getByTestId('input-listener-consent').check();
}

const onStep = (page, step) => page.getByTestId('text-listener-step').getByText(`Step ${step} of 2`).waitFor();
const focused = (page, testId) => page.waitForFunction((id) => document.activeElement?.getAttribute('data-testid') === id, testId);

/** Opens the form with the API mocked; `replies` overrides what sending and registering answer. */
async function openForm(t, { viewport, replies = {} } = {}) {
  const page = await browser.newPage(viewport ? { viewport } : {});
  t.after(() => page.close());
  const languages = { items: [{ id: languageId, name: 'English' }] };
  await page.route('**/api/listeners/languages', (route) => route.fulfill(json(languages)));
  await page.route('**/api/listeners/verification', (route) => route.fulfill(replies.send?.shift()
    ?? json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202)));
  await page.route('**/api/listeners', (route) => route.fulfill(replies.register?.shift()
    ?? json({ message: 'Your caller registration is saved.', signupCoins: 0 }, 201)));
  await page.goto(`${appUrl}/portals/caller-registration`, { waitUntil: 'networkidle' });
  return { page, languages };
}

async function assertKept(page) {
  await onStep(page, 2);
  assert.equal(await page.getByTestId('input-listener-password').inputValue(), await page.getByTestId('input-listener-confirmPassword').inputValue());
  assert.notEqual(await page.getByTestId('input-listener-password').inputValue(), '');
  assert.match(await page.getByTestId('input-listener-languageId').innerText(), /English/);
  assert.ok(await page.getByTestId('input-listener-consent').isChecked());
}

async function registerWithCredit(t, signupCoins, { designReply = json({ design: 'gold' }), shownDesign = 'gold' } = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/api/coin-design', (route) => route.fulfill(designReply));
  await page.route('**/api/listeners/languages', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ items: [{ id: languageId, name: 'English' }] }),
  }));
  await page.route('**/api/listeners/verification', (route) => route.fulfill({
    status: 202,
    contentType: 'application/json',
    body: JSON.stringify({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }),
  }));
  await page.route('**/api/listeners', (route) => route.fulfill({
    status: 201,
    contentType: 'application/json',
    body: JSON.stringify({
      message: 'Thank you. Your email is verified and your caller registration is saved.',
      signupCoins,
    }),
  }));

  await page.goto(`${appUrl}/portals/caller-registration`, { waitUntil: 'networkidle' });
  await fillAbout(page);
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);
  await page.getByTestId('button-listener-send').click();
  await page.getByTestId('input-listener-code').fill('123456');
  await page.getByTestId('text-listener-confirmation').waitFor({ state: 'visible' });
  await page.getByTestId('animation-code-success').waitFor({ state: 'attached' });
  assert.equal(await page.getByTestId('hablar-coin').count(), signupCoins > 0 ? 1 : 0, 'a coin only when coins were credited');
  if (signupCoins > 0) await page.locator(`[data-testid="hablar-coin"][data-design="${shownDesign}"] svg`).waitFor();
  return await page.getByTestId('text-listener-confirmation').innerText();
}

test('caller confirmation states a positive signup coin credit', async (t) => {
  const confirmation = await registerWithCredit(t, 75);
  assert.equal(
    confirmation,
    'Thank you. Your email is verified and your caller registration is saved. 75 HABLAR coins have been added to your wallet.',
  );
});

test('caller confirmation uses singular wording for one coin', async (t) => {
  const confirmation = await registerWithCredit(t, 1);
  assert.equal(
    confirmation,
    'Thank you. Your email is verified and your caller registration is saved. 1 HABLAR coin has been added to your wallet.',
  );
});

test('caller confirmation omits coins when signup credit is zero', async (t) => {
  const confirmation = await registerWithCredit(t, 0);
  assert.equal(
    confirmation,
    'Thank you. Your email is verified and your caller registration is saved.',
  );
  assert.doesNotMatch(confirmation, /coins?/i);
});

test('the welcome popup shows the saved coin design, or the gold coin if it cannot be read', async (t) => {
  await registerWithCredit(t, 75, { designReply: json({ design: 'petals' }), shownDesign: 'petals' });
  await registerWithCredit(t, 75, { designReply: json({}, 500), shownDesign: 'gold' });
});

test('Next checks only the step 1 fields', async (t) => {
  const { page } = await openForm(t);
  await onStep(page, 1);
  assert.equal(await page.getByTestId('input-listener-password').count(), 0);
  await page.getByTestId('button-listener-next').click();
  await focused(page, 'input-listener-firstName');
  assert.equal(await page.getByTestId('text-listener-form-error').innerText(), 'Enter your first name.');
  await onStep(page, 1);
  await fillAbout(page);
  // Nothing on step 2 is filled, and Enter moves on all the same.
  await page.getByTestId('input-listener-lastName').press('Enter');
  await onStep(page, 2);
  await focused(page, 'text-listener-step');
  assert.equal(await page.getByTestId('text-listener-form-error').count(), 0);
});

test('Back, browser Back and Change details keep what was typed', async (t) => {
  const { page } = await openForm(t);
  await fillAbout(page);
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);

  await page.getByTestId('button-listener-previous').click();
  await onStep(page, 1);
  assert.equal(await page.getByTestId('input-listener-firstName').inputValue(), 'Asha');
  assert.equal(await page.getByTestId('input-listener-dateOfBirth').inputValue(), '1990-05-20');
  assert.match(await page.getByTestId('input-listener-gender').innerText(), /Female/);
  await page.getByTestId('button-listener-next').click();
  await assertKept(page);

  await page.goBack();
  await onStep(page, 1);
  assert.equal(await page.getByTestId('input-listener-email').inputValue(), 'asha@example.com');
  await page.goForward();
  await assertKept(page);

  await page.getByTestId('button-listener-send').click();
  await page.getByTestId('input-listener-code').waitFor();
  await page.getByTestId('button-listener-back').click();
  await assertKept(page);

  await page.getByTestId('button-listener-send').click();
  await page.getByTestId('input-listener-code').waitFor();
  await page.goBack();
  await onStep(page, 1);
  assert.equal(await page.getByTestId('input-listener-lastName').inputValue(), 'Rao');
  await page.getByTestId('button-listener-next').click();
  await assertKept(page);
});

test('a step 1 problem found later returns to step 1 and focuses the field', async (t) => {
  const { page } = await openForm(t, { replies: {
    send: [json({ detail: 'Callers must be at least 18 years old.' }, 422)],
    register: [json({ detail: 'This mobile number is already registered. Use another number.' }, 409),
      json({ detail: 'This email address is already registered as a caller.' }, 409)],
  } });
  await fillAbout(page);
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);

  // Changed behind step 2's back, through the browser's Back and Forward buttons.
  await page.goBack();
  await onStep(page, 1);
  await page.getByTestId('input-listener-firstName').fill('');
  await page.goForward();
  await onStep(page, 2);
  await page.getByTestId('button-listener-send').click();
  await onStep(page, 1);
  await focused(page, 'input-listener-firstName');
  await page.getByTestId('input-listener-firstName').fill('Asha');
  await page.getByTestId('button-listener-next').click();

  for (const field of ['dateOfBirth', 'mobile', 'email']) {
    await page.getByTestId('button-listener-send').click();
    if (field !== 'dateOfBirth') {
      await page.getByTestId('input-listener-code').fill('123456');
    }
    await onStep(page, 1);
    await focused(page, `input-listener-${field}`);
    await page.getByTestId('text-listener-form-error').waitFor();
    await page.getByTestId('button-listener-next').click();
    await assertKept(page);
  }
  // One browser Back from step 2 is still step 1, not a leftover step 2.
  await page.goBack();
  await onStep(page, 1);
});

test('a server email refusal returns to step 1 and focuses Email', async (t) => {
  const { page } = await openForm(t, {
    replies: { send: [json({ detail: 'Enter a valid email address.' }, 422)] },
  });
  await fillAbout(page);
  await page.getByTestId('input-listener-email').fill('private-marker@example..com');
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);
  await page.getByTestId('button-listener-send').click();

  await onStep(page, 1);
  await focused(page, 'input-listener-email');
  const error = await page.getByTestId('text-listener-form-error').innerText();
  assert.equal(error, 'Enter a valid email address.');
  assert.doesNotMatch(error, /private-marker@example\.\.com/i);
});

test('a server mobile refusal returns to step 1 and focuses Mobile', async (t) => {
  const { page } = await openForm(t, {
    replies: { send: [json({
      detail: 'Enter a valid mobile number with its country code, or leave it blank.',
    }, 422)] },
  });
  await fillAbout(page);
  await page.getByTestId('input-listener-mobile').fill('9876543210');
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);
  await page.getByTestId('button-listener-send').click();

  await onStep(page, 1);
  await focused(page, 'input-listener-mobile');
  const error = await page.getByTestId('text-listener-form-error').innerText();
  assert.equal(error, 'Enter a valid mobile number with its country code, or leave it blank.');
  assert.doesNotMatch(error, /9876543210|asha@example\.com|Asha|Rao/i);
});

test('a birth-date refusal during registration returns to step 1 and focuses Date of birth', async (t) => {
  const message = 'Enter a valid date of birth on or after 1 January 1900 and before today.';
  const { page } = await openForm(t, {
    replies: { register: [json({ detail: message }, 422)] },
  });
  await fillAbout(page);
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);
  await page.getByTestId('button-listener-send').click();
  await page.getByTestId('input-listener-code').fill('123456');

  await onStep(page, 1);
  await focused(page, 'input-listener-dateOfBirth');
  assert.equal(await page.getByTestId('input-listener-dateOfBirth').inputValue(), '1990-05-20');
  assert.equal(await page.getByTestId('text-listener-form-error').innerText(), message);
  assert.equal(await page.getByTestId('input-listener-dateOfBirth').getAttribute('aria-invalid'), 'true');
});

test('a withdrawn language and other server errors stay on step 2', async (t) => {
  const replies = { send: [json({ detail: 'Please wait 30 seconds before asking for another code.' }, 429)] };
  const { page, languages } = await openForm(t, { replies });
  await fillAbout(page);
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);
  await page.getByTestId('button-listener-send').click();
  await page.getByText('Please wait 30 seconds').waitFor();
  await onStep(page, 2);
  await page.getByTestId('button-listener-previous').click();
  await onStep(page, 1);
  await page.getByTestId('button-listener-next').click();

  languages.items = [{ id: '22222222-2222-4222-8222-222222222222', name: 'Hindi' }];
  replies.send.push(json({ detail: 'That language is not available. Choose another from the list.' }, 422));
  await page.getByTestId('button-listener-send').click();
  await page.getByText('That language is not available').waitFor();
  await onStep(page, 2);
  assert.match(await page.getByTestId('input-listener-languageId').innerText(), /Choose a language/);
});

test('caller resend stays blocked for Retry-After and succeeds when the window ends', async (t) => {
  const limitMessage = 'Too many codes were requested for this email. Please try again in an hour.';
  const { page } = await openForm(t, {
    replies: { send: [
      json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202),
      json({ detail: limitMessage }, 429, { 'Retry-After': '3600' }),
      json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202),
    ] },
  });
  await fillAbout(page);
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);
  await page.clock.install();
  await page.getByTestId('button-listener-send').click();
  await page.getByTestId('input-listener-code').waitFor();

  const resend = page.getByTestId('button-listener-resend');
  await page.clock.fastForward(60_000);
  assert.equal(await resend.isEnabled(), true);

  await resend.click();
  const error = page.getByTestId('text-listener-form-error');
  await error.waitFor();
  assert.equal(await error.innerText(), limitMessage);
  assert.equal(await resend.isDisabled(), true);

  await page.clock.fastForward(3_599_000);
  assert.equal(await resend.isDisabled(), true);
  await page.clock.fastForward(1_000);
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-listener-resend"]');
    return button && !button.disabled;
  });

  await resend.click();
  await page.getByText('We have emailed you a new code. Earlier codes no longer work.').waitFor();
});

test('both steps and the code screen need no scrolling', async (t) => {
  const sizes = [[1920, 1080], [1440, 900], [1366, 768], [1280, 720], [1280, 640], [430, 932], [390, 844], [375, 667], [360, 740], [320, 740]];
  const problems = [];
  await Promise.all(sizes.map(async ([width, height]) => {
    const replies = { register: [json({ detail: 'That code is wrong or has expired. Ask for a new one.' }, 422)] };
    const { page } = await openForm(t, { viewport: { width, height }, replies });
    const check = async (state) => {
      const over = await page.evaluate(async () => {
        await document.fonts.ready;
        // The app scrolls inside this box, not the document.
        const box = document.querySelector('.app-scrollport');
        return { x: box.scrollWidth - box.clientWidth, y: box.scrollHeight - box.clientHeight };
      });
      if (over.x > 0 || over.y > 0) problems.push(`${width}x${height} ${state}: ${over.x}px wide, ${over.y}px tall`);
    };
    await check('step 1');
    await page.getByTestId('button-listener-next').click();
    await check('step 1 error');
    await fillAbout(page);
    await page.getByTestId('input-listener-dateOfBirth').fill('2020-01-01');
    await page.getByTestId('button-listener-next').click();
    await check('step 1 age error');
    await page.getByTestId('input-listener-dateOfBirth').fill('1990-05-20');
    await page.getByTestId('button-listener-next').click();
    await onStep(page, 2);
    await check('step 2');
    await page.getByTestId('button-listener-send').click();
    await check('step 2 error');
    await fillAccount(page);
    await check('step 2 generated password');
    await page.getByTestId('input-listener-consent').uncheck();
    await page.getByTestId('button-listener-send').click();
    await check('step 2 consent error');
    await page.getByTestId('input-listener-consent').check();
    await page.getByTestId('button-listener-send').click();
    await page.getByTestId('input-listener-code').waitFor();
    await check('code');
    await page.getByTestId('input-listener-code').fill('123456');
    await page.getByTestId('text-listener-form-error').waitFor();
    await check('code error');
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/code-${width}x${height}.png` });
  }));
  assert.deepEqual(problems.sort(), []);
});

test('only a code refusal turns the registration boxes red', async (t) => {
  const { page } = await openForm(t, { replies: { register: [
    json({ detail: 'That language is not open for country code registrations.' }, 422),
    json({ detail: 'Too many wrong attempts. Request a new code.' }, 422),
  ] } });
  await fillAbout(page);
  await page.getByTestId('button-listener-next').click();
  await fillAccount(page);
  await page.getByTestId('button-listener-send').click();
  const input = page.getByTestId('input-listener-code');
  await input.fill('123456');
  await page.getByText('country code registrations').waitFor();
  assert.equal(await page.locator('.code-input').getAttribute('data-status'), 'idle');
  assert.equal(await input.inputValue(), '123456');
  assert.equal(await page.getByTestId('animation-code-error').count(), 0);

  await page.getByTestId('button-listener-verify').click();
  await page.locator('.code-input[data-status="wrong"]').waitFor();
  await focused(page, 'input-listener-code');
  await page.locator('.code-input[data-status="idle"]').waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.getByTestId('text-listener-form-error').innerText(), 'Too many wrong attempts. Request a new code.');
});
