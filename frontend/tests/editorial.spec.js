import { test, expect } from './auth-fixture';
for (const width of [375, 390, 768, 1024, 1440])
  test(`Editorial shell and real dashboard at ${width}px`, async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const result = await request.post('http://localhost:4300/api/research', {
      data: { topic: 'Nghiên cứu từ dữ liệu thật', goal: 'Kiểm tra giao diện với PostgreSQL' },
    });
    expect(result.status()).toBe(201);
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Chào mừng trở lại');
    await expect(page.getByRole('heading', { name: 'Nghiên cứu gần đây' })).toBeVisible();
    await expect(page.locator('.studio-metric').first().locator('strong')).toHaveText('1');
    await expect(page.locator('.ref-recent-list')).toContainText('Nghiên cứu từ dữ liệu thật');
    await expect(page.locator('.ref-workflows-panel article')).toHaveCount(5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await expect(page.locator('.ref-hero')).toHaveCSS('background-image', /linear-gradient/);
    if (width <= 900) {
      const toggle = page.locator('.ro-topnav-toggle');
      await toggle.click();
      await expect(page.getByRole('navigation', { name: 'Điều hướng chính' })).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: 'Trang chủ', exact: true })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    }
    const account = page.getByLabel('Menu tài khoản');
    await account.click();
    await expect(page.locator('.account-menu')).toHaveAttribute('open', '');
    await page.keyboard.press('Escape');
    await expect(page.locator('.account-menu')).not.toHaveAttribute('open', '');
    await expect(account).toBeFocused();
    await page.keyboard.press('Control+k');
    await expect(
      page.getByRole('searchbox', { name: 'Tìm kiếm nghiên cứu hoặc PDF' }),
    ).toBeFocused();
    await page.keyboard.press('Escape');
    await page.screenshot({
      path: testInfo.outputPath(`researchos-editorial-dashboard-${width}.png`),
      fullPage: true,
      animations: 'disabled',
    });
  });

for (const width of [375, 768, 1440])
  test(`Editorial pages retain real workflow and fit ${width}px`, async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width, height: 1000 });
    const created = await request.post('http://localhost:4300/api/research', {
      data: {
        topic: 'Kiểm chứng nguồn tri thức trong nghiên cứu học thuật',
        goal: 'Đánh giá tài liệu và xây dựng lập luận có dẫn chứng',
      },
    });
    expect(created.ok()).toBe(true);
    const { data } = await created.json();
    const id = data.requestId;
    for (const endpoint of ['search', 'analyze', 'report']) {
      const result = await request.post(`http://localhost:4300/api/research/${id}/${endpoint}`, {
        data: {},
      });
      expect(result.ok()).toBe(true);
    }
    const routes = [
      ['workflow', '/workflow-1'],
      ['research', `/research/${id}`],
      ['library', '/documents'],
      ['chat', `/research/${id}/chat`],
      ['memory', '/memories'],
      ['evidence', `/workflow-3/${id}`],
      ['report', `/workflow-4/${id}`],
      ['settings', '/settings'],
    ];
    for (const [name, path] of routes) {
      await page.goto(path);
      await expect(page.locator('main h1').first()).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${name} at ${width}px`,
      ).toBe(true);
      await page.screenshot({
        path: testInfo.outputPath(`researchos-editorial-${name}-${width}.png`),
        fullPage: true,
        animations: 'disabled',
      });
      if (name === 'report') {
        const toc = page.locator('.studio-report-toc');
        await expect(toc).toBeVisible();
        await toc.locator('summary').click();
        await toc.getByRole('link').first().click();
        expect(new URL(page.url()).hash).toContain('section-');
      }
    }
  });
