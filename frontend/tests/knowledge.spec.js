import { test, expect } from './auth-fixture';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../backend/package.json', import.meta.url));
const PDFDocument = require('pdfkit');
const headers = {};
function pdf() {
  return new Promise((resolve) => {
    const p = new PDFDocument(),
      chunks = [];
    p.on('data', (c) => chunks.push(c));
    p.on('end', () => resolve(Buffer.concat(chunks)));
    p.text(
      'Grounded research citations require reliable document evidence and careful validation.',
    );
    p.end();
  });
}
test('real PDF upload/index/chat/citation/memory approval and mobile navigation', async ({
  page,
  request,
}) => {
  const created = await request.post('http://localhost:4300/api/research', {
    data: { topic: 'Grounded research', goal: 'Validate citations from PDF' },
  });
  const { data: plan } = await created.json();
  await page.goto('/documents');
  await page.getByLabel('Tải PDF', { exact: true }).setInputFiles({
    name: 'research-knowledge.pdf',
    mimeType: 'application/pdf',
    buffer: await pdf(),
  });
  await page.getByRole('button', { name: 'Tải tài liệu', exact: true }).click();
  await expect(page.getByText('Đã tải lên. Worker sẽ trích xuất và lập chỉ mục.')).toBeVisible();
  await page.getByRole('link', { name: 'research-knowledge.pdf', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Sẵn sàng' })).toBeVisible({
    timeout: 20000,
  });
  await page.getByLabel('Mã nghiên cứu', { exact: true }).fill(plan.requestId);
  await page.getByRole('button', { name: 'Gắn vào nghiên cứu', exact: true }).click();
  await expect(page.getByText('Đã gắn tài liệu vào nghiên cứu.')).toBeVisible();
  await page.getByRole('link', { name: 'Chat với nghiên cứu', exact: true }).last().click();
  await page.getByLabel('Câu hỏi', { exact: true }).fill('Explain grounded research citations');
  await page.getByRole('button', { name: 'Gửi câu hỏi', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/research/${plan.requestId}/chat/`));
  await expect(page.getByRole('link', { name: 'Mở PDF · Trang 1' })).toBeVisible();
  const citationUrl = await page
    .getByRole('link', { name: 'Mở PDF · Trang 1' })
    .getAttribute('href');
  await page.reload();
  await expect(page.getByRole('link', { name: 'Mở PDF · Trang 1' })).toBeVisible();
  const navigation = page.getByRole('navigation', { name: 'Điều hướng chính' });
  await navigation.getByText('Tri thức', { exact: true }).click();
  await navigation.getByRole('link', { name: 'Bộ nhớ (Memory)', exact: true }).click();
  await expect(page.locator('.memory-card').getByText('Chờ duyệt', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Cho phép đề xuất dùng ở nghiên cứu khác' }).check();
  await page.getByRole('button', { name: 'Phê duyệt', exact: true }).click();
  await page.getByRole('button', { name: 'Đã xác minh', exact: true }).click();
  await expect(
    page.locator('.memory-card').getByText('Đã xác minh', { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  for (const url of ['/documents', citationUrl, `/research/${plan.requestId}/chat`, '/memories']) {
    await page.goto(url);
    await expect(page.locator('main h1')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
  }
  await page.getByLabel('Menu tài khoản').click();
  await page.getByRole('button', { name: 'Đăng xuất', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Chào mừng trở lại' })).toBeVisible();
  const denied = await request.get('http://localhost:4300/api/documents');
  expect(denied.status()).toBe(401);
});
