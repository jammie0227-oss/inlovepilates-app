// 固定時段自動排課：同時段第二位 1v1 被改排大教室時，應跳出「教室調度」提示並列入結果彈窗
// 用法：PW_DIR=<playwright 資料夾> SHOT_DIR=<截圖資料夾> node scripts/ui-e2e/autoschedule-fallback.mjs
import { chromium, newCtx, svc, asUser, BASE, ymd } from './lib.mjs';
const P = '測試-'; const out = [], fail = [];
const check = (n, c, x = '') => { out.push(`${c ? '✓' : '✗'} ${n} ${x}`); if (!c) fail.push(n + ' ' + x); };
const T = (await svc.from('teachers').select('id').eq('email', process.env.TEST_TEST_EMAIL).single()).data.id;
const D = (await svc.from('teachers').select('id').eq('email', process.env.TEST_ADMIN_EMAIL).single()).data.id;
const admin = await asUser('daisy');
const rpc = async (fn, a) => { const r = await admin.rpc(fn, a); if (r.error) throw new Error(fn + ': ' + r.error.message); return r.data; };
const { data: prio } = await svc.from('priority_slots').select('weekday,hour');
const prioSet = new Set((prio ?? []).map((p) => `${p.weekday}-${p.hour}`));
let day = 30; const hour = 16;
for (;; day++) { const wd = new Date(ymd(day) + 'T00:00:00Z').getUTCDay(); if (!prioSet.has(`${wd}-${hour}`)) break; }
const date = ymd(day), wd = new Date(date + 'T00:00:00Z').getUTCDay();
const rule = { frequency: 'weekly', weekday: wd, start_hour: hour, start_min: 0, lesson_type: '1v1', room: 'small', start_date: date };
const mk = async (n, o) => (await rpc('rpc_create_student', { p_name: P + n, p_initial_credits: 2, p_teacher_id: o, p_rules: [rule], p_schedule_mode: 'fixed' })).student_id;
const ids = []; const b = await chromium.launch();
try {
  const e1 = await mk('固定甲', T), e2 = await mk('固定乙', D); ids.push(e1, e2);
  await rpc('rpc_auto_schedule_student', { p_student_id: e1, p_mode: 'restart' });
  const ctx = await newCtx(b, 'daisy', { viewport: { width: 390, height: 780 } }); const p = await ctx.newPage(); const errs = [];
  p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  await p.goto(BASE + '/'); await p.getByText('學生管理').first().waitFor();
  await p.locator('button', { hasText: '學生管理' }).last().dispatchEvent('click'); await p.waitForTimeout(1200);
  await p.getByText(P + '固定乙').first().click(); await p.waitForTimeout(1000);
  await p.getByRole('button', { name: /自動排課/ }).first().click(); await p.waitForTimeout(500);
  await p.getByRole('button', { name: /接續順延排課/ }).click(); await p.waitForTimeout(3000);
  const body = (await p.locator('body').innerText()).replace(/\n+/g, ' ');
  check('跳出「教室調度」提示', body.includes('教室調度') && body.includes('已自動改排至大教室'), body.match(/固定時段指定的教室[^。]{0,120}/)?.[0] ?? '');
  await p.screenshot({ path: process.env.SHOT_DIR + '/m-auto-alert.png' });
  await p.getByRole('button', { name: '確定' }).first().click().catch(() => {}); await p.waitForTimeout(800);
  const body2 = (await p.locator('body').innerText()).replace(/\n+/g, ' ');
  check('排課結果彈窗列出「因衝堂已自動改排」', body2.includes('因衝堂已自動改排至其他教室'));
  await p.screenshot({ path: process.env.SHOT_DIR + '/m-auto-result.png' });
  const rooms = ((await svc.from('bookings').select('room').eq('student_id', e2).eq('status', 'confirmed')).data ?? []).map((x) => x.room);
  check('乙實際排在大教室', rooms.length > 0 && rooms.every((r) => r === 'large'), JSON.stringify(rooms));
  check('console 無紅字', errs.length === 0, JSON.stringify(errs).slice(0, 300));
  await ctx.close();
} catch (e) { fail.push('例外：' + e.message); out.push(e.stack); }
finally {
  await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).in('student_id', ids).in('status', ['confirmed', 'special_pending']);
  await svc.from('students').update({ status: 'archived' }).in('id', ids);
  for (const l of out) console.log(l); console.log('失敗：', fail); await b.close();
}
