/**
 * Plain-language messages for Better Auth errors. Every auth page goes through these functions,
 * so one wording is used everywhere. Ported from qrew1 `lib/auth-helpers.ts`, with one deliberate
 * difference: text from the URL (`error_description`) is never shown, because anyone can craft a
 * link to our login page with any text in it.
 */

/** The shape of `result.error` from the Better Auth client. */
export interface AuthClientError {
  readonly code?: string;
  readonly message?: string;
  readonly status?: number;
}

export const RATE_LIMIT_MESSAGE = 'Too many attempts. Please try again shortly.';

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: 'The email address or password is incorrect.',
  INVALID_PASSWORD: 'The password is incorrect.',
  EMAIL_NOT_VERIFIED: 'Your email address is not verified yet.',
  INVALID_TOKEN: 'This link is invalid or has expired. Please request a new one.',
  PASSWORD_TOO_SHORT: 'The password must be at least 8 characters.',
  PASSWORD_TOO_LONG: 'The password must be at most 128 characters.',
  USER_ALREADY_EXISTS: 'An account with this email address already exists.',
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: 'An account with this email address already exists.',
  INVALID_CODE: 'That code is not correct. Please try again.',
  INVALID_BACKUP_CODE: 'That backup code is not correct. Please try again.',
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: 'Too many wrong codes. Please sign in again.',
  INVALID_TWO_FACTOR_COOKIE: 'Your sign-in session expired. Please sign in again.',
  ACCOUNT_TEMPORARILY_LOCKED:
    'Too many wrong codes. Two-factor sign-in is locked for 15 minutes. Please try again later.',
};

/**
 * The message `messages` holds under `key` as its own property, else `undefined`. Never index a
 * map with a key from outside (`map[key]`): inherited keys such as `__proto__`, `constructor` or
 * `toString` return `Object.prototype` or a function, which `??` does not replace, and React
 * then throws or renders nothing.
 */
function ownMessage(messages: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(messages, key) ? messages[key] : undefined;
}

/**
 * Message for an error from the Better Auth client. A known code wins (the 2FA lockout is a 429
 * with its own wording); any other 429 is the rate limit; anything else is `fallback`.
 */
export function formatAuthError(
  error: AuthClientError | null | undefined,
  fallback: string,
): string {
  if (!error) {
    return fallback;
  }
  const byCode = error.code ? ownMessage(AUTH_ERROR_MESSAGES, error.code) : undefined;
  if (byCode) {
    return byCode;
  }
  if (error.status === 429) {
    return RATE_LIMIT_MESSAGE;
  }
  return fallback;
}

export function isRateLimited(error: AuthClientError | null | undefined): boolean {
  return error?.status === 429;
}

export function isEmailNotVerified(error: AuthClientError | null | undefined): boolean {
  return error?.code === 'EMAIL_NOT_VERIFIED';
}

/**
 * Codes Better Auth 1.7.26 puts in `?error=` on `/login`: from the sign-in's `errorCallbackURL`,
 * and from `onAPIError.errorURL` (set in the API) for callback and state failures.
 */
const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'Google sign-in was cancelled.',
  account_not_linked:
    'An account with this email already exists. Sign in with your password first, and make sure your email address is verified.',
  email_not_verified: 'Your Google email address is not verified. Verify it with Google first.',
  email_not_found: 'Google did not share an email address for this account.',
  email_does_not_match: 'This Google account uses a different email address.',
  account_already_linked_to_different_user: 'This Google account is linked to another user.',
  unable_to_link_account: 'We could not link this Google account. Please try again.',
  signup_disabled: 'New accounts cannot be created with Google right now.',
  state_not_found: 'Your Google sign-in took too long. Please try again.',
  state_mismatch: 'Your Google sign-in took too long. Please try again.',
  invalid_callback_request: 'Google sign-in could not be completed. Please try again.',
};

export const OAUTH_FALLBACK_MESSAGE = 'Google sign-in could not be completed. Please try again.';

/** Message for a `?error=` code on the login page, or `null` when there is none. */
export function formatOAuthError(errorCode: string | null | undefined): string | null {
  if (!errorCode) {
    return null;
  }
  return ownMessage(OAUTH_ERROR_MESSAGES, errorCode) ?? OAUTH_FALLBACK_MESSAGE;
}

/** `?error=` codes Better Auth adds to the verification link's callback. */
export function formatVerificationLinkError(errorCode: string): string {
  return errorCode === 'TOKEN_EXPIRED'
    ? 'This verification link has expired. Send yourself a new one below.'
    : 'This verification link is invalid or has been changed. Send yourself a new one below.';
}
