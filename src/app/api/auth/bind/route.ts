import { NextResponse } from 'next/server';
import { createServerSupabase, createAdminSupabase } from '@/lib/supabase-server';
import { bindTeacherToUser } from '@/lib/auth-bind';

/** 設定密碼完成後（含 implicit hash 流程）由前端呼叫：綁定 auth.uid() 並將老師狀態開通為 active。 */
export async function POST() {
  const supabase = await createServerSupabase();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: '尚未登入' }, { status: 401 });

  const teacher = await bindTeacherToUser(user);
  if (!teacher) return NextResponse.json({ error: '找不到對應的老師資料，請聯繫管理員' }, { status: 404 });
  if (teacher.status === 'archived') {
    await supabase.auth.signOut();
    return NextResponse.json({ error: '此帳號已停用，請聯繫管理員' }, { status: 403 });
  }
  if (teacher.status !== 'active') {
    const { error } = await createAdminSupabase().from('teachers').update({ status: 'active' }).eq('id', teacher.id);
    if (error) return NextResponse.json({ error: `開通失敗：${error.message}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
