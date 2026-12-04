import { expect, test } from '@playwright/test';
import { rateLimit, registerAccount, submitLogin, uniqueEmail } from './helpers/accounts';
import { countMessagesTo, waitForVerificationLink } from './helpers/mailpit';

const PASSWORD = 'VerifyPassword123!';
const RATE_LIMIT_MESSAGE = 'Too many attempts. Please try again shortly.';
const INVALID_LINK_URL =
  '/api/auth/verify-email?token=not-a-real-token&callbackURL=%2Fverify-email';

test.describe('Email verification and sign-in errors', () => {
  test.describe('happy paths', () => {
    test('register → verification link → signed in', async ({ page }) => {
      const email = uniqueEmail('verify');
      await registerAccount(page, email, PASSWORD);

      await page.goto(await waitForVerificationLink(email));

      await expect(page).toHaveURL(/\/dashboard$/);
      await expect(page.getByTestId('dashboard-user-email')).toHaveText(email);
    });
  });

  test.describe('edge cases', () => {
    test('/verify-email without an error or a session says the email is verified', async ({
      page,
    }) => {
      await page.goto('/verify-email');
      await expect(page.getByRole('main').getByRole('status')).toHaveText(
        'Your email address is verified. Sign in to continue.',
      );
      await page.getByRole('main').getByRole('link', { name: 'Sign in', exact: true }).click();
      await expect(page).toHaveURL(/\/login$/);
    });

    test('/verify-email resend has a cooldown', async ({ page }) => {
      const email = uniqueEmail('verify-resend');
      await registerAccount(page, email, PASSWORD);
      await expect.poll(() => countMessagesTo(email)).toBe(1);

      await page.clock.install();
      await page.goto(INVALID_LINK_URL);
      await page.getByLabel('Email address').fill(email);
      const button = page.getByRole('button', { name: /^Send a new verification link/ });
      await button.click();

      await expect(page.getByRole('main').getByRole('status')).toHaveText(
        'We sent another link. It can take a minute to arrive.',
      );
      await expect.poll(() => countMessagesTo(email)).toBe(2);
      await expect(button).toBeDisabled();
      await expect(button).toHaveText('Send a new verification link (available in 30 s)');

      await page.clock.runFor(30_000);
      await expect(button).toBeEnabled();
      await expect(button).toHaveText('Send a new verification link');
    });

    test('login offers "Send verification email again" with a cooldown', async ({ page }) => {
      const email = uniqueEmail('verify-login');
      await registerAccount(page, email, PASSWORD);
      await expect.poll(() => countMessagesTo(email)).toBe(1);

      await page.clock.install();
      await page.goto('/login');
      await submitLogin(page, email, PASSWORD);

      await expect(page.getByRole('main').getByRole('alert')).toContainText(
        'Your email address is not verified yet.',
      );
      const button = page.getByRole('button', { name: /^Send verification email again/ });
      await expect(button).toBeEnabled();
      await button.click();

      await expect(page.getByRole('main').getByRole('status')).toHaveText(
        'We sent another link. It can take a minute to arrive.',
      );
      await expect.poll(() => countMessagesTo(email)).toBe(2);
      await expect(button).toHaveText('Send verification email again (available in 30 s)');
      await expect(button).toBeDisabled();

      await page.clock.runFor(30_000);
      await expect(button).toBeEnabled();
    });
  });

  test.describe('error cases', () => {
    test('an invalid verification link shows the failure and offers resend', async ({ page }) => {
      await page.goto(INVALID_LINK_URL);

      await expect(page).toHaveURL(/\/verify-email\?error=INVALID_TOKEN$/);
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'This verification link is invalid or has been changed. Send yourself a new one below.',
      );
      await expect(
        page.getByRole('button', { name: 'Send a new verification link' }),
      ).toBeVisible();
    });

    test('an expired verification link says so', async ({ page }) => {
      await page.goto('/verify-email?error=TOKEN_EXPIRED');
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'This verification link has expired. Send yourself a new one below.',
      );
    });

    test('Google ?error= values are shown in plain language', async ({ page }) => {
      await page.goto('/login?error=account_not_linked');
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'An account with this email already exists. Sign in with your password first, and make sure your email address is verified.',
      );

      await page.goto('/login?error=access_denied');
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'Google sign-in was cancelled.',
      );
    });

    test('a Google callback without state lands on login with a plain message', async ({
      page,
    }) => {
      await page.goto('/api/auth/callback/google?code=some-code');

      await expect(page).toHaveURL(/\/login\?error=state_not_found$/);
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'Your Google sign-in took too long. Please try again.',
      );
    });

    test('an unknown ?error= never shows text from the URL', async ({ page }) => {
      const injected = 'Your account is suspended, call +1 555 0100';
      await page.goto(`/login?error=whatever&error_description=${encodeURIComponent(injected)}`);

      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'Google sign-in could not be completed. Please try again.',
      );
      await expect(page.getByText(injected)).toHaveCount(0);
      await expect(page.getByText('whatever')).toHaveCount(0);
    });

    // Inherited object keys: a plain `map[key] ?? fallback` lookup returns Object.prototype or a
    // function for these, which crashed the page or rendered an empty banner.
    for (const inheritedKey of ['__proto__', 'constructor', 'toString']) {
      test(`?error=${inheritedKey} shows the generic message and the page still works`, async ({
        page,
      }) => {
        await page.goto(`/login?error=${inheritedKey}`);

        await expect(page.getByRole('main').getByRole('alert')).toHaveText(
          'Google sign-in could not be completed. Please try again.',
        );
        await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
      });
    }

    test('a 429 on sign-in shows the rate-limit message', async ({ page }) => {
      await rateLimit(page, '**/api/auth/sign-in/email');
      await page.goto('/login');
      await submitLogin(page, uniqueEmail('verify-429'), PASSWORD);

      await expect(page.getByRole('main').getByRole('alert')).toHaveText(RATE_LIMIT_MESSAGE);
    });

    test('a 429 on resend shows the rate-limit message', async ({ page }) => {
      await rateLimit(page, '**/api/auth/send-verification-email');
      await page.goto(INVALID_LINK_URL);
      await page.getByLabel('Email address').fill(uniqueEmail('verify-resend-429'));
      await page.getByRole('button', { name: 'Send a new verification link' }).click();

      await expect(
        page.getByRole('main').getByRole('alert').filter({ hasText: RATE_LIMIT_MESSAGE }),
      ).toBeVisible();
    });
  });
});
