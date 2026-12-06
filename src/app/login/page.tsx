'use client';

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { createBrowserSupabase } from '@/lib/supabase';

const URL_ERRORS: Record<string, string> = {
  archived: '此帳號已停用，請聯繫管理員',
  no_profile: '找不到對應的老師資料，請聯繫管理員',
  link_invalid: '連結已失效或已使用過，請聯繫管理員重新寄送邀請信',
};

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(
    URL_ERRORS[params.get('error') ?? ''] ? `${URL_ERRORS[params.get('error')!]}${params.get('reason') ? `（錯誤代碼：${params.get('reason')}）` : ''}` : null,
  );
  const [info, setInfo] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);

  // 保險：邀請 / 重設連結若因 Redirect URL 未列入白名單而落到登入頁，
  // 把 URL # 片段中的 token 轉交給設定密碼頁，避免老師只看到登入表單
  useEffect(() => {
    const hash = window.location.hash;
    if (!hash) return;
    const h = new URLSearchParams(hash.replace(/^#/, ''));
    if (h.get('access_token') && h.get('refresh_token')) {
      window.location.replace(`/auth/setup-password${hash}`);
    } else if (h.get('error') || h.get('error_code')) {
      window.history.replaceState(null, '', window.location.pathname);
      setError(`${URL_ERRORS.link_invalid}（錯誤代碼：${h.get('error_code') ?? h.get('error')}）`);
    }
  }, []);

  // 忘記密碼：寄出重設連結，點擊後經 /auth/callback 建立 session 並導向設定密碼頁
  const onForgotPassword = async () => {
    setError(null);
    setInfo(null);
    if (!email.trim()) return setError('請先在上方輸入 Email，再點「忘記密碼？」');
    setResetting(true);
    const supabase = createBrowserSupabase();
    const { error: resetErr } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: `${window.location.origin}/auth/callback?next=/auth/setup-password`,
    });
    setResetting(false);
    if (resetErr) return setError(`寄送失敗：${resetErr.message}`);
    // 不透露該 Email 是否存在
    setInfo('若此 Email 已建立帳號，重設密碼連結已寄出，請至信箱查收。');
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setLoading(true);
    const supabase = createBrowserSupabase();
    const { data, error: authErr } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (authErr || !data.user) {
      setError('Email 或密碼錯誤，請再試一次');
      setLoading(false);
      return;
    }
    const { data: teacher } = await supabase
      .from('teachers')
      .select('status')
      .eq('auth_user_id', data.user.id)
      .maybeSingle();
    if (!teacher || teacher.status === 'archived') {
      await supabase.auth.signOut();
      setError(teacher ? '此帳號已停用，請聯繫管理員' : '找不到對應的老師資料，請聯繫管理員');
      setLoading(false);
      return;
    }
    router.replace('/');
    router.refresh();
  };

  return (
    <form onSubmit={onSubmit} className="w-full max-w-sm bg-white rounded-3xl shadow-xl border border-slate-100 p-7 space-y-5">
      <div className="text-center space-y-1">
        <h1 className="text-xl font-black text-slate-800 tracking-wide">InLove Pilates</h1>
        <p className="text-xs text-slate-400 font-bold">老師登入</p>
      </div>
      <label className="block text-xs font-bold text-slate-500">
        Email
        <input
          type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)}
          className="w-full border border-slate-200 rounded-xl p-3 mt-1 outline-none font-bold text-slate-800 focus:ring-1 focus:ring-rose-400 transition"
        />
      </label>
      <label className="block text-xs font-bold text-slate-500">
        密碼
        <input
          type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)}
          className="w-full border border-slate-200 rounded-xl p-3 mt-1 outline-none font-bold text-slate-800 focus:ring-1 focus:ring-rose-400 transition"
        />
      </label>
      {error && <p role="alert" className="text-xs font-bold text-rose-600 bg-rose-50 border border-rose-100 rounded-xl px-3 py-2">{error}</p>}
      {info && <p role="status" className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-xl px-3 py-2">{info}</p>}
      <button
        type="submit" disabled={loading}
        className="w-full bg-rose-500 hover:bg-rose-600 disabled:opacity-60 text-white font-black py-3 rounded-2xl flex items-center justify-center gap-2 transition active:scale-[0.98]"
      >
        {loading && <Loader2 className="w-4 h-4 animate-spin" />}
        {loading ? '登入中…' : '登入'}
      </button>
      <button
        type="button" onClick={onForgotPassword} disabled={resetting || loading}
        className="w-full text-xs font-bold text-slate-500 hover:text-rose-600 disabled:opacity-60 transition"
      >
        {resetting ? '寄送中…' : '忘記密碼？'}
      </button>
    </form>
  );
}

export default function LoginPage() {
  return (
    <div className="min-h-dvh flex items-center justify-center bg-slate-50 p-6">
      <Suspense>
        <LoginForm />
      </Suspense>
    </div>
  );
}
