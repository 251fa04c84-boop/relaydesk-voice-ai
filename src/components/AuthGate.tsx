import { useState } from 'react';
import { Lock } from 'lucide-react';

interface AuthGateProps {
  setupRequired: boolean;
  usesEnvPassword: boolean;
  onAuthenticated: (token: string) => void;
}

export function AuthGate({ setupRequired, usesEnvPassword, onAuthenticated }: AuthGateProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (setupRequired) {
      if (password.trim().length < 10) {
        setError('Choose a password of at least 10 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = setupRequired ? '/api/auth/setup' : '/api/auth/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = (await res.json()) as { token?: string; error?: string };
      if (!res.ok || !data.token) {
        setError(data.error || 'Authentication failed.');
        return;
      }
      setPassword('');
      setConfirmPassword('');
      onAuthenticated(data.token);
    } catch {
      setError('Unable to reach the RelayDesk server.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F6F7F9] px-6 py-12">
      <div className="w-full max-w-[420px] overflow-hidden rounded-lg border border-[#E2E6EC] bg-white">
        <div className="border-b border-[#E2E6EC] bg-[#0F172A] px-6 py-6 text-white">
          <div className="font-display text-lg font-bold tracking-tight">RelayDesk</div>
          <p className="mt-1 text-xs text-slate-300">
            {setupRequired
              ? 'First-run operator setup'
              : 'Protected operator console'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-6">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#F2F4F7] text-[#0F172A]">
              <Lock className="h-4 w-4" />
            </div>
            <div>
              <h1 className="font-display text-base font-semibold text-[#0F172A]">
                {setupRequired ? 'Set Operator Password' : 'Operator Sign In'}
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-[#526071]">
                {setupRequired
                  ? 'Claim access to protect call transcripts, agent settings, and Twilio controls. For production deployments, set OPERATOR_PASSWORD in Settings > Secrets.'
                  : usesEnvPassword
                    ? 'Enter your configured operator password to unlock transcripts, agent tools, and live voice controls.'
                    : 'Enter your operator password to access the RelayDesk console.'}
              </p>
            </div>
          </div>

          <div>
            <label htmlFor="operator-password" className="block text-xs font-medium text-[#0F172A]">
              Operator Password
            </label>
            <input
              id="operator-password"
              type="password"
              required
              autoComplete={setupRequired ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={setupRequired ? 'Minimum 10 characters' : 'Enter password'}
              className="mt-1.5 min-h-[40px] w-full rounded-md border border-[#E2E6EC] bg-white px-3 text-sm text-[#0F172A] focus-visible:outline-2 focus-visible:outline-[#D92D41]"
            />
          </div>

          {setupRequired && (
            <div>
              <label htmlFor="operator-password-confirm" className="block text-xs font-medium text-[#0F172A]">
                Confirm Password
              </label>
              <input
                id="operator-password-confirm"
                type="password"
                required
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter password"
                className="mt-1.5 min-h-[40px] w-full rounded-md border border-[#E2E6EC] bg-white px-3 text-sm text-[#0F172A] focus-visible:outline-2 focus-visible:outline-[#D92D41]"
              />
            </div>
          )}

          {error && (
            <div className="rounded-md bg-[#FEF2F2] px-3 py-2 text-xs text-[#991B1B]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="min-h-[40px] w-full rounded-md bg-[#D92D41] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE1F33] disabled:opacity-50 transition-colors"
          >
            {submitting
              ? 'Verifying…'
              : setupRequired
                ? 'Save Password & Enter'
                : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
}
