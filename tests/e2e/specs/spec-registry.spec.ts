import { expect, test } from '@playwright/test';

const APP = 'http://localhost:3000';

/**
 * F5.1 Spec registry — unprovisioned baseline (§8.6). Category/unit creation,
 * the admin-only write boundary, and uniqueness run as DB probes in
 * tests/db/spec-registry.test.ts until the provisioned-E2E environment lands;
 * here we assert the Settings surface renders its first-run frame without a 500.
 */
test.describe('spec registry settings', () => {
  test('the registry surface renders the unprovisioned baseline', async ({ page }) => {
    const response = await page.goto(`${APP}/settings/spec-registry`);
    expect(response?.status()).toBeLessThan(500);
    await expect(page.getByRole('heading', { name: 'Spec registry' })).toBeVisible();
    await expect(page.getByText(/once the environment is provisioned/i)).toBeVisible();
  });
});
