import { redirect } from 'next/navigation';
import { ForgotPasswordForm } from '@/components/forgot-password-form';
import { getServerAccessContext } from '@/lib/server-api';

export const dynamic = 'force-dynamic';

export default async function ForgotPasswordPage() {
  const accessContext = await getServerAccessContext();
  if (accessContext) {
    redirect(accessContext.principalType === 'admin' ? '/admin' : '/dashboard');
  }

  return (
    <div className="page-shell">
      <main className="center-main">
        <ForgotPasswordForm />
      </main>
    </div>
  );
}
