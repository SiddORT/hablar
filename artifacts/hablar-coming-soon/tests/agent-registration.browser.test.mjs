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
