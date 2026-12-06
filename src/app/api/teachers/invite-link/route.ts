import { NextResponse } from 'next/server';
import { createAdminSupabase, createServerSupabase } from '@/lib/supabase-server';

/** 已建立帳號（seed）老師的初始密碼；可用環境變數 TEACHER_INITIAL_PASSWORD 覆寫，需與 seed 時使用的密碼一致 */
const INITIAL_PASSWORD = process.env.TEACHER_INITIAL_PASSWORD ?? 'ChangeMe!2026';

/**
 * 管理員取得「可直接傳給老師」的內容，不寄信、不受信件額度限制。
 * Body: { teacherId, mode?: 'reset' }
 * - 老師尚未開通（invited）→ 回傳設定密碼連結（link）
 * - mode='reset'（忘記密碼）→ 不論是否開通，一律回傳重設密碼連結
 * - 老師已開通（active）  → 回傳含登入網址 / Email / 初始密碼 / 修改提醒的訊息（message）
 */
export async function POST(request: Request) {
  const supabase = await createServerSupabase();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: '尚未登入' }, { status: 401 });

  const admin = createAdminSupabase();
  const { data: me } = await admin.from('teachers').select('id, role, status').eq('auth_user_id', user.id).maybeSingle();
  if (!me || me.role !== 'admin' || me.status !== 'active') {
    return NextResponse.json({ error: '僅管理員可產生邀請連結' }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const teacherId = String(body?.teacherId ?? '');
  const { data: t } = await admin.from('teachers').select('id, name, email, status, auth_user_id').eq('id', teacherId).maybeSingle();
  if (!t) return NextResponse.json({ error: '找不到該老師' }, { status: 404 });
  if (t.status === 'archived') return NextResponse.json({ error: '此老師已停用' }, { status: 409 });
  if (!t.email) return NextResponse.json({ error: '尚未填寫 Email' }, { status: 400 });

  const origin = process.env.NEXT_PUBLIC_SITE_URL ?? new URL(request.url).origin;

  const reset = body?.mode === 'reset';

  if (t.status === 'active' && !reset) {
    const message =
      `${t.name} 老師你好，InLove Pilates 排課系統已開通：\n` +
      `登入網址：${origin}/login\n` +
      `帳號（Email）：${t.email}\n` +
      `初始密碼：${INITIAL_PASSWORD}\n` +
      `登入後請先到 ${origin}/auth/setup-password 修改成你自己的密碼。`;
    return NextResponse.json({ ok: true, kind: 'password', message });
  }

  // 尚未開通：產生一次性連結（invite 會建立 auth 使用者；帳號已存在則改用 recovery）
  let linkType: 'invite' | 'recovery' = t.auth_user_id || reset ? 'recovery' : 'invite';
  let res = await admin.auth.admin.generateLink(
    linkType === 'invite'
      ? { type: 'invite', email: t.email, options: { data: { name: t.name } } }
      : { type: 'recovery', email: t.email },
  );
  if (res.error && linkType === 'invite') {
    linkType = 'recovery';
    res = await admin.auth.admin.generateLink({ type: 'recovery', email: t.email });
  }
  const props = res.data?.properties;
  if (res.error || !props?.hashed_token || !res.data.user) {
    return NextResponse.json({ error: `產生連結失敗：${res.error?.message ?? '未知錯誤'}` }, { status: 502 });
  }
  if (!t.auth_user_id) {
    await admin.from('teachers').update({ auth_user_id: res.data.user.id }).eq('id', t.id).is('auth_user_id', null);
  }

  // 先到 /auth/confirm 按「繼續」才驗證，避免 LINE / 信箱的連結預覽機器人把一次性連結先用掉
  const link = `${origin}/auth/confirm?token_hash=${encodeURIComponent(props.hashed_token)}&type=${linkType}`;
  const message = reset
    ? `${t.name} 老師你好，請點下方連結重新設定 InLove Pilates 排課系統的登入密碼（連結只能使用一次）：\n${link}`
    : `${t.name} 老師你好，請點下方連結設定 InLove Pilates 排課系統的登入密碼（連結只能使用一次）：\n${link}`;
  return NextResponse.json({ ok: true, kind: 'link', link, message });
}
