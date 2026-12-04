'use client';

import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { authClient } from '@/lib/auth-client';
import { formatAuthError, isRateLimited } from '@/lib/auth-errors';

/**
 * Asks for a reset link. Shows the same confirmation whether or not an account exists, so the
 * page never reveals which addresses are registered. Only a rate limit or a network failure gets
 * a different message, and neither depends on the address.
 */
export function ForgotPasswordForm() {
  const [email, setEmail] = useState('');
  const [submittedEmail, setSubmittedEmail] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);
    setIsPending(true);

    const normalizedEmail = email.trim().toLowerCase();
    try {
      const result = await authClient.requestPasswordReset({
        email: normalizedEmail,
        redirectTo: '/reset-password',
      });

      if (result.error && isRateLimited(result.error)) {
        setErrorMessage(formatAuthError(result.error, ''));
        return;
      }

      setSubmittedEmail(normalizedEmail);
    } catch {
      setErrorMessage('We could not reach Alias. Check your connection and try again.');
    } finally {
      setIsPending(false);
    }
  }

  return (
    <div className="card auth-card stack-lg">
      <div>
        <Link href="/login" className="btn btn-link">
          ← Back to sign in
        </Link>
      </div>

      <div className="stack-sm">
        <h1 className="title-md">Reset your password</h1>
        <p className="muted">
          Enter your email address and we will send you a link to choose a new password.
        </p>
      </div>

      {submittedEmail ? (
        <div className="banner banner-success stack-sm" role="status">
          <strong>Check your email</strong>
          <span>
            If an account exists for <span className="mono">{submittedEmail}</span>, we sent a link
            to reset its password. The link works once and expires in one hour.
          </span>
          <span className="small">Didn&apos;t get it? Check your spam folder.</span>
        </div>
      ) : (
        <form className="stack-md" onSubmit={handleSubmit}>
          {errorMessage ? (
            <div className="banner banner-error" role="alert">
              {errorMessage}
            </div>
          ) : null}

          <div className="field">
            <label className="label" htmlFor="forgot-email">
              Email address
            </label>
            <input
              id="forgot-email"
              name="email"
              type="email"
              className="input"
              required
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>

          <button type="submit" className="btn btn-primary" disabled={isPending}>
            {isPending ? 'Sending…' : 'Send reset link'}
          </button>
        </form>
      )}

      <p className="muted small">
        Remembered it?{' '}
        <Link href="/login" style={{ textDecoration: 'underline' }}>
          Sign in
        </Link>
      </p>
    </div>
  );
}
