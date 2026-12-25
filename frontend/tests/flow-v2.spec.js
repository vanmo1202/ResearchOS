import { test, expect } from './auth-fixture';

test('Dashboard links to research, evidence, reports and automation without separate collection navigation', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Chào mừng trở lại/, level: 1 })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Điều hướng chính' });
  await nav.getByText('Nghiên cứu', { exact: true }).click();
  await expect(nav.getByRole('link', { name: 'Phân tích bằng chứng', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Báo cáo', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Tìm kiếm & Thu thập', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Tự động hóa (n8n)', exact: true })).toBeVisible();
});

test('Unknown research and unknown run both report the missing resource', async ({ page }) => {
  const missingResearch = page.waitForResponse((response) =>
    response.url().endsWith('/api/research/new'),
  );
  await page.goto('/research/new');
  expect((await missingResearch).status()).toBe(404);
  await expect(page.getByRole('alert')).toContainText('Resource not found');
  const missingRun = page.waitForResponse((response) =>
    response.url().endsWith('/runs/example/progress'),
  );
  await page.goto('/research/example/runs/example');
  expect((await missingRun).status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Tiến trình nghiên cứu' })).toBeVisible();
  await expect(page.getByRole('alert').first()).toContainText('Resource not found');
});
