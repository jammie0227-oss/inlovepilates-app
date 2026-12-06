'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { createBrowserSupabase } from '@/lib/supabase';

export default function SetupPasswordPage() {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [email, setEmail] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 確認已有 session；若邀請連結把 token 放在 # 片段（implicit），在此建立 session
  useEffect(() => {
    const supabase = createBrowserSupabase();
    (async () => {
      const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const access_token = hash.get('access_token');
      const refresh_token = hash.get('refresh_token');
      if (access_token && refresh_token) {
        const { error: sessErr } = await supabase.auth.setSession({ access_token, refresh_token });
        if (sessErr) return setInvalid(true);
        window.history.replaceState(null, '', window.location.pathname);
      }
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) setInvalid(true);
      else {
        setEmail(session.user.email ?? '');
        setReady(true);
      }
    })();
  }, []);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 8) return setError('密碼至少需要 8 個字元');
    if (password !== confirm) return setError('兩次輸入的密碼不一致');
    setLoading(true);
    const supabase = createBrowserSupabase();
    const { error: updErr } = await supabase.auth.updateUser({ password });
    if (updErr) {
      setError(`設定密碼失敗：${updErr.message}`);
      return setLoading(false);
    }
    const res = await fetch('/api/auth/bind', { method: 'POST' });
    if (!res.ok) {
      await supabase.auth.signOut();
      return router.replace(`/login?error=${res.status === 403 ? 'archived' : 'no_profile'}`);
    }
    router.replace('/');
    router.refresh();
  };

  return (
    <div className="min-h-dvh flex items-center justify-center bg-slate-50 p-6">
      {invalid ? (
        <div className="w-full max-w-sm bg-white rounded-3xl shadow-xl border border-slate-100 p-7 text-center space-y-4">
          <p role="alert" className="text-sm font-bold text-rose-600">驗證連結已失效或過期，請重新發送邀請信或重設密碼連結</p>
          <a href="/login" className="inline-block text-xs font-black text-rose-500 underline">回到登入頁</a>
        </div>
      ) : !ready ? (
        <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
      ) : (
        <form onSubmit={onSubmit} className="w-full max-w-sm bg-white rounded-3xl shadow-xl border border-slate-100 p-7 space-y-5">
          <div className="text-center space-y-1">
            <h1 className="text-xl font-black text-slate-800">設定登入密碼</h1>
            <p className="text-xs text-slate-400 font-bold">請設定新的登入密碼</p>
          </div>
          <label className="block text-xs font-bold text-slate-500">
            Email
            <input type="email" readOnly value={email} autoComplete="username"
              className="w-full border border-slate-200 bg-slate-50 rounded-xl p-3 mt-1 outline-none font-bold text-slate-500" />
          </label>
          <label className="block text-xs font-bold text-slate-500">
            新密碼（至少 8 字元）
            <input type="password" required autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)}
              className="w-full border border-slate-200 rounded-xl p-3 mt-1 outline-none font-bold text-slate-800 focus:ring-1 focus:ring-rose-400 transition" />
          </label>
          <label className="block text-xs font-bold text-slate-500">
            再次輸入密碼
            <input type="password" required autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)}
              className="w-full border border-slate-200 rounded-xl p-3 mt-1 outline-none font-bold text-slate-800 focus:ring-1 focus:ring-rose-400 transition" />
          </label>
          {error && <p role="alert" className="text-xs font-bold text-rose-600 bg-rose-50 border border-rose-100 rounded-xl px-3 py-2">{error}</p>}
          <button type="submit" disabled={loading}
            className="w-full bg-rose-500 hover:bg-rose-600 disabled:opacity-60 text-white font-black py-3 rounded-2xl flex items-center justify-center gap-2 transition active:scale-[0.98]">
            {loading && <Loader2 className="w-4 h-4 animate-spin" />}
            {loading ? '儲存中…' : '儲存並進入系統'}
          </button>
        </form>
      )}
    </div>
  );
}
