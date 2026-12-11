/**
 * Supabase 資料庫型別，對應 supabase/migrations/0001_initial_schema.sql。
 * 之後若安裝 Supabase CLI，可用 `supabase gen types typescript` 覆蓋此檔。
 */

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type TeacherRole = 'admin' | 'teacher';
export type ActiveStatus = 'active' | 'archived';
export type TeacherStatus = 'invited' | 'active' | 'archived';
export type RoomType = 'large' | 'small';
export type PriorityRoom = RoomType | 'any';
export type LessonType = '1v1' | '1v2';
export type StudentType = 'formal' | 'trial';
export type ScheduleMode = 'fixed' | 'flexible';
export type RuleFrequency = 'weekly' | 'biweekly';
export type BookingStatus =
  | 'confirmed'
  | 'special_pending'
  | 'signed'
  | 'makeup_signed'
  | 'system_signed'
  | 'cancelled'
  | 'late_cancelled'
  | 'system_cancelled'
  | 'rejected';
export type LedgerReason =
  | 'purchase'
  | 'signed'
  | 'makeup_signed'
  | 'system_signed'
  | 'undo_settlement'
  | 'adjustment';
export type ReviewStatus = 'pending' | 'approved' | 'rejected';
export type SettlementAction = 'system_sign' | 'system_cancel';
export type NotificationSeverity = 'red' | 'yellow' | 'gray';

interface AuditColumns {
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
}

export interface TeacherRow extends AuditColumns {
  id: string;
  auth_user_id: string | null;
  name: string;
  email: string;
  phone: string | null;
  role: TeacherRole;
  color_id: string;
  status: TeacherStatus;
}

export interface PrioritySlotRow extends AuditColumns {
  id: string;
  weekday: number;
  hour: number;
  room: PriorityRoom;
  teacher_id: string;
}

export interface StudentRow extends AuditColumns {
  id: string;
  assigned_teacher_id: string;
  name: string;
  phone: string | null;
  student_type: StudentType;
  schedule_mode: ScheduleMode;
  auto_reschedule_on_cancel: boolean;
  credits: number;
  notes: string | null;
  status: ActiveStatus;
  is_shared_with_admin: boolean;
  version: number;
}

export interface StudentRuleRow extends AuditColumns {
  id: string;
  student_id: string;
  frequency: RuleFrequency;
  weekday: number;
  start_hour: number;
  start_min: number;
  lesson_type: LessonType;
  room: RoomType;
  start_date: string;
}

export interface BookingRow extends AuditColumns {
  id: string;
  student_id: string;
  teacher_id: string;
  room: RoomType;
  lesson_type: LessonType;
  starts_at: string;
  duration_mins: number;
  status: BookingStatus;
  signature_path: string | null;
  signed_at: string | null;
  cancelled_at: string | null;
  rescheduled_info: Json | null;
  notes: string | null;
  is_auto_scheduled: boolean;
  is_deleted: boolean;
  deleted_reason: string | null;
  version: number;
}

export interface PurchaseRow extends AuditColumns {
  id: string;
  student_id: string;
  purchased_credits: number;
  purchase_date: string;
  note: string | null;
  actor_id: string | null;
  price: number;
  signature_path: string | null;
}

export interface CreditLedgerRow extends AuditColumns {
  id: string;
  student_id: string;
  booking_id: string | null;
  delta: number;
  reason: LedgerReason;
  actor_id: string | null;
  note: string | null;
  voided_at: string | null;
}

export interface ReviewRequestRow extends AuditColumns {
  id: string;
  kind: 'non_priority';
  requester_id: string;
  priority_teacher_id: string | null;
  student_id: string;
  is_batch: boolean;
  status: ReviewStatus;
  auto_closed: boolean;
  resolved_at: string | null;
  resolved_by: string | null;
  resolved_note: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  snapshot: Json | null;
}

export interface ReviewBookingRow extends AuditColumns {
  review_request_id: string;
  booking_id: string;
  prior_status: string | null;
}

export interface SettlementRow extends AuditColumns {
  id: string;
  booking_id: string;
  action: SettlementAction;
  snapshot: Json;
  credits_delta: number;
  ledger_id: string | null;
  note: string | null;
  actor_id: string | null;
  notification_id: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

export interface NotificationRow extends AuditColumns {
  id: string;
  severity: NotificationSeverity;
  category: string;
  title: string;
  body: string | null;
  actor_id: string | null;
  recipient_id: string | null;
  booking_id: string | null;
  metadata: Json;
  revoked_at: string | null;
}

/** 稽核紀錄（0017）：僅管理員可讀，寫入只由 security definer 函式；不加外鍵，來源資料刪除後仍保留 */
export interface AuditLogRow {
  id: string;
  created_at: string;
  event_type: string;
  category: string;
  title: string;
  body: string | null;
  actor_id: string | null;
  booking_id: string | null;
  student_id: string | null;
  metadata: Json;
}

export interface NotificationReadRow {
  notification_id: string;
  teacher_id: string;
  read_at: string;
}

export interface StudioSettingRow extends AuditColumns {
  key: string;
  value: Json;
}

export interface CalendarBookingMaskedRow {
  id: string;
  teacher_id: string;
  room: RoomType;
  lesson_type: LessonType;
  starts_at: string;
  duration_mins: number;
  status: BookingStatus;
  student_id: string | null;
  student_name: string;
  notes: string | null;
  rescheduled_info: Json | null;
  signed_at: string | null;
  cancelled_at: string | null;
  is_masked: boolean;
}

// ---------------------------------------------------------------------------
// RPC 參數 / 回傳型別，對應 supabase/migrations/0002_rpc_functions.sql
// 業務錯誤：error.code = 'P0001'，error.details 為錯誤代碼（如 QUOTA_EXCEEDED、SLOT_UNAVAILABLE、
// VERSION_CONFLICT、TOO_EARLY…）；權限錯誤 42501；未登入 28000。
// ---------------------------------------------------------------------------

export interface RescheduledInfoJson {
  updatedAt: string;
  originalDate: string;
  originalStartTime: string;
  originalRoomId: RoomType;
}

export interface RpcCreateBookingResult {
  booking_id: string;
  status: 'confirmed' | 'special_pending';
  room: RoomType;
  room_notice: string | null;
  review_request_id: string | null;
  swapped_booking_ids: string[];
  rebated_booking_id: string | null;
  priority_teacher_id: string | null;
}

export type RpcUpdateBookingResult =
  | { changed: false; booking_id: string; notice: string; room_notice?: string | null }
  | {
      changed: true;
      booking_id: string;
      room: RoomType;
      room_notice: string | null;
      version: number;
      swapped_booking_ids: string[];
    };

export interface RpcCancelBookingResult {
  booking_id: string;
  status: 'cancelled' | 'late_cancelled';
  late_cancel: boolean;
  postponed: boolean;
  postpone_reason?: string;
  new_booking_id?: string;
  new_starts_at?: string;
  new_status?: 'confirmed' | 'special_pending';
}

export interface RpcSignBookingResult {
  booking_id: string;
  status: 'signed' | 'makeup_signed';
  signed_at: string;
  credits_after: number;
}

export interface RpcSystemSignResult {
  booking_id: string;
  settlement_id: string;
  notification_id: string;
  credits_after: number;
}

export interface RpcUndoSettlementResult {
  booking_id: string;
  settlement_id: string;
  credits_after: number;
}

export interface RpcResolveReviewResult {
  review_request_id: string;
  status: 'confirmed' | 'rejected';
  affected_bookings: string[];
}

export interface RpcUndoReviewResult {
  review_request_id: string;
  status: 'pending';
  restored_bookings: string[];
}

export type AutoScheduleConflictCode = 'TEACHER_CONFLICT' | 'ROOM_FULL' | 'STUDENT_CONFLICT';

export interface AutoScheduleConflict {
  /** YYYY-MM-DD（台北時間） */
  date: string;
  /** 0 = 週日 … 6 = 週六 */
  weekday: number;
  /** HH:MM */
  time: string;
  code: AutoScheduleConflictCode;
  message: string;
  /** TEACHER_CONFLICT 時為該時段老師已有課程的學員姓名 */
  conflict_students: string[];
}

export interface RpcAutoScheduleOk {
  status: 'OK';
  mode: 'continue' | 'restart';
  requested: number;
  intended_count: number;
  created: number;
  cleared: number;
  pending_review: number;
  booking_ids: string[];
  shortfall: number;
  /** p_force_skip_conflicts = true 時實際略過的日期 */
  skipped_conflicts: AutoScheduleConflict[];
}

/** 預排過程遇到衝堂 / 滿堂且未同意略過：不寫入任何預約 */
export interface RpcAutoScheduleConflicts {
  status: 'CONFLICTS_FOUND';
  mode: 'continue' | 'restart';
  requested: number;
  intended_count: number;
  conflicts: AutoScheduleConflict[];
}

export type RpcAutoScheduleResult = RpcAutoScheduleOk | RpcAutoScheduleConflicts;

export interface RuleConflict {
  rule_index: number;
  student_id: string;
  student_name: string;
  weekday: number;
  hour: number;
  minute: number;
  frequency: 'weekly' | 'biweekly';
  other_weekday: number;
  other_hour: number;
  other_minute: number;
  other_frequency: 'weekly' | 'biweekly';
}

export interface RpcClearUpcomingResult {
  cleared: number;
  late_cancelled: number;
  booking_ids?: string[];
}

export interface StudentRuleInput {
  frequency: RuleFrequency;
  weekday: number;
  start_hour: number;
  start_min: number;
  lesson_type: LessonType;
  room: RoomType;
  start_date: string;
}

export interface RpcCreateStudentResult {
  student_id: string;
  credits: number;
  booking: RpcCreateBookingResult | null;
}

export interface RpcPurchaseResult {
  purchase_id: string;
  credits_before: number;
  credits_after: number;
}

export interface PrioritySlotInput {
  /** 0 = 週日 … 6 = 週六 */
  weekday: number;
  hour: number;
  room?: PriorityRoom;
  teacher_id: string;
}

export interface RpcUpdatePrioritySlotsResult {
  changed: boolean;
  added: number;
  removed: number;
  modified: number;
}

/** Row 中除了 Req 之外皆有預設值，Insert 時可省略 */
// 以 mapped type 展開 interface，才符合 supabase-js 的 Record<string, unknown> 約束（否則查詢型別會退化成 never）
type Plain<T> = { [K in keyof T]: T[K] };
type Table<Row, Req extends keyof Row> = {
  Row: Plain<Row>;
  Insert: Plain<Pick<Row, Req> & Partial<Omit<Row, Req>>>;
  Update: Plain<Partial<Row>>;
  Relationships: [];
};

export type Database = {
  public: {
    Tables: {
      teachers: Table<TeacherRow, 'name' | 'email' | 'color_id'>;
      priority_slots: Table<PrioritySlotRow, 'weekday' | 'hour' | 'teacher_id'>;
      students: Table<StudentRow, 'assigned_teacher_id' | 'name'>;
      student_rules: Table<
        StudentRuleRow,
        'student_id' | 'weekday' | 'start_hour' | 'lesson_type' | 'room' | 'start_date'
      >;
      purchases: Table<PurchaseRow, 'student_id' | 'purchased_credits'>;
      credit_ledger: Table<CreditLedgerRow, 'student_id' | 'delta' | 'reason'>;
      bookings: Table<
        BookingRow,
        'student_id' | 'teacher_id' | 'room' | 'lesson_type' | 'starts_at'
      >;
      review_requests: Table<ReviewRequestRow, 'requester_id' | 'student_id'>;
      review_bookings: Table<ReviewBookingRow, 'review_request_id' | 'booking_id'>;
      settlements: Table<SettlementRow, 'booking_id' | 'action' | 'snapshot'>;
      notifications: Table<NotificationRow, 'category' | 'title'>;
      audit_log: Table<AuditLogRow, 'event_type' | 'title'>;
      notification_reads: Table<NotificationReadRow, 'notification_id' | 'teacher_id'>;
      studio_settings: Table<StudioSettingRow, 'key'>;
    };
    Views: {
      calendar_bookings_masked: {
        Row: Plain<CalendarBookingMaskedRow>;
        Relationships: [];
      };
    };
    Functions: {
      current_teacher_id: { Args: Record<string, never>; Returns: string | null };
      is_admin: { Args: Record<string, never>; Returns: boolean };
      rpc_create_booking: {
        Args: {
          p_student_id: string;
          p_starts_at: string;
          p_lesson_type: LessonType;
          p_teacher_id?: string | null;
          p_room?: RoomType | null;
          p_duration_mins?: number;
          p_notes?: string | null;
          p_allow_overdraft?: boolean;
        };
        Returns: RpcCreateBookingResult;
      };
      rpc_update_booking: {
        Args: {
          p_booking_id: string;
          p_starts_at?: string | null;
          p_room?: RoomType | null;
          p_lesson_type?: LessonType | null;
          p_expected_version?: number | null;
        };
        Returns: RpcUpdateBookingResult;
      };
      rpc_update_booking_notes: {
        Args: { p_booking_id: string; p_notes: string };
        Returns: undefined;
      };
      rpc_cancel_booking: {
        Args: { p_booking_id: string; p_reschedule?: boolean; p_expected_version?: number | null };
        Returns: RpcCancelBookingResult;
      };
      rpc_sign_booking: {
        Args: { p_booking_id: string; p_signature_path: string; p_expected_version?: number | null };
        Returns: RpcSignBookingResult;
      };
      rpc_system_sign_booking: {
        Args: { p_booking_id: string; p_note?: string | null; p_expected_version?: number | null };
        Returns: RpcSystemSignResult;
      };
      rpc_undo_settlement: {
        Args: { p_settlement_id: string };
        Returns: RpcUndoSettlementResult;
      };
      rpc_resolve_review: {
        Args: { p_review_id: string; p_decision: 'approve' | 'reject'; p_note?: string | null };
        Returns: RpcResolveReviewResult;
      };
      rpc_undo_review: {
        Args: { p_review_id: string };
        Returns: RpcUndoReviewResult;
      };
      rpc_auto_schedule_student: {
        Args: { p_student_id: string; p_mode?: 'continue' | 'restart'; p_force_skip_conflicts?: boolean; p_from_today?: boolean; p_start_date?: string | null };
        Returns: RpcAutoScheduleResult;
      };
      rpc_check_rule_conflicts: {
        Args: { p_student_id: string; p_teacher_id: string; p_rules: StudentRuleInput[] };
        Returns: RuleConflict[];
      };
      rpc_change_student_teacher: {
        Args: { p_student_id: string; p_to_teacher: string };
        Returns: { moved: number; skipped: number };
      };
      rpc_clear_student_upcoming: {
        Args: { p_student_id: string };
        Returns: RpcClearUpcomingResult;
      };
      rpc_mark_notifications_read: {
        Args: { p_notification_ids?: string[] | null };
        Returns: number;
      };
      rpc_create_student: {
        Args: {
          p_name: string;
          p_phone?: string | null;
          p_notes?: string | null;
          p_type?: StudentType;
          p_schedule_mode?: ScheduleMode;
          p_auto_reschedule?: boolean;
          p_rules?: StudentRuleInput[];
          p_initial_credits?: number;
          p_teacher_id?: string | null;
          p_trial_booking?: { starts_at: string; lesson_type: LessonType; room?: RoomType } | null;
          p_purchase_note?: string | null;
        };
        Returns: RpcCreateStudentResult;
      };
      rpc_update_student: {
        Args: { p_student_id: string; p_patch: Json; p_log?: string | null };
        Returns: { student_id: string; version: number };
      };
      rpc_purchase_credits: {
        Args: {
          p_student_id: string;
          p_credits: number;
          p_price?: number;
          p_signature_path?: string | null;
          p_note?: string | null;
        };
        Returns: RpcPurchaseResult;
      };
      rpc_update_teacher: {
        Args: { p_teacher_id: string; p_patch: Json };
        Returns: { teacher_id: string; status: TeacherStatus };
      };
      rpc_save_pricing: {
        Args: { p_pricing: Json };
        Returns: { changed: boolean };
      };
      rpc_save_studio_rules: {
        Args: { p_rules: string };
        Returns: { changed: boolean };
      };
      rpc_adjust_credits: {
        Args: { p_student_id: string; p_delta: number; p_note: string };
        Returns: { credits_before: number; credits_after: number };
      };
      rpc_log_audit: {
        Args: { p_event: 'auto_schedule.skipped'; p_title: string; p_body: string; p_meta?: Json };
        Returns: string;
      };
      rpc_update_priority_slots: {
        Args: { p_slots: PrioritySlotInput[] };
        Returns: RpcUpdatePrioritySlotsResult;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};
