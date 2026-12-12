// 第 5 輪 §1：封存老師前提示改派（以臨時建立的「測試-封存老師」為對象，Daisy 操作；結束後刪除該老師）。
// 用法：PW_DIR=<playwright 安裝資料夾> node scripts/ui-e2e/archive-teacher.mjs   （需 npm run dev 在 localhost:3000）
import { chromium, newCtx, svc, asUser, BASE, ymd } from './lib.mjs';
const P = '測試-';
const out = []; const fail = [];
const check = (name, cond, extra = '') => { out.push(`${cond ? '✓' : '✗'} ${name} ${extra}`); if (!cond) fail.push(name + ' ' + extra); };
const TNAME = P + '封存老師';
let T = null;
for (const color of ['sky', 'teal', 'violet', 'lime', 'orange', 'cyan', 'indigo', 'pink', 'emerald', 'fuchsia']) {
  const r = await svc.from('teachers').insert({ name: TNAME, email: `e2e-archive-${Date.now()}@example.invalid`, role: 'teacher', color_id: color, status: 'active' }).select('id').single();
  if (!r.error) { T = r.data.id; break; }
}
if (!T) throw new Error('無法建立臨時老師');
const D = (await svc.from('teachers').select('id').eq('email', process.env.TEST_ADMIN_EMAIL).single()).data.id;
const { data: prio } = await svc.from('priority_slots').select('weekday,hour');
const prioSet = new Set((prio ?? []).map((p) => `${p.weekday}-${p.hour}`));
let nextDay = 40;
const slot = () => { const d = nextDay++; const wd = new Date(ymd(d) + 'T00:00:00Z').getUTCDay(); let h = 10; while (prioSet.has(`${wd}-${h}`)) h++; return `${ymd(d)}T${String(h).padStart(2, '0')}:00:00+08:00`; };
const admin = await asUser('daisy');
const rpc = async (c, fn, a) => { const r = await c.rpc(fn, a); if (r.error) throw new Error(fn + ': ' + r.error.message); return r.data; };
const mk = async (n, owner = T) => (await rpc(admin, 'rpc_create_student', { p_name: P + n, p_initial_credits: 5, p_teacher_id: owner })).student_id;
const book = (sid, teacher = T) => rpc(admin, 'rpc_create_booking', { p_student_id: sid, p_starts_at: slot(), p_lesson_type: '1v1', p_teacher_id: teacher });
const setTestStatus = (s) => svc.from('teachers').update({ status: s }).eq('id', T);
// 清掉先前殘留的「封存提示」測試課與臨時老師
{ const { data: old } = await svc.from('students').select('id').like('name', P + '封存提示%');
  const ids = (old ?? []).map((x) => x.id);
  if (ids.length) await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).in('student_id', ids).in('status', ['confirmed', 'special_pending']); }
const b = await chromium.launch();

async function openDialogFlow(viewport, label) {
  const ctx = await newCtx(b, 'daisy', viewport ? { viewport } : {});
  const p = await ctx.newPage(); const errs = [];
  p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
  await p.goto(BASE + '/'); await p.waitForTimeout(2500);
  await p.locator('button', { hasText: '老師' }).last().click(); await p.waitForTimeout(1200);
  return { ctx, p, errs };
}
const archBtn = (p) => p.locator('xpath=//span[normalize-space()="測試-封存老師"]/ancestor::div[./button[contains(.,"封存")]][1]/button[contains(.,"封存")]');
const dlg = (p) => p.locator('text=名下仍有資料');
const assertOne = async (p) => { const n = await archBtn(p).count(); if (n !== 1) throw new Error('封存鈕定位到 ' + n + ' 個，中止以免誤封存真實老師'); };

try {
  await setTestStatus('active');
  // ---- 情境：在學學員 + 未來課堂 / 已封存學員 / 上鎖學員 / 已取消課堂
  const s1 = await mk('封存提示甲'); await book(s1);
  const s1b = await mk('封存提示甲二'); const bk2 = await book(s1b);
  await rpc(admin, 'rpc_cancel_booking', { p_booking_id: bk2.booking_id }); // 已取消 → 不計
  const s2 = await mk('封存提示乙'); await book(s2); await svc.from('students').update({ status: 'archived' }).eq('id', s2); // 封存學員
  const s3 = await mk('封存提示丙'); await book(s3); await svc.from('students').update({ is_shared_with_admin: false }).eq('id', s3); // 上鎖
  const { data: bks } = await svc.from('bookings').select('student_id,status').in('student_id', [s1, s1b, s2, s3]);
  out.push('情境課堂 ' + JSON.stringify(bks.map((x) => x.status)));

  // 1a 桌機：有學員與課堂
  let { ctx, p, errs } = await openDialogFlow();
  await assertOne(p); await archBtn(p).click(); await p.waitForTimeout(600);
  check('1a 名下有資料 → 出現對話框', await dlg(p).isVisible());
  if (!(await p.locator('.fixed.inset-0').last().innerText()).includes(TNAME)) throw new Error('對話框不是臨時老師');
  const txt = (await p.locator('.fixed.inset-0').last().innerText()).replace(/\n+/g, ' ');
  out.push('  對話框文字：' + txt);
  check('1a 在學學員數 = 2（甲、甲二；不含封存與上鎖）', /在學學員 2 位/.test(txt), txt.match(/在學學員 \d+ 位/)?.[0] ?? '無');
  check('1a 未來課堂列出堂數', /未來課堂 \d+ 堂/.test(txt), txt.match(/未來課堂 \d+ 堂/)?.[0] ?? '無');
  check('1a 註明上鎖學員不列出', /隱私鎖/.test(txt));
  await p.screenshot({ path: process.env.SHOT_DIR + '/archive-desktop.png' });
  await p.getByRole('button', { name: '先去改派' }).click(); await p.waitForTimeout(500);
  check('1b 「先去改派」不封存', (await svc.from('teachers').select('status').eq('id', T).single()).data.status === 'active' && !(await dlg(p).isVisible()));

  // 1c 手機 390
  await ctx.close();
  ({ ctx, p, errs } = await openDialogFlow({ width: 390, height: 780 }));
  await assertOne(p); await archBtn(p).scrollIntoViewIfNeeded(); await archBtn(p).click(); await p.waitForTimeout(600);
  check('1c 手機：對話框顯示', await dlg(p).isVisible());
  const box = await p.locator('text=先去改派').boundingBox(); const box2 = await p.locator('text=仍要封存').boundingBox();
  check('1c 手機：兩個按鈕都在視窗內', box && box2 && box.x >= 0 && box2.x + box2.width <= 390 && box2.y + box2.height <= 780, JSON.stringify([box, box2]));
  await p.screenshot({ path: process.env.SHOT_DIR + '/archive-mobile.png' });
  await p.getByRole('button', { name: '仍要封存' }).click(); await p.waitForTimeout(1500);
  check('1d 「仍要封存」才封存', (await svc.from('teachers').select('status').eq('id', T).single()).data.status === 'archived');
  check('1d 封存後 Test 名下學員未被轉移', (await svc.from('students').select('id').eq('assigned_teacher_id', T).in('id', [s1, s1b])).data.length === 2);
  out.push('  console 錯誤：' + JSON.stringify(errs));
  await ctx.close();

  // 1e 改派後再封存 → 直接成功
  await setTestStatus('active');
  await svc.from('students').update({ is_shared_with_admin: true }).eq('id', s3);
  for (const sid of [s1, s1b, s3]) { const c = admin; try { await rpc(c, 'rpc_change_student_teacher', { p_student_id: sid, p_to_teacher: D }); } catch (e) { out.push('  改派 ' + e.message); } }
  // 已封存的 s2 若仍有未來課堂，也一併清掉（取消）以隔離變因
  await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('student_id', s2).eq('status', 'confirmed');
  const left = await svc.from('bookings').select('id,student_id').eq('teacher_id', T).eq('status', 'confirmed').gt('starts_at', new Date().toISOString());
  out.push('  改派後 Test 剩餘未來課堂 ' + left.data.length);
  ({ ctx, p, errs } = await openDialogFlow());
  await assertOne(p); await archBtn(p).click(); await p.waitForTimeout(1500);
  check('1e 改派後封存 → 不出現對話框、直接封存', !(await dlg(p).isVisible()) && (await svc.from('teachers').select('status').eq('id', T).single()).data.status === 'archived');
  await ctx.close();
} catch (e) { fail.push('例外：' + e.message); out.push(e.stack); }
finally {
  await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('teacher_id', T).eq('status', 'confirmed');
  await svc.from('students').update({ status: 'archived' }).like('name', P + '封存提示%');
  await svc.from('students').update({ assigned_teacher_id: D }).eq('assigned_teacher_id', T);
  { const n = (await svc.from('notifications').select('id').eq('recipient_id', T)).data ?? []; const ids = n.map((x) => x.id);
    for (let i = 0; i < ids.length; i += 40) { await svc.from('notification_reads').delete().in('notification_id', ids.slice(i, i + 40)); await svc.from('notifications').delete().in('id', ids.slice(i, i + 40)); } }
  await svc.from('bookings').update({ teacher_id: D }).eq('teacher_id', T);
  const del = await svc.from('teachers').delete().eq('id', T); out.push('刪除臨時老師：' + (del.error ? '失敗 ' + del.error.message : '成功'));
  for (const l of out) console.log(l);
  console.log('失敗：', fail);
  await b.close();
}
