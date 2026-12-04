'use client';

import { useEffect, useState } from 'react';
import { authClient } from '@/lib/auth-client';
import { formatAuthError, isRateLimited } from '@/lib/auth-errors';

/** Seconds before the button becomes available again, after sign-up and after each send. */
export const RESEND_COOLDOWN_SECONDS = 30;

/** Where the verification link sends the user; `/verify-email` shows its result. */
export const VERIFY_EMAIL_CALLBACK_URL = '/verify-email';

const SEND_FAILED_MESSAGE =
  'We could not send another link right now. Please try again in a moment.';

interface ResendVerificationButtonProps {
  email: string;
  /** True right after sign-up, when an email was just sent. */
  startInCooldown: boolean;
  label?: string;
}

type Note = { kind: 'sent' | 'failed'; text: string };

/**
 * Sends the verification email again through Better Auth, then waits out a cooldown. The API
 * answers the same for every address, so the "sent" note never reveals whether an account exists.
 */
export function ResendVerificationButton({
  email,
  startInCooldown,
  label = 'Send again',
}: ResendVerificationButtonProps) {
  // A deadline rather than a decrementing counter, so the countdown stays right even when the
  // browser throttles timers in a background tab.
  const [availableAt, setAvailableAt] = useState(() =>
    startInCooldown ? Date.now() + RESEND_COOLDOWN_SECONDS * 1000 : 0,
  );
  const [now, setNow] = useState(() => Date.now());
  const [isSending, setIsSending] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const secondsLeft = Math.max(0, Math.ceil((availableAt - now) / 1000));

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  async function handleResend() {
    setIsSending(true);
    setNote(null);
    try {
      const result = await authClient.sendVerificationEmail({
        email: email.trim().toLowerCase(),
        callbackURL: VERIFY_EMAIL_CALLBACK_URL,
      });
      if (result.error) {
        setNote({
          kind: 'failed',
          text: isRateLimited(result.error)
            ? formatAuthError(result.error, SEND_FAILED_MESSAGE)
            : SEND_FAILED_MESSAGE,
        });
      } else {
        setNote({ kind: 'sent', text: 'We sent another link. It can take a minute to arrive.' });
      }
    } catch {
      setNote({ kind: 'failed', text: SEND_FAILED_MESSAGE });
    } finally {
      setIsSending(false);
      setAvailableAt(Date.now() + RESEND_COOLDOWN_SECONDS * 1000);
      setNow(Date.now());
    }
  }

  return (
    <div className="stack-sm">
      <div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={handleResend}
          disabled={isSending || secondsLeft > 0 || email.trim().length === 0}
        >
          {isSending
            ? 'Sending…'
            : secondsLeft > 0
              ? `${label} (available in ${secondsLeft} s)`
              : label}
        </button>
      </div>
      {note ? (
        <span className="small" role={note.kind === 'sent' ? 'status' : 'alert'}>
          {note.text}
        </span>
      ) : null}
    </div>
  );
}
