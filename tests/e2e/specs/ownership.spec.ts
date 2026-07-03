import { expect, test } from '@playwright/test';

const APP = 'http://localhost:3000';

/**
 * G6.3 Domain ownership — unprovisioned baseline (§8.6). The admin matrix CRUD,
 * upsert-singularity, and RLS run as DB probes in tests/db/domain-ownership.test.ts
 * until the provisioned-E2E environment lands; here we assert the Settings
 * surface renders its first-run frame without a 500.
 */
test.describe('domain ownership settings', () => {
  test('the matrix surface renders the unprovisioned baseline', async ({ page }) => {
    const response = await page.goto(`${APP}/settings/ownership`);
    expect(response?.status()).toBeLessThan(500);
    await expect(page.getByRole('heading', { name: 'Domain ownership' })).toBeVisible();
    await expect(page.getByText(/once the environment is provisioned/i)).toBeVisible();
  });
});
