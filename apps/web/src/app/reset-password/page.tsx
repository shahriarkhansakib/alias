import { ResetPasswordForm } from '@/components/reset-password-form';
import { firstParam, type PageSearchParams } from '@/lib/search-params';

export const dynamic = 'force-dynamic';

/**
 * Better Auth's reset link redirects here with `?token=…`, or with `?error=INVALID_TOKEN` when the
 * token is unknown or expired. Reachable while signed in: the link may be opened in a browser that
 * already has a session.
 */
export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: PageSearchParams;
}) {
  const params = await searchParams;
  const token = firstParam(params, 'error') ? null : firstParam(params, 'token');

  return (
    <div className="page-shell">
      <main className="center-main">
        <ResetPasswordForm token={token} />
      </main>
    </div>
  );
}
