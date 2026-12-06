import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import type { Database } from './database.types';

/**
 * 伺服器端 Supabase Client，僅可在 Server Actions / Route Handlers / Server Components 使用。
 * 以使用者 cookie 帶入登入身分，RLS 照常生效。
 */
export async function createServerSupabase() {
  const cookieStore = await cookies();
  return createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (cookiesToSet) => {
          try {
            cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
          } catch {
            // 在 Server Component 內無法寫 cookie；session 更新交由 middleware/proxy 處理
          }
        },
      },
    },
  );
}

/**
 * Service role client：繞過 RLS，只能用於受信任的伺服器端程式（例如邀請老師、排程維運）。
 * 絕不可引入 Client Component，SUPABASE_SERVICE_ROLE_KEY 不得加 NEXT_PUBLIC_ 前綴。
 */
export function createAdminSupabase() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('缺少 SUPABASE_SERVICE_ROLE_KEY');
  return createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}
