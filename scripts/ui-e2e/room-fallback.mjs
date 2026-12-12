// 第 5 輪 §2.1/2.2：手機 390px 預約對話框「教室調度」提示 + 建立後 toast + 通知顯示
// 用法：PW_DIR=<playwright 資料夾> SHOT_DIR=<截圖資料夾> node scripts/ui-e2e/room-fallback.mjs
import { chromium, newCtx, svc, asUser, BASE, ymd } from './lib.mjs';
const P = '測試-';
const out = [], fail = [];
const check = (n, c, x = '') => { out.push(`${c ? '✓' : '✗'} ${n} ${x}`); if (!c) fail.push(n + ' ' + x); };
const T = (await svc.from('teachers').select('id').eq('email', process.env.TEST_TEST_EMAIL).single()).data.id;
const D = (await svc.from('teachers').select('id').eq('email', process.env.TEST_ADMIN_EMAIL).single()).data.id;
const admin = await asUser('daisy');
const rpc = async (fn, a) => { const r = await admin.rpc(fn, a); if (r.error) throw new Error(fn + ': ' + r.error.message); return r.data; };
const { data: prio } = await svc.from('priority_slots').select('weekday,hour');
const prioSet = new Set((prio ?? []).map((p) => `${p.weekday}-${p.hour}`));
let day = 50, hour = 10;
for (;; day++) { const wd = new Date(ymd(day) + 'T00:00:00Z').getUTCDay(); if (![...Array(3)].some((_, i) => prioSet.has(`${wd}-${hour + i}`))) break; }
const date = ymd(day), iso = (h) => `${date}T${String(h).padStart(2, '0')}:00:00+08:00`;
const mk = async (n, owner, rules) => (await rpc('rpc_create_student', { p_name: P + n, p_initial_credits: 5, p_teacher_id: owner, ...(rules ? { p_rules: rules, p_schedule_mode: 'fixed' } : {}) })).student_id;
const cleanup = async (ids) => {
  await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).in('student_id', ids).in('status', ['confirmed', 'special_pending']);
  await svc.from('students').update({ status: 'archived' }).in('id', ids);
};
const b = await chromium.launch(); const ids = [];
try {
  const a = await mk('調度甲', T); ids.push(a);
  const c = await mk('調度乙', D); ids.push(c);
  const first = await rpc('rpc_create_booking', { p_student_id: a, p_starts_at: iso(hour), p_lesson_type: '1v1', p_teacher_id: T, p_room: 'small' });
  out.push('先排 甲：' + JSON.stringify(first).slice(0, 160));
  const ctx = await newCtx(b, 'daisy', { viewport: { width: 390, height: 780 } });
  const p = await ctx.newPage(); const errs = [];
  p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  await p.goto(BASE + '/'); await p.waitForTimeout(2500);
  await p.locator('button[title="新增預約"]').click(); await p.waitForTimeout(500);
  const dlg = p.locator('[role=dialog]');
  const sel = dlg.locator('select');
  await sel.nth(0).selectOption({ label: 'Daisy' });
  const opts = await sel.nth(1).locator('option').evaluateAll((os) => os.map((o) => [o.value, o.textContent]));
  out.push('  學員選項：' + JSON.stringify(opts.map((o) => o[1])));
  const ov = opts.find((o) => o[1].includes('測試-調度乙'));
  if (!ov) throw new Error('學員下拉找不到 測試-調度乙');
  await sel.nth(1).selectOption(ov[0]);
  await dlg.locator('input[type=date]').fill(date);
  await sel.nth(2).selectOption(String(hour).padStart(2, '0')); await sel.nth(3).selectOption('00');
  await sel.nth(5).selectOption('1v1'); await sel.nth(4).selectOption('small');
  await p.waitForTimeout(600);
  const dtxt = (await dlg.innerText()).replace(/\n+/g, ' ');
  out.push('  對話框：' + dtxt);
  check('2.2 預約檢查卡片顯示改排提示', dtxt.includes('小教室該時段已滿，系統已自動為您改排至大教室'));
  const bb = await dlg.boundingBox(); check('2.1 手機：對話框在 390px 內', bb && bb.x >= 0 && bb.x + bb.width <= 390, JSON.stringify(bb));
  await p.screenshot({ path: process.env.SHOT_DIR + '/m-booking-hint.png' });
  await dlg.getByRole('button', { name: '確認預約' }).click();
  await dlg.waitFor({ state: 'detached', timeout: 15000 }).catch(() => {});
  await p.waitForTimeout(500);
  const toast = await p.locator('.fixed', { hasText: '自動為您改排' }).allInnerTexts().catch(() => []);
  const body = await p.locator('body').innerText();
  check('2.2 建立後對話框已關閉', (await p.locator('[role=dialog]').count()) === 0);
  check('2.2 建立後 toast 顯示改排訊息', body.includes('已自動為您改排至大教室'), toast.join('|'));
  await p.screenshot({ path: process.env.SHOT_DIR + '/m-booking-toast.png' });
  const bk = (await svc.from('bookings').select('room,teacher_id').eq('student_id', c).eq('status', 'confirmed')).data;
  check('2.2 實際排入大教室', bk?.length === 1 && bk[0].room === 'large', JSON.stringify(bk));

  // 固定時段自動預排：丙 固定時段同一 slot 小教室 → 應改排大教室 or 提示
  const rule = { frequency: 'weekly', weekday: new Date(date + 'T00:00:00Z').getUTCDay(), start_hour: hour + 2, start_min: 0, lesson_type: '1v1', room: 'small', start_date: date };
  const e1 = await mk('調度丙', T, [rule]); ids.push(e1); const e2 = await mk('調度丁', D, [rule]); ids.push(e2);
  const r1 = await rpc('rpc_auto_schedule_student', { p_student_id: e1, p_mode: 'restart' });
  const r2 = await rpc('rpc_auto_schedule_student', { p_student_id: e2, p_mode: 'restart' });
  out.push('  自動預排 丁 回傳鍵：' + Object.keys(r2).join(',') + ' notices=' + JSON.stringify(r2.room_notices ?? r2.notices ?? null).slice(0, 200));
  const rooms = async (sid) => ((await svc.from('bookings').select('room').eq('student_id', sid).eq('status', 'confirmed')).data ?? []).map((x) => x.room);
  const r1rooms = await rooms(e1), r2rooms = await rooms(e2);
  check('2.2 自動預排：丙全小教室、丁（同時段）全大教室', r1rooms.length > 0 && r1rooms.every((x) => x === 'small') && r2rooms.length > 0 && r2rooms.every((x) => x === 'large'), `丙${JSON.stringify([...new Set(r1rooms)])} 丁${JSON.stringify([...new Set(r2rooms)])}`);
  const nn = (await svc.from('notifications').select('category,title,body,recipient_id,metadata').gte('created_at', new Date(Date.now() - 600e3).toISOString())).data ?? [];
  const mine = nn.filter((x) => ids.includes(x.metadata?.student_id));
  out.push('  本次相關通知：' + JSON.stringify(mine.map((x) => [x.category, x.title, (x.body ?? '').slice(0, 60)])));
  // 自動預排結果彈窗：從學員詳情頁走一次（丁、restart）
  await p.goto(BASE + '/'); await p.waitForTimeout(1500);
  await p.close(); await ctx.close();
  out.push('  console 錯誤：' + JSON.stringify(errs));
  check('2.4 預約流程 console 無紅字', errs.length === 0, JSON.stringify(errs).slice(0, 300));
} catch (e) { fail.push('例外：' + e.message); out.push(e.stack); }
finally { await cleanup(ids); for (const l of out) console.log(l); console.log('失敗：', fail); await b.close(); }
