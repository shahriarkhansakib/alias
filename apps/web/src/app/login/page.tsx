import { redirect } from 'next/navigation';
import { LoginForm } from '@/components/login-form';
import { firstParam, type PageSearchParams } from '@/lib/search-params';
import { getServerAccessContext } from '@/lib/server-api';

export const dynamic = 'force-dynamic';

export default async function LoginPage({ searchParams }: { searchParams: PageSearchParams }) {
  const accessContext = await getServerAccessContext();
  if (accessContext) {
    redirect(accessContext.principalType === 'admin' ? '/admin' : '/dashboard');
  }

  const params = await searchParams;

  return (
    <div className="page-shell">
      <main className="center-main">
        <LoginForm
          oauthError={firstParam(params, 'error')}
          passwordWasReset={firstParam(params, 'reset') === 'success'}
        />
      </main>
    </div>
  );
}
