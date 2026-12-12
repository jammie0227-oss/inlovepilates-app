// ==========================================
// supabaseData.ts — Supabase 資料讀取、DB ↔ 前端模型對應、RPC 包裝、私有簽名 Storage
// 前端模型（src/types.ts）沿用；id 一律為資料庫 UUID，不再有任何示範資料。
// ==========================================
import type {
  AuditLogItem,
  BookingItem,
  PriorityGrid,
  PurchaseRecord,
  ReviewItem,
  StudentItem,
  StudentRule,
  TeacherProfile,
} from '../types';
import { colorById, formatDateWithDay, formatTimeStr } from '../constants';
import { createBrowserSupabase, type TypedSupabaseClient } from './supabase';
import type {
  BookingRow,
  CalendarBookingMaskedRow,
  Database,
  NotificationRow,
  AuditLogRow,
  PurchaseRow,
  ReviewBookingRow,
  ReviewRequestRow,
  SettlementRow,
  StudentRow,
  StudentRuleRow,
  TeacherRow,
  PrioritySlotRow,
  StudentRuleInput,
  RescheduledInfoJson,
} from './database.types';

// ------------------------------------------
// 時間：資料庫存 timestamptz，前端模型為台北時間的 date / hour / min
// ------------------------------------------
const TPE = 'Asia/Taipei';
const tpeParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: TPE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export const splitTimestamp = (iso: string): { date: string; hour: number; min: number } => {
  const p = Object.fromEntries(tpeParts.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), min: Number(p.minute) };
};

/** 前端「日期 + 時間」→ timestamptz 字串（台北時間 +08:00） */
export const toStartsAt = (date: string, hour: number, min: number): string =>
  `${date}T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00+08:00`;

/** timestamptz → 操作時間 YYYY/MM/DD HH:mm（台北時間） */
export const stampOf = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const { date, hour, min } = splitTimestamp(iso);
  return `${date.replace(/-/g, '/')} ${formatTimeStr(hour, min)}`;
};

// ------------------------------------------
// RPC 錯誤與呼叫包裝
// ------------------------------------------
export class RpcError extends Error {
  /** 業務錯誤代碼（P0001 的 detail，例如 QUOTA_EXCEEDED、SLOT_UNAVAILABLE、VERSION_CONFLICT） */
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

type Fns = Database['public']['Functions'];

export async function callRpc<K extends keyof Fns>(
  supabase: TypedSupabaseClient,
  fn: K,
  args: Fns[K]['Args'],
): Promise<Fns[K]['Returns']> {
  // supabase-js 的 rpc 泛型對 jsonb 回傳不夠精準，這裡以 Database 型別為準
  const { data, error } = await (supabase.rpc as unknown as (
    f: string, a: unknown,
  ) => PromiseLike<{ data: unknown; error: { message: string; details?: string; code?: string } | null }>)(fn as string, args);
  if (error) {
    if (error.code === '42501') throw new RpcError(error.message || '沒有權限執行此操作', 'FORBIDDEN');
    if (error.code === '28000') throw new RpcError('登入已過期，請重新登入', 'UNAUTHENTICATED');
    // 排課衝突的最後防線（EXCLUDE 約束）
    if (error.code === '23P01') throw new RpcError('該時段剛被其他預約佔用，請重新選擇', 'SLOT_UNAVAILABLE');
    throw new RpcError(error.message, error.details || undefined);
  }
  return data as Fns[K]['Returns'];
}

export const errorMessage = (e: unknown, fallback = '操作失敗，請稍後再試'): string =>
  e instanceof Error && e.message ? e.message : fallback;

// ------------------------------------------
// 簽名圖檔：私有 signatures bucket
// ------------------------------------------
const SIGNATURE_BUCKET = 'signatures';
const SIGNED_URL_TTL = 3600;
const urlCache = new Map<string, { url: string; expiresAt: number }>();

const dataUrlToBlob = async (dataUrl: string): Promise<Blob> => (await fetch(dataUrl)).blob();

/**
 * 將 Canvas PNG（data URL）上傳到私有 bucket，回傳 Storage 路徑。
 * 路徑：{teacher_id}/{name}_{timestamp}.png；teacher_id 為操作者本人（Storage RLS 僅允許寫入自己的資料夾）。
 */
export async function uploadSignature(
  supabase: TypedSupabaseClient,
  teacherId: string,
  name: string,
  dataUrl: string,
): Promise<string> {
  const blob = await dataUrlToBlob(dataUrl);
  const path = `${teacherId}/${name}_${Date.now()}.png`;
  const { error } = await supabase.storage.from(SIGNATURE_BUCKET).upload(path, blob, {
    contentType: 'image/png', upsert: false,
  });
  if (error) throw new RpcError(`簽名檔上傳失敗：${error.message}`, 'UPLOAD_FAILED');
  return path;
}

/** 以 createSignedUrl 取得暫時網址（含記憶體快取，剩餘不足 5 分鐘即重取） */
export async function resolveSignatureUrl(path: string, supabase = createBrowserSupabase()): Promise<string | undefined> {
  const hit = urlCache.get(path);
  if (hit && hit.expiresAt - Date.now() > 300_000) return hit.url;
  const { data, error } = await supabase.storage.from(SIGNATURE_BUCKET).createSignedUrl(path, SIGNED_URL_TTL);
  if (error || !data?.signedUrl) return undefined;
  urlCache.set(path, { url: data.signedUrl, expiresAt: Date.now() + SIGNED_URL_TTL * 1000 });
  return data.signedUrl;
}

async function resolveSignatureUrls(supabase: TypedSupabaseClient, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const need: string[] = [];
  for (const p of new Set(paths)) {
    const hit = urlCache.get(p);
    if (hit && hit.expiresAt - Date.now() > 300_000) out.set(p, hit.url);
    else need.push(p);
  }
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    const { data } = await supabase.storage.from(SIGNATURE_BUCKET).createSignedUrls(chunk, SIGNED_URL_TTL);
    for (const row of data ?? []) {
      if (row.path && row.signedUrl) {
        out.set(row.path, row.signedUrl);
        urlCache.set(row.path, { url: row.signedUrl, expiresAt: Date.now() + SIGNED_URL_TTL * 1000 });
      }
    }
  }
  return out;
}

// ------------------------------------------
// 欄位對應
// ------------------------------------------
const DAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'] as const;
export const NON_PRIORITY_REASON = '非優先時段預約申請';

export const mapTeacher = (t: TeacherRow): TeacherProfile => {
  const c = colorById(t.color_id);
  return {
    id: t.id,
    name: t.name,
    phone: t.phone || '未提供',
    email: t.email,
    color: c.color,
    bgLight: c.bgLight,
    border: c.border,
    text: c.text,
    isActive: t.status !== 'archived',
    role: t.role,
    status: t.status,
    colorId: t.color_id,
  };
};

export const ruleToInput = (r: StudentRule): StudentRuleInput => {
  const [h, m] = (r.time || '10:00').split(':').map(Number);
  const dayIdx = DAY_LABELS.indexOf(r.day as (typeof DAY_LABELS)[number]);
  return {
    frequency: r.freq === '隔週' || r.freq === 'EOW' ? 'biweekly' : 'weekly',
    weekday: dayIdx < 0 ? 1 : dayIdx,
    start_hour: h || 0,
    start_min: m || 0,
    lesson_type: r.lessonType || '1v1',
    room: r.lessonType === '1v2' ? 'large' : r.roomType || 'small',
    start_date: r.startDate,
  };
};

const mapRule = (r: StudentRuleRow): StudentRule => ({
  id: r.id,
  freq: r.frequency === 'biweekly' ? '隔週' : '每週',
  day: DAY_LABELS[r.weekday],
  time: formatTimeStr(r.start_hour, r.start_min),
  startDate: r.start_date,
  lessonType: r.lesson_type,
  roomType: r.room,
});

export function priorityGridFromSlots(slots: PrioritySlotRow[]): PriorityGrid {
  const grid: PriorityGrid = {};
  const sorted = [...slots].sort((x, y) => x.created_at.localeCompare(y.created_at));
  for (const s of sorted) {
    const key = `${DAY_LABELS[s.weekday]}-${s.hour}`;
    const cur = grid[key] ?? [];
    if (!cur.includes(s.teacher_id)) grid[key] = [...cur, s.teacher_id];
  }
  return grid;
}

/** 優先時段網格 → RPC 格式（不分教室；每格最多 2 位不同老師） */
export function priorityGridToSlots(grid: PriorityGrid) {
  const out: { weekday: number; hour: number; teacher_id: string }[] = [];
  for (const [key, ids] of Object.entries(grid)) {
    const [day, hour] = key.split('-');
    const weekday = DAY_LABELS.indexOf(day as (typeof DAY_LABELS)[number]);
    if (weekday < 0 || Number.isNaN(Number(hour))) continue;
    for (const id of [...new Set(ids)].slice(0, 2)) out.push({ weekday, hour: Number(hour), teacher_id: id });
  }
  return out;
}

interface BookingLike {
  id: string;
  teacher_id: string;
  room: 'large' | 'small';
  lesson_type: '1v1' | '1v2';
  starts_at: string;
  duration_mins: number;
  status: BookingRow['status'];
  student_id: string | null;
  signed_at: string | null;
  cancelled_at: string | null;
  rescheduled_info: unknown;
  notes: string | null;
}

function mapBooking(
  b: BookingLike,
  studentName: string,
  extra: { full?: BookingRow; masked: boolean; settlementNote?: string | null; signatureUrl?: string },
): BookingItem {
  const { date, hour, min } = splitTimestamp(b.starts_at);
  const s = b.status;
  const signed = s === 'signed' || s === 'makeup_signed' || s === 'system_signed';
  const cancelled = s === 'cancelled' || s === 'late_cancelled' || s === 'system_cancelled' || s === 'rejected';
  const item: BookingItem = {
    id: b.id,
    date,
    startHour: hour,
    startMin: min,
    durationMins: b.duration_mins,
    teacherId: b.teacher_id,
    studentName,
    studentId: b.student_id ?? '',
    roomType: b.room,
    lessonType: b.lesson_type,
    status: cancelled ? 'cancelled_normal' : s === 'special_pending' ? 'special_pending' : 'confirmed',
    signed,
    teacherNote: b.notes ?? undefined,
    isMasked: extra.masked,
  };
  if (signed) {
    item.signedAt = stampOf(b.signed_at);
    if (extra.signatureUrl) item.signatureData = extra.signatureUrl;
    if (s === 'makeup_signed') item.isLateSigned = true;
    if (s === 'system_signed') {
      item.isSystemSigned = true;
      item.systemSignedAt = stampOf(b.signed_at);
      item.settlementType = 'system_deducted';
      if (extra.settlementNote) item.overdueReason = extra.settlementNote;
    }
  }
  if (cancelled) {
    item.cancelledAt = stampOf(b.cancelled_at);
    item.isLateCancel = s === 'late_cancelled' || s === 'system_cancelled';
    if (s === 'system_cancelled') {
      item.isSystemCancelled = true;
      item.systemCancelledAt = stampOf(b.cancelled_at);
    }
    if (s === 'rejected') {
      item.cancelReason = 'non_priority_rejected';
      item.isLateCancel = false;
    }
  }
  const ri = b.rescheduled_info as RescheduledInfoJson | null;
  if (ri && typeof ri === 'object' && 'originalDate' in ri) item.rescheduledInfo = ri;
  if (extra.full) {
    item.isAuto = extra.full.is_auto_scheduled;
    item.version = extra.full.version;
    if (extra.full.signature_path) item.signaturePath = extra.full.signature_path;
  }
  return item;
}

// ------------------------------------------
// 讀取
// ------------------------------------------
export interface AppData {
  teachers: Record<string, TeacherProfile>;
  priorityGrid: PriorityGrid;
  students: StudentItem[];
  bookings: BookingItem[];
  reviews: ReviewItem[];
  logs: AuditLogItem[];
  studioRules: string;
  pricing: Pricing;
}

const PAGE = 1000;
async function fetchAll<T>(
  run: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  maxRows = Infinity,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < maxRows; from += PAGE) {
    const { data, error } = await run(from, Math.min(from + PAGE, maxRows) - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

const DEFAULT_RULES_TEXT = '';
export type PriceSet = { trial: number; p10: number; p20: number };
export type Pricing = { '1v1': PriceSet; '1v2': PriceSet };
export const DEFAULT_PRICING: Pricing = {
  '1v1': { trial: 1500, p10: 1800, p20: 1700 },
  '1v2': { trial: 2500, p10: 2800, p20: 2700 },
};

/**
 * 依目前登入的老師，從 Supabase 讀取全站資料（RLS 已限制可見範圍）：
 * teachers、priority_slots、students（含 student_rules / purchases）、全館課表（遮罩 View）、
 * 授權範圍內完整 bookings、review_requests（含 review_bookings）、notifications（含自己的已讀）、studio_settings。
 */
export async function loadAllData(
  supabase: TypedSupabaseClient,
  me: { dbId: string },
): Promise<AppData> {
  const [
    teacherRows, slotRows, studentRows, ruleRows, purchaseRows, maskedRows, bookingRows,
    reviewRows, reviewBookingRows, notificationRows, readRows, settlementRows, settingRows,
  ] = await Promise.all([
    fetchAll<TeacherRow>((a, b) => supabase.from('teachers').select('*').order('created_at').range(a, b)),
    fetchAll<PrioritySlotRow>((a, b) => supabase.from('priority_slots').select('*').range(a, b)),
    fetchAll<StudentRow>((a, b) => supabase.from('students').select('*').order('created_at').range(a, b)),
    fetchAll<StudentRuleRow>((a, b) => supabase.from('student_rules').select('*').order('created_at').range(a, b)),
    fetchAll<PurchaseRow>((a, b) => supabase.from('purchases').select('*').order('created_at', { ascending: false }).range(a, b)),
    fetchAll<CalendarBookingMaskedRow>((a, b) => supabase.from('calendar_bookings_masked').select('*').order('starts_at').range(a, b)),
    fetchAll<BookingRow>((a, b) => supabase.from('bookings').select('*').eq('is_deleted', false).order('starts_at').range(a, b)),
    fetchAll<ReviewRequestRow>((a, b) => supabase.from('review_requests').select('*').order('created_at', { ascending: false }).range(a, b)),
    fetchAll<ReviewBookingRow>((a, b) => supabase.from('review_bookings').select('*').range(a, b)),
    fetchAll<NotificationRow>((a, b) => supabase.from('notifications').select('*').or('metadata->>audit.is.null,metadata->>audit.neq.true').order('created_at', { ascending: false }).range(a, b), 2000),
    fetchAll<{ notification_id: string }>((a, b) => supabase.from('notification_reads').select('notification_id').eq('teacher_id', me.dbId).range(a, b)),
    fetchAll<SettlementRow>((a, b) => supabase.from('settlements').select('*').range(a, b)),
    fetchAll<{ key: string; value: unknown }>((a, b) => supabase.from('studio_settings').select('key, value').range(a, b)),
  ]);

  // ---- teachers / priority ----
  const teachers: Record<string, TeacherProfile> = {};
  for (const t of teacherRows) teachers[t.id] = mapTeacher(t);
  const teacherName = (id: string | null | undefined) => (id && teachers[id]?.name) || '';

  // ---- bookings：完整資料（授權範圍）+ 遮罩 View（其他老師的課堂）----
  const maskedById = new Map(maskedRows.map(r => [r.id, r]));
  const settlementNoteByBooking = new Map<string, string | null>();
  for (const s of settlementRows) {
    if (!s.revoked_at && s.action === 'system_sign') settlementNoteByBooking.set(s.booking_id, s.note);
  }
  // 簽名網址只預先換取近 120 天的紀錄（避免一次簽發大量網址）；較舊的紀錄在使用者點「檢視簽名」時才換取
  const recentCutoff = Date.now() - 120 * 86400_000;
  const recentSigPaths = bookingRows
    .filter(b => b.signature_path && b.signed_at && new Date(b.signed_at).getTime() >= recentCutoff)
    .map(b => b.signature_path as string);
  const purchaseSigPaths = purchaseRows.slice(0, 100).map(p => p.signature_path).filter((p): p is string => !!p);
  const sigUrls = await resolveSignatureUrls(supabase, [...recentSigPaths, ...purchaseSigPaths]);

  const studentNameById = new Map(studentRows.map(s => [s.id, s.name]));
  const bookings: BookingItem[] = [];
  const fullIds = new Set<string>();
  for (const b of bookingRows) {
    fullIds.add(b.id);
    const m = maskedById.get(b.id);
    const name = m && !m.is_masked ? m.student_name : studentNameById.get(b.student_id) || m?.student_name || '學員';
    bookings.push(mapBooking(b, name, {
      full: b, masked: false,
      settlementNote: settlementNoteByBooking.get(b.id),
      signatureUrl: b.signature_path ? sigUrls.get(b.signature_path) : undefined,
    }));
  }
  for (const m of maskedRows) {
    if (fullIds.has(m.id)) continue;
    bookings.push(mapBooking(m, m.student_name, { masked: m.is_masked }));
  }
  bookings.sort((a, b) => a.date.localeCompare(b.date) || a.startHour - b.startHour || a.startMin - b.startMin);
  const bookingById = new Map(bookings.map(b => [b.id, b]));

  // ---- students ----
  const rulesByStudent = new Map<string, StudentRule[]>();
  for (const r of ruleRows) rulesByStudent.set(r.student_id, [...(rulesByStudent.get(r.student_id) ?? []), mapRule(r)]);
  const purchasesByStudent = new Map<string, PurchaseRecord[]>();
  for (const p of purchaseRows) {
    const rec: PurchaseRecord = {
      id: p.id,
      date: p.purchase_date,
      credits: p.purchased_credits,
      price: p.price ?? 0,
      teacherName: teacherName(p.actor_id) || teacherName(p.created_by),
      studentName: studentNameById.get(p.student_id) ?? '',
      studentSign: p.signature_path ? sigUrls.get(p.signature_path) : undefined,
      signedAt: stampOf(p.created_at),
    };
    purchasesByStudent.set(p.student_id, [...(purchasesByStudent.get(p.student_id) ?? []), rec]);
  }
  const students: StudentItem[] = studentRows.map(s => {
    const rules = rulesByStudent.get(s.id) ?? [];
    const lessonType = rules[0]?.lessonType
      ?? [...bookings].reverse().find(b => b.studentId === s.id)?.lessonType
      ?? '1v1';
    return {
      id: s.id,
      name: s.name,
      phone: s.phone || '未提供',
      teacherId: s.assigned_teacher_id,
      note: s.notes ?? undefined,
      credits: s.credits,
      defaultLessonType: lessonType,
      lessonType,
      isTrial: s.student_type === 'trial',
      noRegularRule: s.schedule_mode === 'flexible',
      rules,
      autoRescheduleOnCancel: s.auto_reschedule_on_cancel,
      status: s.status,
      isSharedWithAdmin: s.is_shared_with_admin !== false,
      purchases: purchasesByStudent.get(s.id) ?? [],
    };
  });

  // ---- reviews ----
  const rbByReview = new Map<string, string[]>();
  for (const rb of reviewBookingRows) {
    rbByReview.set(rb.review_request_id, [...(rbByReview.get(rb.review_request_id) ?? []), rb.booking_id]);
  }
  const reviews: ReviewItem[] = [];
  for (const r of reviewRows) {
    const ids = rbByReview.get(r.id) ?? [];
    const list = ids.map(id => bookingById.get(id)).filter((b): b is BookingItem => !!b)
      .sort((a, b) => a.date.localeCompare(b.date) || a.startHour - b.startHour || a.startMin - b.startMin);
    const first = list[0];
    if (!first) continue;
    const isBatch = r.is_batch && ids.length > 1;
    const firstTime = `${formatDateWithDay(first.date)} ${formatTimeStr(first.startHour, first.startMin)}`;
    reviews.push({
      id: r.id,
      bookingId: first.id,
      batchBookingIds: isBatch ? ids : undefined,
      teacherId: r.requester_id,
      teacherName: teacherName(r.requester_id) || '老師',
      studentName: first.studentName,
      date: first.date,
      time: isBatch ? `${firstTime} 起 (共 ${ids.length} 堂)` : firstTime,
      room: first.roomType === 'large' ? '大教室' : '小教室',
      lessonType: first.lessonType,
      reason: NON_PRIORITY_REASON,
      status: r.status,
      reviewType: 'non_priority',
      resolvedNote: r.resolved_note ?? undefined,
      autoClosed: r.auto_closed || undefined,
    });
  }

  // ---- notifications → 日誌 ----
  const settlementById = new Map(settlementRows.map(s => [s.id, s]));
  const readSet = new Set(readRows.map(r => r.notification_id));
  // 管理員透過 RLS 看得到全部通知；寄給其他老師的「優先時段提醒」不顯示（自己的與廣播仍保留）
  const visibleNotificationRows = notificationRows.filter(n =>
    n.category !== '優先時段提醒' || n.recipient_id === null || n.recipient_id === me.dbId);
  // 更換負責老師會替「原老師 / 新老師」各寫一筆相同通知；能同時看到兩筆的人（管理員）只留一筆，優先留給自己的
  const seenPair = new Map<string, NotificationRow>();
  const dedupedRows = visibleNotificationRows.filter(n => {
    const m = (n.metadata ?? {}) as Record<string, unknown>;
    if (m.student_id === undefined || m.moved === undefined || m.skipped === undefined) return true;
    const key = `${n.created_at}|${n.actor_id}|${n.title}|${n.body}`;
    const prev = seenPair.get(key);
    if (!prev) { seenPair.set(key, n); return true; }
    return false;
  });
  const logs: AuditLogItem[] = dedupedRows.map(n => {
    const meta = (n.metadata ?? {}) as Record<string, unknown>;
    const booking = n.booking_id ? bookingById.get(n.booking_id) : undefined;
    const studentId = (meta.student_id as string | undefined) ?? booking?.studentId;
    const studentName = (booking && !booking.isMasked ? booking.studentName : studentId ? studentNameById.get(studentId) : '') || '';
    const settlementId = meta.settlement_id as string | undefined;
    const st = settlementId ? settlementById.get(settlementId) : undefined;
    const read = readSet.has(n.id);
    const actorName = teacherName(n.actor_id);
    // 更換負責老師：一律視為重要（紅色），標題旁同時顯示「原老師 ➔ 新老師」
    const isTeacherChange = meta.student_id !== undefined && meta.moved !== undefined && meta.skipped !== undefined;
    const changeMatch = isTeacherChange ? /負責老師：(.+?) ➔ (.+?)(?:\n|$)/.exec(n.body ?? '') : null;
    const severity = isTeacherChange ? 'red' : n.severity;
    const item: AuditLogItem = {
      id: n.id,
      time: stampOf(n.created_at),
      actor: actorName || teacherName(n.recipient_id) || '系統',
      teacherName: changeMatch ? `${changeMatch[1]} ➔ ${changeMatch[2]}` : (teacherName(n.recipient_id) || actorName),
      studentName,
      action: n.body ?? n.title,
      detail: n.body ?? undefined,
      typeStr: n.category,
      adminEdit: meta.event_type === 'admin_edit_notice' || meta.admin_edit === true || undefined,
      category: severity === 'gray' ? 'normal' : severity,
      severity,
      read,
      readBy: read ? [me.dbId] : [],
      broadcast: n.recipient_id === null || undefined,
      teacherId: n.recipient_id ?? undefined,
      reviewId: (meta.review_request_id as string | undefined) ?? undefined,
      remainingCredits: typeof meta.remaining_credits === 'number' ? meta.remaining_credits : undefined,
      title: n.title,
      revokedAt: n.revoked_at ? stampOf(n.revoked_at) : undefined,
    };
    if (st) {
      item.settlement = {
        settlementId: st.id,
        action: st.action,
        bookingId: st.booking_id,
        settledAt: stampOf(st.created_at),
        creditsDeducted: Math.abs(st.credits_delta),
      };
    }
    return item;
  });

  const rulesSetting = settingRows.find(s => s.key === 'studio_rules');
  const studioRules = ((rulesSetting?.value as { text?: string } | undefined)?.text) ?? DEFAULT_RULES_TEXT;

  const pv = (settingRows.find(s => s.key === 'pricing')?.value ?? {}) as Partial<Record<'1v1' | '1v2', Partial<PriceSet>>>;
  const pick = (k: '1v1' | '1v2'): PriceSet => ({
    trial: Number(pv[k]?.trial ?? DEFAULT_PRICING[k].trial),
    p10: Number(pv[k]?.p10 ?? DEFAULT_PRICING[k].p10),
    p20: Number(pv[k]?.p20 ?? DEFAULT_PRICING[k].p20),
  });
  const pricing: Pricing = { '1v1': pick('1v1'), '1v2': pick('1v2') };

  return { teachers, priorityGrid: priorityGridFromSlots(slotRows), students, bookings, reviews, logs, studioRules, pricing };
}

/** 台北時間當月 1 日 00:00 的 ISO 時間（供「當月」稽核匯出） */
const taipeiMonthStartIso = (): string => {
  const ym = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(0, 7); // YYYY-MM
  return new Date(`${ym}-01T00:00:00+08:00`).toISOString();
};

/** 管理員匯出用：分頁讀取 audit_log（scope：全部 / 當月），不受畫面上 2000 筆上限限制 */
export async function fetchAuditLogForExport(
  supabase: TypedSupabaseClient,
  scope: 'all' | 'month' = 'all',
): Promise<{ rows: AuditLogRow[]; teacherNames: Record<string, string> }> {
  const since = scope === 'month' ? taipeiMonthStartIso() : null;
  const [rows, teacherRows] = await Promise.all([
    fetchAll<AuditLogRow>((a, b) => {
      let q = supabase.from('audit_log').select('*');
      if (since) q = q.gte('created_at', since);
      return q.order('created_at', { ascending: true }).order('id').range(a, b);
    }),
    fetchAll<TeacherRow>((a, b) => supabase.from('teachers').select('*').range(a, b)),
  ]);
  return { rows, teacherNames: Object.fromEntries(teacherRows.map(t => [t.id, t.name])) };
}
