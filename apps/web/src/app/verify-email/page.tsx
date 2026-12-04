import { redirect } from 'next/navigation';
import { VerifyEmailResult } from '@/components/verify-email-result';
import { formatVerificationLinkError } from '@/lib/auth-errors';
import { firstParam, type PageSearchParams } from '@/lib/search-params';
import { getServerAccessContext } from '@/lib/server-api';

export const dynamic = 'force-dynamic';

/**
 * Where the verification link lands (`callbackURL`). Better Auth redirects here signed in after a
 * good link, or with `?error=INVALID_TOKEN | TOKEN_EXPIRED | USER_NOT_FOUND | INVALID_USER`.
 */
export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: PageSearchParams;
}) {
  const params = await searchParams;
  const errorCode = firstParam(params, 'error');

  if (!errorCode) {
    const accessContext = await getServerAccessContext();
    if (accessContext) {
      redirect(accessContext.principalType === 'admin' ? '/admin' : '/dashboard');
    }
  }

  return (
    <div className="page-shell">
      <main className="center-main">
        <VerifyEmailResult
          errorMessage={errorCode ? formatVerificationLinkError(errorCode) : null}
        />
      </main>
    </div>
  );
}
