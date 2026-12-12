// §4.2 邀請 API 重複邀請（會寄信）。用法：INVITE_TO=<自己控制的信箱> node scripts/ui-e2e/invite-duplicate.mjs
import { svc, sessionCookies, BASE } from './lib.mjs';
const to = process.env.INVITE_TO; if (!to) throw new Error('請以 INVITE_TO 指定收件信箱');
const cookie = (await sessionCookies('daisy')).map((c) => `${c.name}=${c.value}`).join('; ');
const invite = async () => { const r = await fetch(BASE + '/api/teachers/invite', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ email: to, name: '測試-邀請信', colorId: 'teal' }) }); return [r.status, await r.json().catch(() => null)]; };
const row = async () => (await svc.from('teachers').select('id,role,status,auth_user_id').ilike('email', to).maybeSingle()).data;
const pre = await row(); console.log('寄信前已有此信箱的老師資料：', !!pre); if (pre) process.exit(1);
try {
  console.log('第 1 次', await invite(), await row());
  console.log('第 2 次（重複，仍 invited）', await invite(), await row());
  const t = await row(); await svc.from('teachers').update({ status: 'archived' }).eq('id', t.id);
  console.log('封存後再邀請', await invite(), await row());
} finally {
  const t = await row();
  if (t) { await svc.from('notifications').delete().eq('recipient_id', t.id); const d = await svc.from('teachers').delete().eq('id', t.id); console.log('刪除老師資料', d.error?.message ?? 'ok'); if (t.auth_user_id) console.log('刪除 auth 帳號', (await svc.auth.admin.deleteUser(t.auth_user_id)).error?.message ?? 'ok'); }
}
