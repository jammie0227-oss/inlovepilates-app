import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createAdminSupabase, createServerSupabase } from '@/lib/supabase-server';
import { escapeLike } from '@/lib/auth-bind';

/**
 * 管理員寄送老師邀請信：建立 / 更新 teachers 資料列 → auth.admin.inviteUserByEmail → 綁定 auth_user_id。
 * Body: { email, name, phone?, colorId? }
 */
export async function POST(request: Request) {
  const supabase = await createServerSupabase();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: '尚未登入' }, { status: 401 });

  const admin = createAdminSupabase();
  const { data: me } = await admin
    .from('teachers')
    .select('id, role, status')
    .eq('auth_user_id', user.id)
    .maybeSingle();
  if (!me || me.role !== 'admin' || me.status !== 'active') {
    return NextResponse.json({ error: '僅管理員可寄送邀請信' }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const email = String(body?.email ?? '').trim().toLowerCase();
  const name = String(body?.name ?? '').trim();
  const phone = body?.phone ? String(body.phone).trim() : null;
  const colorId = String(body?.colorId ?? 'sky');
  if (!name) return NextResponse.json({ error: '請提供老師姓名' }, { status: 400 });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: 'Email 格式不正確' }, { status: 400 });
  }

  const { data: existing } = await admin.from('teachers').select('id, auth_user_id, status').ilike('email', escapeLike(email)).maybeSingle();
  if (existing?.auth_user_id && existing.status === 'active') {
    return NextResponse.json({ error: '此老師帳號已開通，無需再次邀請' }, { status: 409 });
  }

  const { data: teacher, error: upErr } = await admin
    .from('teachers')
    .upsert(
      { name, email, phone, color_id: colorId, role: 'teacher', status: 'invited', created_by: me.id },
      { onConflict: 'email' },
    )
    .select('id')
    .single();
  if (upErr || !teacher) return NextResponse.json({ error: `建立老師資料失敗：${upErr?.message}` }, { status: 500 });

  const origin = process.env.NEXT_PUBLIC_SITE_URL ?? new URL(request.url).origin;
  const redirectTo = `${origin}/auth/callback?next=/auth/setup-password`;

  const rateLimitMsg = '寄信次數已達上限（Supabase 內建信件服務每小時僅能寄少數幾封），請稍後再試，或在 Supabase 設定自訂 SMTP';
  const mailError = (prefix: string, e: { message: string; code?: string; status?: number }) =>
    NextResponse.json(
      { error: e.code === 'over_email_send_rate_limit' || /rate limit/i.test(e.message) ? rateLimitMsg : `${prefix}：${e.message}` },
      { status: e.status === 429 || /rate limit/i.test(e.message) ? 429 : 502 },
    );

  // 已寄過邀請但尚未設定密碼：auth 帳號已存在。
  // 先重寄「邀請信」（未確認的帳號可重複邀請，老師收到的仍是邀請信）；若帳號已確認過，退回寄「重設密碼」信
  if (existing?.auth_user_id) {
    const { error: reinvErr } = await admin.auth.admin.inviteUserByEmail(email, { redirectTo, data: { name } });
    if (!reinvErr) return NextResponse.json({ ok: true, teacherId: teacher.id, resent: true });
    if (reinvErr.code === 'over_email_send_rate_limit' || /rate limit/i.test(reinvErr.message)) {
      return mailError('重寄邀請信失敗', reinvErr);
    }
    const mailer = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { error: resendErr } = await mailer.auth.resetPasswordForEmail(email, { redirectTo });
    if (resendErr) return mailError('重寄邀請信失敗', resendErr);
    return NextResponse.json({ ok: true, teacherId: teacher.id, resent: true });
  }

  const { data: invited, error: invErr } = await admin.auth.admin.inviteUserByEmail(email, {
    redirectTo,
    data: { name },
  });
  if (invErr || !invited.user) {
    return invErr ? mailError('寄送邀請信失敗', invErr) : NextResponse.json({ error: '寄送邀請信失敗：未知錯誤' }, { status: 502 });
  }

  const { error: bindErr } = await admin.from('teachers').update({ auth_user_id: invited.user.id }).eq('id', teacher.id);
  if (bindErr) return NextResponse.json({ error: `綁定帳號失敗：${bindErr.message}` }, { status: 500 });

  return NextResponse.json({ ok: true, teacherId: teacher.id });
}
