import { test, expect } from './auth-fixture';

const requestId = 'combined-request';
const runId = 'combined-run';
const runPath = `/research/${requestId}/runs/${runId}`;
const runEndpoint = `/api/research/${requestId}/runs`;

async function setup(page) {
  const state = {
    writes: [],
    status: 'running',
    failRequest: false,
    failRun: false,
    offline: false,
  };
  await page.route('**/api/research**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      state.writes.push({ path, key: request.headers()['idempotency-key'] });
      if (path === '/api/research') {
        if (state.failRequest) {
          return route.fulfill({ status: 500, json: { success: false, error: 'Request failed' } });
        }
        return route.fulfill({ status: 201, json: { success: true, data: { requestId } } });
      }
      if (path === runEndpoint) {
        if (state.failRun === 'lost') return route.abort();
        if (state.failRun) {
          return route.fulfill({ status: 503, json: { success: false, error: 'Run unavailable' } });
        }
        return route.fulfill({
          status: 202,
          json: { success: true, data: { runId, requestId, status: 'queued' } },
        });
      }
      return route.fulfill({ status: 500, json: { success: false, error: 'Unexpected write' } });
    }
    if (path.endsWith('/progress')) {
      if (state.offline) return route.abort();
      return route.fulfill({
        json: {
          success: true,
          data: {
            requestId,
            runId,
            status: state.status,
            percent: 20,
            currentStage: 'collecting',
            completedStages: ['planning'],
            sourceCount: 0,
            evidenceCount: 0,
            recentEvents: [],
          },
        },
      });
    }
    if (path.endsWith('/evidence')) {
      return route.fulfill({
        json: { success: true, data: { evidence: [], gaps: [], coverage_status: 'partial' } },
      });
    }
    if (path.includes(requestId) && !path.endsWith('/sources')) {
      return route.fulfill({
        json: {
          success: true,
          data: {
            request: { id: requestId, topic: 'Test topic', goal: 'Test goal', status: 'planned' },
            researchQuestions: [{ id: 'Q1', question: 'Câu hỏi kiểm thử' }],
            searchQueries: [{ questionId: 'Q1', query: 'Test topic' }],
          },
        },
      });
    }
    return route.fulfill({ json: { success: true, data: [] } });
  });
  return state;
}

async function submit(page) {
  await page.goto('/workflow-1');
  await page.getByLabel('Chủ đề nghiên cứu').fill('Test topic');
  await page.getByLabel('Mục tiêu', { exact: true }).fill('Test goal');
  await page.getByRole('button', { name: 'Bắt đầu nghiên cứu', exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
}

test('double submit creates one request and one run; reload and evidence tab only read', async ({
  page,
}) => {
  const state = await setup(page);
  await submit(page);
  await expect(page).toHaveURL(runPath);
  await expect(page.getByRole('heading', { name: 'Tiến trình nghiên cứu' })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Bằng chứng', exact: true }).click();
  await expect(page).toHaveURL(/tab=evidence/);
  expect(state.writes.map(({ path }) => path)).toEqual(['/api/research', runEndpoint]);
});

test('request failure never starts a run', async ({ page }) => {
  const state = await setup(page);
  state.failRequest = true;
  await submit(page);
  await expect(page.getByRole('alert')).toContainText('Request failed');
  expect(state.writes.map(({ path }) => path)).toEqual(['/api/research']);
});

test('run creation failure retains the request and only explicit retry resends its key', async ({
  page,
}) => {
  const state = await setup(page);
  state.failRun = true;
  await submit(page);
  await expect(page.getByRole('alert')).toContainText('Run unavailable');
  await expect(page.getByRole('status').filter({ hasText: 'Đã lưu yêu cầu' })).toContainText(
    requestId,
  );
  expect(state.writes.map(({ path }) => path)).toEqual(['/api/research', runEndpoint]);
  state.failRun = false;
  await page.getByRole('button', { name: 'Thử lại tạo lượt chạy' }).click();
  await expect(page).toHaveURL(runPath);
  expect(state.writes.map(({ path }) => path)).toEqual(['/api/research', runEndpoint, runEndpoint]);
  expect(state.writes[1].key).toBeTruthy();
  expect(state.writes[2].key).toBe(state.writes[1].key);
});

test('refresh and historical research URLs read data without automatic work', async ({ page }) => {
  const state = await setup(page);
  await page.goto(runPath);
  await expect(page.getByText(runId, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Tiến trình nghiên cứu' })).toBeVisible();
  for (const url of [
    `/research/${requestId}`,
    `/workflow-2/${requestId}`,
    `/research/${requestId}/sources`,
  ]) {
    await page.goto(url);
    await expect(page.locator('main h1')).toBeVisible();
  }
  expect(state.writes).toEqual([]);
});

test('offline or unrecognized run status only reads progress', async ({ page }) => {
  const state = await setup(page);
  state.offline = true;
  await page.goto(runPath);
  await expect(page.getByRole('alert')).toContainText('Không thể kết nối backend');
  state.offline = false;
  state.status = 'unknown';
  const loaded = page.waitForResponse(
    (response) => response.url().endsWith('/progress') && response.ok(),
  );
  await page.reload();
  await loaded;
  await expect(page.getByRole('heading', { name: 'Tiến trình nghiên cứu' })).toBeVisible();
  expect(state.writes).toEqual([]);
});

test('lost run response preserves the request and refresh never resends either POST', async ({
  page,
}) => {
  const state = await setup(page);
  state.failRun = 'lost';
  await submit(page);
  await expect(page.getByRole('alert')).toContainText('Không thể kết nối backend');
  await expect(page.getByRole('status').filter({ hasText: 'Đã lưu yêu cầu' })).toContainText(
    requestId,
  );
  await page.reload();
  await expect(page.getByRole('button', { name: 'Bắt đầu nghiên cứu', exact: true })).toBeVisible();
  expect(state.writes.map(({ path }) => path)).toEqual(['/api/research', runEndpoint]);
});
