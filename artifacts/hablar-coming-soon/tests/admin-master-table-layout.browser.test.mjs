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
const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const createdAt = '2025-06-14T16:25:30.000Z';
const longText = (length) => 'W'.repeat(length);
const actor = longText(180);
const language = {
  id: 'long-language',
  name: longText(100),
  status: 'Active',
  createdAt,
  createdBy: actor,
  updatedBy: actor,
  updatedAt: createdAt,
};
const issue = {
  id: 'long-issue',
  name: longText(100),
  description: longText(2000),
  status: 'Active',
  createdAt,
  createdBy: actor,
  updatedBy: actor,
  updatedAt: createdAt,
};
const agent = {
  id: 'long-agent',
  dateOfBirth: '1990-01-01',
  name: longText(100),
  pincode: longText(20),
  city: longText(100),
  state: longText(100),
  country: longText(100),
  addressLine1: longText(200),
  addressLine2: longText(200),
  email: `${longText(242)}@example.com`,
  mobileCountry: 'us',
  mobile: `+1${'9'.repeat(14)}`,
  about: longText(1000),
  source: 'self',
  status: 'Active',
  createdAt,
  createdBy: actor,
  updatedBy: actor,
  updatedAt: createdAt,
  lastInvitedAt: createdAt,
  passwordSetAt: createdAt,
  invitationExpiresAt: createdAt,
  invitationExpired: false,
};
const tables = [
  { path: '/admin/masters/languages', title: 'Language Master', selector: '.lg-table', endpoint: '/api/auth/languages', item: language },
  { path: '/admin/masters/issues', title: 'Issue Master', selector: '.im-table', endpoint: '/api/auth/issues', item: issue },
  { path: '/admin/agents', title: 'Agents', selector: '.ag-table', endpoint: '/api/auth/agents', item: agent },
];
const viewports = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'laptop', width: 1366, height: 900 },
  { name: 'wide', width: 1920, height: 1080 },
];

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

async function openTable(table, viewport) {
  const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    let body = {};
    if (pathname === '/api/auth/session') {
      body = { authenticated: true, role: 'superadmin', idleExpiresAt: expiry, absoluteExpiresAt: expiry };
    } else if (pathname === '/api/auth/settings') {
      body = { timezone: 'UTC', dateFormat: 'DD MMM YYYY', timeFormat: '12h', timezones: ['UTC'] };
    } else if (pathname === table.endpoint) {
      body = { items: [table.item], total: 1, page: 1, pageSize: 10, totalPages: 1 };
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`${appUrl}${table.path}`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: table.title, exact: true }).waitFor();
  await page.locator(`${table.selector} tbody tr:not(.aw-skel-row)`).waitFor();
  return page;
}

async function layoutProblems(page, table) {
  return page.locator(table.selector).evaluate((element) => {
    const wrap = element.closest('.aw-table-wrap');
    const headers = [...element.querySelectorAll('thead th')];
    const row = element.querySelector('tbody tr:not(.aw-skel-row)');
    const cells = [...row.querySelectorAll('td')];
    const actionHeader = headers.at(-1);
    const actionCell = cells.at(-1);
    const wrapRect = wrap.getBoundingClientRect();
    const measureCell = (cell, index) => {
      const rect = cell.getBoundingClientRect();
      return {
        index,
        width: rect.width,
        scrollWidth: cell.scrollWidth,
        clientWidth: cell.clientWidth,
        text: cell.innerText.slice(0, 80),
      };
    };
    return {
      columns: headers.map(measureCell),
      cells: cells.map(measureCell),
      action: {
        header: actionHeader.getBoundingClientRect().toJSON(),
        cell: actionCell.getBoundingClientRect().toJSON(),
        button: actionCell.querySelector('button')?.getBoundingClientRect().toJSON(),
        wrap: wrapRect.toJSON(),
      },
    };
  });
}

function assertHealthyLayout(layout, table, viewportName, scrollPosition) {
  const context = `${table.title} at ${viewportName} width (${scrollPosition})`;
  for (const column of layout.columns) {
    assert.ok(column.width >= 48, `${context}: column ${column.index + 1} collapsed to ${column.width}px`);
  }
  for (const cell of layout.cells) {
    assert.ok(
      cell.scrollWidth <= cell.clientWidth + 1,
      `${context}: cell ${cell.index + 1} content overflows (${cell.scrollWidth}px content in ${cell.clientWidth}px): ${cell.text}`,
    );
  }
  const { header, cell, button, wrap } = layout.action;
  assert.ok(header.width >= 48 && cell.width >= 48, `${context}: Action column collapsed`);
  assert.ok(cell.left >= wrap.left - 1 && cell.right <= wrap.right + 1,
    `${context}: Action cell is outside the visible table area`);
  assert.ok(button, `${context}: Action control is missing`);
  assert.ok(button.left >= wrap.left - 1 && button.right <= wrap.right + 1,
    `${context}: Action control is outside the visible table area`);
}

for (const table of tables) {
  test(`${table.title} columns stay readable with long content at phone, laptop, and wide widths`, async (t) => {
    for (const viewport of viewports) {
      const page = await openTable(table, viewport);
      t.after(() => page.close());
      const wrap = page.locator(`${table.selector}`).locator('xpath=ancestor::div[contains(@class, "aw-table-wrap")]');

      const startLayout = await layoutProblems(page, table);
      assertHealthyLayout(startLayout, table, viewport.name, 'initial horizontal position');

      await wrap.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
      const endLayout = await layoutProblems(page, table);
      assertHealthyLayout(endLayout, table, viewport.name, 'scrolled to the end');
    }
  });
}
