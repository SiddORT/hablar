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

const emptied = (page, testId) => page.waitForFunction((id) => document.querySelector(`[data-testid="${id}"]`)?.value === '', testId);
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

test('caller sign-in artwork stays visible and within phone and tablet viewports', async (t) => {
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  t.after(() => page.close());
  await page.route('**/api/caller/session', (route) => route.fulfill(json({ detail: 'Sign in to continue.' }, 401)));
  await page.goto(`${appUrl}/portals/caller-login`);

  const illustration = page.locator('.register-art__image--phone');
  await illustration.evaluate((image) => image.decode());
  for (const viewport of [{ width: 375, height: 812 }, { width: 768, height: 1024 }]) {
    await page.setViewportSize(viewport);
    const framing = await illustration.evaluate((image) => {
      const imageRect = image.getBoundingClientRect();
      const artRect = image.parentElement.getBoundingClientRect();
      return {
        display: getComputedStyle(image).display,
        naturalWidth: image.naturalWidth,
        objectFit: getComputedStyle(image).objectFit,
        objectPosition: getComputedStyle(image).objectPosition,
        image: { left: imageRect.left, right: imageRect.right, width: imageRect.width, height: imageRect.height },
        art: { left: artRect.left, right: artRect.right, width: artRect.width, height: artRect.height },
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      };
    });

    assert.notEqual(framing.display, 'none', `illustration is hidden at ${viewport.width}px`);
    assert.ok(framing.naturalWidth > 0, `illustration did not load at ${viewport.width}px`);
    assert.equal(framing.objectFit, 'cover');
    assert.match(framing.objectPosition, /65%|72%/);
    assert.ok(framing.image.width > 0 && framing.image.height > 0, `illustration has no visible area at ${viewport.width}px`);
    assert.ok(framing.image.left >= 0 && framing.image.right <= viewport.width, `illustration is clipped horizontally at ${viewport.width}px`);
    assert.ok(framing.art.left >= 0 && framing.art.right <= viewport.width, `artwork panel is clipped horizontally at ${viewport.width}px`);
    assert.ok(framing.documentWidth <= framing.viewportWidth, `page overflows horizontally at ${viewport.width}px`);
  }
});

test('an existing caller session redirects to the portal with the caller name and balance', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(json(session)));

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();

  assert.equal(new URL(page.url()).pathname, '/portals/caller');
  assert.equal(await page.getByRole('heading', { name: 'Caller sign in' }).count(), 0);
  assert.match(await page.getByTestId('text-caller-balance').innerText(), /50\s+HABLAR coins/);
});

test('a caller signs in with an emailed code, sees the balance and signs out', async (t) => {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  t.after(() => page.close());
  let signedIn = false;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', (route) => route.fulfill(
    json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202)));
  await page.route('**/api/caller/code-login', (route) => {
    if (route.request().postDataJSON().code !== '123456') return route.fulfill(json({ detail: 'That code is not correct or has expired.' }, 401));
    signedIn = true;
    return route.fulfill(json(session));
  });
  await page.route('**/api/caller/logout', (route) => { signedIn = false; return route.fulfill({ status: 204 }); });

  await page.goto(`${appUrl}/portals`);
  await page.getByTestId('link-portal-caller-login').click();
  const illustration = page.locator('.register-art__image');
  assert.match(await illustration.getAttribute('src'), /caller-phone-call\.webp$/);
  assert.equal(
    await illustration.getAttribute('alt'),
    'Illustration of a person seen from behind, talking on a phone in a yellow armchair by an arched sunset window, with speech bubbles, plants and a steaming cup on a small table',
  );
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();
  await page.getByTestId('input-caller-code').fill('000000');
  await page.getByTestId('animation-code-error').waitFor({ state: 'attached' });
  assert.equal(await page.getByTestId('text-code-result').innerText(), 'Wrong code.');
  await emptied(page, 'input-caller-code');
  await page.getByTestId('input-caller-code').fill('123456');
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  await page.getByTestId('animation-code-success').waitFor({ state: 'attached' });
  assert.match(await page.getByTestId('text-caller-balance').innerText(), /50\s+HABLAR coins/);
  await page.getByTestId('button-caller-logout').click();
  await page.getByTestId('input-caller-email').waitFor();
});

test('a caller can request a replacement after a sign-in code expires', async (t) => {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  t.after(() => page.close());
  let codeRequestAttempts = 0;
  let signedIn = false;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(
    signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', (route) => {
    codeRequestAttempts += 1;
    if (codeRequestAttempts === 2) {
      return route.fulfill({
        ...json({ detail: 'Please wait 3 seconds before asking for another code.' }, 429),
        headers: { 'Retry-After': '3' },
      });
    }
    return route.fulfill(json({
      message: 'Code sent.', resendAfterSeconds: codeRequestAttempts === 1 ? 1 : 60, expiresInMinutes: 10,
    }, 202));
  });
  await page.route('**/api/caller/code-login', (route) => {
    if (route.request().postDataJSON().code !== '654321') {
      return route.fulfill(json({ detail: 'That code is not correct or has expired. Check your email or request a new code.' }, 401));
    }
    signedIn = true;
    return route.fulfill(json(session));
  });

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();
  await page.getByTestId('input-caller-code').fill('123456');

  const rejection = page.getByRole('alert').getByText(
    'That code may be incorrect or expired. Try entering it again, or request a new code if it has expired.',
  );
  await rejection.waitFor();
  await emptied(page, 'input-caller-code');
  await page.getByTestId('input-caller-code').fill('1');
  await rejection.waitFor({ state: 'hidden' });
  await page.getByTestId('input-caller-code').fill('');
  const replacementButton = page.getByTestId('button-caller-code-resend');
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  assert.equal(await replacementButton.innerText(), 'Request a new code');
  await replacementButton.click();
  await page.getByRole('alert').getByText('Please wait 3 seconds before asking for another code.').waitFor();
  assert.equal(codeRequestAttempts, 2);
  assert.equal(await replacementButton.isDisabled(), true);
  assert.match(await replacementButton.innerText(), /Request a new code in [123]s/);
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  assert.equal(await replacementButton.innerText(), 'Request a new code');
  await replacementButton.click();
  await page.getByRole('status').getByText('New code requested. If one was emailed, earlier codes no longer work.').waitFor();
  assert.equal(codeRequestAttempts, 3);

  await page.getByTestId('input-caller-code').fill('654321');
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller');
});

test('a caller can replace a locked code after the resend cooldown and sign in', async (t) => {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  t.after(() => page.close());
  const rejectedCodes = [];
  let codeRequestAttempts = 0;
  let signedIn = false;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(
    signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', async (route) => {
    codeRequestAttempts += 1;
    if (codeRequestAttempts === 1) {
      await page.evaluate(() => {
        const start = Date.now();
        let offset = 0;
        Date.now = () => start + offset;
        window.setCallerResendClockOffset = (nextOffset) => { offset = nextOffset; };
      });
    }
    return route.fulfill(json({
      message: 'Code sent.', resendAfterSeconds: codeRequestAttempts === 1 ? 30 : 60, expiresInMinutes: 10,
    }, 202));
  });
  await page.route('**/api/caller/code-login', (route) => {
    const { code } = route.request().postDataJSON();
    rejectedCodes.push(code);
    if (rejectedCodes.length < 5) {
      return route.fulfill(json({ detail: 'That code is not correct or has expired.' }, 401));
    }
    if (rejectedCodes.length === 5) {
      return route.fulfill(json({ detail: 'Too many wrong attempts. Request a new code.' }, 429));
    }
    if (code !== '654321') {
      return route.fulfill(json({ detail: 'That code is not correct or has expired.' }, 401));
    }
    signedIn = true;
    return route.fulfill(json(session));
  });

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();

  const codeInput = page.getByTestId('input-caller-code');
  const wrongCodeError = 'That code may be incorrect or expired. Try entering it again, or request a new code if it has expired.';
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await codeInput.fill('123456');
    if (attempt < 5) {
      await page.getByRole('alert').getByText(wrongCodeError).waitFor();
      await emptied(page, 'input-caller-code');
    } else {
      await page.getByRole('alert').getByText('Too many wrong attempts. Request a new code.').waitFor();
    }
  }
  assert.deepEqual(rejectedCodes, Array(5).fill('123456'));

  const replacementButton = page.getByTestId('button-caller-code-resend');
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && button.disabled
      && button.innerText === 'Request a new code in 30s';
  });
  await page.evaluate(() => window.setCallerResendClockOffset(29_000));
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && button.disabled
      && button.innerText === 'Request a new code in 1s';
  });
  assert.equal(codeRequestAttempts, 1);

  await page.evaluate(() => window.setCallerResendClockOffset(30_000));
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  assert.equal(await replacementButton.innerText(), 'Request a new code');
  await replacementButton.click();
  await page.getByRole('status').getByText(
    'New code requested. If one was emailed, earlier codes no longer work.',
  ).waitFor();
  assert.equal(codeRequestAttempts, 2);

  await codeInput.fill('654321');
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller');
  assert.deepEqual(rejectedCodes, [...Array(5).fill('123456'), '654321']);
});

test('a caller cannot retry a replacement code until the hourly limit expires', async (t) => {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  t.after(() => page.close());
  let codeRequestAttempts = 0;
  const emailCodeSendCap = 5;
  const retryAfterSeconds = 3600;
  await page.route('**/api/caller/session', (route) => route.fulfill(json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', async (route) => {
    codeRequestAttempts += 1;
    if (codeRequestAttempts === emailCodeSendCap + 1) {
      await page.evaluate(() => {
        const start = Date.now();
        let offset = 0;
        Date.now = () => start + offset;
        window.setCallerRetryClockOffset = (nextOffset) => { offset = nextOffset; };
      });
      return route.fulfill({
        ...json({
          detail: 'Too many codes were requested for this email. Please try again in an hour.',
        }, 429),
        headers: { 'Retry-After': String(retryAfterSeconds) },
      });
    }
    return route.fulfill(json({
      message: 'Code sent.', resendAfterSeconds: 1, expiresInMinutes: 10,
    }, 202));
  });

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();

  const replacementButton = page.getByTestId('button-caller-code-resend');
  for (let accepted = 1; accepted < emailCodeSendCap; accepted += 1) {
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="button-caller-code-resend"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    });
    await replacementButton.click();
    await page.getByRole('status').getByText(
      'New code requested. If one was emailed, earlier codes no longer work.',
    ).waitFor();
    assert.equal(codeRequestAttempts, accepted + 1);
  }
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  await replacementButton.click();

  const explanation = 'Too many codes were requested for this email. Please try again in an hour.';
  await page.getByRole('alert').getByText(explanation).waitFor();
  assert.equal(await replacementButton.isDisabled(), true);
  assert.match(await replacementButton.innerText(), /Request a new code in \d{4}s/);
  assert.equal(codeRequestAttempts, emailCodeSendCap + 1);

  await page.evaluate(
    (seconds) => window.setCallerRetryClockOffset((seconds - 1) * 1000),
    retryAfterSeconds,
  );
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && button.disabled
      && button.innerText === 'Request a new code in 1s';
  });
  assert.equal(codeRequestAttempts, emailCodeSendCap + 1);
  await page.evaluate(
    (seconds) => window.setCallerRetryClockOffset(seconds * 1000),
    retryAfterSeconds,
  );
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="button-caller-code-resend"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  assert.equal(await replacementButton.innerText(), 'Request a new code');
  await replacementButton.click();
  await page.getByRole('status').getByText('New code requested. If one was emailed, earlier codes no longer work.').waitFor();
  assert.equal(codeRequestAttempts, emailCodeSendCap + 2);
});

test('a caller stays on sign-in after a wrong password and enters the portal with a valid password', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  let signedIn = false;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(
    signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/login', (route) => {
    const credentials = route.request().postDataJSON();
    if (credentials.email !== 'asha@example.com' || credentials.password !== 'correct-password') {
      return route.fulfill(json({ detail: 'That email and password did not match. Please try again.' }, 401));
    }
    signedIn = true;
    return route.fulfill(json(session));
  });

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByRole('heading', { name: 'Caller sign in' }).waitFor();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('input-caller-password').fill('wrong-password');
  await page.getByTestId('button-caller-login').click();
  await page.getByRole('alert').getByText('That email and password did not match. Please try again.').waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller-login');
  await page.getByRole('heading', { name: 'Caller sign in' }).waitFor();

  await page.getByTestId('input-caller-password').fill('correct-password');
  await page.getByTestId('button-caller-login').click();
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller');
  assert.match(await page.getByTestId('text-caller-balance').innerText(), /50\s+HABLAR coins/);

  await page.reload();
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller');
  assert.match(await page.getByTestId('text-caller-balance').innerText(), /50\s+HABLAR coins/);
});

test('a caller can retry password sign-in after a temporary server failure', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  let loginAttempts = 0;
  let signedIn = false;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(
    signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/login', (route) => {
    loginAttempts += 1;
    if (loginAttempts === 1) return route.fulfill(json({ detail: 'Service temporarily unavailable.' }, 500));
    signedIn = true;
    return route.fulfill(json(session));
  });

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByRole('heading', { name: 'Caller sign in' }).waitFor();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('input-caller-password').fill('correct-password');
  await page.getByTestId('button-caller-login').click();
  await page.getByRole('alert').getByText('We could not sign you in just now. Please try again.').waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller-login');
  await page.getByRole('heading', { name: 'Caller sign in' }).waitFor();
  await page.getByTestId('button-caller-login').waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('button-caller-login').isEnabled(), true);

  await page.getByTestId('input-caller-password').fill('correct-password');
  await page.getByTestId('button-caller-login').click();
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller');
  assert.equal(loginAttempts, 2);
});

test('a caller can retry code sign-in after a temporary server failure', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  let verificationAttempts = 0;
  let signedIn = false;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  await page.route('**/api/caller/session', (route) => route.fulfill(
    signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', (route) => route.fulfill(
    json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202)));
  await page.route('**/api/caller/code-login', (route) => {
    verificationAttempts += 1;
    if (verificationAttempts === 1) return route.fulfill(json({ detail: 'Internal server error.' }, 500));
    signedIn = true;
    return route.fulfill(json(session));
  });

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByRole('heading', { name: 'Caller sign in' }).waitFor();
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();
  await page.getByTestId('input-caller-code').fill('123456');
  await page.getByRole('alert').getByText('We could not sign you in just now. Please try again.').waitFor();

  assert.equal(new URL(page.url()).pathname, '/portals/caller-login');
  assert.equal(await page.getByTestId('input-caller-code').inputValue(), '123456');
  assert.equal(await page.getByTestId('button-caller-code-submit').isEnabled(), true);

  await page.getByTestId('button-caller-code-submit').click();
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller');
  assert.equal(verificationAttempts, 2);
});

test('a caller can retry requesting a sign-in code after a temporary server failure', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  let codeRequestAttempts = 0;
  await page.route('**/api/caller/session', (route) => route.fulfill(
    json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', (route) => {
    codeRequestAttempts += 1;
    if (codeRequestAttempts === 1) {
      return route.fulfill(json({ detail: 'Service temporarily unavailable.' }, 500));
    }
    return route.fulfill(json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202));
  });

  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();
  await page.getByRole('alert').getByText('We could not send a code just now. Please try again.').waitFor();

  assert.equal(new URL(page.url()).pathname, '/portals/caller-login');
  assert.equal(await page.getByTestId('input-caller-email').inputValue(), 'asha@example.com');
  assert.equal(await page.getByTestId('button-caller-code-submit').isEnabled(), true);

  await page.getByTestId('button-caller-code-submit').click();
  await page.getByTestId('text-caller-code-sent').waitFor();
  await page.getByTestId('input-caller-code').waitFor();
  assert.equal(new URL(page.url()).pathname, '/portals/caller-login');
  assert.equal(codeRequestAttempts, 2);
});

test('the caller portal shows the saved coin design, or the gold coin if it cannot be read', async (t) => {
  const session = { authenticated: true, name: 'Asha', coins: 40, batches: [], expired: [],
    role: 'caller', idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z' };
  for (const [reply, shown] of [[json({ design: 'glass' }), 'glass'], [json({}, 500), 'gold']]) {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    t.after(() => page.close());
    await page.route('**/api/caller/session', (route) => route.fulfill(json(session)));
    await page.route('**/api/coin-design', (route) => route.fulfill(reply));
    await page.goto(`${appUrl}/portals/caller`, { waitUntil: 'networkidle' });
    await page.locator(`[data-testid="hablar-coin"][data-design="${shown}"] svg`).waitFor();
    assert.equal(await page.locator('.hablar-coin').evaluate((el) => getComputedStyle(el).animationName), 'none');
  }
});

test('the caller portal refreshes its coin on tab return and keeps it if the refresh fails', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const session = { authenticated: true, name: 'Asha', coins: 40, batches: [], expired: [],
    role: 'caller', idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z' };
  let design = 'gold';
  let failDesignRequest = false;
  let designUnavailable = false;
  await page.route('**/api/caller/session', (route) => route.fulfill(json(session)));
  await page.route('**/api/coin-design', (route) => route.fulfill(failDesignRequest
    ? json({ detail: 'Temporarily unavailable.' }, 503)
    : designUnavailable ? json({ design: 'gold', available: false }) : json({ design, available: true })));

  await page.goto(`${appUrl}/portals/caller`, { waitUntil: 'networkidle' });
  await page.locator('[data-testid="hablar-coin"][data-design="gold"] svg').waitFor();
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  design = 'petals';
  const successfulRefresh = page.waitForResponse((response) => response.url().includes('/api/coin-design'));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await successfulRefresh;
  await page.locator('[data-testid="hablar-coin"][data-design="petals"] svg').waitFor();

  await page.waitForTimeout(550);
  failDesignRequest = true;
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const failedRefresh = page.waitForResponse((response) => response.url().includes('/api/coin-design'));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal((await failedRefresh).status(), 503);
  assert.equal(await page.locator('[data-testid="hablar-coin"]').getAttribute('data-design'), 'petals');

  await page.waitForTimeout(550);
  failDesignRequest = false;
  designUnavailable = true;
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const unavailableRefresh = page.waitForResponse((response) => response.url().includes('/api/coin-design'));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal((await unavailableRefresh).status(), 200);
  assert.equal(await page.locator('[data-testid="hablar-coin"]').getAttribute('data-design'), 'petals');
});

test('the six code boxes take digits and pastes, check once, and colour only the server answer', async (t) => {
  const page = await browser.newPage({ viewport: { width: 320, height: 700 } });
  t.after(() => page.close());
  const attempts = [];
  let reply;
  const session = {
    authenticated: true, role: 'caller', name: 'Asha Rao', coins: 50, batches: [], expired: [],
    idleExpiresAt: '2030-01-01T00:00:00Z', absoluteExpiresAt: '2030-01-01T00:00:00Z',
  };
  let signedIn = false;
  await page.route('**/api/caller/session', (route) => route.fulfill(
    signedIn ? json(session) : json({ detail: 'Sign in to continue.' }, 401)));
  await page.route('**/api/caller/sign-in-code-requests', (route) => route.fulfill(
    json({ message: 'Code sent.', resendAfterSeconds: 60, expiresInMinutes: 10 }, 202)));
  await page.route('**/api/caller/code-login', (route) => {
    attempts.push(route.request().postDataJSON().code);
    if (reply.status === 200) signedIn = true;
    return route.fulfill(reply);
  });
  await page.goto(`${appUrl}/portals/caller-login`);
  await page.getByTestId('button-caller-method-otp').click();
  await page.getByTestId('input-caller-email').fill('asha@example.com');
  await page.getByTestId('button-caller-code-submit').click();

  const input = page.getByLabel('Six-digit code');
  const boxes = page.locator('.code-input');
  const slots = page.locator('.code-input__slot');
  await input.waitFor();
  assert.equal(await slots.count(), 6);
  assert.equal(await input.getAttribute('inputmode'), 'numeric');
  assert.equal(await input.getAttribute('autocomplete'), 'one-time-code');
  const fits = await slots.evaluateAll((items) => items.every((item) => {
    const box = item.getBoundingClientRect();
    const card = item.closest('.agent-card').getBoundingClientRect();
    return box.width >= 30 && box.left >= card.left && box.right <= card.right;
  }));
  assert.ok(fits, 'six boxes fit a 320px phone');

  // Typing: letters are ignored, backspace removes a digit, and nothing is sent before the sixth.
  await input.pressSequentially('12a3');
  assert.equal(await input.inputValue(), '123');
  await input.press('Backspace');
  assert.equal(await input.inputValue(), '12');
  assert.equal(attempts.length, 0);

  const paste = (text) => input.evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);

  // A rate limit shows neither colour, keeps the digits and is not retried on its own.
  reply = json({ detail: 'Too many attempts. Please wait a little.' }, 429);
  await paste('111 222');
  await page.getByRole('alert').getByText('Too many attempts').waitFor();
  assert.equal(await boxes.getAttribute('data-status'), 'idle');
  await page.waitForTimeout(1000);
  assert.deepEqual(attempts, ['111222']);
  assert.equal(await input.inputValue(), '111222');
  assert.equal(await page.getByTestId('animation-code-error').count(), 0);

  // A wrong code: red before the cross, then cleared with the first box active.
  reply = json({ detail: 'Wrong.' }, 401);
  await paste('333444');
  await page.locator('.code-input[data-status="wrong"]').waitFor();
  assert.equal(await page.getByTestId('animation-code-error').count(), 0);
  await page.getByRole('alert').getByText(
    'That code may be incorrect or expired. Try entering it again, or request a new code if it has expired.',
  ).waitFor();
  await page.locator('.code-input[data-status="idle"]').waitFor();
  assert.equal(await input.inputValue(), '');
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'input-caller-code'
    && document.querySelector('.code-input__slot').classList.contains('ring-1'));

  // A correct code: green before the checkmark and the next page. Enter does not send it twice.
  reply = json(session);
  await input.pressSequentially('555666');
  await input.press('Enter');
  await page.locator('.code-input[data-status="correct"]').waitFor();
  assert.equal(await page.getByTestId('animation-code-success').count(), 0);
  assert.equal(new URL(page.url()).pathname, '/portals/caller-login');
  await page.getByTestId('animation-code-success').waitFor({ state: 'attached' });
  await page.getByRole('heading', { name: 'Welcome, Asha Rao' }).waitFor();
  assert.deepEqual(attempts, ['111222', '333444', '555666']);
});
