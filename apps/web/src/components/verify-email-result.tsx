'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ResendVerificationButton } from './resend-verification-button';

interface VerifyEmailResultProps {
  /** Why the link failed, or `null` when it worked (or was already used by a verified account). */
  errorMessage: string | null;
}

export function VerifyEmailResult({ errorMessage }: VerifyEmailResultProps) {
  const [email, setEmail] = useState('');

  return (
    <div className="card auth-card stack-lg">
      <div>
        <Link href="/login" className="btn btn-link">
          ← Back to sign in
        </Link>
      </div>

      <div className="stack-sm">
        <h1 className="title-md">Verify your email address</h1>
      </div>

      {errorMessage ? (
        <div className="stack-md">
          <div className="banner banner-error" role="alert">
            {errorMessage}
          </div>

          <div className="field">
            <label className="label" htmlFor="verify-email-address">
              Email address
            </label>
            <input
              id="verify-email-address"
              name="email"
              type="email"
              className="input"
              required
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>

          <ResendVerificationButton
            email={email}
            startInCooldown={false}
            label="Send a new verification link"
          />
        </div>
      ) : (
        <div className="stack-md">
          <div className="banner banner-success" role="status">
            Your email address is verified. Sign in to continue.
          </div>
          <Link href="/login" className="btn btn-primary">
            Sign in
          </Link>
        </div>
      )}
    </div>
  );
}
