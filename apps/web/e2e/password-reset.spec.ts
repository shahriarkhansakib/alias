import { expect, type Page, test } from '@playwright/test';
import {
  createVerifiedAccount,
  rateLimit,
  registerAccount,
  submitLogin,
  uniqueEmail,
} from './helpers/accounts';
import {
  countMessagesTo,
  waitForPasswordResetLink,
  waitForVerificationLink,
} from './helpers/mailpit';

const OLD_PASSWORD = 'OldPassword123!';
const NEW_PASSWORD = 'NewPassword456!';

async function requestReset(page: Page, email: string): Promise<void> {
  await page.goto('/forgot-password');
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', { name: 'Send reset link' }).click();
}

async function fillNewPassword(page: Page, password: string, confirmation: string): Promise<void> {
  await page.getByLabel('New password', { exact: true }).fill(password);
  await page.getByLabel('Confirm new password', { exact: true }).fill(confirmation);
  await page.getByRole('button', { name: 'Update password' }).click();
}

test.describe('Password reset', () => {
  test.describe('happy paths', () => {
    test('forgot → email → reset → sign in with the new password', async ({ page }) => {
      const email = uniqueEmail('reset');
      await createVerifiedAccount(page, email, OLD_PASSWORD);

      await requestReset(page, email);
      await expect(page.getByRole('main').getByRole('status')).toContainText(
        `If an account exists for ${email}`,
      );

      await page.goto(await waitForPasswordResetLink(email));
      await expect(page).toHaveURL(/\/reset-password/);
      await fillNewPassword(page, NEW_PASSWORD, NEW_PASSWORD);

      await expect(page).toHaveURL(/\/login\?reset=success$/);
      await expect(page.getByRole('main').getByRole('status')).toHaveText(
        'Password updated. Sign in with your new password.',
      );

      await submitLogin(page, email, OLD_PASSWORD);
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'The email address or password is incorrect.',
      );

      await submitLogin(page, email, NEW_PASSWORD);
      await expect(page).toHaveURL(/\/dashboard$/);
    });
  });

  test.describe('edge cases', () => {
    test('a signed-in user is sent from /forgot-password to their area', async ({ page }) => {
      const email = uniqueEmail('reset-signed-in');
      await registerAccount(page, email, OLD_PASSWORD);
      await page.goto(await waitForVerificationLink(email));
      await expect(page).toHaveURL(/\/dashboard$/);

      await page.goto('/forgot-password');
      await expect(page).toHaveURL(/\/dashboard$/);
    });

    test('login links to "Forgot password?"', async ({ page }) => {
      await page.goto('/login');
      await page.getByRole('link', { name: 'Forgot password?' }).click();
      await expect(page).toHaveURL(/\/forgot-password$/);
      await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
    });

    test('an unknown email gets the same confirmation and no email', async ({ page }) => {
      const email = uniqueEmail('reset-unknown');
      await requestReset(page, email);

      await expect(page.getByRole('main').getByRole('status')).toContainText(
        `If an account exists for ${email}`,
      );
      await expect(page.getByRole('main').getByRole('status')).toContainText(
        'we sent a link to reset its password',
      );
      // Give a reset email time to arrive, if one were sent.
      await page.waitForTimeout(1_500);
      expect(await countMessagesTo(email)).toBe(0);
    });

    test('a password and confirmation mismatch is blocked without a request', async ({ page }) => {
      let resetRequests = 0;
      await page.route('**/api/auth/reset-password', (route) => {
        resetRequests += 1;
        return route.continue();
      });

      await page.goto('/reset-password?token=not-checked-yet');
      await fillNewPassword(page, NEW_PASSWORD, `${NEW_PASSWORD}x`);

      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'The passwords do not match.',
      );
      expect(resetRequests).toBe(0);
    });

    test('the token is removed from the address bar after load', async ({ page }) => {
      await page.goto('/reset-password?token=some-reset-token');

      await expect(page.getByLabel('New password', { exact: true })).toBeVisible();
      await expect(page).toHaveURL(/\/reset-password$/);
      expect(page.url()).not.toContain('token=');
    });
  });

  test.describe('error cases', () => {
    test('a reused reset link shows the invalid-link message', async ({ page }) => {
      const email = uniqueEmail('reset-reuse');
      await createVerifiedAccount(page, email, OLD_PASSWORD);
      await requestReset(page, email);
      const resetLink = await waitForPasswordResetLink(email);

      await page.goto(resetLink);
      await fillNewPassword(page, NEW_PASSWORD, NEW_PASSWORD);
      await expect(page).toHaveURL(/\/login\?reset=success$/);

      await page.goto(resetLink);
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'This password reset link is invalid or has expired. Please request a new one.',
      );
      await page.getByRole('link', { name: 'Request a new reset link' }).click();
      await expect(page).toHaveURL(/\/forgot-password$/);
    });

    test('an invalid token is rejected when the new password is submitted', async ({ page }) => {
      await page.goto('/reset-password?token=this-token-does-not-exist');
      await fillNewPassword(page, NEW_PASSWORD, NEW_PASSWORD);

      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'This password reset link is invalid or has expired. Please request a new one.',
      );
      await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);
    });

    test('a link without a token shows the invalid-link message', async ({ page }) => {
      await page.goto('/reset-password');
      await expect(page.getByRole('main').getByRole('alert')).toContainText(
        'invalid or has expired',
      );
      await expect(page.getByRole('link', { name: 'Request a new reset link' })).toBeVisible();
    });

    test('a 429 shows the rate-limit message', async ({ page }) => {
      await rateLimit(page, '**/api/auth/request-password-reset');
      await requestReset(page, uniqueEmail('reset-429'));

      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'Too many attempts. Please try again shortly.',
      );
      await expect(page.getByRole('main').getByRole('status')).toHaveCount(0);
    });
  });
});
