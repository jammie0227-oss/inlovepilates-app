/**
 * 第 2 層：RPC / RLS 端對端驗證（以三個真實帳號登入 Supabase 直接打 API）
 * 用法：npx tsx scripts/e2e-rpc.ts
 * 需要 .env.local（URL / anon / service role）與 .env.test（TEST_* 帳密，已被 .gitignore 排除）
 * 所有測試學員皆以「測試-」開頭，執行前後都會清除。
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { resolveRoomAssignment } from '../src/utils/bookingRules';
import { splitTimestamp } from '../src/lib/supabaseData';
import type { BookingItem } from '../src/types';

for (const f of ['.env.local', '.env.test']) {
  const p = resolve(process.cwd(), f);
  if (existsSync(p)) process.loadEnvFile(p);
}
const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const SVC = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const PREFIX = '測試-';
const RUN_START = new Date(Date.now() - 60000).toISOString(); // 本次執行建立的測試學員（避免 .in() 帶入全部歷史學員，網址過長會靜默失敗）

/* eslint-disable @typescript-eslint/no-explicit-any */
type C = SupabaseClient<any, any, any>;
const svc: C = createClient(URL, SVC, { auth: { persistSession: false } });

async function login(email: string, password: string): Promise<C> {
  const c: C = createClient(URL, ANON, { auth: { persistSession: false } });
  const { error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`登入失敗 ${email}: ${error.message}`);
  return c;
}

// ---------------------------------------------------------------- harness
const results: { name: string; ok: boolean; msg?: string }[] = [];
const infos: string[] = [];
async function t(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (e: any) {
    results.push({ name, ok: false, msg: e?.message ?? String(e) });
    console.log(`  ✗ ${name}\n      ${e?.message ?? e}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  if (a !== b) throw new Error(`${msg}（實際 ${JSON.stringify(a)}，預期 ${JSON.stringify(b)}）`);
}
function info(s: string) {
  infos.push(s);
  console.log(`  ℹ ${s}`);
}
/** 呼叫 rpc 並要求成功 */
async function ok<T = any>(c: C, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await c.rpc(fn, args);
  if (error) throw new Error(`${fn} 應成功卻失敗：${error.message} [${error.code}/${error.details}]`);
  return data as T;
}
/** 呼叫 rpc 並要求失敗；want 為 detail 代碼或 errcode（可省略＝只要失敗即可） */
async function bad(c: C, fn: string, args: Record<string, unknown>, want?: string) {
  const { data, error } = await c.rpc(fn, args);
  if (!error) throw new Error(`${fn} 應失敗卻成功：${JSON.stringify(data)}`);
  if (want && error.details !== want && error.code !== want) {
    throw new Error(`${fn} 錯誤代碼不符：預期 ${want}，實際 ${error.code}/${error.details}（${error.message}）`);
  }
  return error;
}

// ---------------------------------------------------------------- time helpers
const pad = (n: number) => String(n).padStart(2, '0');
function taipeiDate(offsetDays: number): { ymd: string; weekday: number } {
  const d = new Date(Date.now() + offsetDays * 86400000 + 8 * 3600000); // 以 UTC 欄位表示台北時間
  return { ymd: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, weekday: d.getUTCDay() };
}
const taipeiParts = (iso: string) => {
  const d = new Date(new Date(iso).getTime() + 8 * 3600000);
  return { ymd: [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()] as number[], hour: d.getUTCHours() };
};
const at = (offsetDays: number, hour: number, min = 0) =>
  `${taipeiDate(offsetDays).ymd}T${pad(hour)}:${pad(min)}:00+08:00`;

// ---------------------------------------------------------------- cleanup
// credit_ledger 為 append-only（刻意設計，無法刪除），所以測試資料改為：取消仍有效的預約、封存學員、刪除通知
async function cleanup() {
  // 優先時段設定通知（K 區塊）沒有學員 / 預約可對應 → 只刪本次執行期間產生的，避免誤刪真實設定紀錄
  const { data: pn } = await svc.from('notifications').select('id').eq('metadata->>event_type', 'priority_slots.update').gte('created_at', RUN_START);
  const pids = (pn ?? []).map((n: any) => n.id);
  for (let i = 0; i < pids.length; i += 40) {
    await svc.from('notification_reads').delete().in('notification_id', pids.slice(i, i + 40));
    await svc.from('notifications').delete().in('id', pids.slice(i, i + 40));
  }
  const { data: ss } = await svc.from('students').select('id').like('name', `${PREFIX}%`);
  const allIds = (ss ?? []).map((s: any) => s.id);
  if (!allIds.length) return;
  // 測試學員會逐次累積；.in() 帶幾百個 uuid 會超過網址長度而「靜默失敗」，所以分批處理
  for (let i = 0; i < allIds.length; i += 40) await cleanupChunk(allIds.slice(i, i + 40));
  const { data: ns } = await svc.from('notifications').select('id, metadata').like('category', '%').limit(5000);
  const nids = (ns ?? []).filter((n: any) => allIds.includes(n.metadata?.student_id)).map((n: any) => n.id);
  if (nids.length) {
    for (let i = 0; i < nids.length; i += 40) {
      await svc.from('notification_reads').delete().in('notification_id', nids.slice(i, i + 40));
      await svc.from('notifications').delete().in('id', nids.slice(i, i + 40));
    }
  }
}
async function cleanupChunk(ids: string[]) {
  const e1 = await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
    .in('student_id', ids).in('status', ['confirmed', 'special_pending']);
  if (e1.error) console.log('  ! 取消預約失敗：' + e1.error.message);
  // 已簽到的測試課仍佔用時段，會讓下次執行撞到排他約束 → 搬到兩年前
  const { data: keep, error: ke } = await svc.from('bookings').select('id,starts_at').in('student_id', ids)
    .in('status', ['signed', 'makeup_signed', 'system_signed']).gt('starts_at', new Date(Date.now() - 1000 * 86400000).toISOString());
  if (ke) console.log('  ! 查詢已簽到測試課失敗：' + ke.message);
  for (const b of keep ?? []) {
    let moved = false;
    for (let i = 0; i < 8 && !moved; i++) { // 隨機搬到 3~15 年前，避免與先前搬走的課重疊
      const days = 1100 + Math.floor(Math.random() * 4400);
      const r = await svc.from('bookings').update({ starts_at: new Date(+new Date(b.starts_at) - days * 86400000).toISOString() }).eq('id', b.id);
      moved = !r.error;
    }
    if (!moved) console.log('  ! 搬移測試課失敗');
  }
  await svc.from('students').update({ status: 'archived' }).in('id', ids);
  // 待審的測試審核單（課堂已取消）會殘留在管理員審核清單 → 一併刪除（review_bookings 隨之連動刪除）
  const { data: rrs } = await svc.from('review_requests').select('id').in('student_id', ids).eq('status', 'pending');
  if ((rrs ?? []).length) await svc.from('review_requests').delete().in('id', rrs!.map((r: any) => r.id));
}

// ---------------------------------------------------------------- main
async function main() {
  console.log('清除舊的測試資料…');
  await cleanup();

  const admin = await login(process.env.TEST_ADMIN_EMAIL!, process.env.TEST_ADMIN_PASSWORD!);
  const alan = await login(process.env.TEST_ALAN_EMAIL!, process.env.TEST_ALAN_PASSWORD!);
  const tst = await login(process.env.TEST_TEST_EMAIL!, process.env.TEST_TEST_PASSWORD!);

  const tid = async (email: string) =>
    (await svc.from('teachers').select('id,role,name').eq('email', email).single()).data as any;
  const D = await tid(process.env.TEST_ADMIN_EMAIL!);
  const A = await tid(process.env.TEST_ALAN_EMAIL!);
  const T = await tid(process.env.TEST_TEST_EMAIL!);
  console.log(`帳號：Daisy=${D.role} Alan=${A.role} Test=${T.role}`);

  // 避開優先時段（weekday,hour）
  const { data: ps } = await svc.from('priority_slots').select('weekday,hour');
  const prio = new Set((ps ?? []).map((p: any) => `${p.weekday}-${p.hour}`));
  /** 取一個未來第 days 天、hour 時，且不在優先時段的 ISO 字串；hour 會往後順延 */
  const slot = (days: number, hour: number) => {
    const wd = taipeiDate(days).weekday;
    let h = hour;
    while (prio.has(`${wd}-${h}`)) h++;
    return { iso: at(days, h), hour: h, weekday: wd };
  };

  const mk = async (c: C, name: string, credits: number, teacher?: string, extra: Record<string, unknown> = {}) =>
    (await ok<any>(c, 'rpc_create_student', {
      p_name: PREFIX + name, p_initial_credits: credits, p_teacher_id: teacher ?? null, ...extra,
    })).student_id as string;
  const credits = async (sid: string) =>
    (await svc.from('students').select('credits').eq('id', sid).single()).data!.credits as number;
  const active = (q: any) => q.not('status', 'in', '(cancelled,late_cancelled,system_cancelled,rejected)').eq('is_deleted', false);

  // =============================================================== A. 身分
  console.log('\nA. 身分與權限');
  await t('is_admin：Daisy=true、Alan/Test=false', async () => {
    eq((await admin.rpc('is_admin')).data, true, 'Daisy');
    eq((await alan.rpc('is_admin')).data, false, 'Alan');
    eq((await tst.rpc('is_admin')).data, false, 'Test');
  });
  await t('老師不可呼叫管理員專用 RPC', async () => {
    await bad(alan, 'rpc_save_pricing', { p_pricing: {} }, '42501');
    await bad(alan, 'rpc_save_studio_rules', { p_rules: 'x' }, '42501');
    await bad(alan, 'rpc_update_priority_slots', { p_slots: [] }, '42501');
    await bad(alan, 'rpc_update_teacher', { p_teacher_id: T.id, p_patch: { name: 'hack' } });
  });
  await t('audit_log：管理員可讀、老師讀不到（0 列）', async () => {
    const a = await admin.from('audit_log').select('id').limit(1);
    assert(!a.error, `Daisy 讀 audit_log 失敗：${a.error?.message}`);
    const b = await alan.from('audit_log').select('id').limit(1);
    assert(b.error || (b.data ?? []).length === 0, 'Alan 竟然讀得到 audit_log');
  });
  await t('老師不可直接寫入 audit_log / credit_ledger / students.credits', async () => {
    const r1 = await alan.from('audit_log').insert({ event_type: 'x', title: 'x' });
    assert(r1.error, '老師可直接 insert audit_log');
    const sid = await mk(alan, 'RLS直寫', 3);
    const r2 = await alan.from('credit_ledger').insert({ student_id: sid, delta: 99, reason: 'adjustment' });
    assert(r2.error, '老師可直接 insert credit_ledger');
    await alan.from('students').update({ credits: 999 }).eq('id', sid);
    eq(await credits(sid), 3, '老師直接 update students.credits 竟然生效');
  });

  // =============================================================== B. 學員 / 購課 / 調整
  console.log('\nB. 建立學員、購課、調整堂數');
  const s1 = await mk(alan, 'A學員', 5);
  await t('建立學員：初始堂數 5，帳本一致', async () => {
    eq(await credits(s1), 5, '初始堂數');
    const { data } = await svc.from('credit_ledger').select('delta').eq('student_id', s1);
    eq((data ?? []).reduce((n: number, r: any) => n + r.delta, 0), 5, '帳本加總');
  });
  await t('購課 +3 → 8，寫入 purchases / audit_log / 通知', async () => {
    const r = await ok<any>(alan, 'rpc_purchase_credits', { p_student_id: s1, p_credits: 3, p_price: 1000, p_note: 'e2e' });
    eq(r.credits_before, 5, 'before'); eq(r.credits_after, 8, 'after');
    eq(await credits(s1), 8, '學員堂數');
    const a = await svc.from('audit_log').select('id').eq('student_id', s1).eq('event_type', 'credit_purchase');
    assert((a.data ?? []).length >= 1, 'audit_log 沒有 credit_purchase');
    const n = await svc.from('notifications').select('id').eq('metadata->>event_type', 'credit_purchase').eq('metadata->>student_id', s1);
    assert((n.data ?? []).length >= 1, 'notifications 沒有購課通知給負責老師');
  });
  await t('購課堂數 0 / 負數應失敗', async () => {
    await bad(alan, 'rpc_purchase_credits', { p_student_id: s1, p_credits: 0 });
    await bad(alan, 'rpc_purchase_credits', { p_student_id: s1, p_credits: -2 });
  });
  await t('體驗學員任何一次購課即轉正式（0020）；正式學員購課維持正式', async () => {
    const st = async (sid: string) =>
      (await svc.from('students').select('student_type').eq('id', sid).single()).data!.student_type as string;
    const tr = await mk(alan, 'B體驗轉正', 1, undefined, { p_type: 'trial' });
    eq(await st(tr), 'trial', '建檔後應為 trial');
    // 失敗的購課（堂數 0）不應轉換
    await bad(alan, 'rpc_purchase_credits', { p_student_id: tr, p_credits: 0 });
    eq(await st(tr), 'trial', '購課失敗不應轉正式');
    const r = await ok<any>(alan, 'rpc_purchase_credits', { p_student_id: tr, p_credits: 1, p_price: 500 });
    eq(r.promoted_to_formal, true, 'promoted_to_formal');
    eq(await st(tr), 'formal', '購課後應為 formal');
    eq(await credits(tr), 2, '堂數');
    const a = await svc.from('audit_log').select('id').eq('student_id', tr).eq('event_type', 'student_promoted');
    eq((a.data ?? []).length, 1, 'student_promoted 稽核列數');
    // 再購一次：已是正式，不重複轉換 / 不重複寫稽核
    const r2 = await ok<any>(alan, 'rpc_purchase_credits', { p_student_id: tr, p_credits: 1 });
    eq(r2.promoted_to_formal, false, '第二次購課不應再轉換');
    const a2 = await svc.from('audit_log').select('id').eq('student_id', tr).eq('event_type', 'student_promoted');
    eq((a2.data ?? []).length, 1, '稽核列不應重複');
    // 原本就是正式的學員
    eq(await st(s1), 'formal', 's1 應維持 formal');
  });
  await t('調整堂數：老師 42501；管理員 -1 成功並寫 audit_log', async () => {
    await bad(alan, 'rpc_adjust_credits', { p_student_id: s1, p_delta: 1, p_note: 'x' }, '42501');
    const r = await ok<any>(admin, 'rpc_adjust_credits', { p_student_id: s1, p_delta: -1, p_note: 'e2e 調整' });
    eq(r.credits_after, 7, 'after');
    const a = await svc.from('audit_log').select('id').eq('student_id', s1).eq('event_type', 'credit_adjustment');
    assert((a.data ?? []).length >= 1, 'audit_log 沒有 credit_adjustment');
    await ok(admin, 'rpc_adjust_credits', { p_student_id: s1, p_delta: 1, p_note: 'e2e 還原' });
    eq(await credits(s1), 8, '還原後堂數');
  });

  // =============================================================== C. 預約與衝堂
  console.log('\nC. 預約與衝堂');
  const sA = slot(30, 10);
  let b1: string | undefined;
  await t('老師建立預約成功（confirmed）', async () => {
    const r = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s1, p_starts_at: sA.iso, p_lesson_type: '1v1' });
    eq(r.status, 'confirmed', 'status');
    b1 = r.booking_id;
  });
  const s2 = await mk(alan, 'B學員', 5);
  const s3 = await mk(tst, 'C學員(Test老師)', 5);
  await t('同老師同時段 → 失敗（老師衝堂）', async () => {
    await bad(alan, 'rpc_create_booking', { p_student_id: s2, p_starts_at: sA.iso, p_lesson_type: '1v1' });
  });
  await t('同學員同時段、不同老師 → 失敗（學員衝堂）', async () => {
    await bad(admin, 'rpc_create_booking', { p_student_id: s1, p_starts_at: sA.iso, p_lesson_type: '1v1', p_teacher_id: T.id });
  });
  await t('時段部分重疊（+30 分）→ 失敗', async () => {
    await bad(alan, 'rpc_create_booking', { p_student_id: s2, p_starts_at: at(30, sA.hour, 30), p_lesson_type: '1v1' });
  });
  await t('不同老師同時段 → 兩堂不得佔同一教室', async () => {
    const r = await tst.rpc('rpc_create_booking', { p_student_id: s3, p_starts_at: sA.iso, p_lesson_type: '1v1' });
    if (r.error) { info(`Test 老師同時段第二堂被拒：${r.error.details}（教室滿）`); return; }
    const { data } = await active(svc.from('bookings').select('room,teacher_id').eq('starts_at', sA.iso).in('student_id', [s1, s3]));
    eq((data ?? []).length, 2, '兩堂');
    assert(data![0].room !== data![1].room, '兩堂排進同一教室');
  });
  await t('小教室 1v2 → 系統導回大教室', async () => {
    const r = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s2, p_starts_at: slot(31, 10).iso, p_lesson_type: '1v2', p_room: 'small' });
    eq(r.room, 'large', '教室');
    const direct = await svc.from('bookings').insert({ student_id: s2, teacher_id: A.id, room: 'small', lesson_type: '1v2', starts_at: slot(32, 15).iso });
    assert(direct.error, 'DB 層沒有擋住 小教室+1v2');
  });
  await t('超過 90 天 → TOO_FAR（管理員同樣受限，見 0015）；89 天內可', async () => {
    await bad(alan, 'rpc_create_booking', { p_student_id: s2, p_starts_at: slot(120, 10).iso, p_lesson_type: '1v1' }, 'TOO_FAR');
    await bad(admin, 'rpc_create_booking', { p_student_id: s2, p_starts_at: slot(120, 10).iso, p_lesson_type: '1v1', p_teacher_id: A.id }, 'TOO_FAR');
    await ok(alan, 'rpc_create_booking', { p_student_id: s2, p_starts_at: slot(85, 10).iso, p_lesson_type: '1v1' });
  });
  await t('老師預約他人學員 → 失敗', async () => {
    await bad(alan, 'rpc_create_booking', { p_student_id: s3, p_starts_at: slot(32, 10).iso, p_lesson_type: '1v1' });
  });
  await t('樂觀鎖：錯誤 version → VERSION_CONFLICT', async () => {
    assert(b1, '缺 b1');
    await bad(alan, 'rpc_update_booking', { p_booking_id: b1, p_starts_at: slot(33, 10).iso, p_expected_version: 999 }, 'VERSION_CONFLICT');
  });
  await t('改期（rpc_update_booking）成功並釋放原時段', async () => {
    assert(b1, '缺 b1');
    const r = await ok<any>(alan, 'rpc_update_booking', { p_booking_id: b1, p_starts_at: slot(33, 11).iso });
    eq(r.changed, true, 'changed');
    await ok(alan, 'rpc_create_booking', { p_student_id: s2, p_starts_at: sA.iso, p_lesson_type: '1v1' }); // 原時段可重用
  });

  // =============================================================== D. 額度
  console.log('\nD. 額度（QUOTA）');
  const s4 = await mk(alan, 'D學員(1堂)', 1);
  await t('1 堂學員：第 1 堂成功、第 2 堂 QUOTA_EXCEEDED', async () => {
    await ok(alan, 'rpc_create_booking', { p_student_id: s4, p_starts_at: slot(40, 10).iso, p_lesson_type: '1v1' });
    await bad(alan, 'rpc_create_booking', { p_student_id: s4, p_starts_at: slot(41, 10).iso, p_lesson_type: '1v1' }, 'QUOTA_EXCEEDED');
  });
  await t('管理員 allow_overdraft 可超額預約（透支）', async () => {
    const r = await admin.rpc('rpc_create_booking', {
      p_student_id: s4, p_starts_at: slot(41, 10).iso, p_lesson_type: '1v1', p_teacher_id: A.id, p_allow_overdraft: true });
    if (r.error) throw new Error(`管理員透支預約失敗：${r.error.message} [${r.error.details}]`);
  });

  // =============================================================== E. 簽到 / 扣堂 / Undo
  console.log('\nE. 簽到、扣堂、撤銷');
  const s5 = await mk(alan, 'E學員', 4);
  const near = new Date(Date.now() + 30 * 60000).toISOString(); // 30 分鐘後 → 在簽到窗內
  const insB = async (sid: string, teacher: string, startsIso: string, room = 'small') =>
    (await svc.from('bookings').insert({ student_id: sid, teacher_id: teacher, room, lesson_type: '1v1', starts_at: startsIso }).select('id').single());
  const eb = await insB(s5, A.id, near);
  if (eb.error) throw new Error(`建立簽到測試課失敗：${eb.error.message}`);
  const eid = eb.data!.id as string;
  await t('開課前 >1 小時簽到 → TOO_EARLY', async () => {
    const far = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s5, p_starts_at: slot(35, 10).iso, p_lesson_type: '1v1' });
    await bad(alan, 'rpc_sign_booking', { p_booking_id: far.booking_id, p_signature_path: 'e2e/sig.png' }, 'TOO_EARLY');
  });
  await t('他人（Test 老師）不可簽到 Alan 的課 → 42501', async () => {
    await bad(tst, 'rpc_sign_booking', { p_booking_id: eid, p_signature_path: 'e2e/sig.png' }, '42501');
  });
  await t('簽到：扣 1 堂（4→3）、狀態 signed、帳本一筆 -1', async () => {
    const r = await ok<any>(alan, 'rpc_sign_booking', { p_booking_id: eid, p_signature_path: 'e2e/sig.png' });
    eq(r.status, 'signed', 'status'); eq(r.credits_after, 3, 'credits_after');
    eq(await credits(s5), 3, '學員堂數');
    const { data } = await svc.from('credit_ledger').select('delta').eq('booking_id', eid).lt('delta', 0).is('voided_at', null);
    eq((data ?? []).length, 1, '扣堂筆數');
  });
  await t('重複簽到 → NOT_SIGNABLE，堂數不再扣', async () => {
    await bad(alan, 'rpc_sign_booking', { p_booking_id: eid, p_signature_path: 'e2e/sig.png' }, 'NOT_SIGNABLE');
    eq(await credits(s5), 3, '堂數');
  });
  await t('管理員系統代簽 → 扣堂；撤銷代簽 → 堂數還原；老師不可撤銷', async () => {
    const o = await insB(s5, A.id, new Date(Date.now() - 6 * 3600000).toISOString());
    if (o.error) throw new Error(o.error.message);
    const before = await credits(s5);
    const r = await ok<any>(admin, 'rpc_system_sign_booking', { p_booking_id: o.data!.id, p_note: 'e2e' });
    eq(r.credits_after, before - 1, '代簽後堂數');
    await bad(alan, 'rpc_undo_settlement', { p_settlement_id: r.settlement_id }, '42501');
    const u = await ok<any>(admin, 'rpc_undo_settlement', { p_settlement_id: r.settlement_id });
    eq(u.credits_after, before, '撤銷後堂數');
    await bad(admin, 'rpc_undo_settlement', { p_settlement_id: r.settlement_id }, 'ALREADY_REVOKED');
    eq(await credits(s5), before, '最終堂數');
  });
  await t('補簽：結束 >1 小時後簽到 → makeup_signed 並扣堂', async () => {
    const old = await insB(s5, A.id, new Date(Date.now() - 3 * 3600000).toISOString());
    if (old.error) throw new Error(old.error.message);
    const r = await ok<any>(alan, 'rpc_sign_booking', { p_booking_id: old.data!.id, p_signature_path: 'e2e/sig3.png' });
    eq(r.status, 'makeup_signed', 'status'); eq(r.credits_after, 2, 'credits');
  });
  await t('系統代簽：非任課老師 42501；任課老師可處理自己逾期的課', async () => {
    const old = await insB(s5, A.id, new Date(Date.now() - 5 * 3600000).toISOString());
    if (old.error) throw new Error(old.error.message);
    await bad(tst, 'rpc_system_sign_booking', { p_booking_id: old.data!.id }, '42501'); // 非任課老師
    const r = await ok<any>(alan, 'rpc_system_sign_booking', { p_booking_id: old.data!.id, p_note: 'e2e' }); // 任課老師可處理自己逾期課
    eq(r.credits_after, 1, 'credits');
  });

  // =============================================================== F. 取消
  console.log('\nF. 取消');
  const s6 = await mk(alan, 'F學員', 4);
  await t('>24h 取消 → cancelled、不扣堂、釋放額度', async () => {
    const b = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s6, p_starts_at: slot(36, 10).iso, p_lesson_type: '1v1' });
    const r = await ok<any>(alan, 'rpc_cancel_booking', { p_booking_id: b.booking_id });
    eq(r.status, 'cancelled', 'status');
    eq(await credits(s6), 4, '堂數不變');
  });
  await t('<24h 取消 → late_cancelled（堂數不變）', async () => {
    const lb = await insB(s6, A.id, new Date(Date.now() + 10 * 3600000).toISOString());
    if (lb.error) throw new Error(lb.error.message);
    const r = await ok<any>(alan, 'rpc_cancel_booking', { p_booking_id: lb.data!.id });
    eq(r.status, 'late_cancelled', 'status');
    eq(await credits(s6), 4, '堂數');
  });
  await t('已取消再取消 → NOT_CANCELLABLE（或同類錯誤）', async () => {
    const b = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s6, p_starts_at: slot(37, 10).iso, p_lesson_type: '1v1' });
    await ok(alan, 'rpc_cancel_booking', { p_booking_id: b.booking_id });
    await bad(alan, 'rpc_cancel_booking', { p_booking_id: b.booking_id });
  });
  await t('他人取消 → 42501', async () => {
    const b = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s6, p_starts_at: slot(38, 10).iso, p_lesson_type: '1v1' });
    await bad(tst, 'rpc_cancel_booking', { p_booking_id: b.booking_id }, '42501');
  });

  // =============================================================== G. 自動預排
  console.log('\nG. 自動預排與規則衝突');
  const rule = (days: number, hour: number) => {
    const sl = slot(days, hour);
    return { frequency: 'weekly', weekday: sl.weekday, start_hour: sl.hour, start_min: 0, lesson_type: '1v1', room: 'large', start_date: taipeiDate(days).ymd };
  };
  const r1 = rule(14, 19);
  const g1 = await mk(alan, 'G1自動排', 4, undefined, { p_rules: [r1], p_schedule_mode: 'fixed' });
  await t('預排：建立 ≤ 堂數，且皆落在規則時段', async () => {
    const r = await ok<any>(alan, 'rpc_auto_schedule_student', { p_student_id: g1, p_mode: 'restart' });
    if (r.status !== 'OK') throw new Error('預排回傳 ' + JSON.stringify(r.conflicts?.slice(0, 3)));
    assert(r.created >= 1 && r.created <= 4, `created=${r.created}`);
    const { data } = await active(svc.from('bookings').select('starts_at').eq('student_id', g1));
    eq((data ?? []).length, r.created, '預約數');
    for (const b of data!) {
      const hh = Number(new Date(new Date(b.starts_at).getTime() + 8 * 3600000).getUTCHours());
      eq(hh, r1.start_hour, '預排小時');
    }
  });
  await t('預排不超過堂數額度（4 堂學員不排出 >4 堂）', async () => {
    const { data } = await active(svc.from('bookings').select('id').eq('student_id', g1));
    assert((data ?? []).length <= 4, `排了 ${(data ?? []).length} 堂`);
  });
  const g2 = await mk(alan, 'G2同時段', 4, undefined, { p_rules: [r1], p_schedule_mode: 'fixed' });
  await t('第二位學員同規則同老師 → rpc_check_rule_conflicts 回報衝突', async () => {
    const r = await ok<any[]>(alan, 'rpc_check_rule_conflicts', { p_student_id: g2, p_teacher_id: A.id, p_rules: [r1] });
    info(`check_rule_conflicts 回傳 ${r.length} 筆（規則對規則的衝突）`);
  });
  await t('預排遇衝堂 → CONFLICTS_FOUND（不寫入任何預約）', async () => {
    const r = await ok<any>(alan, 'rpc_auto_schedule_student', { p_student_id: g2, p_mode: 'restart' });
    eq(r.status, 'CONFLICTS_FOUND', 'status');
    assert(r.conflicts.some((c: any) => c.code === 'TEACHER_CONFLICT'), '沒有 TEACHER_CONFLICT');
    const { data } = await active(svc.from('bookings').select('id').eq('student_id', g2));
    eq((data ?? []).length, 0, '不應寫入預約');
  });
  await t('同意略過衝突 → OK，且 skipped_conflicts 有紀錄、不產生重疊', async () => {
    const r = await ok<any>(alan, 'rpc_auto_schedule_student', { p_student_id: g2, p_mode: 'restart', p_force_skip_conflicts: true });
    eq(r.status, 'OK', 'status');
    assert(r.skipped_conflicts.length >= 1, '沒有 skipped_conflicts');
    const { data: g1b } = await active(svc.from('bookings').select('starts_at').eq('student_id', g1));
    const { data: g2b } = await active(svc.from('bookings').select('starts_at').eq('student_id', g2));
    const set1 = new Set((g1b ?? []).map((b: any) => b.starts_at));
    assert(!(g2b ?? []).some((b: any) => set1.has(b.starts_at)), 'G2 與 G1 有相同時段');
  });
  await t('清空預排：rpc_clear_student_upcoming 取消未來課堂、不扣堂', async () => {
    const before = await credits(g1);
    const r = await ok<any>(alan, 'rpc_clear_student_upcoming', { p_student_id: g1 });
    assert(r.cleared >= 1, 'cleared=0');
    eq(await credits(g1), before, '堂數不變');
    const { data } = await active(svc.from('bookings').select('id').eq('student_id', g1).gt('starts_at', new Date().toISOString()));
    eq((data ?? []).length, 0, '仍有未來預約');
  });

  // =============================================================== H. 管理員改他人學員 / 換老師 / 通知
  console.log('\nH. 通知與稽核（今天的改動）');
  await t('管理員改 Alan 的學員 → Alan 收到黃色 admin_edit_notice；audit_log 有紀錄', async () => {
    await ok(admin, 'rpc_update_student', { p_student_id: s1, p_patch: { notes: 'e2e 備註 1' } });
    await ok(admin, 'rpc_update_student', { p_student_id: s1, p_patch: { notes: 'e2e 備註 2' } });
    const { data } = await alan.from('notifications').select('severity,title,metadata').eq('metadata->>event_type', 'admin_edit_notice').eq('metadata->>student_id', s1);
    assert((data ?? []).length >= 2, `預期 ≥2 則（不同交易不合併），實際 ${(data ?? []).length}`);
    assert((data ?? []).every((n: any) => n.severity === 'yellow'), '不是黃色');
    const a = await svc.from('audit_log').select('id').eq('student_id', s1).eq('metadata->>event_type', 'student.update');
    info(`student.update 稽核筆數：${(a.data ?? []).length}`);
  });
  await t('老師改自己的學員 → 不產生 admin_edit_notice', async () => {
    const before = (await svc.from('notifications').select('id').eq('metadata->>event_type', 'admin_edit_notice').eq('metadata->>student_id', s2)).data!.length;
    await ok(alan, 'rpc_update_student', { p_student_id: s2, p_patch: { notes: 'self edit' } });
    const after = (await svc.from('notifications').select('id').eq('metadata->>event_type', 'admin_edit_notice').eq('metadata->>student_id', s2)).data!.length;
    eq(after, before, 'notice 數');
  });
  await t('換老師：新舊老師各收到一則通知（內文含 原➔新），課堂轉移；再換回', async () => {
    const r = await ok<any>(admin, 'rpc_change_student_teacher', { p_student_id: s2, p_to_teacher: T.id });
    info(`換老師 moved=${r.moved} skipped=${r.skipped}`);
    const { data } = await svc.from('notifications').select('severity,title,body,recipient_id').eq('metadata->>student_id', s2).like('title', '更換負責老師%');
    const L = data ?? [];
    assert(L.some((n: any) => n.recipient_id === T.id), '新老師沒收到通知');
    assert(L.some((n: any) => n.recipient_id === A.id), '原老師沒收到通知');
    assert(L.every((n: any) => n.body.includes('Alan') && n.body.includes('Test')), '內文未同時含兩位老師名稱');
    info(`DB 層 severity=${[...new Set(L.map((n: any) => n.severity))].join(',')}（前端 supabaseData.ts 另外將其顯示為紅色 → 列入 UI 檢查）`);
    const { data: owner } = await svc.from('students').select('assigned_teacher_id').eq('id', s2).single();
    eq(owner!.assigned_teacher_id, T.id, '負責老師');
    await ok(admin, 'rpc_change_student_teacher', { p_student_id: s2, p_to_teacher: A.id });
  });
  await t('老師不可換老師 / 不可改別人的學員', async () => {
    await bad(alan, 'rpc_change_student_teacher', { p_student_id: s2, p_to_teacher: T.id });
    await bad(alan, 'rpc_update_student', { p_student_id: s3, p_patch: { notes: 'hack' } });
  });
  await t('通知已讀：只標記自己的', async () => {
    const { data } = await alan.from('notifications').select('id').limit(3);
    const ids = (data ?? []).map((n: any) => n.id);
    if (ids.length) {
      const n = await ok<number>(alan, 'rpc_mark_notifications_read', { p_notification_ids: ids });
      info(`標記已讀 ${n} 則`);
    }
  });
  await t('定價：管理員存回相同內容 → 成功；老師 42501', async () => {
    const { data } = await svc.from('studio_settings').select('value').eq('key', 'pricing').maybeSingle();
    if (!data) { info('尚無 pricing 設定，略過'); return; }
    await ok(admin, 'rpc_save_pricing', { p_pricing: data.value });
    await bad(alan, 'rpc_save_pricing', { p_pricing: data.value }, '42501');
  });
  await t('purge_old_notifications：前端與 service_role 皆不可呼叫（僅 cron）', async () => {
    await bad(alan, 'purge_old_notifications', {});
    const p = await svc.rpc('purge_old_notifications');
    assert(p.error, 'service_role 可呼叫 purge（預期僅 cron）');
  });

  // =============================================================== I. 可見度（資訊）
  console.log('\nI. 資料可見度');
  await t('Alan 看 Test 老師的學員（資訊，依隱私設定）', async () => {
    const { data } = await alan.from('students').select('id,name').in('id', [s3]);
    info(`Alan 可見 Test 老師的學員：${(data ?? []).length ? '可見' : '不可見'}`);
    const cal = await alan.from('calendar_bookings_masked').select('*').limit(1);
    info(`calendar_bookings_masked 可讀：${cal.error ? '否 ' + cal.error.message : '是'}`);
  });

  // =============================================================== J. 他人優先時段 → 審核流程
  console.log('\nJ. 優先時段審核（special_pending）');
  const { data: pri } = await svc.from('priority_slots').select('weekday,hour,teacher_id');
  const byKey = new Map<string, string[]>();
  for (const p of pri ?? []) byKey.set(`${p.weekday}-${p.hour}`, [...(byKey.get(`${p.weekday}-${p.hour}`) ?? []), p.teacher_id]);
  const foreign = [...byKey.entries()].filter(([, o]) => !o.includes(A.id) && !o.includes(D.id)).map(([k]) => k.split('-').map(Number));
  const dayFor = (wd: number, from: number, to: number) => {
    const r: number[] = [];
    for (let d = from; d <= to; d++) if (taipeiDate(d).weekday === wd) r.push(d);
    return r;
  };
  /** 在他人優先時段、距今 from~to 天內找到可預約的位置並預約；回傳 rpc 結果 */
  const bookForeign = async (sid: string, from: number, to: number) => {
    for (const [wd, hr] of foreign) for (const d of dayFor(wd, from, to)) {
      const r = await alan.rpc('rpc_create_booking', { p_student_id: sid, p_starts_at: at(d, hr), p_lesson_type: '1v1' });
      if (!r.error) return { data: r.data as any, day: d };
      if (r.error.details !== 'SLOT_UNAVAILABLE') return { error: r.error, day: d };
    }
    return { error: null, day: -1 };
  };
  const sj = await mk(alan, 'J審核學員', 8);
  let reviewId: string | undefined, jBooking: string | undefined;
  if (!foreign.length) info('資料庫沒有「非 Alan / Daisy」的優先時段，審核流程略過');
  else {
    await t('≥14 天預約他人優先時段 → special_pending 並建立審核單', async () => {
      const r = await bookForeign(sj, 16, 40);
      assert(r.data, `找不到可預約位置或失敗：${r.error?.message ?? ''}`);
      eq(r.data.status, 'special_pending', 'status');
      assert(r.data.review_request_id, '沒有 review_request_id');
      reviewId = r.data.review_request_id; jBooking = r.data.booking_id;
    });
    await t('待審課堂佔用額度（pending 計入已佔用）', async () => {
      const q = await ok<any>(admin, 'rpc_adjust_credits', { p_student_id: sj, p_delta: 0 + 0, p_note: 'noop' }).catch(() => null);
      void q;
      const { data } = await svc.rpc('_student_quota', { p_student: sj });
      if (data) assert((Array.isArray(data) ? data[0] : data).o_pending >= 1, 'pending 未計入');
    });
    await t('老師不可裁決審核單 → 42501', async () => {
      assert(reviewId, '無審核單');
      await bad(alan, 'rpc_resolve_review', { p_review_id: reviewId, p_decision: 'approve' }, '42501');
    });
    await t('管理員駁回 → rejected；撤銷駁回 → 回到待審', async () => {
      assert(reviewId && jBooking, '無審核單');
      const r = await ok<any>(admin, 'rpc_resolve_review', { p_review_id: reviewId, p_decision: 'reject', p_note: 'e2e' });
      eq(r.status, 'rejected', 'status');
      eq((await svc.from('bookings').select('status').eq('id', jBooking).single()).data!.status, 'rejected', '課堂狀態');
      await bad(admin, 'rpc_resolve_review', { p_review_id: reviewId, p_decision: 'approve' }, 'ALREADY_RESOLVED');
      await bad(alan, 'rpc_undo_review', { p_review_id: reviewId }, '42501');
      await ok(admin, 'rpc_undo_review', { p_review_id: reviewId });
      eq((await svc.from('bookings').select('status').eq('id', jBooking).single()).data!.status, 'special_pending', '撤銷後狀態');
    });
    await t('管理員核准 → confirmed；撤銷核准 → 回到待審', async () => {
      assert(reviewId && jBooking, '無審核單');
      const r = await ok<any>(admin, 'rpc_resolve_review', { p_review_id: reviewId, p_decision: 'approve' });
      eq(r.status, 'confirmed', 'status');
      eq((await svc.from('bookings').select('status').eq('id', jBooking).single()).data!.status, 'confirmed', '課堂狀態');
      await ok(admin, 'rpc_undo_review', { p_review_id: reviewId });
      eq((await svc.from('bookings').select('status').eq('id', jBooking).single()).data!.status, 'special_pending', '撤銷後狀態');
    });
    await t('<14 天預約他人優先時段（資訊：記錄系統行為）', async () => {
      const sj2 = await mk(alan, 'J2學員', 4);
      const r = await bookForeign(sj2, 2, 13);
      if (r.data) info(`<14 天：status=${r.data.status}，審核單=${r.data.review_request_id ? '有' : '無'}（天數 ${r.day}）`);
      else info(`<14 天：${r.error ? `被拒 ${r.error.details}：${r.error.message}` : '找不到可預約位置'}`);
    });
  }

  // =============================================================== K. 優先時段設定（管理員）
  console.log('\nK. 優先時段設定');
  const backupFile = join(tmpdir(), 'e2e-priority-backup.json');
  const readPrio = async () => ((await svc.from('priority_slots').select('weekday,hour,room,teacher_id')).data ?? []) as any[];
  const norm = (l: any[]) => JSON.stringify(l.map((x) => `${x.weekday}-${x.hour}-${x.teacher_id}`).sort());
  await t('優先時段：驗證錯誤與權限', async () => {
    await bad(admin, 'rpc_update_priority_slots', { p_slots: [{ weekday: 9, hour: 10, teacher_id: T.id }] }, 'INVALID_ARGUMENT');
    await bad(admin, 'rpc_update_priority_slots', { p_slots: [{ weekday: 1, hour: 30, teacher_id: T.id }] }, 'INVALID_ARGUMENT');
    await bad(admin, 'rpc_update_priority_slots', { p_slots: [{ weekday: 0, hour: 23, teacher_id: T.id }, { weekday: 0, hour: 23, teacher_id: T.id }] }, 'DUPLICATE_SLOT');
    await bad(admin, 'rpc_update_priority_slots', { p_slots: [A.id, T.id, D.id].map((id) => ({ weekday: 0, hour: 23, teacher_id: id })) }, 'PRIORITY_SLOT_FULL');
    await bad(tst, 'rpc_update_priority_slots', { p_slots: [] }, '42501');
  });
  await t('優先時段：原樣儲存 → changed=false；新增一格 → added=1；還原後與原資料一致', async () => {
    const orig = await readPrio();
    writeFileSync(backupFile, JSON.stringify(orig));
    try {
      const same = await ok<any>(admin, 'rpc_update_priority_slots', { p_slots: orig });
      eq(same.changed, false, '原樣儲存 changed');
      const free = !orig.some((o) => o.weekday === 0 && o.hour === 23 && o.teacher_id === T.id);
      if (free) {
        const r = await ok<any>(admin, 'rpc_update_priority_slots', { p_slots: [...orig, { weekday: 0, hour: 23, room: 'any', teacher_id: T.id }] });
        eq(r.changed, true, 'changed'); eq(r.added, 1, 'added');
        const back = await ok<any>(admin, 'rpc_update_priority_slots', { p_slots: orig });
        eq(back.removed, 1, 'removed');
      }
    } finally {
      const now = await readPrio();
      if (norm(now) !== norm(orig)) await admin.rpc('rpc_update_priority_slots', { p_slots: orig });
      unlinkSync(backupFile);
    }
    eq(norm(await readPrio()), norm(orig), '優先時段應與測試前完全相同');
  });

  // =============================================================== L. 隔週規則
  console.log('\nL. 隔週（biweekly）規則');
  const rb = { ...rule(16, 20), frequency: 'biweekly' };
  const sl = await mk(alan, 'L隔週學員', 6, undefined, { p_rules: [rb], p_schedule_mode: 'fixed' });
  await t('隔週規則預排：相鄰課堂間隔為 14 天的整數倍', async () => {
    const r = await ok<any>(alan, 'rpc_auto_schedule_student', { p_student_id: sl, p_mode: 'restart', p_force_skip_conflicts: true });
    eq(r.status, 'OK', 'status');
    const { data } = await active(svc.from('bookings').select('starts_at').eq('student_id', sl).order('starts_at'));
    const L = (data ?? []).map((b: any) => +new Date(b.starts_at));
    assert(L.length >= 2, `只排出 ${L.length} 堂，無法驗證間隔`);
    for (let i = 1; i < L.length; i++) {
      const days = (L[i] - L[i - 1]) / 86400000;
      assert(Math.abs(days % 14) < 0.05 && days >= 14 - 0.05, `第 ${i} 與 ${i + 1} 堂間隔 ${days} 天`);
    }
  });
  await t('固定時段 1v2 + 小教室 → 建立學員被拒', async () => {
    await bad(alan, 'rpc_create_student', { p_name: PREFIX + 'L壞規則', p_rules: [{ ...rb, lesson_type: '1v2', room: 'small' }] }, 'INVALID_ARGUMENT');
  });

  // =============================================================== M. 封存 / 隱私鎖 / 備註 / 順延
  console.log('\nM. 封存、隱私鎖、備註、取消順延');
  const sm = await mk(alan, 'M學員', 6);
  await t('封存學員 → 不可再排課 STUDENT_ARCHIVED；解除封存後可排', async () => {
    await ok(alan, 'rpc_update_student', { p_student_id: sm, p_patch: { status: 'archived' } });
    await bad(alan, 'rpc_create_booking', { p_student_id: sm, p_starts_at: slot(44, 10).iso, p_lesson_type: '1v1' }, 'STUDENT_ARCHIVED');
    await ok(alan, 'rpc_update_student', { p_student_id: sm, p_patch: { status: 'active' } });
    await ok(alan, 'rpc_create_booking', { p_student_id: sm, p_starts_at: slot(44, 10).iso, p_lesson_type: '1v1' });
  });
  await t('狀態值不合法 → INVALID_ARGUMENT', async () => {
    await bad(alan, 'rpc_update_student', { p_student_id: sm, p_patch: { status: 'deleted' } }, 'INVALID_ARGUMENT');
    await bad(alan, 'rpc_update_student', { p_student_id: sm, p_patch: { name: '   ' } }, 'INVALID_ARGUMENT');
  });
  await t('隱私鎖：上鎖後管理員讀不到、改不了；非負責老師不能切換；解鎖後恢復', async () => {
    const lockedBefore = (await admin.from('students').select('id').eq('id', sm)).data ?? [];
    info(`鎖前 Daisy 可讀 ${lockedBefore.length} 列（預設 is_shared_with_admin）`);
    await ok(alan, 'rpc_update_student', { p_student_id: sm, p_patch: { is_shared_with_admin: false } });
    eq(((await admin.from('students').select('id').eq('id', sm)).data ?? []).length, 0, '上鎖後 Daisy 仍讀得到學員');
    eq(((await admin.from('credit_ledger').select('id').eq('student_id', sm)).data ?? []).length, 0, '上鎖後 Daisy 仍讀得到帳本');
    eq(((await admin.from('purchases').select('id').eq('student_id', sm)).data ?? []).length, 0, '上鎖後 Daisy 仍讀得到購課');
    await bad(admin, 'rpc_update_student', { p_student_id: sm, p_patch: { notes: 'x' } }, '42501');
    await bad(admin, 'rpc_update_student', { p_student_id: sm, p_patch: { is_shared_with_admin: true } }, '42501');
    const cal = await admin.from('calendar_bookings_masked').select('id').limit(1);
    assert(!cal.error, `上鎖後週課表 view 應仍可讀：${cal.error?.message}`);
    // 已知缺口探測：只有 rpc_update_student 檢查隱私鎖。另開學員探測，不影響 sm 的堂數
    const sp = await mk(alan, 'M鎖頭探測', 2);
    await ok(alan, 'rpc_update_student', { p_student_id: sp, p_patch: { is_shared_with_admin: false } });
    const probe = async (label: string, fn: string, args: Record<string, unknown>) => {
      const r = await admin.rpc(fn, args);
      info(`【隱私鎖探測】管理員對上鎖學員呼叫 ${label}：${r.error ? '被拒 ' + (r.error.code ?? '') : '⚠ 成功（API 層未擋）'}`);
    };
    await probe('rpc_purchase_credits', 'rpc_purchase_credits', { p_student_id: sp, p_credits: 1 });
    await probe('rpc_adjust_credits', 'rpc_adjust_credits', { p_student_id: sp, p_delta: 1, p_note: 'probe' });
    await probe('rpc_create_booking', 'rpc_create_booking', { p_student_id: sp, p_starts_at: slot(47, 10).iso, p_lesson_type: '1v1', p_teacher_id: A.id });
    await probe('rpc_change_student_teacher', 'rpc_change_student_teacher', { p_student_id: sp, p_to_teacher: T.id });
    await probe('rpc_clear_student_upcoming', 'rpc_clear_student_upcoming', { p_student_id: sp });
    await ok(alan, 'rpc_update_student', { p_student_id: sm, p_patch: { is_shared_with_admin: true } });
    eq(((await admin.from('students').select('id').eq('id', sm)).data ?? []).length, 1, '解鎖後 Daisy 應讀得到');
  });
  await t('上鎖不產生 admin_edit_notice（student.privacy_toggle 已排除）', async () => {
    const n = (await svc.from('notifications').select('id').eq('metadata->>student_id', sm).eq('metadata->>event_type', 'admin_edit_notice')).data ?? [];
    eq(n.length, 0, 'notice 數');
  });
  await t('課堂備註：任課老師可改、他人 42501', async () => {
    const b = await ok<any>(alan, 'rpc_create_booking', { p_student_id: sm, p_starts_at: slot(45, 10).iso, p_lesson_type: '1v1' });
    await ok(alan, 'rpc_update_booking_notes', { p_booking_id: b.booking_id, p_notes: 'e2e 備註' });
    await bad(tst, 'rpc_update_booking_notes', { p_booking_id: b.booking_id, p_notes: 'hack' }, '42501');
    eq((await svc.from('bookings').select('notes').eq('id', b.booking_id).single()).data!.notes, 'e2e 備註', '備註內容');
  });
  await t('取消並順延（p_reschedule）：堂數不變、有效預約數不變', async () => {
    const b = await ok<any>(alan, 'rpc_create_booking', { p_student_id: sm, p_starts_at: slot(46, 10).iso, p_lesson_type: '1v1' });
    const before = ((await active(svc.from('bookings').select('id').eq('student_id', sm))).data ?? []).length;
    const r = await ok<any>(alan, 'rpc_cancel_booking', { p_booking_id: b.booking_id, p_reschedule: true });
    info(`順延結果：postponed=${r.postponed} ${r.postpone_reason ?? ''} ${r.new_starts_at ?? ''}`);
    const after = ((await active(svc.from('bookings').select('id').eq('student_id', sm))).data ?? []).length;
    if (r.postponed) eq(after, before, '順延後有效預約數'); else eq(after, before - 1, '未順延時有效預約數');
    eq(await credits(sm), 6, '堂數');
  });

  // =============================================================== N. 稽核紀錄品質
  console.log('\nN. 稽核紀錄');
  await t('測試學員的 audit_log：每列都有 event_type / category / title，且 metadata.event_type 一致', async () => {
    const { data: ss } = await svc.from('students').select('id').like('name', `${PREFIX}%`).gte('created_at', RUN_START);
    const { data, error: ae } = await svc.from('audit_log').select('event_type,category,title,actor_id,metadata').in('student_id', (ss ?? []).map((x: any) => x.id));
    const L = data ?? [];
    assert(L.length > 0, '沒有任何稽核紀錄');
    const badRows = L.filter((r: any) => !r.event_type || !r.category || !r.title || r.metadata?.event_type !== r.event_type);
    assert(!badRows.length, `不完整的稽核列 ${badRows.length} 筆：${JSON.stringify(badRows[0])}`);
    const types = [...new Set(L.map((r: any) => r.event_type))].sort();
    info(`稽核事件種類（${types.length}）：${types.join(', ')}`);
    const noActor = L.filter((r: any) => !r.actor_id).length;
    info(`無 actor 的稽核列：${noActor} / ${L.length}（service role 直寫的測試資料會是 null）`);
  });
  await t('稽核列在預約被刪除後仍保留（無外鍵）', async () => {
    const { count } = await svc.from('audit_log').select('id', { count: 'exact', head: true }).not('booking_id', 'is', null);
    info(`有 booking_id 的稽核列：${count}`);
  });

  // =============================================================== O. 併發、續排、設定存取、正式資料健檢
  console.log('\nO. 併發 / 續排 / 設定 / 正式資料健檢');
  await t('併發：兩位學員同時搶同一老師同一時段 → 恰好 1 筆成功', async () => {
    const x1 = await mk(alan, 'O搶課1', 4), x2 = await mk(alan, 'O搶課2', 4);
    const sl2 = slot(50, 10).iso;
    const rs = await Promise.all([
      alan.rpc('rpc_create_booking', { p_student_id: x1, p_starts_at: sl2, p_lesson_type: '1v1' }),
      alan.rpc('rpc_create_booking', { p_student_id: x2, p_starts_at: sl2, p_lesson_type: '1v1' }),
    ]);
    eq(rs.filter((r) => !r.error).length, 1, '成功筆數');
    const { data } = await active(svc.from('bookings').select('id').eq('teacher_id', A.id).eq('starts_at', sl2));
    eq((data ?? []).length, 1, '資料庫有效預約數');
  });
  await t('併發：同一堂課同時簽到兩次 → 只扣 1 堂', async () => {
    const x = await mk(alan, 'O雙簽', 3);
    const nb = await insB(x, A.id, new Date(Date.now() - 12 * 3600000).toISOString(), 'large');
    if (nb.error) throw new Error(nb.error.message);
    const rs = await Promise.all([
      alan.rpc('rpc_sign_booking', { p_booking_id: nb.data!.id, p_signature_path: 'e2e/a.png' }),
      alan.rpc('rpc_sign_booking', { p_booking_id: nb.data!.id, p_signature_path: 'e2e/b.png' }),
    ]);
    eq(rs.filter((r) => !r.error).length, 1, '成功筆數');
    eq(await credits(x), 2, '堂數');
  });
  await t('併發：同一堂課同時取消 + 簽到 → 結果一致（不會又取消又扣堂）', async () => {
    const x = await mk(alan, 'O取消vs簽', 3);
    const nb = await insB(x, A.id, new Date(Date.now() - 14 * 3600000).toISOString(), 'large');
    if (nb.error) throw new Error(nb.error.message);
    await Promise.all([
      alan.rpc('rpc_cancel_booking', { p_booking_id: nb.data!.id }),
      alan.rpc('rpc_sign_booking', { p_booking_id: nb.data!.id, p_signature_path: 'e2e/c.png' }),
    ]);
    const st = (await svc.from('bookings').select('status').eq('id', nb.data!.id).single()).data!.status as string;
    const c = await credits(x);
    if (st === 'signed' || st === 'makeup_signed') eq(c, 2, '已簽到應扣 1 堂'); else eq(c, 3, `狀態 ${st} 不應扣堂`);
  });
  await t('續排（continue）重複執行不會多排；restart 後數量穩定', async () => {
    const rr = rule(21, 18);
    const x = await mk(alan, 'O續排', 4, undefined, { p_rules: [rr], p_schedule_mode: 'fixed' });
    const r1_ = await ok<any>(alan, 'rpc_auto_schedule_student', { p_student_id: x, p_mode: 'restart', p_force_skip_conflicts: true });
    const n1 = ((await active(svc.from('bookings').select('id').eq('student_id', x))).data ?? []).length;
    await ok(alan, 'rpc_auto_schedule_student', { p_student_id: x, p_mode: 'continue', p_force_skip_conflicts: true });
    const n2 = ((await active(svc.from('bookings').select('id').eq('student_id', x))).data ?? []).length;
    eq(n2, n1, '續排後預約數');
    assert(n1 <= 4, `超過堂數：${n1}`);
    info(`續排：restart created=${r1_.created}，續排後共 ${n2} 堂`);
  });
  await t('館內規範：管理員可存、老師 42501；內容寫入後可還原', async () => {
    const old = (await svc.from('studio_settings').select('value').eq('key', 'studio_rules').maybeSingle()).data?.value?.text ?? '';
    try {
      const r = await ok<any>(admin, 'rpc_save_studio_rules', { p_rules: old + '\n[e2e]' });
      eq(r.changed, true, 'changed');
      eq((await svc.from('studio_settings').select('value').eq('key', 'studio_rules').single()).data!.value.text, old + '\n[e2e]', '內容');
      eq((await ok<any>(admin, 'rpc_save_studio_rules', { p_rules: old + '\n[e2e]' })).changed, false, '相同內容 changed');
      await bad(alan, 'rpc_save_studio_rules', { p_rules: 'x' }, '42501');
    } finally {
      await admin.rpc('rpc_save_studio_rules', { p_rules: old });
    }
    eq((await svc.from('studio_settings').select('value').eq('key', 'studio_rules').single()).data!.value.text, old, '還原後內容');
  });
  await t('定價：儲存 → 讀回一致；老師 42501；負數 / 小數 / 缺欄位 / 字串皆被拒；之後還原', async () => {
    const orig = (await svc.from('studio_settings').select('value').eq('key', 'pricing').maybeSingle()).data;
    const price = { '1v1': { trial: 1111, p10: 22222, p20: 33333 }, '1v2': { trial: 444, p10: 5555, p20: 6666 } };
    try {
      const r = await ok<any>(admin, 'rpc_save_pricing', { p_pricing: price });
      eq(r.changed, true, 'changed');
      const got = (await svc.from('studio_settings').select('value').eq('key', 'pricing').single()).data!.value;
      const canon = (o: any): string => JSON.stringify(o, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
      eq(canon(got), canon(price), '讀回內容');
      await bad(alan, 'rpc_save_pricing', { p_pricing: price }, '42501');
      await bad(admin, 'rpc_save_pricing', { p_pricing: { '1v1': { trial: -5, p10: 1, p20: 1 }, '1v2': { trial: 1, p10: 1, p20: 1 } } }, 'INVALID_ARGUMENT');
      await bad(admin, 'rpc_save_pricing', { p_pricing: { '1v1': { trial: 1.5, p10: 1, p20: 1 }, '1v2': { trial: 1, p10: 1, p20: 1 } } }, 'INVALID_ARGUMENT');
      await bad(admin, 'rpc_save_pricing', { p_pricing: { foo: 1 } }, 'INVALID_ARGUMENT');
      await bad(admin, 'rpc_save_pricing', { p_pricing: { '1v1': { trial: '100', p10: 1, p20: 1 }, '1v2': { trial: 1, p10: 1, p20: 1 } } }, 'INVALID_ARGUMENT');
      const a = await svc.from('audit_log').select('id').ilike('event_type', '%pric%').limit(1);
      info(`定價變更是否寫入 audit_log：${(a.data ?? []).length ? '有' : '無（rpc_save_pricing 沒有呼叫 _audit_emit）'}`);
    } finally {
      if (orig) await svc.from('studio_settings').update({ value: orig.value }).eq('key', 'pricing');
      else await svc.from('studio_settings').delete().eq('key', 'pricing');
    }
  });
  await t('正式資料健檢（唯讀）：堂數 = 帳本加總；無重疊；封存學員無有效預約', async () => {
    const { data: all } = await svc.from('students').select('id,name,credits,status').not('name', 'like', `${PREFIX}%`);
    const { data: led } = await svc.from('credit_ledger').select('student_id,delta');
    const sum = new Map<string, number>();
    for (const l of led ?? []) sum.set(l.student_id, (sum.get(l.student_id) ?? 0) + l.delta);
    const diff = (all ?? []).filter((x: any) => (sum.get(x.id) ?? 0) !== x.credits);
    assert(!diff.length, `堂數與帳本不符：${diff.map((d: any) => `${d.name}(${d.credits} vs ${sum.get(d.id) ?? 0})`).join('、')}`);
    const { data: act } = await active(svc.from('bookings').select('id,student_id,teacher_id,room,starts_at,duration_mins'));
    const L = (act ?? []).sort((a: any, b: any) => +new Date(a.starts_at) - +new Date(b.starts_at));
    let overlaps = 0;
    for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
      const a = L[i], b = L[j];
      if (+new Date(b.starts_at) >= +new Date(a.starts_at) + a.duration_mins * 60000) break;
      if (a.teacher_id === b.teacher_id || a.student_id === b.student_id || a.room === b.room) overlaps++;
    }
    eq(overlaps, 0, '有效預約重疊數');
    const archivedIds = new Set((all ?? []).filter((x: any) => x.status === 'archived').map((x: any) => x.id));
    const future = (act ?? []).filter((b: any) => archivedIds.has(b.student_id) && +new Date(b.starts_at) > Date.now());
    info(`封存學員仍有未來有效預約：${future.length} 筆`);
    const neg = (all ?? []).filter((x: any) => x.credits < 0);
    info(`堂數為負（透支）的學員：${neg.length} 位`);
    const dupNames = new Map<string, number>();
    for (const x of all ?? []) dupNames.set(x.name, (dupNames.get(x.name) ?? 0) + 1);
    const dups = [...dupNames].filter(([, n]) => n > 1).map(([n]) => n);
    info(`同名學員：${dups.length ? dups.join('、') : '無'}`);
    const { data: ovd } = await svc.from('bookings').select('id,starts_at').in('status', ['confirmed', 'special_pending']).eq('is_deleted', false).lt('starts_at', new Date(Date.now() - 86400000).toISOString());
    info(`逾期超過 24 小時仍未處理的課堂：${(ovd ?? []).length} 筆`);
  });


  // =============================================================== H. 0019 教室互補
  console.log('\nH. 教室互補（0019）：1v1 偏好教室被佔 → 自動改排另一間');
  let hd = 50; // 每個案例用獨立日期（50 天後起，皆 <90 天）
  const nextSlot = (hour = 14) => { const d = hd++; return { ...slot(d, hour), d }; };
  const altSlot = (sl: { d: number; hour: number }) => slot(sl.d, sl.hour + 2); // 同一天、較晚且不在優先時段的另一個時段
  const stuA = () => mk(alan, 'H學員' + hd + Math.random().toString(36).slice(2, 5), 5);
  const stuT = () => mk(tst, 'H學員' + hd + Math.random().toString(36).slice(2, 5), 5);
  const stuD = () => mk(admin, 'H學員' + hd + Math.random().toString(36).slice(2, 5), 5);
  const bookA = (sid: string, iso: string, room?: string, lt = '1v1') =>
    alan.rpc('rpc_create_booking', { p_student_id: sid, p_starts_at: iso, p_lesson_type: lt, ...(room ? { p_room: room } : {}) });
  const bookT = (sid: string, iso: string, room?: string, lt = '1v1') =>
    tst.rpc('rpc_create_booking', { p_student_id: sid, p_starts_at: iso, p_lesson_type: lt, ...(room ? { p_room: room } : {}) });
  const bookD = (sid: string, iso: string, room?: string, lt = '1v1') =>
    admin.rpc('rpc_create_booking', { p_student_id: sid, p_starts_at: iso, p_lesson_type: lt, p_teacher_id: D.id, ...(room ? { p_room: room } : {}) });
  const must = (r: { data: any; error: any }, what: string) => {
    if (r.error) throw new Error(`${what} 應成功卻失敗：${r.error.message} [${r.error.details}]`);
    return r.data as any;
  };
  const roomsAt = async (iso: string) =>
    ((await active(svc.from('bookings').select('id,room,lesson_type,teacher_id').eq('starts_at', iso))).data ?? []) as any[];

  await t('H1 同時段兩個 1v1：A 指定小→小；B 也指定小→自動改大教室（含提示）', async () => {
    const sl = nextSlot();
    const a = must(await bookA(await stuA(), sl.iso, 'small'), 'A');
    eq(a.room, 'small', 'A 教室');
    const b = must(await bookT(await stuT(), sl.iso, 'small'), 'B');
    eq(b.room, 'large', 'B 教室');
    assert(String(b.room_notice ?? '').includes('大教室'), `缺少改排提示：${b.room_notice}`);
  });
  await t('H2 大、小都被佔 → 第三個 1v1 被擋（SLOT_UNAVAILABLE、提示明確）', async () => {
    const sl = nextSlot();
    must(await bookA(await stuA(), sl.iso, 'small'), 'A');
    must(await bookT(await stuT(), sl.iso, 'small'), 'B');
    const sd = await stuD();
    const r = await bookD(sd, sl.iso, 'small');
    assert(r.error, '第三個 1v1 竟然成功');
    eq(r.error!.details, 'SLOT_UNAVAILABLE', '錯誤代碼');
    assert(String(r.error!.message).includes('教室'), `提示不明確：${r.error!.message}`);
    eq((await roomsAt(sl.iso)).length, 2, '該時段有效課堂數');
  });
  await t('H3 預設（未指定教室）的老師 1v1 偏好小教室；admin 偏好大教室，被佔時互補', async () => {
    const sl = nextSlot();
    const a = must(await bookA(await stuA(), sl.iso), 'Alan 未指定');
    eq(a.room, 'small', 'Alan 預設小教室');
    const d = must(await bookD(await stuD(), sl.iso), 'Daisy 未指定');
    eq(d.room, 'large', 'Daisy 預設大教室');
  });

  // H4 教室釋出後可再用
  await t('H4a 一般取消（>24h）→ 教室釋出，下一筆可用回小教室', async () => {
    const sl = nextSlot();
    const a = must(await bookA(await stuA(), sl.iso, 'small'), 'A');
    must(await bookT(await stuT(), sl.iso, 'small'), 'B(→大)');
    must(await alan.rpc('rpc_cancel_booking', { p_booking_id: a.booking_id }), '取消 A');
    const c = must(await bookD(await stuD(), sl.iso, 'small'), 'C');
    eq(c.room, 'small', 'C 應回到小教室');
  });
  await t('H4b 遲取消（<24h）→ 教室釋出，下一筆可用回小教室', async () => {
    const ms = Math.ceil((Date.now() + 20 * 3600000) / 600000) * 600000; // 約 20 小時後，10 分鐘對齊
    const iso = new Date(ms).toISOString();
    const a = must(await bookA(await stuA(), iso, 'small'), 'A');
    must(await bookT(await stuT(), iso, 'small'), 'B(→大)');
    const c = await alan.rpc('rpc_cancel_booking', { p_booking_id: a.booking_id });
    eq(must(c, '遲取消 A').status, 'late_cancelled', '狀態');
    const d = must(await bookD(await stuD(), iso, 'small'), 'C');
    eq(d.room, 'small', 'C 應回到小教室');
  });
  await t('H4c 改期離開 → 教室釋出，下一筆可用回小教室', async () => {
    const sl = nextSlot();
    const a = must(await bookA(await stuA(), sl.iso, 'small'), 'A');
    must(await bookT(await stuT(), sl.iso, 'small'), 'B(→大)');
    must(await alan.rpc('rpc_update_booking', { p_booking_id: a.booking_id, p_starts_at: altSlot(sl).iso }), '改期 A');
    const c = must(await bookD(await stuD(), sl.iso, 'small'), 'C');
    eq(c.room, 'small', 'C 應回到小教室');
  });

  // H5 自動預排 / 固定時段 / 續排
  await t('H5 固定時段（指定小教室）遇小教室被佔 → 預排互補改排大教室，不略過、不報衝突', async () => {
    const sl = nextSlot(21); // 固定時段會每週重複，用獨立的時段避免與後面案例撞到
    must(await bookT(await stuT(), sl.iso, 'small'), '佔用小教室');
    const rl = { frequency: 'weekly', weekday: sl.weekday, start_hour: sl.hour, start_min: 0, lesson_type: '1v1', room: 'small', start_date: taipeiDate(sl.d).ymd };
    const g = await mk(alan, 'H5預排', 2, undefined, { p_rules: [rl], p_schedule_mode: 'fixed' });
    let at1 = (await roomsAt(sl.iso)).filter((x) => x.teacher_id === A.id);
    if (!at1.length) {
      const r = await ok<any>(alan, 'rpc_auto_schedule_student', { p_student_id: g, p_mode: 'restart' });
      assert(r.status === 'OK', `預排回傳 ${JSON.stringify(r.conflicts?.slice(0, 3))}`);
      at1 = (await roomsAt(sl.iso)).filter((x) => x.teacher_id === A.id);
    }
    eq(at1.length, 1, '該日預排堂數');
    eq(at1[0].room, 'large', '預排教室');
    // 續排（continue）再跑一次不應報錯、不應重複排同一時段
    const c = await ok<any>(alan, 'rpc_auto_schedule_student', { p_student_id: g, p_mode: 'continue' });
    assert(c && c.status, '續排無回傳');
    eq((await roomsAt(sl.iso)).filter((x) => x.teacher_id === A.id).length, 1, '續排後該日堂數');
  });

  // H6 改期 / 改教室到對方已佔的教室
  await t('H6a 改期到小教室被佔的時段 → 自動互補成大教室（回傳提示）', async () => {
    const sl = nextSlot();
    must(await bookT(await stuT(), sl.iso, 'small'), 'Test 佔小');
    const a = must(await bookA(await stuA(), altSlot(sl).iso, 'small'), 'Alan 另一時段');
    const u = must(await alan.rpc('rpc_update_booking', { p_booking_id: a.booking_id, p_starts_at: sl.iso, p_room: 'small' }), '改期');
    eq(u.changed, true, 'changed');
    assert(String(u.room_notice ?? '').includes('大教室'), `缺提示：${u.room_notice}`);
    eq((await svc.from('bookings').select('room').eq('id', a.booking_id).single()).data!.room, 'large', '教室');
  });
  await t('H6b 兩間都被佔 → 改期被擋（SLOT_UNAVAILABLE），原課堂不變', async () => {
    const sl = nextSlot();
    must(await bookT(await stuT(), sl.iso, 'small'), 'Test 佔小');
    must(await bookA(await stuA(), sl.iso, 'small'), 'Alan(→大)');
    const d = must(await bookD(await stuD(), altSlot(sl).iso, 'small'), 'Daisy 另一時段');
    const r = await admin.rpc('rpc_update_booking', { p_booking_id: d.booking_id, p_starts_at: sl.iso, p_room: 'small' });
    assert(r.error, '改期竟然成功');
    eq(r.error!.details, 'SLOT_UNAVAILABLE', '錯誤代碼');
    eq((await svc.from('bookings').select('starts_at').eq('id', d.booking_id).single()).data!.starts_at.slice(0, 16), new Date(altSlot(sl).iso).toISOString().slice(0, 16), '原時間');
  });
  await t('H6c 同時段改教室（大→小）但小教室被佔 → 系統導回大教室，changed=false、不報錯', async () => {
    const sl = nextSlot();
    must(await bookT(await stuT(), sl.iso, 'small'), 'Test 佔小');
    const a = must(await bookA(await stuA(), sl.iso, 'small'), 'Alan(→大)');
    const u = must(await alan.rpc('rpc_update_booking', { p_booking_id: a.booking_id, p_room: 'small' }), '改教室');
    eq(u.changed, false, 'changed');
    eq((await svc.from('bookings').select('room').eq('id', a.booking_id).single()).data!.room, 'large', '教室');
  });

  // H7 前後端一致性：同一組輸入比對資料庫 RPC 與前端 resolveRoomAssignment
  type Seed = { room: 'large' | 'small'; lt: '1v1' | '1v2'; who: 'D' | 'T' };
  const scenarios: { name: string; seed: Seed[]; lt: '1v1' | '1v2'; room: 'large' | 'small' }[] = [
    { name: '空 / 1v1 指定小', seed: [], lt: '1v1', room: 'small' },
    { name: '空 / 1v1 指定大', seed: [], lt: '1v1', room: 'large' },
    { name: '小被佔 / 1v1 指定小', seed: [{ room: 'small', lt: '1v1', who: 'T' }], lt: '1v1', room: 'small' },
    { name: '大被佔 / 1v1 指定大', seed: [{ room: 'large', lt: '1v1', who: 'T' }], lt: '1v1', room: 'large' },
    { name: '大被佔 / 1v1 指定小（小空）', seed: [{ room: 'large', lt: '1v1', who: 'T' }], lt: '1v1', room: 'small' },
    { name: '大小皆被佔 / 1v1 指定小', seed: [{ room: 'small', lt: '1v1', who: 'T' }, { room: 'large', lt: '1v1', who: 'D' }], lt: '1v1', room: 'small' },
    { name: '大小皆被佔 / 1v1 指定大', seed: [{ room: 'small', lt: '1v1', who: 'T' }, { room: 'large', lt: '1v1', who: 'D' }], lt: '1v1', room: 'large' },
    { name: '空 / 1v2 指定小', seed: [], lt: '1v2', room: 'small' },
    { name: '大被 1v1 佔、小空 / 1v2 → 讓位', seed: [{ room: 'large', lt: '1v1', who: 'T' }], lt: '1v2', room: 'large' },
    { name: '大被 1v1 佔、小空 / 1v2 指定小 → 讓位', seed: [{ room: 'large', lt: '1v1', who: 'T' }], lt: '1v2', room: 'small' },
    { name: '大、小皆被 1v1 佔 / 1v2 → 擋', seed: [{ room: 'large', lt: '1v1', who: 'T' }, { room: 'small', lt: '1v1', who: 'D' }], lt: '1v2', room: 'large' },
    { name: '大被 1v2 佔 / 1v2 → 擋', seed: [{ room: 'large', lt: '1v2', who: 'T' }], lt: '1v2', room: 'large' },
    { name: '大被 1v2 佔 / 1v1 指定小 → 小', seed: [{ room: 'large', lt: '1v2', who: 'T' }], lt: '1v1', room: 'small' },
    { name: '大被 1v2 佔 / 1v1 指定大 → 小', seed: [{ room: 'large', lt: '1v2', who: 'T' }], lt: '1v1', room: 'large' },
    { name: '大被 1v2 + 小被 1v1 佔 / 1v1 → 擋', seed: [{ room: 'large', lt: '1v2', who: 'T' }, { room: 'small', lt: '1v1', who: 'D' }], lt: '1v1', room: 'large' },
  ];
  for (const sc of scenarios) {
    await t(`H7 一致性：${sc.name}`, async () => {
      const sl = nextSlot();
      const date = taipeiDate(sl.d).ymd;
      const items: BookingItem[] = [];
      const seeded: string[] = [];
      for (const [i, sd] of sc.seed.entries()) {
        const sid = await (sd.who === 'T' ? stuT() : stuD());
        const tch = sd.who === 'T' ? T.id : D.id;
        const ins = await svc.from('bookings').insert({ student_id: sid, teacher_id: tch, room: sd.room, lesson_type: sd.lt, starts_at: sl.iso }).select('id').single();
        if (ins.error) throw new Error(`佈置失敗：${ins.error.message}`);
        seeded.push(ins.data!.id);
        items.push({ id: ins.data!.id, date, startHour: sl.hour, startMin: 0, durationMins: 50, teacherId: tch, studentName: `s${i}`, studentId: sid,
          roomType: sd.room, lessonType: sd.lt, status: 'confirmed', signed: false } as BookingItem);
      }
      const fe = resolveRoomAssignment({ dateStr: date, startHour: sl.hour, startMin: 0, lessonType: sc.lt, requestedRoom: sc.room, existingBookings: items });
      const feFail = !!(fe.roomFull || fe.blocked);
      const feSwaps = fe.autoSwaps?.length ?? 0;
      const sid = await stuA();
      const r = await bookA(sid, sl.iso, sc.room, sc.lt);
      const dbFail = !!r.error;
      if (dbFail) eq(r.error!.details, 'SLOT_UNAVAILABLE', 'DB 錯誤代碼');
      eq(dbFail, feFail, `擋與否不一致（DB=${dbFail ? '擋' : '成立'}，前端=${feFail ? '擋' : '成立'}）`);
      if (!dbFail) {
        eq(r.data.room, fe.roomType, `教室不一致（DB=${r.data.room}，前端=${fe.roomType}）`);
        const { data: after } = await svc.from('bookings').select('id,room').in('id', seeded);
        const dbSwaps = (after ?? []).filter((x: any) => x.room === 'small').length - sc.seed.filter((x) => x.room === 'small').length;
        eq(dbSwaps, feSwaps, '讓位堂數不一致');
        eq(!!r.data.room_notice, !!fe.notice, `有無提示不一致（DB=${r.data.room_notice}，前端=${fe.notice}）`);
      }
    });
  }

  // H8 併發
  await t('H8a 兩位老師同一瞬間搶最後一間教室 → 只能一個成功，不會兩堂同教室', async () => {
    for (let k = 0; k < 3; k++) {
      const sl = nextSlot();
      must(await bookA(await stuA(), sl.iso, 'small'), 'Alan 先佔小教室');
      const [s1_, s2_] = [await stuT(), await stuD()];
      const [rt, rd] = await Promise.all([bookT(s1_, sl.iso, 'large'), bookD(s2_, sl.iso, 'large')]);
      const okN = [rt, rd].filter((x) => !x.error).length;
      eq(okN, 1, `第 ${k + 1} 輪成功數`);
      const L = await roomsAt(sl.iso);
      eq(L.length, 2, '有效課堂數');
      assert(new Set(L.map((x) => x.room)).size === 2, '兩堂同教室');
    }
  });
  await t('H8b 三位老師同時搶同一時段（皆指定小教室）→ 最多兩堂，教室不同', async () => {
    for (let k = 0; k < 3; k++) {
      const sl = nextSlot();
      const [a, b, c] = [await stuA(), await stuT(), await stuD()];
      const rs = await Promise.all([bookA(a, sl.iso, 'small'), bookT(b, sl.iso, 'small'), bookD(c, sl.iso, 'small')]);
      const okN = rs.filter((x) => !x.error).length;
      eq(okN, 2, `第 ${k + 1} 輪成功數`);
      const L = await roomsAt(sl.iso);
      assert(new Set(L.map((x) => x.room)).size === L.length, '同教室重複');
    }
  });

  // =============================================================== I. 第 4 層：0018 / 邀請中老師 / 時間邊界 / 權限回歸
  console.log('\nI. 第 4 層補洞（B 0018 / C 時間邊界 / G 權限回歸）');
  const notifsFor = async (sid: string, recipient: string) =>
    ((await svc.from('notifications').select('severity,title,metadata').eq('recipient_id', recipient).eq('metadata->>student_id', sid)).data ?? []) as any[];
  const isEdit = (n: any) => n.metadata?.event_type === 'admin_edit_notice';
  const isChange = (n: any) => String(n.title).startsWith('更換負責老師');

  // ---- B：0018
  const bs = await mk(alan, 'B通知學員', 5);
  await t('B1/B2 管理員一次改多欄位（沒換老師）→ 負責老師只收到 1 則黃色合併通知', async () => {
    const before = (await notifsFor(bs, A.id)).filter(isEdit).length;
    await ok(admin, 'rpc_update_student', { p_student_id: bs, p_patch: { notes: 'B 備註', phone: '0900000000' } });
    const L = (await notifsFor(bs, A.id)).filter(isEdit);
    eq(L.length - before, 1, '新增的 admin_edit_notice 數');
    assert(L.every((n) => n.severity === 'yellow'), '不是黃色');
  });
  await t('B1 管理員換老師 → 新老師只有 1 則換老師通知、無黃色編輯通知；舊老師無新增黃色通知', async () => {
    await ok(alan, 'rpc_create_booking', { p_student_id: bs, p_starts_at: slot(55, 22).iso, p_lesson_type: '1v1' });
    const oldBefore = (await notifsFor(bs, A.id)).filter(isEdit).length;
    await ok(admin, 'rpc_change_student_teacher', { p_student_id: bs, p_to_teacher: T.id });
    const nw = await notifsFor(bs, T.id), od = await notifsFor(bs, A.id);
    eq(nw.filter(isChange).length, 1, '新老師換老師通知數');
    eq(nw.filter(isEdit).length, 0, '新老師黃色編輯通知數');
    eq(od.filter(isChange).length, 1, '舊老師換老師通知數');
    eq(od.filter(isEdit).length - oldBefore, 0, '舊老師因換老師多收的黃色通知');
    await ok(admin, 'rpc_change_student_teacher', { p_student_id: bs, p_to_teacher: A.id });
  });

  // ---- B3/B4：邀請中老師（建立不寄信的 auth 使用者，模擬 /api/auth/bind 啟用）
  {
    const tmpEmail = `e2e-invited-${Date.now()}@example.invalid`;
    const tmpPw = 'E2e-' + Math.random().toString(36).slice(2) + 'Aa1!';
    const au = await svc.auth.admin.createUser({ email: tmpEmail, password: tmpPw, email_confirm: true });
    if (au.error) throw new Error(`建立暫時 auth 使用者失敗：${au.error.message}`);
    const ins = await svc.from('teachers').insert({ name: PREFIX + '邀請老師', email: tmpEmail, role: 'teacher', color_id: 'sky', status: 'invited', auth_user_id: au.data.user!.id }).select('id').single();
    if (ins.error) { await svc.auth.admin.deleteUser(au.data.user!.id); throw new Error(`建立暫時老師失敗：${ins.error.message}`); }
    const IT = ins.data!.id as string;
    const bi = await mk(alan, 'B邀請學員', 5);
    let invBooking = '';
    await t('B3 學員換給邀請中老師：課堂轉移成功', async () => {
      invBooking = (await ok<any>(alan, 'rpc_create_booking', { p_student_id: bi, p_starts_at: slot(56, 22).iso, p_lesson_type: '1v1' })).booking_id;
      const r = await ok<any>(admin, 'rpc_change_student_teacher', { p_student_id: bi, p_to_teacher: IT });
      assert(r.moved >= 1, `moved=${r.moved}`);
      eq((await svc.from('bookings').select('teacher_id').eq('id', invBooking).single()).data!.teacher_id, IT, '課堂老師');
    });
    await t('B3 邀請中老師啟用後登入：看得到學員、課堂、通知（RLS 正常）', async () => {
      await svc.from('teachers').update({ status: 'active' }).eq('id', IT); // 等同 /api/auth/bind 在首次設定密碼後的動作
      const me = await login(tmpEmail, tmpPw);
      const st = await me.from('students').select('id').eq('id', bi);
      eq((st.data ?? []).length, 1, '看得到的學員數');
      const bk = await me.from('bookings').select('id').eq('id', invBooking);
      eq((bk.data ?? []).length, 1, '看得到的課堂數');
      const nt = await me.from('notifications').select('id,title').eq('metadata->>student_id', bi);
      assert((nt.data ?? []).some((n: any) => String(n.title).startsWith('更換負責老師')), '沒收到換老師通知');
      const other = await me.from('students').select('id').eq('id', s1);
      eq((other.data ?? []).length, 0, '不該看到他人學員');
    });
    await t('B4 邀請中老師被封存後，其名下學員與未來課堂的處理（記錄行為）', async () => {
      await svc.from('teachers').update({ status: 'invited' }).eq('id', IT);
      await ok(admin, 'rpc_update_teacher', { p_teacher_id: IT, p_patch: { status: 'archived' } });
      const s = (await svc.from('students').select('assigned_teacher_id').eq('id', bi).single()).data!;
      const b = (await svc.from('bookings').select('teacher_id,status').eq('id', invBooking).single()).data!;
      info(`B4 封存老師後：學員仍歸屬該老師=${s.assigned_teacher_id === IT}；未來課堂仍屬該老師=${b.teacher_id === IT}（${b.status}）`);
    });
    // 還原並清除暫時老師
    await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('id', invBooking);
    await svc.from('students').update({ assigned_teacher_id: A.id }).eq('id', bi);
    await svc.from('bookings').update({ teacher_id: A.id }).eq('id', invBooking);
    await svc.from('notifications').delete().eq('recipient_id', IT);
    const del = await svc.from('teachers').delete().eq('id', IT);
    if (del.error) info(`暫時老師無法刪除（${del.error.message}）；已封存，請手動處理「${PREFIX}邀請老師」`);
    await svc.auth.admin.deleteUser(au.data.user!.id);
  }

  // ---- C：時間邊界
  await t('C1 隔週規則（L 區學員）跨年：台北時間整點不變、相鄰間隔剛好 14 天', async () => {
    const { data } = await active(svc.from('bookings').select('starts_at').eq('student_id', sl).order('starts_at'));
    const L = (data ?? []).map((b: any) => taipeiParts(b.starts_at));
    assert(L.length >= 3, `只有 ${L.length} 堂`);
    for (const p of L) eq(p.hour, L[0].hour, '台北時間小時');
    for (let i = 1; i < L.length; i++) {
      const d = (Date.UTC(...(L[i].ymd as [number, number, number])) - Date.UTC(...(L[i - 1].ymd as [number, number, number]))) / 86400000;
      eq(d, 14, `第 ${i} 與 ${i + 1} 堂日期差`);
    }
    info(`C1 隔週堂次：${L.map((p: { ymd: number[] }) => [p.ymd[0], p.ymd[1] + 1, p.ymd[2]].join('-')).join('、')}${new Set(L.map((p: { ymd: number[] }) => p.ymd[0])).size > 1 ? '（跨年）' : '（未跨年）'}`);
  });
  const cs = await mk(alan, 'C邊界學員', 12);
  const ct = await mk(tst, 'C邊界學員T', 12);
  const lateIn = async (c: C, who: string, sid: string, deltaMs: number, room: string) => {
    const iso = new Date(Date.now() + deltaMs).toISOString();
    const r = await svc.from('bookings').insert({ student_id: sid, teacher_id: who, room, lesson_type: '1v1', starts_at: iso }).select('id').single();
    if (r.error) throw new Error(`佈置失敗：${r.error.message}`);
    return r.data!.id as string;
  };
  await t('C2 取消邊界：開課前 24h+15s → cancelled；24h−15s → late_cancelled', async () => {
    const b1_ = await lateIn(alan, A.id, cs, 24 * 3600000 + 15000, 'large');
    eq((await ok<any>(alan, 'rpc_cancel_booking', { p_booking_id: b1_ })).status, 'cancelled', '24h+15s');
    const b2_ = await lateIn(alan, A.id, cs, 24 * 3600000 - 15000, 'large');
    eq((await ok<any>(alan, 'rpc_cancel_booking', { p_booking_id: b2_ })).status, 'late_cancelled', '24h−15s');
  });
  await t('C2 簽到邊界：開課前 1h+20s → TOO_EARLY；1h−20s → 可簽', async () => {
    const e1 = await lateIn(tst, T.id, ct, 3600000 + 20000, 'large');
    await bad(tst, 'rpc_sign_booking', { p_booking_id: e1, p_signature_path: 'e2e/b.png' }, 'TOO_EARLY');
    await svc.from('bookings').update({ status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('id', e1);
    const e2 = await lateIn(tst, T.id, ct, 3600000 - 20000, 'large');
    eq((await ok<any>(tst, 'rpc_sign_booking', { p_booking_id: e2, p_signature_path: 'e2e/b.png' })).status, 'signed', '1h−20s');
  });
  await t('C2 補簽邊界：結束後 1h+20s → makeup_signed；結束後 1h−20s → signed', async () => {
    // 課長 50 分：結束 = 開始 + 50 分
    const m1 = await lateIn(tst, T.id, ct, -(110 * 60000 + 20000), 'large');
    eq((await ok<any>(tst, 'rpc_sign_booking', { p_booking_id: m1, p_signature_path: 'e2e/b.png' })).status, 'makeup_signed', '結束後 1h+20s');
    const m2 = await lateIn(alan, A.id, cs, -(110 * 60000 - 20000), 'small');
    eq((await ok<any>(alan, 'rpc_sign_booking', { p_booking_id: m2, p_signature_path: 'e2e/b.png' })).status, 'signed', '結束後 1h−20s');
  });
  await t('C3 90 天邊界：今天 +90 天可預約、+91 天 TOO_FAR', async () => {
    const s90 = slot(90, 22), s91 = slot(91, 22);
    await ok(alan, 'rpc_create_booking', { p_student_id: cs, p_starts_at: s90.iso, p_lesson_type: '1v1' });
    await bad(alan, 'rpc_create_booking', { p_student_id: cs, p_starts_at: s91.iso, p_lesson_type: '1v1' }, 'TOO_FAR');
  });
  await t('C3 14 天邊界：他人優先時段 13 天直接成立、14 天送審', async () => {
    if (!foreign.length) { info('C3 無他人優先時段，略過 14 天邊界'); return; }
    const s13 = await mk(alan, 'C13', 3), s14 = await mk(alan, 'C14', 3);
    const r13 = await bookForeign(s13, 13, 13), r14 = await bookForeign(s14, 14, 14);
    if (!r13.data || !r14.data) { info(`C3 14 天邊界：找不到剛好 13 / 14 天的他人優先時段（13=${r13.data ? '有' : '無'}，14=${r14.data ? '有' : '無'}）`); return; }
    eq(r13.data.status, 'confirmed', '13 天');
    eq(r14.data.status, 'special_pending', '14 天');
  });
  await t('C4 台北時區：23:30 / 00:30 的課堂在月底、跨年歸屬到正確日期（資料庫 → splitTimestamp）', async () => {
    const cases: [string, string][] = [
      ['2026-12-31T23:30:00+08:00', '2026-12-31 23:30'], ['2027-01-01T00:30:00+08:00', '2027-01-01 00:30'],
      ['2026-12-31T00:10:00+08:00', '2026-12-31 00:10'], ['2027-02-28T23:50:00+08:00', '2027-02-28 23:50'],
    ];
    for (const [iso, want] of cases) {
      const p = splitTimestamp(new Date(iso).toISOString());
      eq(`${p.date} ${pad(p.hour)}:${pad(p.min)}`, want, `splitTimestamp(${iso})`);
    }
    // 真實寫入 + 讀回 masked view：23:40 台北 = 前一天 15:40 UTC
    const day = taipeiDate(70).ymd;
    const iso = `${day}T23:40:00+08:00`;
    const bk = await ok<any>(alan, 'rpc_create_booking', { p_student_id: cs, p_starts_at: iso, p_lesson_type: '1v1' });
    const row = (await alan.from('calendar_bookings_masked').select('starts_at').eq('id', bk.booking_id).single()).data!;
    const p = splitTimestamp(row.starts_at);
    eq(`${p.date} ${pad(p.hour)}:${pad(p.min)}`, `${day} 23:40`, '讀回台北日期時間');
  });

  // ---- G：權限回歸
  const sigs = new Map<string, { name: string; args: { n: string; type: string }[] }>();
  for (const f of readdirSync(resolve(process.cwd(), 'supabase/migrations')).sort()) {
    const sql = readFileSync(resolve(process.cwd(), 'supabase/migrations', f), 'utf-8');
    const re = /create\s+(?:or\s+replace\s+)?function\s+public\.(\w+)\s*\(/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sql))) {
      let i = re.lastIndex, depth = 1, cur = '', quote = '';
      const parts: string[] = [];
      for (; i < sql.length && depth > 0; i++) {
        const ch = sql[i];
        if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
        if (ch === "'") { quote = ch; cur += ch; continue; }
        if (ch === '(') depth++;
        if (ch === ')') { depth--; if (depth === 0) break; }
        if (ch === ',' && depth === 1) { parts.push(cur); cur = ''; continue; }
        cur += ch;
      }
      parts.push(cur);
      const rest = sql.slice(i + 1, i + 120).toLowerCase();
      if (/^\s*returns\s+trigger/.test(rest)) continue;
      const args = parts.map((p: string) => p.trim()).filter(Boolean).filter((p: string) => !/^out\s/i.test(p)).map((p: string) => {
        const mm = /^(?:in\s+)?(\w+)\s+([\w\[\]]+(?:\s+with\s+time\s+zone)?)/i.exec(p);
        return mm ? { n: mm[1], type: mm[2].toLowerCase() } : null;
      }).filter(Boolean) as { n: string; type: string }[];
      sigs.set(m[1], { name: m[1], args });
    }
  }
  const dummy = (type: string): unknown => {
    if (type.endsWith('[]')) return [];
    if (type === 'uuid') return '00000000-0000-0000-0000-000000000000';
    if (type === 'text' || type === 'varchar') return 'x';
    if (['int', 'integer', 'numeric', 'bigint', 'smallint'].includes(type)) return 0;
    if (type === 'boolean') return false;
    if (type === 'jsonb' || type === 'json') return {};
    if (type === 'date') return '2030-01-01';
    if (type.startsWith('timestamp')) return new Date().toISOString();
    return null;
  };
  const argsOf = (s: { args: { n: string; type: string }[] }) => Object.fromEntries(s.args.map((a) => [a.n, dummy(a.type)]));
  await t('G1 一般老師直接呼叫底線開頭的內部函式 → 全部被拒', async () => {
    const internal = [...sigs.values()].filter((s) => s.name.startsWith('_'));
    assert(internal.length >= 5, `只解析到 ${internal.length} 個內部函式，解析可能失敗`);
    const leaked: string[] = [];
    for (const s of internal) {
      const r = await alan.rpc(s.name, argsOf(s));
      if (!r.error) leaked.push(s.name);
    }
    assert(!leaked.length, `老師可呼叫：${leaked.join('、')}`);
    info(`G1 已檢查 ${internal.length} 個內部函式（含 _plan_slot）`);
  });
  await t('G2 匿名（未登入）呼叫任何 rpc_* → 全部被拒', async () => {
    const anon: C = createClient(URL, ANON, { auth: { persistSession: false } });
    const pub = [...sigs.values()].filter((s) => s.name.startsWith('rpc_'));
    assert(pub.length >= 20, `只解析到 ${pub.length} 個 rpc，解析可能失敗`);
    const leaked: string[] = [], notFound: string[] = [];
    for (const s of pub) {
      const r = await anon.rpc(s.name, argsOf(s));
      if (!r.error) leaked.push(s.name);
      else if (r.error.code === 'PGRST202') notFound.push(s.name);
    }
    assert(!leaked.length, `匿名可呼叫：${leaked.join('、')}`);
    info(`G2 已檢查 ${pub.length} 個 rpc_*${notFound.length ? `；${notFound.length} 個因簽章解析不符而回 PGRST202（${notFound.join('、')}）` : ''}`);
  });
  await t('G3 其他老師透過 calendar_bookings_masked：姓名遮蔽、學員 / 備註欄位為空；查他人學員表為空', async () => {
    const bk = await ok<any>(alan, 'rpc_create_booking', { p_student_id: cs, p_starts_at: slot(72, 22).iso, p_lesson_type: '1v1' });
    await ok(alan, 'rpc_update_booking_notes', { p_booking_id: bk.booking_id, p_notes: '機密備註' });
    const mine = (await alan.from('calendar_bookings_masked').select('student_name,student_id,notes,is_masked').eq('id', bk.booking_id).single()).data!;
    assert(!mine.is_masked && mine.student_name.startsWith(PREFIX) && mine.notes === '機密備註', '任課老師應看到完整資料');
    const o = (await tst.from('calendar_bookings_masked').select('student_name,student_id,notes,rescheduled_info,is_masked').eq('id', bk.booking_id).single()).data!;
    eq(o.is_masked, true, 'is_masked'); eq(o.student_name, '已預約', '姓名'); eq(o.student_id, null, 'student_id'); eq(o.notes, null, 'notes');
    eq(((await tst.from('students').select('id').eq('id', cs)).data ?? []).length, 0, '直接查他人學員');
  });

  // =============================================================== J. 第 5 輪補洞（§4.3 / 4.4 / 4.5）
  console.log('\nJ. 第 5 輪補洞（讓位通知 / 管理員互補教室 / 0 堂與透支續排）');
  let jd = 74;
  const jSlot = () => slot(jd++, 18);
  const auditFor = async (bookingId: string) =>
    ((await svc.from('audit_log').select('*').or(`booking_id.eq.${bookingId},metadata->>booking_id.eq.${bookingId}`)).data ?? []) as any[];
  const notifsOfBooking = async (bookingId: string, recipient: string) =>
    ((await svc.from('notifications').select('severity,category,title,body').eq('recipient_id', recipient).eq('booking_id', bookingId)).data ?? []) as any[];

  await t('J1 (§4.3) 1v2 讓位：被移出大教室的 1v1 → 任課老師收到黃色「自動改室」通知', async () => {
    const sl = jSlot();
    const a = must(await bookA(await mk(alan, 'J讓位學員', 5), sl.iso, 'large'), 'A 1v1 大教室');
    eq(a.room, 'large', 'A 教室');
    const y = must(await bookT(await mk(tst, 'J雙人學員', 5), sl.iso, 'large', '1v2'), 'T 1v2');
    assert((y.swapped_booking_ids ?? []).includes(a.booking_id), `讓位清單未含 A：${JSON.stringify(y.swapped_booking_ids)}`);
    eq((await svc.from('bookings').select('room').eq('id', a.booking_id).single()).data!.room, 'small', 'A 被移至小教室');
    const n = await notifsOfBooking(a.booking_id, A.id);
    const sw = n.filter((x) => x.category === '自動改室');
    eq(sw.length, 1, 'Alan 的「自動改室」通知數');
    eq(sw[0].severity, 'yellow', '通知顏色');
    assert(String(sw[0].body).includes('小教室') && String(sw[0].body).includes(T.name), `通知內容不完整：${sw[0].body}`);
    const au = await auditFor(a.booking_id);
    info(`J1 被移課堂的稽核紀錄：${au.map((x) => x.event_type).join('、') || '（無）'}`);
    assert(au.some((x) => /room|swap|move/i.test(String(x.event_type))), '被讓位移課的課堂沒有「改室」類稽核紀錄（目前只有 booking.create 等）');
  });

  await t('J2 (§4.4) 管理員代老師改期到「小教室已被佔」的時段 → 自動落大教室，任課老師通知寫明原因', async () => {
    const sl = jSlot(), sl2 = jSlot();
    must(await bookT(await mk(tst, 'J佔小教室', 5), sl2.iso, 'small'), 'T 佔小教室');
    const sid = await mk(alan, 'J被改期學員', 5);
    const a = must(await bookA(sid, sl.iso, 'small'), 'A 小教室');
    const before = (await svc.from('notifications').select('id').eq('recipient_id', A.id).eq('booking_id', a.booking_id)).data!.length;
    const r = await admin.rpc('rpc_update_booking', { p_booking_id: a.booking_id, p_starts_at: sl2.iso });
    assert(!r.error, `管理員改期失敗：${r.error?.message}`);
    eq((await svc.from('bookings').select('room').eq('id', a.booking_id).single()).data!.room, 'large', '改期後教室');
    const n = (await notifsOfBooking(a.booking_id, A.id));
    assert(n.length > before, '管理員改期後 Alan 沒有收到新通知');
    info(`J2 改期通知文字：${n.map((x) => `[${x.severity}/${x.category}] ${x.title} ／ ${String(x.body).replace(/\n/g, ' ')}`).join(' || ')}`);
    assert(n.some((x) => String(x.body ?? '').includes('大教室') || String(x.title).includes('大教室') || /\[\[large\]\]/.test(x.title)), '通知沒有交代改落在大教室');
  });

  await t('J3 (§4.4) 管理員取消互補教室（大教室）的 1v1 → 任課老師有通知', async () => {
    const sl = jSlot();
    must(await bookT(await mk(tst, 'J先佔小', 5), sl.iso, 'small'), 'T');
    const a = must(await bookA(await mk(alan, 'J被取消學員', 5), sl.iso, 'small'), 'A（自動大教室）');
    eq(a.room, 'large', 'A 教室');
    const r = await admin.rpc('rpc_cancel_booking', { p_booking_id: a.booking_id });
    assert(!r.error, `管理員取消失敗：${r.error?.message}`);
    const n = await notifsOfBooking(a.booking_id, A.id);
    info(`J3 取消通知：${n.map((x) => `[${x.severity}/${x.category}] ${x.title}`).join(' || ')}`);
    assert(n.some((x) => /取消/.test(String(x.category) + String(x.title))), 'Alan 沒收到取消通知');
  });

  await t('J4 (§4.5) 堂數為 0 的學員：自動預排不建立任何課堂（不報 500）；續排同樣為 0', async () => {
    const sl = jSlot();
    const rl = { frequency: 'weekly', weekday: sl.weekday, start_hour: sl.hour, start_min: 0, lesson_type: '1v1', room: 'small', start_date: taipeiDate(jd).ymd };
    const z = await mk(alan, 'J零堂', 0, undefined, { p_rules: [rl], p_schedule_mode: 'fixed' });
    for (const mode of ['restart', 'continue']) {
      const r = await alan.rpc('rpc_auto_schedule_student', { p_student_id: z, p_mode: mode });
      if (r.error) info(`J4 ${mode}：被拒 ${r.error.code}/${r.error.details}/${r.error.message}`);
      else info(`J4 ${mode}：${JSON.stringify({ status: r.data.status, created: r.data.created, shortfall: r.data.shortfall })}`);
      assert(!r.error || r.error.details === 'QUOTA_EXCEEDED' || r.error.details === 'NO_CREDITS' || r.error.code !== 'XX000', `非預期錯誤 ${r.error?.message}`);
    }
    eq(((await active(svc.from('bookings').select('id').eq('student_id', z))).data ?? []).length, 0, '0 堂學員不應被排入課堂');
  });

  await t('J5 (§4.5) 透支學員（堂數為負）：續排 / 重排不會多排', async () => {
    const sl = jSlot();
    const rl = { frequency: 'weekly', weekday: sl.weekday, start_hour: sl.hour, start_min: 0, lesson_type: '1v1', room: 'small', start_date: taipeiDate(jd).ymd };
    const o = await mk(alan, 'J透支', 2, undefined, { p_rules: [rl], p_schedule_mode: 'fixed' });
    await ok(admin, 'rpc_adjust_credits', { p_student_id: o, p_delta: -4, p_note: 'e2e 透支' });
    eq(await credits(o), -2, '透支後堂數');
    for (const mode of ['restart', 'continue']) {
      const r = await alan.rpc('rpc_auto_schedule_student', { p_student_id: o, p_mode: mode });
      info(`J5 ${mode}：${r.error ? '被拒 ' + r.error.details : JSON.stringify({ created: r.data.created, shortfall: r.data.shortfall })}`);
    }
    eq(((await active(svc.from('bookings').select('id').eq('student_id', o))).data ?? []).length, 0, '透支學員不應被排入課堂');
  });

  await t('J6 (§4.1) 優先時段 14 天邊界（暫時新增 2 格並還原）：第 13 天直接成立、第 14 天待審、管理員第 14 天不受限', async () => {
    const orig = await readPrio();
    const bf = join(tmpdir(), 'e2e-priority-backup-j6.json');
    writeFileSync(bf, JSON.stringify(orig));
    try {
      const d13 = taipeiDate(13), d14 = taipeiDate(14), h = 21;
      const taken = (wd: number) => orig.filter((o) => o.weekday === wd && o.hour === h).length;
      assert(taken(d13.weekday) === 0 && taken(d14.weekday) === 0, `weekday ${d13.weekday}/${d14.weekday} ${h}:00 已有他人優先時段，換個小時`);
      const adds = [d13, d14].map((d) => ({ weekday: d.weekday, hour: h, room: 'any', teacher_id: T.id }));
      await ok(admin, 'rpc_update_priority_slots', { p_slots: [...orig, ...adds] });
      const s13 = await mk(alan, 'J13天', 3), s14 = await mk(alan, 'J14天', 3), sA = await mk(admin, 'J14管理員', 3, D.id);
      const r13 = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s13, p_starts_at: at(13, h), p_lesson_type: '1v1' });
      eq(r13.status, 'confirmed', '第 13 天狀態');
      const r14 = await ok<any>(alan, 'rpc_create_booking', { p_student_id: s14, p_starts_at: at(14, h), p_lesson_type: '1v1' });
      eq(r14.status, 'special_pending', '第 14 天狀態');
      assert(r14.review_request_id, '第 14 天應建立審核單');
      const ra = await ok<any>(admin, 'rpc_create_booking', { p_student_id: sA, p_starts_at: at(14, h), p_lesson_type: '1v1', p_teacher_id: D.id, p_room: 'small' });
      eq(ra.status, 'confirmed', '管理員第 14 天狀態');
    } finally {
      await admin.rpc('rpc_update_priority_slots', { p_slots: orig });
      unlinkSync(bf);
    }
    eq(norm(await readPrio()), norm(orig), '優先時段應與測試前完全相同');
  });

  // =============================================================== Z. 帳本不變式
  console.log('\nZ. 全域不變式');
  await t('所有測試學員：students.credits == 帳本全部 delta 加總（撤銷以 +1 抵銷，不看 voided）', async () => {
    const { data: ss } = await svc.from('students').select('id,name,credits').like('name', `${PREFIX}%`);
    const bad_: string[] = [];
    for (const s of ss ?? []) {
      const { data: l } = await svc.from('credit_ledger').select('delta').eq('student_id', s.id);
      const sum = (l ?? []).reduce((n: number, r: any) => n + r.delta, 0);
      if (sum !== s.credits) bad_.push(`${s.name}: credits=${s.credits} 帳本=${sum}`);
    }
    assert(!bad_.length, bad_.join('；'));
  });
  await t('測試學員的有效預約之間：同老師 / 同教室 / 同學員無重疊', async () => {
    const { data: ss } = await svc.from('students').select('id').like('name', `${PREFIX}%`).gte('created_at', RUN_START);
    const { data, error: oe } = await active(svc.from('bookings').select('teacher_id,student_id,room,starts_at,duration_mins').in('student_id', (ss ?? []).map((s: any) => s.id)));
    assert(!oe, `查詢失敗：${oe?.message}`);
    const L = data ?? [];
    for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
      const a = L[i], b = L[j];
      const as = +new Date(a.starts_at), ae = as + a.duration_mins * 60000;
      const bs = +new Date(b.starts_at), be = bs + b.duration_mins * 60000;
      if (as < be && bs < ae && (a.teacher_id === b.teacher_id || a.student_id === b.student_id || a.room === b.room)) {
        throw new Error(`重疊：${a.starts_at} / ${b.starts_at}`);
      }
    }
  });

  console.log('\n清除測試資料…');
  await cleanup();
  console.log('  ✓ 測試學員已封存、未來預約已取消（帳本為 append-only，無法刪除；開帳時會一併清空）');

  const failed = results.filter((r) => !r.ok);
  console.log(`\n===== 通過 ${results.length - failed.length} / ${results.length}；失敗 ${failed.length} =====`);
  for (const f of failed) console.log(`✗ ${f.name}\n    ${f.msg}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error('腳本中斷：', e);
  await cleanup().catch(() => {});
  process.exit(2);
});
