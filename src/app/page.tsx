'use client';

import { useRouter } from 'next/navigation';
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Calendar as CalendarIcon, Users, FileText, BookOpen, User as UserIcon, Plus, ArrowLeft, LogOut, Loader2, Sparkles } from 'lucide-react';
import { createBrowserSupabase } from '../lib/supabase';
import {
  callRpc,
  errorMessage,
  loadAllData,
  fetchAuditLogForExport,
  RpcError,
  priorityGridToSlots,
  ruleToInput,
  splitTimestamp,
  toStartsAt,
  uploadSignature,
  type AppData,
  type Pricing,
  DEFAULT_PRICING,
} from '../lib/supabaseData';
import type { Json, AutoScheduleConflict, StudentRuleInput } from '../lib/database.types';

const DAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'] as const;
import {
  PriorityGrid,
  TeacherProfile,
  StudentItem,
  BookingItem,
  ReviewItem,
  AuditLogItem,
  ScheduleEngineResult,
  formatDateWithDay,
  formatTimeStr,
} from '../constants';

import Tab1StudioCalendar from '../components/Tab1StudioCalendar';
import Tab2PersonalSchedule from '../components/Tab2PersonalSchedule';
import PrivacyLockToggle from '../components/PrivacyLockToggle';
import Tab3StudentManagement, { StudentDetailView } from '../components/Tab3StudentManagement';
import Tab4TeachersManagement, { TeacherDetailView } from '../components/Tab4TeachersManagement';
import Tab5RulesAndAudit from '../components/Tab5RulesAndAudit';
import BookingModal, { type BookingFormState } from '../components/BookingModal';
import {
  REVIEW_TAG,
  compareByStart,
  classifyBookingLifecycle,
  canSettleBooking,
  formatRules,
  getLogSeverity,
  getStudentBookingPreset,
  isLogReadBy,
  isLogVisibleTo,
  isArchivedStudent,
  isPendingApproval,
  getSignatureWindowStatus,
  matchesStudent,
  validateAndBuildBooking,
  getDefaultRoomForSchedule,
  setAdminTeacherIds,
} from '../utils/bookingRules';
import type { BookingRequestInput } from '../utils/bookingRules';
import type { SettlementAction } from '../types';
import { useToday } from '../utils/useToday';
import { systemAlert, registerSystemAlert, systemConfirm, registerSystemDialog, type SystemAlertPayload, type SystemDialogRequest } from '../utils/systemAlert';

/** 超時取消的紀錄標示（取消當下時間即該筆紀錄的操作時間） */
const LATE_CANCEL_LABEL = '超時取消（24H 內）';
/** 背景同步間隔：多位老師共用同一份課表，頁面在前景時定時重新讀取 */
const BACKGROUND_SYNC_MS = 120_000;

/** 目前登入者（來自 Supabase Session → public.teachers） */
interface CurrentUser {
  /** public.teachers.id（uuid） */
  dbId: string;
  name: string;
  role: 'admin' | 'teacher';
}

export default function Home() {
  const router = useRouter();
  const [me, setMe] = useState<CurrentUser | null>(null);

  useEffect(() => {
    const supabase = createBrowserSupabase();
    let cancelled = false;
    (async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return void router.replace('/login');
      const { data: t } = await supabase
        .from('teachers')
        .select('id, name, role, status')
        .eq('auth_user_id', user.id)
        .maybeSingle();
      if (!t || t.status === 'archived') {
        await supabase.auth.signOut();
        return void router.replace(`/login?error=${t ? 'archived' : 'no_profile'}`);
      }
      if (t.status === 'invited') {
        // 尚未完成設定密碼（status 仍為 invited）：回到設定密碼頁，完成後由 /api/auth/bind 轉為 active
        return void router.replace('/auth/setup-password');
      }
      if (cancelled) return;
      setMe({ dbId: t.id, name: t.name, role: t.role });
    })();
    return () => { cancelled = true; };
  }, [router]);

  const logout = async () => {
    await createBrowserSupabase().auth.signOut();
    setMe(null);
    router.replace('/login');
    router.refresh();
  };

  if (!me) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-slate-50">
        <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
      </div>
    );
  }
  // key：換帳號時重置所有本地 State
  return <HomeInner key={me.dbId} me={me} onLogout={logout} />;
}

function HomeInner({ me, onLogout }: { me: CurrentUser; onLogout: () => void }) {
  const supabase = useMemo(() => createBrowserSupabase(), []);
  // 使用者端的真實今天；預先渲染與 hydration 階段為空字串
  const today = useToday();
  const [systemAlertModal, setSystemAlertModal] = useState<SystemAlertPayload | null>(null);
  useEffect(() => registerSystemAlert(setSystemAlertModal), []);
  const [systemDialog, setSystemDialog] = useState<SystemDialogRequest | null>(null);
  useEffect(() => registerSystemDialog(setSystemDialog), []);
  const closeSystemDialog = (value: boolean) => {
    systemDialog?.resolve(value);
    setSystemDialog(null);
  };
  // 自動排課衝堂確認視窗：resolve(true) = 略過衝突日期繼續順延；false = 取消排課
  const [scheduleConflictDialog, setScheduleConflictDialog] = useState<{
    studentName: string;
    intended: number;
    conflicts: AutoScheduleConflict[];
    resolve: (skip: boolean) => void;
  } | null>(null);
  const closeScheduleConflictDialog = (skip: boolean) => {
    scheduleConflictDialog?.resolve(skip);
    setScheduleConflictDialog(null);
  };
  const userRole = me.role;
  const currentUserId = me.dbId;

  const [activeTab, setActiveTab] = useState<number>(2);
  const [previousTab, setPreviousTab] = useState<number>(2);

  const [selectedStudentId, setSelectedStudentId] = useState<string | null>(null);
  const [selectedTeacherId, setSelectedTeacherId] = useState<string | null>(null);

  // 頂部動作觸發器
  const [isCreateStudentOpen, setIsCreateStudentOpen] = useState(false);
  const [isCreateTeacherOpen, setIsCreateTeacherOpen] = useState(false);
  const [triggerBuyCourseModal, setTriggerBuyCourseModal] = useState(false);

  // Tab 1 & Tab 2 頂部視圖控制狀態 (由 Header 統一控制)
  const [tab1View, setTab1View] = useState<'day' | 'week'>('day');
  const [tab2View, setTab2View] = useState<'day' | 'week' | 'month'>('day');

  // ---- 資料：全部來自 Supabase（RLS 已限制可見範圍），所有寫入走 RPC 後呼叫 refreshAllData ----
  const [priorityGrid, setPriorityGrid] = useState<PriorityGrid>({});
  const [teachers, setTeachers] = useState<Record<string, TeacherProfile>>({});
  const [students, setStudents] = useState<StudentItem[]>([]);
  const [bookings, setBookings] = useState<BookingItem[]>([]);
  const [reviews, setReviews] = useState<ReviewItem[]>([]);
  const [logs, setLogs] = useState<AuditLogItem[]>([]);
  const [studioRules, setStudioRules] = useState<string>('');
  const [pricing, setPricing] = useState<Pricing>(DEFAULT_PRICING);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);

  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showToast = (msg: string) => {
    setToastMsg(msg);
    // 重新計時，避免前一則提示的計時器提早關掉新提示
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 3500);
  };
  const fail = (e: unknown, title = '操作失敗') => systemAlert(errorMessage(e), title);

  /** 重新讀取全部資料（每次 RPC 完成後呼叫）；較晚發出的請求優先，避免舊資料覆蓋新資料 */
  const refreshSeq = useRef(0);
  const refreshAllData = useCallback(async (): Promise<AppData> => {
    const seq = ++refreshSeq.current;
    const d = await loadAllData(supabase, { dbId: me.dbId });
    if (seq === refreshSeq.current) {
      setAdminTeacherIds(Object.values(d.teachers).filter(t => t.role === 'admin').map(t => t.id));
      setTeachers(d.teachers);
      setPriorityGrid(d.priorityGrid);
      setStudents(d.students);
      setBookings(d.bookings);
      setReviews(d.reviews);
      setLogs(d.logs);
      setStudioRules(d.studioRules);
      setPricing(d.pricing);
    }
    return d;
  }, [supabase, me.dbId]);

  const loadInitial = useCallback(() => {
    refreshAllData()
      .then(() => setLoadState('ready'))
      .catch(e => { setLoadError(errorMessage(e, '無法連線到資料庫')); setLoadState('error'); });
  }, [refreshAllData]);
  useEffect(() => { loadInitial(); }, [loadInitial]);

  // 背景同步：回到前景與定時重新讀取（失敗時靜默，不打擾操作）
  useEffect(() => {
    if (loadState !== 'ready') return;
    const tick = () => { if (document.visibilityState === 'visible') refreshAllData().catch(() => {}); };
    const timer = setInterval(tick, BACKGROUND_SYNC_MS);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [loadState, refreshAllData]);

  /** RPC 失敗後資料可能已被他人異動（版本衝突、已被處理…）：重新同步，但不蓋掉錯誤訊息 */
  const resyncQuietly = () => { refreshAllData().catch(() => {}); };

  const navigateToStudent = (studentId: string, sourceTab: number) => {
    const s = students.find(item => item.id === studentId);
    if (s) {
      setPreviousTab(sourceTab);
      setSelectedStudentId(s.id);
      setActiveTab(3);
    } else {
      showToast(`找不到該名學員資料`);
    }
  };
  // 全域共用預約彈窗：非 null 即開啟，內容為帶入的預設值
  const [bookingPreset, setBookingPreset] = useState<BookingFormState | null>(null);

  // 新增預約可選的學員：自己名下且未封存
  const bookableStudents = students.filter(s => s.teacherId === currentUserId && !isArchivedStudent(s));
  // 由學員詳情頁帶入的學員（管理員查看他人學員時不在自己名單內）一併列入
  const presetStudent = students.find(s => s.id === bookingPreset?.studentId && !isArchivedStudent(s));
  // 管理員非由學員詳情頁開啟時可選授課老師，學員名單交由彈窗依所選老師過濾
  const canSelectTeacher = userRole === 'admin' && !bookingPreset?.fromStudentDetail;
  const modalStudents = canSelectTeacher
    ? students
    : presetStudent && !bookableStudents.some(s => s.id === presetStudent.id)
      ? [presetStudent, ...bookableStudents]
      : bookableStudents;

  // 開啟全域預約彈窗的統一入口
  const openGlobalBooking = (preset?: Partial<BookingFormState>) => {
    const target = students.find(s => s.id === preset?.studentId) ?? bookableStudents[0];
    const teacherId = preset?.teacherId || currentUserId;
    const lessonType = preset?.lessonType || getStudentBookingPreset(target, teacherId).lessonType;

    setBookingPreset({
      date: preset?.date || today,
      hour: String(preset?.hour || '10').padStart(2, '0'),
      minute: String(preset?.minute || '00').padStart(2, '0'),
      roomType: preset?.roomType || getDefaultRoomForSchedule(teacherId, lessonType),
      lessonType,
      teacherId,
      studentId: target?.id || '',
      fromStudentDetail: preset?.fromStudentDetail,
    });
  };

  // 預約彈窗內的即時檢測（衝堂 / 教室調度 / 優先時段），結果直接顯示在彈窗中；伺服器端 RPC 仍會再次驗證
  const checkBooking = useCallback(
    (input: BookingRequestInput, studentOverride?: Pick<StudentItem, 'id' | 'name' | 'credits'>) =>
      validateAndBuildBooking({
        input, userRole, today, priorityGrid, bookings, teachers, students, studentOverride,
      }),
    [userRole, today, priorityGrid, bookings, teachers, students]
  );

  const swapSummary = (count: number) => `原大教室 ${count} 堂 1v1 已移至小教室，並通知原任課老師`;

  // ==========================================
  // 學員
  // ==========================================

  /** 學員資料修改：差異摘要由前端組成，寫入由 rpc_update_student 一併產生灰色通知 */
  /** 管理員編輯他人學生前的提醒（伺服器端另會通知該位老師） */
  const confirmAdminEdit = async (studentId: string | null | undefined): Promise<boolean> => {
    if (userRole !== 'admin' || !studentId) return true;
    const s = students.find(x => x.id === studentId);
    if (!s || s.teacherId === currentUserId) return true;
    const tName = teachers[s.teacherId]?.name || '其他';
    return systemConfirm(
      `此學生為 ${tName} 老師的學生\n確定更改資訊嗎？\n（更改後會通知 ${tName} 老師）`,
      '更改他人學生資訊',
    );
  };
  /** 包裝學員內頁的異動動作：先確認，取消則不執行 */
  const guardEdit = <A extends any[], R>(fn: (...a: A) => R | Promise<R>, cancelled: R) =>
    async (...a: A): Promise<R> => ((await confirmAdminEdit(selectedStudentId)) ? fn(...a) : cancelled);

  const handleUpdateStudent = async (patch: any): Promise<boolean> => {
    const cur = students.find(s => s.id === patch.id);
    if (!cur) return false;
    const labels: Record<string, string> = {
      note: '備註', rules: '排課規則', name: '姓名', phone: '電話', teacherId: '負責老師', status: '狀態',
      noRegularRule: '排課模式', autoRescheduleOnCancel: '取消時自動順延補排', isSharedWithAdmin: '隱私鎖頭',
    };
    const comparable = (k: string, v: unknown) =>
      JSON.stringify(k === 'noRegularRule' ? !!v : k === 'isSharedWithAdmin' ? v !== false : v ?? null);
    // 預設課程類別 / 課程類別由固定時段推得（資料庫沒有對應欄位），不單獨寫入
    const changes = Object.keys(patch)
      .filter(k => k !== 'id' && k !== 'defaultLessonType' && k !== 'lessonType')
      .filter(k => comparable(k, (cur as any)[k]) !== comparable(k, patch[k]));
    if (changes.length === 0) return true;
    if (!(await confirmAdminEdit(patch.id))) return false;

    const statusLabel = (v: StudentItem['status']) => (v === 'archived' ? '已封存' : '上課中');
    const lines = changes.map(k => {
      if (k === 'status') return `${labels[k]}：${statusLabel(cur.status)} ➔ ${statusLabel(patch[k])}`;
      if (k === 'noRegularRule') {
        const mode = (v: unknown) => (v ? '無固定時間' : '固定每週時段');
        return `${labels[k]}：${mode(cur.noRegularRule)} ➔ ${mode(patch[k])}`;
      }
      if (k === 'autoRescheduleOnCancel') {
        const onOff = (v: unknown) => (v ? '開啟' : '關閉');
        return `${labels[k]}：${onOff(cur.autoRescheduleOnCancel)} ➔ ${onOff(patch[k])}`;
      }
      if (k === 'isSharedWithAdmin') {
        const lock = (v: unknown) => (v === false ? '🔒 上鎖（管理員不可見）' : '🔓 開放給管理員');
        return `${labels[k]}：${lock(cur.isSharedWithAdmin)} ➔ ${lock(patch[k])}`;
      }
      if (k === 'rules') return `${labels[k]}：${formatRules((cur as any)[k])} ➔ ${formatRules(patch[k])}`;
      if (k === 'note') return `${labels[k]}：${(cur as any)[k] || '（空）'} ➔ ${patch[k] || '（空）'}`;
      if (k === 'teacherId') return `${labels[k]}：${teachers[cur.teacherId]?.name ?? '—'} ➔ ${teachers[patch[k]]?.name ?? '—'}`;
      return `${labels[k] || k}：${String((cur as any)[k] ?? '（空）')} ➔ ${String(patch[k] ?? '（空）')}`;
    });

    const dbPatch: Record<string, Json> = {};
    for (const k of changes) {
      if (k === 'note') dbPatch.notes = patch.note ?? '';
      else if (k === 'name') dbPatch.name = patch.name;
      else if (k === 'phone') dbPatch.phone = patch.phone === '未提供' ? '' : patch.phone ?? '';
      else if (k === 'teacherId') dbPatch.assigned_teacher_id = patch.teacherId;
      else if (k === 'status') dbPatch.status = patch.status;
      else if (k === 'noRegularRule') dbPatch.schedule_mode = patch.noRegularRule ? 'flexible' : 'fixed';
      else if (k === 'autoRescheduleOnCancel') dbPatch.auto_reschedule_on_cancel = !!patch.autoRescheduleOnCancel;
      else if (k === 'isSharedWithAdmin') dbPatch.is_shared_with_admin = patch.isSharedWithAdmin !== false;
      else if (k === 'rules') dbPatch.rules = (patch.rules ?? []).map(ruleToInput) as unknown as Json;
    }
    // 切換排課模式時，規則一併送出，避免伺服器端以舊規則判斷
    if ('noRegularRule' in dbPatch && !('rules' in dbPatch) && patch.noRegularRule) dbPatch.rules = [];

    try {
      // 儲存固定排課規則前：檢查是否與同老師其他學員的固定規則重疊（僅警告，由使用者決定是否仍要儲存）
      const newRules = (dbPatch.rules ?? []) as unknown as StudentRuleInput[];
      if ('rules' in dbPatch && newRules.length > 0) {
        const overlaps = await callRpc(supabase, 'rpc_check_rule_conflicts', {
          p_student_id: patch.id,
          p_teacher_id: (patch.teacherId ?? cur.teacherId) as string,
          p_rules: newRules,
        });
        if (overlaps.length > 0) {
          const dayName = (d: number) => `週${DAY_LABELS[d] ?? ''}`;
          const hhmm = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
          const detail = overlaps.map(o =>
            `同老師在 ${dayName(o.weekday)} ${hhmm(o.hour, o.minute)}${o.other_frequency === 'biweekly' ? '（對方隔週）' : ''} 已有【${o.student_name}】的固定排課規則。`,
          ).join('\n');
          const ok = await systemConfirm(`⚠️ 排課規則重疊：${detail}\n確定仍要儲存此規則嗎？`, '排課規則重疊');
          if (!ok) return false;
        }
      }
      await callRpc(supabase, 'rpc_update_student', {
        p_student_id: patch.id, p_patch: dbPatch, p_log: `學員資料修改\n${lines.join('\n')}`,
      });
      await refreshAllData();
      return true;
    } catch (e) {
      fail(e, '學員資料更新失敗');
      resyncQuietly();
      return false;
    }
  };

  /** 新增學員（體驗 / 正式）：建檔、期初堂數、體驗課預約同一交易；正式學員有堂數時接著自動排課 */
  const handleCreateStudent = async (p: any): Promise<{ ok: boolean; scheduleResult?: ScheduleEngineResult }> => {
    const isTrial = p.mode === 'trial';
    try {
      const res = await callRpc(supabase, 'rpc_create_student', {
        p_name: String(p.name).trim(),
        p_phone: String(p.phone ?? '').trim() || null,
        p_notes: String(p.note ?? '').trim() || null,
        p_type: isTrial ? 'trial' : 'formal',
        p_schedule_mode: isTrial || p.noRegularRule ? 'flexible' : 'fixed',
        p_auto_reschedule: isTrial ? false : !!p.autoRescheduleOnCancel,
        p_rules: isTrial ? [] : (p.rules ?? []).map(ruleToInput),
        p_initial_credits: isTrial ? 1 : Math.max(0, Number(p.initialCredits) || 0),
        p_teacher_id: currentUserId,
        p_purchase_note: p.priceNote || null,
        p_trial_booking: isTrial
          ? {
              starts_at: toStartsAt(p.trial.date, p.trial.hour, p.trial.min),
              lesson_type: p.trial.lessonType,
              room: p.trial.roomType,
            }
          : null,
      });
      let scheduleResult: ScheduleEngineResult | undefined;
      if (!isTrial && !p.noRegularRule && Number(p.initialCredits) > 0) {
        try {
          scheduleResult = (await runAutoSchedule(res.student_id, 'continue', String(p.name).trim())) ?? undefined;
        } catch (e) {
          await refreshAllData();
          fail(e, `學員已建立，但自動排課失敗`);
          return { ok: true };
        }
      }
      await refreshAllData();
      showToast(isTrial
        ? `已建立體驗學員 [${p.name}] 並同步排定課堂！`
        : `正式學員 [${p.name}] 建立成功！${scheduleResult ? '' : ''}`);
      return { ok: true, scheduleResult };
    } catch (e) {
      fail(e, '新增學員失敗');
      resyncQuietly();
      return { ok: false };
    }
  };

  /** 購課簽約：學員簽名上傳私有 Storage，路徑連同堂數 / 金額交給 rpc_purchase_credits（purchases + ledger 同一交易） */
  const handlePurchase = async (
    studentId: string,
    p: { credits: number; price: number; signatureDataUrl?: string },
  ): Promise<boolean> => {
    try {
      const signaturePath = p.signatureDataUrl
        ? await uploadSignature(supabase, me.dbId, `purchase_${studentId}`, p.signatureDataUrl)
        : null;
      const res = await callRpc(supabase, 'rpc_purchase_credits', {
        p_student_id: studentId, p_credits: p.credits, p_price: p.price, p_signature_path: signaturePath,
      });
      await refreshAllData();
      showToast(`續課成功！已增加 ${p.credits} 堂，目前剩餘 ${res.credits_after} 堂`);
      return true;
    } catch (e) {
      fail(e, '購課失敗');
      resyncQuietly();
      return false;
    }
  };

  // ==========================================
  // 預約
  // ==========================================

  /** 全站唯一預約入口：先做前端即時檢測（與彈窗顯示一致），再由 rpc_create_booking 在伺服器端原子化驗證與寫入 */
  const handleSmartBookingSubmit = async (
    input: BookingRequestInput,
    opts: { silentSuccess?: boolean } = {}
  ): Promise<boolean> => {
    const validation = validateAndBuildBooking({ input, userRole, today, priorityGrid, bookings, teachers, students });
    // 衝堂、教室調度、過去時段與優先時段提示皆由呼叫端彈窗即時顯示，此處僅做寫入前把關
    if (!validation.ok || !validation.booking) return false;
    const newBk = validation.booking;

    const call = (allowOverdraft: boolean) => callRpc(supabase, 'rpc_create_booking', {
      p_student_id: input.studentId,
      p_starts_at: toStartsAt(newBk.date, newBk.startHour, newBk.startMin),
      p_lesson_type: newBk.lessonType,
      p_teacher_id: newBk.teacherId,
      p_room: newBk.roomType,
      p_duration_mins: newBk.durationMins || 50,
      p_allow_overdraft: allowOverdraft,
    });

    try {
      let res;
      try {
        res = await call(false);
      } catch (e) {
        // 堂數不足：使用者確認後以 p_allow_overdraft 重送
        if (!(e instanceof RpcError) || e.code !== 'QUOTA_EXCEEDED') throw e;
        const ok = await systemConfirm(
          `【學員堂數不足提醒】\n${e.message}\n\n` +
          `是否確認強制預排此堂課？\n` +
          `（預排後將進入透支狀態，待學員後續購買續課後會自動抵扣恢復）`
        );
        if (!ok) return false;
        res = await call(true);
      }
      await refreshAllData();

      if (res.rebated_booking_id) {
        systemAlert('已自動回扣最遠日期的預排課程，避免總堂數超出', '預排課程已回扣');
      }
      // 教室調度提示與結果合併成同一則 toast（toast 只有一個，分開顯示會被後者覆蓋）
      // 前端會先決定最終教室再送出，伺服器端因此不一定回報 room_notice；兩邊的提示擇一使用
      const roomNotice = res.room_notice || validation.notices[0] || '';
      const withNotice = (msg: string) => (roomNotice ? `${msg}（${roomNotice}）` : msg);
      if (res.swapped_booking_ids.length > 0) {
        showToast(withNotice(`調度成功：${swapSummary(res.swapped_booking_ids.length)}`));
      } else if (res.status === 'special_pending') {
        showToast(withNotice(`已送交${REVIEW_TAG}，待管理員核准`));
      } else if (!opts.silentSuccess) {
        const owner = res.priority_teacher_id ? teachers[res.priority_teacher_id]?.name : '';
        showToast(withNotice(owner ? `預約建立成功！已通知 ${owner} 老師（優先時段）` : '預約建立成功！'));
      } else if (roomNotice) {
        showToast(roomNotice);
      }
      return true;
    } catch (e) {
      fail(e, '預約失敗');
      resyncQuietly();
      return false;
    }
  };

  /** 變更或取消預約（一律免審核、直接生效）。回傳錯誤訊息代表未寫入，由彈窗直接顯示 */
  const handleExecuteReschedule = async (
    bookingId: string,
    newDate: string,
    newHour: number,
    newMin: number,
    newRoom: 'large' | 'small',
    isCancel = false,
    newLessonType?: '1v1' | '1v2',
    _autoSwaps: unknown = [],
    /** 取消時是否順延補排 1 堂（取消確認彈窗的選擇） */
    postpone = false
  ): Promise<string | undefined> => {
    void _autoSwaps; // 教室讓位由伺服器端重新計算，不採用前端預估
    const target = bookings.find(b => b.id === bookingId);
    if (!target) return '找不到此課堂，請關閉後重試';
    // 非優先審核中：審核完成前不可改期改室，僅可簽到或取消
    if (!isCancel && isPendingApproval(target)) return '審核完成前無法變更，僅可簽名或取消';

    try {
      if (isCancel) {
        const res = await callRpc(supabase, 'rpc_cancel_booking', {
          p_booking_id: bookingId, p_reschedule: postpone, p_expected_version: target.version ?? null,
        });
        await refreshAllData();
        const doneText = res.late_cancel ? `已取消課堂（${LATE_CANCEL_LABEL}）` : '已取消課堂';
        if (res.postponed && res.new_starts_at) {
          const t = splitTimestamp(res.new_starts_at);
          showToast(`${doneText}，並已為學員自動順延補排一堂課（${formatDateWithDay(t.date)} ${formatTimeStr(t.hour, t.min)}）`);
        } else {
          showToast(doneText);
          if (postpone) systemAlert(`課堂已取消，但未順延補排。\n${res.postpone_reason || '找不到可補排的固定時段。'}`);
        }
        return undefined;
      }

      const res = await callRpc(supabase, 'rpc_update_booking', {
        p_booking_id: bookingId,
        p_starts_at: toStartsAt(newDate, newHour, newMin),
        p_room: newRoom,
        p_lesson_type: newLessonType ?? target.lessonType,
        p_expected_version: target.version ?? null,
      });
      await refreshAllData();
      if (!res.changed) {
        showToast(res.notice);
        return undefined;
      }
      const swapped = res.swapped_booking_ids.length;
      showToast(
        `${userRole === 'admin' ? '管理員已變更預約' : '變更完成！'}${swapped > 0 ? `；${swapSummary(swapped)}` : ''}`
      );
      return undefined;
    } catch (e) {
      resyncQuietly();
      return errorMessage(e);
    }
  };

  const handleUpdateBookingNote = async (bookingId: string, note: string) => {
    try {
      await callRpc(supabase, 'rpc_update_booking_notes', { p_booking_id: bookingId, p_notes: note });
      setBookings(prev => prev.map(b => b.id === bookingId ? { ...b, teacherNote: note || undefined } : b));
      showToast('備註已更新');
    } catch (e) {
      fail(e, '備註更新失敗');
    }
  };

  // ==========================================
  // 自動排課 / 清空預排
  // ==========================================

  /** 呼叫 rpc_auto_schedule_student，重新讀取後組成「排課完成」彈窗所需的結果 */
  const runAutoSchedule = async (
    studentId: string,
    mode: 'continue' | 'restart',
    studentName: string,
    fromToday = false,
    startDate: string | null = null,
  ): Promise<ScheduleEngineResult | null> => {
    let res = await callRpc(supabase, 'rpc_auto_schedule_student', {
      p_student_id: studentId, p_mode: mode, p_force_skip_conflicts: false, p_from_today: fromToday, p_start_date: startDate,
    });
    if (res.status === 'CONFLICTS_FOUND') {
      // 伺服器未寫入任何預約：由使用者決定修改時段，或略過衝突日期往後順延
      const { intended_count: intended, conflicts } = res;
      const skip = await new Promise<boolean>(resolve =>
        setScheduleConflictDialog({ studentName, intended, conflicts, resolve }));
      if (!skip) return null;
      res = await callRpc(supabase, 'rpc_auto_schedule_student', {
        p_student_id: studentId, p_mode: mode, p_force_skip_conflicts: true, p_from_today: fromToday, p_start_date: startDate,
      });
      if (res.status === 'CONFLICTS_FOUND') throw new Error('自動排課仍回報衝突，請稍後再試');
    }
    const fresh = await refreshAllData();
    const created = fresh.bookings.filter(b => res.booking_ids.includes(b.id)).sort(compareByStart);
    const list = created.map(b => {
      const roomDot = b.roomType === 'large' ? '🟣 大教室' : '🟢 小教室';
      return `${roomDot} ${formatDateWithDay(b.date)} ${formatTimeStr(b.startHour, b.startMin)} (${b.lessonType})`;
    }).join('\n');
    // 固定時段指定的教室被佔而改排到另一間：列入結果彈窗提示
    const stuRules = fresh.students.find(x => x.id === studentId)?.rules ?? [];
    const roomLabel = (r: 'large' | 'small') => (r === 'large' ? '大教室' : '小教室');
    const suggestedRoomSwaps = created.flatMap(b => {
      const wd = DAY_LABELS[new Date(`${b.date}T00:00:00Z`).getUTCDay()];
      const time = formatTimeStr(b.startHour, b.startMin);
      const rule = stuRules.find(r => r.day === wd && r.roomType && r.time?.slice(0, 5) === time.slice(0, 5));
      if (!rule?.roomType || rule.roomType === b.roomType) return [];
      return [{ date: formatDateWithDay(b.date), time, targetRoom: b.roomType,
        reason: `${roomLabel(rule.roomType)}該時段已滿，已自動改排至${roomLabel(b.roomType)}` }];
    });
    if (suggestedRoomSwaps.length > 0) {
      systemAlert(`固定時段指定的教室已被佔用，其中 ${suggestedRoomSwaps.length} 堂已自動改排至另一間教室：\n` +
        suggestedRoomSwaps.slice(0, 8).map(w => `・${w.date} ${w.time}：${w.reason}`).join('\n') +
        (suggestedRoomSwaps.length > 8 ? `\n…等共 ${suggestedRoomSwaps.length} 堂` : ''), '教室調度');
    }
    const skipped = [
      ...res.skipped_conflicts.map(c => `略過 ${c.date} 週${DAY_LABELS[c.weekday] ?? ''} ${c.time}：${c.message}`),
      ...(res.shortfall > 0 ? [`尚有 ${res.shortfall} 堂因時段衝突或超過預約上限而未排入`] : []),
    ];
    // 稽核：自動排課略過的衝堂 / 未排入堂數（資料庫看不到「沒排進去」的紀錄，由前端回報）
    if (res.skipped_conflicts.length > 0 || res.shortfall > 0) {
      try {
        await callRpc(supabase, 'rpc_log_audit', {
          p_event: 'auto_schedule.skipped',
          p_title: `自動排課略過衝堂：${studentName}`,
          p_body: skipped.join('；'),
          p_meta: {
            student_id: studentId, student_name: studentName, mode, created: res.created, cleared: res.cleared,
            shortfall: res.shortfall, booking_ids: res.booking_ids,
            skipped_conflicts: res.skipped_conflicts as unknown as Json,
          },
        });
      } catch {
        /* 稽核回報失敗不影響排課結果 */
      }
    }
    return {
      success: res.created > 0,
      message: res.created > 0
        ? `已順利預排 ${res.created} 堂課${res.cleared > 0 ? `（取代原預排 ${res.cleared} 堂）` : ''}`
        : '沒有任何可排入的時段，原有預排維持不變。',
      copyText: `【${studentName} 預排課表】\n${list}\n共排定 ${res.created} 堂課。`,
      newRecords: created,
      removedBookingIds: [],
      skippedReasons: skipped,
      scheduledCount: res.created,
      remainingUnscheduled: res.shortfall,
      nonPriorityCount: res.pending_review,
      suggestedRoomSwaps,
    };
  };

  const handleAutoSchedule = async (
    studentId: string,
    mode: 'continue' | 'restart',
    fromToday = false,
    startDate: string | null = null,
  ): Promise<ScheduleEngineResult | null> => {
    const stu = students.find(s => s.id === studentId);
    if (!stu) return null;
    try {
      return await runAutoSchedule(studentId, mode, stu.name, fromToday, startDate);
    } catch (e) {
      fail(e, '自動排課失敗');
      resyncQuietly();
      return null;
    }
  };

  /** 更換負責老師：一次確認；預排課堂自動轉給新老師（伺服器同一交易完成並寫入通知） */
  const handleChangeTeacher = async (studentId: string, toTeacher: string) => {
    const stu = students.find(s => s.id === studentId);
    if (!stu) return;
    const fromName = teachers[stu.teacherId]?.name ?? '—';
    const toName = teachers[toTeacher]?.name ?? '—';
    const nowMs = Date.now();
    const upcoming = bookings
      .filter(b => b.studentId === studentId && (b.status === 'confirmed' || b.status === 'special_pending')
        && !b.signed && new Date(`${b.date}T${String(b.startHour).padStart(2, '0')}:${String(b.startMin).padStart(2, '0')}:00`).getTime() > nowMs)
      .sort(compareByStart);
    const list = upcoming.length === 0 ? '目前沒有尚未開課的預排課堂。'
      : `尚未開課的預排共 ${upcoming.length} 堂，將一併轉給「${toName}」：\n` +
        upcoming.slice(0, 20).map(b => `・${b.date.replace(/-/g, '/')} ${String(b.startHour).padStart(2, '0')}:${String(b.startMin).padStart(2, '0')}`).join('\n') +
        (upcoming.length > 20 ? `\n…等共 ${upcoming.length} 堂` : '') +
        '\n（新老師同時段已有課的堂次會保留原老師）';
    const ok = await systemConfirm(
      `確定將學員「${stu.name}」的負責老師由「${fromName}」改為「${toName}」嗎？\n\n${list}\n\n已上過的課堂保留原授課老師；更換後原老師將無法管理此學員，並會寫入通知與稽核紀錄。`,
      '更換負責老師'
    );
    if (!ok) return;
    try {
      const res = await callRpc(supabase, 'rpc_change_student_teacher', { p_student_id: studentId, p_to_teacher: toTeacher });
      await refreshAllData();
      showToast(`已更換負責老師為「${toName}」，轉移 ${res.moved} 堂預排${res.skipped > 0 ? `，${res.skipped} 堂因新老師同時段已有課而保留原老師` : ''}`);
    } catch (e) {
      fail(e, '更換負責老師失敗');
      resyncQuietly();
    }
  };

  const handleClearUpcoming = async (studentId: string) => {
    const stu = students.find(s => s.id === studentId);
    if (!stu || (userRole !== 'admin' && stu.teacherId !== currentUserId)) return;
    try {
      const res = await callRpc(supabase, 'rpc_clear_student_upcoming', { p_student_id: studentId });
      await refreshAllData();
      showToast(res.cleared + res.late_cancelled > 0 ? `已清空 ${res.cleared + res.late_cancelled} 堂預排` : '目前沒有尚未開課的預排');
    } catch (e) {
      fail(e, '清空預排失敗');
      resyncQuietly();
    }
  };

  // ==========================================
  // 逾期代簽 / 審核 / 簽到
  // ==========================================

  /** 逾期課堂系統代簽（單堂；系統取消目前沒有操作入口） */
  const handleSettle = async (bookingIds: string[], action: SettlementAction) => {
    if (action !== 'system_sign') {
      showToast('目前僅提供系統代簽；逾期課堂如需取消請使用一般取消');
      return;
    }
    // 僅處理仍為「逾期未處理」且有權處理的課堂，避免重複扣堂
    const targets = bookings.filter(b =>
      bookingIds.includes(b.id) && classifyBookingLifecycle(b) === 'overdue' && canSettleBooking(b, userRole, currentUserId),
    ).sort(compareByStart);
    if (targets.length === 0) {
      showToast('沒有可系統代簽的逾期課堂（已簽到、取消或無權限）');
      return;
    }
    let done = 0;
    const errors: string[] = [];
    for (const b of targets) {
      try {
        await callRpc(supabase, 'rpc_system_sign_booking', { p_booking_id: b.id, p_expected_version: b.version ?? null });
        done++;
      } catch (e) {
        errors.push(errorMessage(e));
      }
    }
    await refreshAllData().catch(() => {});
    if (done > 0) showToast(`已系統代簽 ${done} 堂，共扣除 ${done} 堂`);
    if (errors.length > 0) systemAlert(`有 ${errors.length} 堂未能代簽：\n${errors.join('\n')}`, '系統代簽失敗');
  };

  /** 管理員撤銷系統代簽：還原為逾期未處理並回補堂數 */
  const handleUndoSettlement = async (logId: string) => {
    if (userRole !== 'admin') return;
    const log = logs.find(l => l.id === logId);
    const settlementId = log?.settlement?.settlementId;
    if (!log || !settlementId) return;
    if (log.revokedAt) {
      showToast('此操作已撤銷');
      return;
    }
    try {
      const res = await callRpc(supabase, 'rpc_undo_settlement', { p_settlement_id: settlementId });
      await refreshAllData();
      showToast(`已撤銷系統代簽，課堂回到逾期未處理，回補 1 堂（學員剩餘 ${res.credits_after} 堂）`);
    } catch (e) {
      fail(e, '撤銷失敗');
      resyncQuietly();
    }
  };

  /** 非優先審核裁決 */
  const handleReview = async (reviewId: string, decision: 'approved' | 'rejected') => {
    const rev = reviews.find(r => r.id === reviewId);
    if (!rev) return;
    if (rev.status !== 'pending') {
      showToast('此案件已處理，請勿重複審核');
      return;
    }
    try {
      await callRpc(supabase, 'rpc_resolve_review', {
        p_review_id: reviewId, p_decision: decision === 'approved' ? 'approve' : 'reject',
      });
      await refreshAllData();
      const batch = rev.batchBookingIds?.length ? `批次（${rev.batchBookingIds.length} 堂）` : '';
      showToast(`審核完成：${REVIEW_TAG}${batch}已${decision === 'approved' ? '核准' : '駁回'}`);
    } catch (e) {
      fail(e, decision === 'approved' ? '無法核准' : '無法駁回');
      resyncQuietly();
    }
  };

  const handleResetReview = async (reviewId: string) => {
    const rev = reviews.find(r => r.id === reviewId);
    if (!rev) return;
    if (rev.status === 'pending') {
      showToast('此案件尚未審核，無需撤銷');
      return;
    }
    if (rev.autoClosed) {
      showToast('系統自動結案，無法撤銷');
      return;
    }
    try {
      await callRpc(supabase, 'rpc_undo_review', { p_review_id: reviewId });
      await refreshAllData();
      showToast('已撤銷審核，課堂已還原，案件回到待審');
    } catch (e) {
      fail(e, '撤銷審核失敗');
      resyncQuietly();
    }
  };

  /** 簽到與補簽：簽名 PNG 上傳私有 Storage，路徑交給 rpc_sign_booking（正常簽到 / 補簽由伺服器依時間判定） */
  const handleSign = async (
    bookingId: string,
    signatureDataUrl: string,
    _timestamp?: string,
    _isLate: boolean = false,
  ) => {
    void _timestamp; void _isLate;
    const target = bookings.find(b => b.id === bookingId);
    if (!target) {
      showToast('找不到對應課堂，請重新整理後再試');
      return;
    }
    // 簽名時間窗：開課前 1 小時才開放簽到（逾期補簽不受限，簽名板會顯示紅字提醒）
    if (getSignatureWindowStatus(target) === 'too_early') {
      systemAlert('尚未開放簽到（開課前 1 小時才可簽名）', '尚未開放簽到');
      return;
    }
    // 欠堂提醒：剩餘堂數 <= 0 時，簽到前須確認
    const stu = students.find(st => matchesStudent(st, target.studentId, target.studentName));
    if (stu && stu.credits <= 0) {
      if (!await systemConfirm('該學員剩餘堂數為 0，簽到後將成為負數（欠堂），確定繼續嗎？')) return;
    }
    try {
      const path = await uploadSignature(supabase, me.dbId, bookingId, signatureDataUrl);
      const res = await callRpc(supabase, 'rpc_sign_booking', {
        p_booking_id: bookingId, p_signature_path: path, p_expected_version: target.version ?? null,
      });
      await refreshAllData();
      const label = res.status === 'makeup_signed' ? '補簽' : '簽到';
      showToast(`${label}完成！[${target.studentName}] 已扣 1 堂，剩餘 ${res.credits_after} 堂`);
    } catch (e) {
      fail(e, '簽到失敗');
      resyncQuietly();
    }
  };

  // ==========================================
  // 老師 / 優先時段 / 規範 / 通知
  // ==========================================

  /** 管理員編輯老師（資料、代表色、封存 / 重新啟用） */
  const handleUpdateTeacher = async (
    teacherId: string,
    patch: { name?: string; phone?: string; email?: string; colorId?: string; status?: 'active' | 'archived' },
    successMsg?: string,
  ) => {
    const dbPatch: Record<string, Json> = {};
    if (patch.name !== undefined) dbPatch.name = patch.name;
    if (patch.phone !== undefined) dbPatch.phone = patch.phone;
    if (patch.colorId !== undefined) dbPatch.color_id = patch.colorId;
    if (patch.status !== undefined) dbPatch.status = patch.status;
    try {
      // Email 變更需同步登入帳號，改由伺服器 API 處理
      if (patch.email !== undefined && patch.email.trim() && patch.email.trim().toLowerCase() !== teachers[teacherId]?.email?.toLowerCase()) {
        const res = await fetch('/api/teachers/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teacherId, email: patch.email }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'Email 更新失敗');
      }
      await callRpc(supabase, 'rpc_update_teacher', { p_teacher_id: teacherId, p_patch: dbPatch });
      await refreshAllData();
      if (successMsg) showToast(successMsg);
    } catch (e) {
      fail(e, '老師資料更新失敗');
      resyncQuietly();
    }
  };

  /** 新增老師：建立「已邀請」的老師資料並由伺服器寄出邀請信 */
  const handleInviteTeacher = async (p: { name: string; email: string; phone?: string; colorId?: string }): Promise<boolean> => {
    try {
      const res = await fetch('/api/teachers/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        fail(new Error(body.error || '寄送邀請信失敗，請稍後再試'), '新增老師失敗');
        return false;
      }
      await refreshAllData();
      showToast(`已建立老師 [${p.name}] 並寄送邀請信至 ${p.email}`);
      return true;
    } catch (e) {
      fail(e, '新增老師失敗');
      return false;
    }
  };

  const handleSavePriority = async (grid: PriorityGrid) => {
    try {
      await callRpc(supabase, 'rpc_update_priority_slots', { p_slots: priorityGridToSlots(grid) });
      await refreshAllData();
      showToast('優先時段已更新');
    } catch (e) {
      fail(e, '優先時段更新失敗');
      resyncQuietly();
    }
  };

  const handleSavePricing = async (next: Pricing) => {
    try {
      await callRpc(supabase, 'rpc_save_pricing', { p_pricing: next });
      await refreshAllData();
      showToast('價目表已更新');
    } catch (e) {
      fail(e, '價目表更新失敗');
      resyncQuietly();
    }
  };

  const handleSaveRules = async (text: string) => {
    try {
      await callRpc(supabase, 'rpc_save_studio_rules', { p_rules: text });
      await refreshAllData();
      showToast('館內規範已儲存更新');
    } catch (e) {
      fail(e, '館內規範更新失敗');
      resyncQuietly();
    }
  };

  /** 通知已讀 / 未讀（各人獨立）：先更新畫面，失敗再還原 */
  const handleMarkRead = async (ids: string[], read: boolean) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setLogs(prev => prev.map(l => idSet.has(l.id) ? { ...l, read, readBy: read ? [currentUserId] : [] } : l));
    try {
      if (read) {
        await callRpc(supabase, 'rpc_mark_notifications_read', { p_notification_ids: ids });
      } else {
        const { error } = await supabase.from('notification_reads').delete().eq('teacher_id', me.dbId).in('notification_id', ids);
        if (error) throw new Error(error.message);
      }
    } catch (e) {
      fail(e, '更新已讀狀態失敗');
      resyncQuietly();
    }
  };

  const auditBadgeColor = useMemo(() => {
    const hasPendingReview = userRole === 'admin' && reviews.some(r => r.status === 'pending');
    // 灰階一般紀錄不計未讀；紅色重要 > 黃色提醒
    const unread = logs.filter(l => isLogVisibleTo(l, userRole, currentUserId) && !isLogReadBy(l, currentUserId));
    if (hasPendingReview || unread.some(l => getLogSeverity(l) === 'red')) return 'red';
    if (unread.some(l => getLogSeverity(l) === 'yellow')) return 'yellow';
    return null;
  }, [reviews, logs, userRole, currentUserId]);

  const currentViewingStudent = useMemo(() => {
    return students.find(s => s.id === selectedStudentId);
  }, [students, selectedStudentId]);

  const activeTeachersList = useMemo(() => {
    return Object.values(teachers).filter(t => t.isActive);
  }, [teachers]);

  if (!today) return null;
  if (loadState !== 'ready') {
    return (
      <div className="min-h-dvh flex flex-col items-center justify-center gap-3 bg-slate-50 p-6 text-center">
        {loadState === 'loading' ? (
          <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
        ) : (
          <>
            <p className="text-sm font-bold text-rose-600">資料載入失敗：{loadError}</p>
            <div className="flex gap-2">
              <button onClick={() => { setLoadState('loading'); loadInitial(); }} className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold">重新載入</button>
              <button onClick={onLogout} className="px-4 py-2 rounded-xl bg-white border border-slate-200 text-slate-600 text-xs font-bold">登出</button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2 flex-1 min-h-0 flex flex-col">
      <div className="flex flex-col h-[100dvh] w-full max-w-none bg-slate-50 relative overflow-hidden font-sans">
        
        {systemDialog && (
          <div className="fixed inset-0 z-[100001] flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-6">
            <div role="dialog" aria-modal="true" className="w-full max-w-sm max-h-[90vh] overflow-y-auto bg-white rounded-3xl shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
              <h3 className="text-base font-black text-slate-800">{systemDialog.title}</h3>
              <p className="text-sm text-slate-600 leading-relaxed whitespace-pre-line break-words max-h-[50vh] overflow-y-auto">{systemDialog.message}</p>
              <div className="flex gap-2">
                <button onClick={() => closeSystemDialog(false)} className="flex-1 py-3 rounded-2xl bg-slate-100 text-slate-600 text-sm font-bold active:scale-[0.98] transition">取消</button>
                <button onClick={() => closeSystemDialog(true)} className="flex-1 py-3 rounded-2xl bg-slate-900 text-white text-sm font-bold active:scale-[0.98] transition">確定</button>
              </div>
            </div>
          </div>
        )}

        {scheduleConflictDialog && (
          <div className="fixed inset-0 z-[100001] flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-6">
            <div role="dialog" aria-modal="true" className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-white rounded-3xl shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
              <h3 className="text-base font-black text-slate-800">⚠️ 自動排課發現衝突</h3>
              <p className="text-sm text-slate-600 leading-relaxed">
                為【{scheduleConflictDialog.studentName}】預排 {scheduleConflictDialog.intended} 堂時，以下 {scheduleConflictDialog.conflicts.length} 個日期無法排入。目前尚未寫入任何預約。
              </p>
              <ul className="space-y-1.5 max-h-[40vh] overflow-y-auto">
                {scheduleConflictDialog.conflicts.map((c, i) => (
                  <li key={i} className="flex flex-col gap-0.5 rounded-xl bg-amber-50 border border-amber-100 px-3 py-2">
                    <span className="text-sm font-bold text-slate-800">{c.date}（週{DAY_LABELS[c.weekday]}）{c.time}</span>
                    <span className="text-xs text-amber-800">
                      {c.code === 'TEACHER_CONFLICT'
                        ? `老師時段衝堂（與 ${c.conflict_students.join('、') || '其他學員'} 重複）`
                        : c.code === 'ROOM_FULL' ? '當日教室滿堂'
                        : c.message}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-slate-500 leading-relaxed">若選擇略過，系統會跳過上述日期並往後順延排滿剩餘堂數，可能排到數月後。</p>
              <div className="flex flex-col gap-2">
                <button onClick={() => closeScheduleConflictDialog(false)} className="w-full py-3 rounded-2xl bg-slate-900 text-white text-sm font-bold active:scale-[0.98] transition">取消排課（先修改時段）</button>
                <button onClick={() => closeScheduleConflictDialog(true)} className="w-full py-3 rounded-2xl bg-slate-100 text-slate-600 text-sm font-bold active:scale-[0.98] transition">略過衝突日期，繼續往後順延</button>
              </div>
            </div>
          </div>
        )}

        {systemAlertModal && (
          <div className="fixed inset-0 z-[100000] flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-6" onClick={() => setSystemAlertModal(null)}>
            <div role="alertdialog" aria-modal="true" className="w-full max-w-sm max-h-[90vh] overflow-y-auto bg-white rounded-3xl shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150" onClick={e => e.stopPropagation()}>
              <h3 className="text-base font-black text-slate-800">{systemAlertModal.title}</h3>
              <p className="text-sm text-slate-600 leading-relaxed whitespace-pre-line break-words max-h-[60vh] overflow-y-auto">{systemAlertModal.message}</p>
              <button autoFocus onClick={() => setSystemAlertModal(null)} className="w-full py-3 rounded-2xl bg-slate-900 text-white text-sm font-bold active:scale-[0.98] transition">確定</button>
            </div>
          </div>
        )}

        {toastMsg && (
          <div className="absolute top-14 left-1/2 -translate-x-1/2 z-[100] bg-slate-900/90 text-white text-xs px-4 py-2.5 rounded-2xl shadow-xl flex items-center gap-2 animate-in fade-in slide-in-from-top-2 duration-200">
            <Sparkles className="w-4 h-4 text-amber-400" /><span className="font-bold">{toastMsg}</span>
          </div>
        )}
        {/* 登入者資訊列 */}
        <div className="px-4 md:px-6 py-1.5 bg-slate-50 border-b border-slate-100 flex items-center justify-end gap-2 shrink-0 z-20">
          <span className="text-[11px] font-black text-slate-700">{me.name}</span>
          <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-md border ${
            userRole === 'admin' ? 'bg-amber-100 text-amber-800 border-amber-300' : 'bg-sky-100 text-sky-800 border-sky-300'
          }`}>{userRole === 'admin' ? '管理員' : '老師'}</span>
          <button onClick={onLogout} title="登出" className="flex items-center gap-0.5 text-[11px] font-bold text-slate-500 hover:text-rose-600 transition px-1.5 py-0.5 rounded-lg hover:bg-white">
            <LogOut className="w-3.5 h-3.5" /> 登出
          </button>
        </div>
        {/* 頂部 Header */}
        <header className="px-4 md:px-6 py-3 border-b border-slate-100 flex items-center justify-between bg-white shrink-0 z-20">

          {/* Tab 1 Header */}
          {activeTab === 1 && (
            <div className="flex items-center justify-between w-full gap-2">
              <div className="flex items-center gap-2 flex-1 min-w-0">
                <div className="flex bg-slate-100 p-0.5 rounded-xl text-[11px] font-bold text-slate-600 shrink-0">
                  <button onClick={() => setTab1View('day')} className={`px-2.5 py-1 rounded-lg transition ${tab1View === 'day' ? 'bg-white text-rose-600 font-black shadow-2xs' : ''}`}>日</button>
                  <button onClick={() => setTab1View('week')} className={`px-2.5 py-1 rounded-lg transition ${tab1View === 'week' ? 'bg-white text-rose-600 font-black shadow-2xs' : ''}`}>週</button>
                </div>
                {/* 解除 max-w 寬度限制，改用 flex-wrap 讓老師名單自動安全換行 */}
                <div className="flex items-center gap-x-2.5 gap-y-1 flex-wrap flex-1 pl-1">
                  {activeTeachersList.map(t => (
                    <span key={t.id} className="flex items-center gap-1 text-[10px] font-bold text-slate-600 whitespace-nowrap">
                      <span className={`w-2 h-2 rounded-full ${t.color} shrink-0`} />
                      <span>{t.name}</span>
                    </span>
                  ))}
                </div>
              </div>
              <button 
                onClick={() => openGlobalBooking()}
                className="bg-rose-500 hover:bg-rose-600 text-white text-xs font-black w-7 h-7 rounded-xl flex items-center justify-center shadow-xs transition active:scale-95 shrink-0"
                title="新增預約"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Tab 2 Header */}
          {activeTab === 2 && (
            <div className="flex items-center justify-between w-full gap-2">
              <div className="flex items-center gap-2 flex-1 min-w-0">
                <div className="flex bg-slate-100 p-0.5 rounded-xl text-[11px] font-bold text-slate-600 shrink-0">
                  <button onClick={() => setTab2View('day')} className={`px-2 py-1 rounded-lg transition ${tab2View === 'day' ? 'bg-white text-rose-600 font-black shadow-2xs' : ''}`}>日</button>
                  <button onClick={() => setTab2View('week')} className={`px-2 py-1 rounded-lg transition ${tab2View === 'week' ? 'bg-white text-rose-600 font-black shadow-2xs' : ''}`}>週</button>
                  <button onClick={() => setTab2View('month')} className={`px-2 py-1 rounded-lg transition ${tab2View === 'month' ? 'bg-white text-rose-600 font-black shadow-2xs' : ''}`}>月</button>
                </div>
                <div className="flex items-center gap-2 text-[10px] font-bold text-slate-600 flex-wrap">
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-purple-500" /> 大</span>
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-emerald-500" /> 小</span>
                </div>
              </div>
              <button 
                onClick={() => openGlobalBooking()}
                className="bg-rose-500 hover:bg-rose-600 text-white text-xs font-black w-7 h-7 rounded-xl flex items-center justify-center shadow-xs transition active:scale-95 shrink-0"
                title="新增預約"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Tab 3 Header */}
          {activeTab === 3 && (
            selectedStudentId && currentViewingStudent ? (
              <div className="flex items-center justify-between w-full">
                <div className="flex items-center gap-1.5">
                  <button onClick={() => { setSelectedStudentId(null); setActiveTab(previousTab); }} className="p-1 hover:bg-slate-100 rounded-lg text-slate-600 transition">
                    <ArrowLeft className="w-4 h-4" />
                  </button>
                  <span className="text-sm font-black text-slate-800">{currentViewingStudent.name}</span>
                  {userRole === 'admin' && (() => {
                    const vt = teachers[currentViewingStudent.teacherId];
                    if (!vt) return null;
                    // 管理員可點老師名稱更換負責老師（僅限開放給管理員的學員；歷史課堂保留原授課老師）
                    return (
                      <label
                        title="點擊更換負責老師（歷史上課紀錄會保留原授課老師）"
                        className={`relative inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold cursor-pointer ring-1 ring-transparent hover:ring-slate-300 ${vt.bgLight || 'bg-slate-100'} ${vt.text || 'text-slate-600'}`}
                      >
                        <span className={`w-2 h-2 rounded-full ${vt.color || 'bg-slate-400'}`} />
                        {(vt.name || '').replace(/ 老師|老師/g, '').trim()} ▾
                        <select
                          value={currentViewingStudent.teacherId}
                          onChange={async e => {
                            const to = e.target.value;
                            if (!to || to === currentViewingStudent.teacherId) return;
                            await handleChangeTeacher(currentViewingStudent.id, to);
                          }}
                          className="absolute inset-0 opacity-0 cursor-pointer"
                        >
                          {activeTeachersList.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                        </select>
                      </label>
                    );
                  })()}
                </div>
                <div className="flex items-center gap-1.5">
                  <span className={`text-[11px] font-mono font-black px-2 py-0.5 rounded-lg border ${currentViewingStudent.credits <= 5 ? 'text-rose-600 bg-rose-50 border-rose-200' : 'text-slate-700 bg-slate-50 border-slate-200'}`}>
                    剩餘 {currentViewingStudent.credits} 堂
                  </span>
                  <button 
                    onClick={() => setTriggerBuyCourseModal(true)} 
                    className="bg-rose-500 hover:bg-rose-600 text-white text-xs font-black px-2 py-1 rounded-lg flex items-center gap-0.5 shadow-xs transition active:scale-95"
                  >
                    <Plus className="w-3.5 h-3.5" /> 續課
                  </button>
                  <PrivacyLockToggle
                    compact
                    withLabel
                    shortLabel
                    isShared={currentViewingStudent.isSharedWithAdmin !== false}
                    name={currentViewingStudent.name}
                    readOnly={currentViewingStudent.teacherId !== currentUserId}
                    onToggle={() => handleUpdateStudent({ id: currentViewingStudent.id, isSharedWithAdmin: currentViewingStudent.isSharedWithAdmin === false })}
                  />
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between w-full">
                <span className="text-sm font-black text-slate-800">學生管理清單</span>
                <button 
                  onClick={() => setIsCreateStudentOpen(true)}
                  className="bg-rose-500 hover:bg-rose-600 text-white text-xs font-black w-7 h-7 rounded-xl flex items-center justify-center shadow-xs transition active:scale-95 shrink-0"
                  title="新增學員"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            )
          )}

          {/* Tab 4 Header */}
          {activeTab === 4 && (
            <div className="flex items-center justify-between w-full">
              <span className="text-sm font-black text-slate-800">老師與授課統計</span>
              {userRole === 'admin' && !selectedTeacherId && (
                <button 
                  onClick={() => setIsCreateTeacherOpen(true)}
                  className="bg-rose-500 hover:bg-rose-600 text-white text-xs font-black w-7 h-7 rounded-xl flex items-center justify-center shadow-xs transition active:scale-95 shrink-0"
                  title="新增老師"
                >
                  <Plus className="w-4 h-4" />
                </button>
              )}
            </div>
          )}

          {/* Tab 5 Header */}
          {activeTab === 5 && (
            <div className="flex items-center justify-between w-full">
              <span className="text-sm font-black text-slate-800">規範與日誌審核</span>
            </div>
          )}
        </header> 


        {/* 核心滾動區域 (解決錨定鎖定凍結，推高底部避開導航欄) */}
        {/* md:p-5 會蓋掉 pb-20，需補 md:pb-20 才不會被底部導覽列遮住 */}
        <main className="flex-1 min-h-0 overflow-y-auto p-3 md:p-5 pb-20 md:pb-20">

            {/* Tab 1: 排班總覽（打通高度伸展） */}
            <div className={activeTab === 1 && !selectedStudentId && !selectedTeacherId ? 'flex flex-col h-full min-h-0 flex-1' : 'hidden'}>
              <Tab1StudioCalendar
                today={today} 
                userRole={userRole} 
                currentUserId={currentUserId} 
                teachers={teachers} 
                students={students} 
                bookings={bookings} 
                isActive={activeTab === 1 && !selectedStudentId && !selectedTeacherId}
                priorityGrid={priorityGrid}
                onExecuteReschedule={handleExecuteReschedule}
                showToast={showToast} 
                onSelectStudent={(id: string) => navigateToStudent(id, 1)}
                viewMode={tab1View}
                setViewMode={setTab1View}
                openGlobalBooking={openGlobalBooking}
              />
            </div>

            {/* Tab 2: 個人課表 */}
            <div className={activeTab === 2 && !selectedStudentId && !selectedTeacherId ? 'block h-full' : 'hidden'}>
              <Tab2PersonalSchedule
                today={today} 
                userRole={userRole} 
                currentUserId={currentUserId} 
                teachers={teachers} 
                bookings={bookings}
                isActive={activeTab === 2 && !selectedStudentId && !selectedTeacherId}
                onSettle={handleSettle}
                priorityGrid={priorityGrid}
                onExecuteReschedule={handleExecuteReschedule}
                students={students} 
                onSign={handleSign} 
                onUpdateBookingNote={handleUpdateBookingNote} 
                showToast={showToast} 
                onSelectStudent={(id: string) => navigateToStudent(id, 2)} 
                viewMode={tab2View}
                setViewMode={setTab2View}
                openGlobalBooking={openGlobalBooking}
              />
            </div>

            {/* Tab 3: 學生管理 */}
            {activeTab === 3 && (
              selectedStudentId ? (
                <StudentDetailView
                  today={today}
                  student={students.find(s => s.id === selectedStudentId)!}
                  onBack={() => { setSelectedStudentId(null); setActiveTab(previousTab); }}
                  bookings={bookings}
                  onUpdateStudent={handleUpdateStudent}
                  onPurchase={guardEdit(handlePurchase, false)}
                  pricing={pricing}
                  onSign={guardEdit(handleSign, undefined as any)}
                  onUpdateBookingNote={guardEdit(handleUpdateBookingNote, undefined as any)}
                  onAutoSchedule={guardEdit(handleAutoSchedule, null)}
                  onExecuteReschedule={guardEdit(handleExecuteReschedule, undefined as any)}
                  onSettle={guardEdit(handleSettle, undefined as any)}
                  openGlobalBooking={async (preset?: any) => { if (await confirmAdminEdit(selectedStudentId)) openGlobalBooking(preset); }}
                  onClearUpcoming={guardEdit(handleClearUpcoming, undefined as any)}
                  students={students}
                  priorityGrid={priorityGrid}
                  showToast={showToast}
                  currentUserId={currentUserId}
                  teachers={teachers}
                  userRole={userRole}
                  externalBuyModalOpen={triggerBuyCourseModal}
                  setExternalBuyModalOpen={setTriggerBuyCourseModal}
                />
              ) : (
                <Tab3StudentManagement
                  today={today}
                  currentUserId={currentUserId}
                  students={students}
                  onUpdateStudent={handleUpdateStudent}
                  onSelectStudent={(id: string) => navigateToStudent(id, 3)}
                  isCreateModalOpen={isCreateStudentOpen}
                  setIsCreateModalOpen={setIsCreateStudentOpen}
                  onCreateStudent={handleCreateStudent}
                  checkBooking={checkBooking}
                  userRole={userRole}
                  priorityGrid={priorityGrid}
                  showToast={showToast}
                  teachers={teachers}
                  bookings={bookings}
                  pricing={pricing}
                />
              )
            )}
            
            {/* Tab 4: 老師管理 */}
            {activeTab === 4 && (
              selectedTeacherId ? (
                <TeacherDetailView 
                  teacher={teachers[selectedTeacherId]} 
                  onBack={() => setSelectedTeacherId(null)} 
                  onUpdateTeacher={(updated: any) => handleUpdateTeacher(
                    updated.id,
                    { name: updated.name, email: updated.email, phone: updated.phone === '未提供' ? '' : updated.phone },
                    '已儲存老師資料變更',
                  )} 
                  priorityGrid={priorityGrid}
                  bookings={bookings}
                  today={today}
                  showToast={showToast} 
                />
              ) : (
                <Tab4TeachersManagement 
                  userRole={userRole} 
                  currentUserId={currentUserId} 
 teachers={teachers} 
                  onUpdateTeacher={handleUpdateTeacher} 
                  onInviteTeacher={handleInviteTeacher} 
                  bookings={bookings} 
                  students={students}
                  today={today}
                  priorityGrid={priorityGrid}
                  onSelectTeacher={setSelectedTeacherId} 
                  showToast={showToast} 
                  isAddTeacherOpen={isCreateTeacherOpen}
                  setIsAddTeacherOpen={setIsCreateTeacherOpen}
                />
              )
            )}

            {/* Tab 5: 規範審核 */}
            {activeTab === 5 && (
              <Tab5RulesAndAudit 
                userRole={userRole} 
                currentUserId={currentUserId} 
                teachers={teachers} 
                priorityGrid={priorityGrid} 
                onSavePriority={handleSavePriority} 
                bookings={bookings}
                reviews={reviews} 
                onReview={handleReview} 
                onReset={handleResetReview} 
                onUndoSettlement={handleUndoSettlement}
                logs={logs} 
                onMarkRead={handleMarkRead} 
                studioRules={studioRules} 
                onSaveRules={handleSaveRules} 
                pricing={pricing}
                onSavePricing={handleSavePricing}
                onFetchFullAudit={(scope: 'all' | 'month') => fetchAuditLogForExport(supabase, scope)}
                showToast={showToast}
              />
            )}

        </main>

        {/* 底部導航 Bar */}
        <nav className="absolute bottom-0 left-0 right-0 w-full bg-white/95 backdrop-blur-md border-t border-slate-200 py-2 px-1 flex justify-around items-center z-20 shadow-lg shrink-0">
          <button onClick={() => { setActiveTab(1); setSelectedStudentId(null); setSelectedTeacherId(null); }} className={`flex flex-col items-center flex-1 py-1 transition ${activeTab === 1 && !selectedStudentId ? 'text-rose-500 font-black' : 'text-slate-400 hover:text-slate-600'}`}>
            <CalendarIcon className="w-5 h-5 mb-0.5" /><span className="text-[10px]">排班總覽</span>
          </button>
          <button onClick={() => { setActiveTab(2); setSelectedStudentId(null); setSelectedTeacherId(null); }} className={`flex flex-col items-center flex-1 py-1 transition ${activeTab === 2 && !selectedStudentId ? 'text-rose-500 font-black' : 'text-slate-400 hover:text-slate-600'}`}>
            <BookOpen className="w-5 h-5 mb-0.5" /><span className="text-[10px]">個人課表</span>
          </button>
          <button onClick={() => { setActiveTab(3); setSelectedStudentId(null); setSelectedTeacherId(null); }} className={`flex flex-col items-center flex-1 py-1 transition ${activeTab === 3 || selectedStudentId ? 'text-rose-500 font-black' : 'text-slate-400 hover:text-slate-600'}`}>
            <UserIcon className="w-5 h-5 mb-0.5" /><span className="text-[10px]">學生管理</span>
          </button>
          <button onClick={() => { setActiveTab(4); setSelectedStudentId(null); setSelectedTeacherId(null); }} className={`flex flex-col items-center flex-1 py-1 transition ${activeTab === 4 && !selectedTeacherId ? 'text-rose-500 font-black' : 'text-slate-400 hover:text-slate-600'}`}>
            <Users className="w-5 h-5 mb-0.5" /><span className="text-[10px]">老師管理</span>
          </button>
          <button onClick={() => { setActiveTab(5); setSelectedStudentId(null); setSelectedTeacherId(null); }} className={`flex flex-col items-center flex-1 py-1 relative transition ${activeTab === 5 ? 'text-rose-500 font-black' : 'text-slate-400 hover:text-slate-600'}`}>
            <div className="relative">
              <FileText className="w-5 h-5 mb-0.5" />
              {auditBadgeColor === 'red' && (
                <span className="absolute -top-1 -right-1.5 w-2.5 h-2.5 bg-rose-500 rounded-full border-2 border-white animate-pulse shadow-sm" />
              )}
              {auditBadgeColor === 'yellow' && (
                <span className="absolute -top-1 -right-1.5 w-2.5 h-2.5 bg-amber-400 rounded-full border-2 border-white shadow-sm" />
              )}
            </div>
            <span className="text-[10px]">規範審核</span>
          </button>
        </nav>
        {/* 全域共用新增預約彈窗 */}
        {bookingPreset && (
          <BookingModal
            initial={bookingPreset}
            students={modalStudents}
            canSelectTeacher={canSelectTeacher}
            teachers={teachers}
            validate={checkBooking}
            onSubmit={handleSmartBookingSubmit}
            onClose={() => setBookingPreset(null)}
          />
        )}

      </div>
    </div>
  );
}