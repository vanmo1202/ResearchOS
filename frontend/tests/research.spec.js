import { test, expect } from './auth-fixture';

const input = {
  topic: 'Ứng dụng AI trong giáo dục đại học',
  goal: 'Phân tích ứng dụng, lợi ích và thách thức của AI trong giáo dục đại học',
  scope: 'Các nghiên cứu và nguồn web công khai',
};
async function fillResearch(page) {
  await page.getByRole('textbox', { name: 'Chủ đề nghiên cứu', exact: true }).fill(input.topic);
  await page.getByRole('textbox', { name: 'Mục tiêu', exact: true }).fill(input.goal);
  await page.getByRole('textbox', { name: /Phạm vi/ }).fill(input.scope);
}
test('Saved research plan and collection use PostgreSQL, filters and persistence', async ({
  page,
  request,
}, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const created = await request.post('http://localhost:4300/api/research', { data: input });
  expect(created.status()).toBe(201);
  const { data: plan } = await created.json();
  await page.goto(`/research/${plan.requestId}/sources`);
  await expect(
    page.getByRole('heading', { name: 'Lập kế hoạch & Thu thập', level: 1 }),
  ).toBeVisible();
  for (const question of plan.researchQuestions)
    await expect(page.getByText(question.question, { exact: true })).toBeVisible();
  for (const query of plan.searchQueries)
    await expect(page.getByText(query.query, { exact: true })).toBeVisible();
  await expect(page.getByText(input.goal, { exact: true })).toBeVisible();
  const response = page.waitForResponse(
    (item) => item.url().endsWith('/search') && item.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Bắt đầu tìm kiếm & thu thập' }).click();
  const collected = await response;
  expect(collected.status()).toBe(200);
  const { data: collection } = await collected.json();
  expect(collection.sourceCount).toBeGreaterThan(0);
  await expect(page).toHaveURL(new RegExp(`/research/${plan.requestId}/sources$`));
  await expect(page.getByRole('article')).toHaveCount(collection.sourceCount);
  await expect(
    page
      .getByRole('region', { name: 'Hành trình nghiên cứu' })
      .getByText('Đã lập kế hoạch & thu thập', { exact: true }),
  ).toBeVisible();
  for (const source of collection.sources)
    await expect(page.getByRole('heading', { name: source.title, exact: true })).toBeVisible();
  const getSources = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/${plan.requestId}/sources`) &&
      response.request().method() === 'GET',
  );
  await page.reload();
  expect((await getSources).status()).toBe(200);
  await expect(page.getByRole('article')).toHaveCount(collection.sourceCount);
  await page.getByRole('combobox', { name: 'Lọc provider' }).selectOption('mock');
  await expect(page.getByRole('article')).toHaveCount(collection.sourceCount);
  await page
    .getByRole('textbox', { name: 'Tìm kiếm trong các nguồn đã thu thập', exact: true })
    .fill('no-source-matches-this');
  await expect(page.getByRole('heading', { name: 'Không có nguồn phù hợp' })).toBeVisible();
  await page.getByRole('button', { name: 'Xóa bộ lọc' }).click();
  await expect(page.getByRole('article')).toHaveCount(collection.sourceCount);
  await page.evaluate(() => {
    document.activeElement?.blur();
    window.scrollTo(0, 0);
  });
  await page.screenshot({
    path: testInfo.outputPath('ai-research-sources-desktop.png'),
    fullPage: true,
    animations: 'disabled',
  });
  const sourceCard = page.getByRole('article', { name: collection.sources[0].title, exact: true });
  await sourceCard
    .getByRole('button', { name: /Xem chi tiết/ })
    .first()
    .click();
  await expect(sourceCard.locator('.source-detail')).toContainText(collection.sources[0].content);
  const sourceLink = page.getByRole('article').first().getByRole('link').first();
  await expect(sourceLink).toHaveAttribute('rel', 'noopener noreferrer');
  await page.goto('/');
  await expect(
    page.locator('.ref-recent-list').getByRole('link', { name: input.topic }),
  ).toBeVisible();
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Kiểm tra kết nối' }).click();
  await expect(page.getByText('Máy chủ đang hoạt động', { exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('Validation, backend 404, network error and empty source state', async ({ page, request }) => {
  await page.goto('/workflow-1');
  await page.getByRole('button', { name: 'Bắt đầu nghiên cứu' }).click();
  await expect(page).toHaveURL(/workflow-1$/);
  await expect(page.getByLabel('Chủ đề nghiên cứu')).toBeFocused();
  await fillResearch(page);
  await page.reload();
  await expect(page.getByLabel('Chủ đề nghiên cứu')).toHaveValue('');
  await expect(page.getByLabel('Mục tiêu', { exact: true })).toHaveValue('');
  await page.goto('/research/nonexistent-id');
  await expect(page.getByRole('alert')).toContainText('Resource not found');
  await page.goto('/workflow-1');
  await fillResearch(page);
  await page.route('**/api/research', (route) =>
    route.request().method() === 'POST' ? route.abort('failed') : route.continue(),
  );
  await page.getByRole('button', { name: 'Bắt đầu nghiên cứu' }).click();
  await expect(page.getByRole('alert')).toContainText('Không thể kết nối backend');
  await page.unroute('**/api/research');
  const created = await request.post('http://localhost:4300/api/research', { data: input });
  const { data } = await created.json();
  await page.goto(`/research/${data.requestId}/sources`);
  await expect(page.getByRole('heading', { name: 'Chưa có nguồn tài liệu' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bắt đầu tìm kiếm & thu thập' })).toBeEnabled();
  const source = {
    id: 'translated-source',
    sourceLanguage: 'en',
    translationStatus: 'complete',
    title: 'Original English title',
    titleVi: 'Tiêu đề tiếng Việt',
    snippet: 'Original English snippet',
    snippetVi: 'Tóm tắt tiếng Việt',
    content: 'Original English content',
    contentVi: 'Nội dung tiếng Việt',
    url: 'https://example.com/original',
    provider: 'tavily',
    query: 'RAG',
    collectedAt: new Date().toISOString(),
  };
  await page.route(`**/api/research/${data.requestId}/sources`, (route) =>
    route.fulfill({
      json: {
        success: true,
        data: { requestId: data.requestId, sourceCount: 1, sources: [source] },
      },
    }),
  );
  await page.evaluate(
    (id) => localStorage.setItem(`${window.__testUserId}:aiResearch:lastRequestId`, id),
    data.requestId,
  );
  await page.goto(`/research/${data.requestId}/sources`);
  await expect(page.getByRole('heading', { name: source.titleVi, exact: true })).toBeVisible();
  await expect(page.getByText(source.snippetVi, { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Mở trang chi tiết' }).click();
  await expect(page.getByRole('heading', { name: source.titleVi, exact: true })).toBeVisible();
  await expect(page.getByText(source.contentVi, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: source.url, exact: true })).toHaveAttribute(
    'href',
    source.url,
  );
  await expect(page.getByRole('button', { name: 'Xem bản gốc', exact: true })).toHaveCount(0);
  await expect(page.getByText(source.title, { exact: true })).toHaveCount(0);
  await expect(page.getByText(source.content, { exact: true })).toHaveCount(0);
  source.translationStatus = 'pending';
  source.titleVi = null;
  source.snippetVi = null;
  source.contentVi = null;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Nguồn đang chờ bản tiếng Việt' })).toBeVisible();
  await expect(
    page.getByText('Nội dung tiếng Việt chưa sẵn sàng. Vui lòng thử lại sau.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(source.title, { exact: true })).toHaveCount(0);
  await expect(page.getByText(source.content, { exact: true })).toHaveCount(0);

  await page.route(`**/api/research/${data.requestId}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.request.status = 'analyzed_partial';
    await route.fulfill({ json: body });
  });
  await page.route(`**/api/research/${data.requestId}/evidence`, (route) =>
    route.fulfill({
      json: {
        success: true,
        data: {
          requestId: data.requestId,
          status: 'analyzed_partial',
          partial: true,
          evidence: [],
          questions: [
            {
              questionId: 'Q1',
              error: {
                code: 'GEMINI_RATE_LIMITED',
                message: 'Gemini đang giới hạn tốc độ. Vui lòng thử lại sau.',
              },
            },
          ],
        },
      },
    }),
  );
  await page.goto(`/workflow-3/${data.requestId}`);
  await expect(page.getByRole('status')).toContainText('Phân tích hoàn tất một phần');
  await expect(
    page.getByRole('button', { name: 'Thử lại các câu hỏi chưa hoàn tất' }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByRole('status')).toContainText('Phân tích hoàn tất một phần');
});

test('Mobile drawer, responsive form and sources do not overflow', async ({
  page,
  request,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/workflow-1');
  await expect(page.getByRole('navigation', { name: 'Điều hướng chính' })).not.toBeVisible();
  await page.getByRole('button', { name: 'Mở menu điều hướng' }).click();
  await expect(page.getByRole('navigation', { name: 'Điều hướng chính' })).toBeVisible();
  await page.getByRole('button', { name: 'Đóng menu điều hướng', exact: true }).click();
  await fillResearch(page);
  await expect(page.getByLabel('Chủ đề nghiên cứu')).toHaveAttribute('required', '');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({
    path: testInfo.outputPath('ai-research-workflow1-mobile.png'),
    fullPage: true,
    animations: 'disabled',
  });
  const created = await request.post('http://localhost:4300/api/research', { data: input });
  const { data } = await created.json();
  await request.post(`http://localhost:4300/api/research/${data.requestId}/search`);
  await page.goto(`/research/${data.requestId}/sources`);
  await expect(page.getByRole('article')).not.toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({
    path: testInfo.outputPath('ai-research-sources-mobile.png'),
    fullPage: true,
    animations: 'disabled',
  });
});

test('CORS preflight allows only configured browser origin', async ({ request }) => {
  const allowed = await request.fetch('http://localhost:4300/api/research', {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:4173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  expect(allowed.status()).toBe(204);
  expect(allowed.headers()['access-control-allow-origin']).toBe('http://localhost:4173');
  const other = await request.get('http://localhost:4300/health', {
    headers: { Origin: 'https://unrelated.example' },
  });
  expect(other.headers()['access-control-allow-origin']).not.toBe('https://unrelated.example');
});

test('Dashboard, source picker, settings, unknown route and tablet navigation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  for (const [route, heading] of [
    ['/', /Chào mừng trở lại/],
    ['/sources', 'Nguồn tài liệu nghiên cứu'],
    ['/workflow-2', 'Lập kế hoạch & Thu thập'],
    ['/settings', 'Cài đặt không gian nghiên cứu'],
    ['/unknown-page', 'Không tìm thấy trang'],
  ]) {
    await page.goto(route);
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  }
  await page.getByRole('button', { name: 'Mở menu điều hướng' }).click();
  const nav = page.getByRole('navigation', { name: 'Điều hướng chính' });
  await nav.getByText('Nghiên cứu', { exact: true }).click();
  await expect(nav.getByRole('link', { name: 'Workflow (5 luồng)' })).toBeVisible();
});
