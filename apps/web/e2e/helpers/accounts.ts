import { expect, type Page } from '@playwright/test';
import { waitForVerificationLink } from './mailpit';

/** A unique address per test, so suites need no database reset. */
export function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
}

/** Fills in and submits the register form; leaves the page on "Check your email". */
export async function registerAccount(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/register');
  await page.getByLabel('Full name').fill('Recovery E2E');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Check your email')).toBeVisible();
}

/** Registers, opens the verification link from Mailpit, then signs out (clears cookies). */
export async function createVerifiedAccount(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  await registerAccount(page, email, password);
  await page.goto(await waitForVerificationLink(email));
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.context().clearCookies();
}

/** Submits the login form with the given credentials. */
export async function submitLogin(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** Answers every request to `urlGlob` with a 429, as the API's rate limiter would. */
export async function rateLimit(page: Page, urlGlob: string): Promise<void> {
  await page.route(urlGlob, (route) =>
    route.fulfill({
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ message: 'Too many requests. Please try again later.' }),
    }),
  );
}
