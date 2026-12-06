import type { User } from '@supabase/supabase-js';
import { createAdminSupabase } from './supabase-server';
import type { TeacherRow } from './database.types';

/** ilike 精確比對（不分大小寫）：跳脫 % _ \ 萬用字元，避免 Email 中的底線誤配其他帳號 */
export const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * 將登入者的 auth.uid() 綁定到 public.teachers.auth_user_id（以 Email 對應，僅綁定尚未綁定者）。
 * 使用 service role（尚未綁定前，老師本人沒有更新自己資料列的權限）。僅限伺服器端。
 * 回傳對應的 teachers 資料列；找不到則為 null。
 */
export async function bindTeacherToUser(user: User): Promise<TeacherRow | null> {
  const admin = createAdminSupabase();

  const { data: bound } = await admin.from('teachers').select('*').eq('auth_user_id', user.id).maybeSingle();
  if (bound) return bound;

  const email = user.email?.toLowerCase();
  if (!email) return null;

  const { data: byEmail } = await admin.from('teachers').select('*').ilike('email', escapeLike(email)).maybeSingle();
  if (!byEmail || byEmail.auth_user_id) return null;

  const { data: updated } = await admin
    .from('teachers')
    .update({ auth_user_id: user.id })
    .eq('id', byEmail.id)
    .is('auth_user_id', null)
    .select('*')
    .single();
  return updated ?? null;
}
