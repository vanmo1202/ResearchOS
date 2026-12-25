import { test, expect } from './auth-fixture';
test('Research chat needs no PDF or new plan; web citations persist and Internet can be disabled', async ({
  page,
  request,
}) => {
  const research = await request.post('http://localhost:4300/api/research', {
    data: {
      topic: 'Dijkstra shortest path algorithm',
      goal: 'Kiểm chứng cách tìm đường đi ngắn nhất',
    },
  });
  expect(research.status()).toBe(201);
  const {
    data: { requestId },
  } = await research.json();
  let plans = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/research')) plans++;
  });
  await page.goto(`/research/${requestId}/chat`);
  const webToggle = page.getByRole('checkbox', { name: 'Cho phép tìm nguồn web khi cần' });
  await expect(webToggle).toBeChecked();
  await page
    .getByLabel('Câu hỏi', { exact: true })
    .fill('Tìm nguồn web về Dijkstra shortest path algorithm');
  await page.getByRole('button', { name: 'Gửi câu hỏi', exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[^/?]+$/);
  const chatId = page.url().split('/').at(-1);
  const session = await request.get(`http://localhost:4300/api/chats/${chatId}`);
  expect((await session.json()).data.auto_research).toBe(1);
  await expect(page.getByText('Đã tìm Internet và kiểm tra nội dung nguồn.')).toBeVisible();
  await expect(
    page.getByText('Chế độ mô phỏng: đây không phải kết quả nghiên cứu Internet thật.'),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Mở nguồn', exact: true }).first()).toHaveAttribute(
    'href',
    /^https:\/\/example.com\/mock\//,
  );
  const messages = (
    await (await request.get(`http://localhost:4300/api/chats/${chatId}/messages`)).json()
  ).data;
  expect(messages.at(-1).research.usage.search_calls).toBeLessThanOrEqual(2);
  expect(messages.at(-1).research.usage.llm_calls).toBeLessThanOrEqual(3);
  await page.reload();
  await expect(page.getByRole('link', { name: 'Mở nguồn', exact: true }).first()).toBeVisible();
  await webToggle.click();
  await expect(webToggle).not.toBeChecked();
  await expect
    .poll(
      async () =>
        (await (await request.get(`http://localhost:4300/api/chats/${chatId}`)).json()).data
          .internet_enabled,
    )
    .toBe(0);
  await page
    .getByLabel('Câu hỏi', { exact: true })
    .fill('Tìm nguồn web mới nhất về Dijkstra shortest path algorithm');
  await page.getByRole('button', { name: 'Gửi câu hỏi', exact: true }).click();
  await expect(
    page.getByText('Internet đang tắt. Hãy cho phép tìm nguồn để kiểm chứng thông tin mới.'),
  ).toBeVisible();
  const latest = (
    await (await request.get(`http://localhost:4300/api/chats/${chatId}/messages`)).json()
  ).data.at(-1);
  expect(latest.research.searched).toBe(false);
  expect(latest.citations).toHaveLength(0);
  await page.reload();
  await expect(webToggle).not.toBeChecked();
  expect(plans).toBe(0);
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
  }
});
