import { NextResponse, type NextRequest } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import type { Database } from '@/lib/database.types';
import { bindTeacherToUser } from '@/lib/auth-bind';

/**
 * 邀請信 / 重設密碼連結的回呼：
 * - PKCE：?code=...            → exchangeCodeForSession
 * - Token hash：?token_hash&type → verifyOtp
 * - 若 token 放在 URL # 片段（implicit），伺服器看不到，直接轉往 next，由頁面端解析
 * 成功後綁定 teachers.auth_user_id（邀請開通 / 忘記密碼共用），並導向 next（預設 /auth/setup-password）。
 * teachers.status 由 /api/auth/bind 在設定密碼完成後轉為 active。
 */
export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);
  const next = searchParams.get('next');
  const safeNext = next && next.startsWith('/') && !next.startsWith('//') ? next : '/auth/setup-password';
  const code = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const type = searchParams.get('type') as EmailOtpType | null;

  // 連結過期 / 已使用：Supabase 會帶 error 參數回來
  if (searchParams.get('error') || searchParams.get('error_code')) {
    const reason = searchParams.get('error_code') ?? searchParams.get('error') ?? '';
    return NextResponse.redirect(`${origin}/login?error=link_invalid&reason=${encodeURIComponent(reason)}`);
  }
  if (!code && !(tokenHash && type)) return NextResponse.redirect(`${origin}${safeNext}`);

  // Session cookie 必須直接寫在回傳的 NextResponse.redirect 上，否則重導向會遺失 cookie
  const pending: { name: string; value: string; options?: Parameters<NextResponse['cookies']['set']>[2] }[] = [];
  const redirectTo = (path: string) => {
    const res = NextResponse.redirect(`${origin}${path}`);
    pending.forEach(({ name, value, options }) => res.cookies.set(name, value, options));
    return res;
  };

  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (cookiesToSet) => {
          cookiesToSet.forEach((c) => pending.push(c));
        },
      },
    },
  );

  const { error } = code
    ? await supabase.auth.exchangeCodeForSession(code)
    : await supabase.auth.verifyOtp({ type: type!, token_hash: tokenHash! });
  if (error) return redirectTo(`/login?error=link_invalid&reason=${encodeURIComponent(error.code ?? error.message)}`);

  const { data: { user } } = await supabase.auth.getUser();
  if (user) {
    const teacher = await bindTeacherToUser(user);
    if (!teacher || teacher.status === 'archived') {
      await supabase.auth.signOut();
      return redirectTo(`/login?error=${teacher ? 'archived' : 'no_profile'}`);
    }
  }
  return redirectTo(safeNext);
}
