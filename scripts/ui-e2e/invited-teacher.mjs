// 第 5 輪 §2.3：邀請中老師被換成負責老師（用臨時「測試-邀請老師」，不碰真實的邀請中老師）
// 用法：PW_DIR=<playwright 資料夾> SHOT_DIR=<截圖資料夾> node scripts/ui-e2e/invited-teacher.mjs
import { chromium, newCtx, svc, asUser, BASE, ymd } from './lib.mjs';
const P = '測試-'; const out = [], fail = [];
const check = (n, c, x = '') => { out.push(`${c ? '✓' : '✗'} ${n} ${x}`); if (!c) fail.push(n + ' ' + x); };
const D = (await svc.from('teachers').select('id').eq('email', process.env.TEST_ADMIN_EMAIL).single()).data.id;
const admin = await asUser('daisy');
const rpc = async (fn, a) => { const r = await admin.rpc(fn, a); if (r.error) throw new Error(fn + ': ' + r.error.message); return r.data; };
const { data: prio } = await svc.from('priority_slots').select('weekday,hour');
const prioSet = new Set((prio ?? []).map((p) => `${p.weekday}-${p.hour}`));
let T = null;
for (const color of ['sky', 'teal', 'violet', 'lime', 'orange', 'cyan', 'indigo', 'pink', 'emerald', 'fuchsia']) {
  const r = await svc.from('teachers').insert({ name: P + '邀請老師', email: `e2e-invited-${Date.now()}@example.invalid`, role: 'teacher', color_id: color, status: 'invited' }).select('id').single();
  if (!r.error) { T = r.data.id; break; }
}
if (!T) throw new Error('無法建立臨時老師');
const sid = (await rpc('rpc_create_student', { p_name: P + '邀請換老師', p_initial_credits: 5, p_teacher_id: D })).student_id;
let d = 55; for (let n = 0; n < 2; d++) { const wd = new Date(ymd(d) + 'T00:00:00Z').getUTCDay(); if (prioSet.has(`${wd}-10`)) continue; await rpc('rpc_create_booking', { p_student_id: sid, p_starts_at: `${ymd(d)}T10:00:00+08:00`, p_lesson_type: '1v1', p_teacher_id: D }); n++; }
const b = await chromium.launch();
try {
  const ctx = await newCtx(b, 'daisy', { viewport: { width: 390, height: 780 } }); const p = await ctx.newPage(); const errs = [];
  p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  await p.goto(BASE + '/'); await p.getByText('學生管理').first().waitFor();
  await p.locator('button', { hasText: '學生管理' }).last().dispatchEvent('click'); await p.waitForTimeout(1200);
  await p.getByText(P + '邀請換老師').first().click(); await p.waitForTimeout(1200);
  const sel = p.locator('label[title^="點擊更換負責老師"] select');
  const opts = await sel.locator('option').allTextContents(); out.push('  負責老師選項：' + JSON.stringify(opts));
  check('2.3 下拉包含邀請中老師', opts.includes(P + '邀請老師'));
  await sel.selectOption({ label: P + '邀請老師' }); await p.waitForTimeout(800);
  const ctext = (await p.locator('body').innerText()).replace(/\n+/g, ' ');
  check('2.3 確認對話框列出轉移課堂', /尚未開課的預排共 2 堂/.test(ctext));
  await p.screenshot({ path: process.env.SHOT_DIR + '/m-invited-confirm.png' });
  await p.getByRole('button', { name: '確定' }).click(); await p.waitForTimeout(2000);
  const now = (await svc.from('students').select('assigned_teacher_id').eq('id', sid).single()).data.assigned_teacher_id;
  check('2.3 負責老師已換成邀請中老師', now === T);
  const bk = (await svc.from('bookings').select('teacher_id').eq('student_id', sid).eq('status', 'confirmed')).data;
  check('2.3 預排課堂一併轉移', bk.length === 2 && bk.every((x) => x.teacher_id === T));
  await p.screenshot({ path: process.env.SHOT_DIR + '/m-invited-after.png' });
  const hdr = (await p.locator('label[title^="點擊更換負責老師"]').innerText()).trim(); out.push('  學員頁老師標籤：' + hdr);
  const ns = (await svc.from('notifications').select('category,title,body,severity,recipient_id').eq('recipient_id', T)).data ?? [];
  out.push('  邀請中老師收到通知：' + JSON.stringify(ns.map((x) => [x.category, x.severity, x.title])));
  const nd = (await svc.from('notifications').select('category,title,severity').eq('recipient_id', D).gte('created_at', new Date(Date.now() - 120e3).toISOString())).data ?? [];
  out.push('  原老師（Daisy）近 2 分鐘通知：' + JSON.stringify(nd.map((x) => [x.category, x.severity, x.title])));
  check('2.3 邀請中老師有收到換老師通知', ns.length > 0);
  // 學員表上的老師標籤
  await p.goBack().catch(() => {}); await p.locator('button', { hasText: '學生管理' }).last().dispatchEvent('click'); await p.waitForTimeout(1000);
  out.push('  console 錯誤：' + JSON.stringify(errs)); check('2.3 流程 console 無紅字', errs.length === 0, JSON.stringify(errs).slice(0, 300));
  await ctx.close();
} catch (e) { fail.push('例外：' + e.message); out.push(e.stack); }
finally {
  await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('student_id', sid).in('status', ['confirmed', 'special_pending']);
  await svc.from('students').update({ status: 'archived', assigned_teacher_id: D }).eq('id', sid);
  const n = (await svc.from('notifications').select('id').eq('recipient_id', T)).data ?? []; const ids = n.map((x) => x.id);
  for (let i = 0; i < ids.length; i += 40) { await svc.from('notification_reads').delete().in('notification_id', ids.slice(i, i + 40)); await svc.from('notifications').delete().in('id', ids.slice(i, i + 40)); }
  await svc.from('bookings').update({ teacher_id: D }).eq('teacher_id', T);
  const del = await svc.from('teachers').delete().eq('id', T); out.push('刪除臨時老師：' + (del.error ? '失敗 ' + del.error.message : '成功'));
  for (const l of out) console.log(l); console.log('失敗：', fail); await b.close();
}
