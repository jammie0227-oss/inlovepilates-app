import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

/**
 * 路由守衛 + Session 同步（Next 16 的 proxy，前身為 middleware）：
 * - 未登入造訪受保護頁面 → /login
 * - 已登入造訪 /login → /
 * - /auth/*（邀請回呼、設定密碼）與 /api/* 不在此重導（API 自行回 401/403）
 */
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (cookiesToSet) => {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    },
  );

  // getUser 會向 Auth 驗證並在需要時刷新 token
  const { data: { user } } = await supabase.auth.getUser();
  const { pathname } = request.nextUrl;

  const redirectTo = (path: string) => {
    const res = NextResponse.redirect(new URL(path, request.url));
    // 保留剛刷新的 session cookie
    response.cookies.getAll().forEach((c) => res.cookies.set(c));
    return res;
  };

  if (pathname.startsWith('/auth') || pathname.startsWith('/api')) return response;
  if (!user && pathname !== '/login') return redirectTo('/login');
  if (user && pathname === '/login') return redirectTo('/');
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)'],
};
