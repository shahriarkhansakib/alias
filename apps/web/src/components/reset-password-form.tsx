'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useState } from 'react';
import { authClient } from '@/lib/auth-client';
import { formatAuthError } from '@/lib/auth-errors';
import { PasswordInput } from './password-input';

/** Better Auth's default minimum (`emailAndPassword.minPasswordLength`). */
const MIN_PASSWORD_LENGTH = 8;

interface ResetPasswordFormProps {
  /** The reset token from the link, or `null` when it is missing or Better Auth rejected it. */
  token: string | null;
}

function InvalidLink() {
  return (
    <div className="stack-md">
      <div className="banner banner-error" role="alert">
        This password reset link is invalid or has expired. Please request a new one.
      </div>
      <p className="muted small">
        Reloaded this page? The link in your email still works until it is used or expires: open it
        from the email again.
      </p>
      <Link href="/forgot-password" className="btn btn-primary">
        Request a new reset link
      </Link>
    </div>
  );
}

export function ResetPasswordForm({ token: initialToken }: ResetPasswordFormProps) {
  const router = useRouter();
  // Held in state so the address bar can drop it (below).
  const [token, setToken] = useState<string | null>(initialToken);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);

  // Take the token out of the address bar, so it does not stay in browser history,
  // autocomplete or a screenshot. Reloading the page afterwards shows the invalid-link state.
  useEffect(() => {
    if (window.location.search.length > 0) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setErrorMessage(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMessage('The passwords do not match.');
      return;
    }
    if (!token) {
      return;
    }

    setIsPending(true);
    try {
      const result = await authClient.resetPassword({ newPassword, token });

      if (result.error) {
        if (result.error.code === 'INVALID_TOKEN') {
          setToken(null);
          return;
        }
        setErrorMessage(formatAuthError(result.error, 'Unable to update your password.'));
        return;
      }

      router.push('/login?reset=success');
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
        <h1 className="title-md">Choose a new password</h1>
        <p className="muted">
          After the change, every device signed in to your account is signed out.
        </p>
      </div>

      {token ? (
        <form className="stack-md" onSubmit={handleSubmit} noValidate>
          {errorMessage ? (
            <div className="banner banner-error" role="alert">
              {errorMessage}
            </div>
          ) : null}

          <div className="field">
            <label className="label" htmlFor="reset-new-password">
              New password
            </label>
            <PasswordInput
              id="reset-new-password"
              name="newPassword"
              required
              minLength={MIN_PASSWORD_LENGTH}
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
          </div>

          <div className="field">
            <label className="label" htmlFor="reset-confirm-password">
              Confirm new password
            </label>
            <PasswordInput
              id="reset-confirm-password"
              name="confirmPassword"
              required
              minLength={MIN_PASSWORD_LENGTH}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
            />
          </div>

          <button type="submit" className="btn btn-primary" disabled={isPending}>
            {isPending ? 'Updating…' : 'Update password'}
          </button>
        </form>
      ) : (
        <InvalidLink />
      )}
    </div>
  );
}
