import { createBrowserClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from './database.types';

/**
 * 瀏覽器端 Supabase Client（Client Components 使用，單例）。
 * Server Actions / Route Handlers / Server Components 請改用 `./supabase-server`
 * （需要 next/headers，不能被 Client Component 引入，故獨立成檔）。
 */
export type TypedSupabaseClient = SupabaseClient<Database>;

let browserClient: TypedSupabaseClient | undefined;

export function createBrowserSupabase(): TypedSupabaseClient {
  if (!browserClient) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !anonKey) {
      throw new Error(
        '缺少 NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY，請參考 .env.example 設定 .env.local',
      );
    }
    browserClient = createBrowserClient<Database>(url, anonKey);
  }
  return browserClient;
}
