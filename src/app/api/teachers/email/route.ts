import { NextResponse } from 'next/server';
import { createAdminSupabase, createServerSupabase } from '@/lib/supabase-server';
import { escapeLike } from '@/lib/auth-bind';

/**
 * 管理員變更老師 Email：同時更新登入帳號（auth.users）與 teachers.email，密碼不變。
 * （資料庫 rpc_update_teacher 為避免兩邊不一致，會擋下已開通帳號的 Email 變更，故改由此 API 以 service role 處理。）
 * Body: { teacherId, email }
 */
export async function POST(request: Request) {
  const supabase = await createServerSupabase();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: '尚未登入' }, { status: 401 });

  const admin = createAdminSupabase();
  const { data: me } = await admin.from('teachers').select('id, role, status').eq('auth_user_id', user.id).maybeSingle();
  if (!me || me.role !== 'admin' || me.status !== 'active') {
    return NextResponse.json({ error: '僅管理員可變更老師 Email' }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const teacherId = String(body?.teacherId ?? '');
  const email = String(body?.email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return NextResponse.json({ error: 'Email 格式不正確' }, { status: 400 });

  const { data: t } = await admin.from('teachers').select('id, email, auth_user_id').eq('id', teacherId).maybeSingle();
  if (!t) return NextResponse.json({ error: '找不到該老師' }, { status: 404 });
  if (t.email?.toLowerCase() === email) return NextResponse.json({ ok: true, unchanged: true });

  const { data: dup } = await admin.from('teachers').select('id').ilike('email', escapeLike(email)).neq('id', t.id).maybeSingle();
  if (dup) return NextResponse.json({ error: '此 Email 已被其他老師使用' }, { status: 409 });

  if (t.auth_user_id) {
    const { error } = await admin.auth.admin.updateUserById(t.auth_user_id, { email, email_confirm: true });
    if (error) return NextResponse.json({ error: `更新登入帳號失敗：${error.message}` }, { status: 502 });
  }
  const { error: upErr } = await admin.from('teachers').update({ email }).eq('id', t.id);
  if (upErr) {
    // 還原登入帳號的 Email，避免兩邊不一致
    if (t.auth_user_id && t.email) await admin.auth.admin.updateUserById(t.auth_user_id, { email: t.email, email_confirm: true });
    return NextResponse.json({ error: `更新老師資料失敗：${upErr.message}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
