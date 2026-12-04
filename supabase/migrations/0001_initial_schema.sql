-- =============================================================================
-- InLove Pilates — 0001 initial schema
-- 依據 REFACTOR_SPEC.md。包含：擴充套件、資料表、稽核 trigger、防搶課約束、
-- 隱私遮罩 View、RLS / 權限、自動核准排程。
-- 寫入 bookings / credit_ledger / settlements / review_* / notifications 一律
-- 走後續的 SECURITY DEFINER RPC（本檔不建立，authenticated 無直接寫入權限）。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 0. Extensions
-- ---------------------------------------------------------------------------
create schema if not exists extensions;
create extension if not exists btree_gist with schema extensions;
create extension if not exists pg_cron;

-- ---------------------------------------------------------------------------
-- 1. 共用函式：稽核欄位、版本號
-- ---------------------------------------------------------------------------

-- 自動維護 created_at / updated_at / created_by / updated_by
create or replace function public.set_audit_fields()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  actor uuid := public.current_teacher_id();
begin
  if tg_op = 'INSERT' then
    new.created_at := coalesce(new.created_at, now());
    new.created_by := coalesce(new.created_by, actor);
    new.updated_at := now();
    new.updated_by := coalesce(actor, new.updated_by, new.created_by);
  else
    new.created_at := old.created_at;
    new.created_by := old.created_by;
    new.updated_at := now();
    new.updated_by := coalesce(actor, new.updated_by);
  end if;
  return new;
end;
$$;

-- 樂觀鎖版本號
create or replace function public.bump_version()
returns trigger
language plpgsql
as $$
begin
  new.version := old.version + 1;
  return new;
end;
$$;

-- 固定分鐘長度的時段 range。timestamptz + interval 在 PG 標為 STABLE，
-- 無法直接用於索引 / EXCLUDE；僅用分鐘，實際上與時區無關，故以 IMMUTABLE 包裝。
create or replace function public.booking_range(starts_at timestamptz, duration_mins int)
returns tstzrange
language sql
immutable
parallel safe
as $$
  select tstzrange(starts_at, starts_at + duration_mins * interval '1 minute', '[)')
$$;

-- ---------------------------------------------------------------------------
-- 2. teachers
-- ---------------------------------------------------------------------------
create table public.teachers (
  id           uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique references auth.users(id) on delete set null,
  name         text not null,
  email        text not null unique,
  phone        text,
  role         text not null default 'teacher' check (role in ('admin', 'teacher')),
  color_id     text not null,
  status       text not null default 'active' check (status in ('active', 'archived')),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  created_by   uuid references public.teachers(id) on delete set null,
  updated_by   uuid references public.teachers(id) on delete set null
);

-- 目前登入者對應的 teachers.id（SECURITY DEFINER 以繞過 teachers RLS，避免遞迴）
create or replace function public.current_teacher_id()
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select t.id from public.teachers t
  where t.auth_user_id = auth.uid() and t.status = 'active'
  limit 1
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.teachers t
    where t.auth_user_id = auth.uid() and t.role = 'admin' and t.status = 'active'
  )
$$;

-- ---------------------------------------------------------------------------
-- 3. priority_slots
-- ---------------------------------------------------------------------------
create table public.priority_slots (
  id         uuid primary key default gen_random_uuid(),
  weekday    int  not null check (weekday between 0 and 6),
  hour       int  not null check (hour between 0 and 23),
  room       text not null default 'any' check (room in ('large', 'small', 'any')),
  teacher_id uuid not null references public.teachers(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.teachers(id) on delete set null,
  updated_by uuid references public.teachers(id) on delete set null,
  unique (weekday, hour)
);
create index priority_slots_teacher_idx on public.priority_slots (teacher_id);

-- ---------------------------------------------------------------------------
-- 4. students / student_rules
-- ---------------------------------------------------------------------------
create table public.students (
  id                         uuid primary key default gen_random_uuid(),
  assigned_teacher_id        uuid not null references public.teachers(id),
  name                       text not null,
  phone                      text,
  student_type               text not null default 'formal' check (student_type in ('formal', 'trial')),
  schedule_mode              text not null default 'fixed' check (schedule_mode in ('fixed', 'flexible')),
  auto_reschedule_on_cancel  boolean not null default true,
  credits                    int  not null default 0,  -- 可為負（透支）；僅由 credit_ledger trigger 維護
  notes                      text,
  status                     text not null default 'active' check (status in ('active', 'archived')),
  version                    int  not null default 1,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  created_by                 uuid references public.teachers(id) on delete set null,
  updated_by                 uuid references public.teachers(id) on delete set null
);
create index students_teacher_idx on public.students (assigned_teacher_id);

create table public.student_rules (
  id          uuid primary key default gen_random_uuid(),
  student_id  uuid not null references public.students(id) on delete cascade,
  frequency   text not null default 'weekly' check (frequency in ('weekly', 'biweekly')),
  weekday     int  not null check (weekday between 0 and 6),
  start_hour  int  not null check (start_hour between 0 and 23),
  start_min   int  not null default 0 check (start_min between 0 and 59),
  lesson_type text not null check (lesson_type in ('1v1', '1v2')),
  room        text not null check (room in ('large', 'small')),
  start_date  date not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  created_by  uuid references public.teachers(id) on delete set null,
  updated_by  uuid references public.teachers(id) on delete set null,
  -- 小教室嚴禁 1v2
  constraint student_rules_1v2_large_only check (lesson_type = '1v1' or room = 'large')
);
create index student_rules_student_idx on public.student_rules (student_id);

-- ---------------------------------------------------------------------------
-- 5. bookings（先於 credit_ledger，因 ledger 參照 booking）
-- ---------------------------------------------------------------------------
create table public.bookings (
  id               uuid primary key default gen_random_uuid(),
  student_id       uuid not null references public.students(id),
  teacher_id       uuid not null references public.teachers(id),
  room             text not null check (room in ('large', 'small')),
  lesson_type      text not null check (lesson_type in ('1v1', '1v2')),
  starts_at        timestamptz not null,
  duration_mins    int  not null default 50 check (duration_mins > 0),
  status           text not null default 'confirmed' check (status in (
                     'confirmed', 'special_pending', 'signed', 'makeup_signed', 'system_signed',
                     'cancelled', 'late_cancelled', 'system_cancelled', 'rejected')),
  signature_path   text,                 -- Storage 路徑
  signed_at        timestamptz,          -- 簽到 / 補簽 / 系統代簽時間
  cancelled_at     timestamptz,          -- 取消 / 駁回 / 系統取消時間
  rescheduled_info jsonb,                -- { updatedAt, originalDate, originalStartTime, originalRoomId }
  notes            text,
  is_auto_scheduled boolean not null default false,  -- 自動預排（臨時加課回扣判斷）
  is_deleted       boolean not null default false,
  deleted_reason   text,
  version          int  not null default 1,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid references public.teachers(id) on delete set null,
  updated_by       uuid references public.teachers(id) on delete set null,
  -- 小教室嚴禁 1v2
  constraint bookings_1v2_large_only check (lesson_type = '1v1' or room = 'large')
);
create index bookings_starts_at_idx      on public.bookings (starts_at);
create index bookings_teacher_start_idx  on public.bookings (teacher_id, starts_at);
create index bookings_student_start_idx  on public.bookings (student_id, starts_at);
create index bookings_pending_idx        on public.bookings (starts_at) where status = 'special_pending' and not is_deleted;

-- 防搶課：未取消且未軟刪除的課堂，教室 / 老師 / 學生時段皆不得重疊。
-- DEFERRABLE：讓 RPC 在同一交易內對調教室（大教室 1v1 讓位給 1v2）時可延後檢查。
alter table public.bookings
  add constraint bookings_no_room_overlap exclude using gist (
    room with =,
    public.booking_range(starts_at, duration_mins) with &&
  ) where (status not in ('cancelled', 'late_cancelled', 'system_cancelled', 'rejected') and is_deleted = false)
  deferrable initially immediate,
  add constraint bookings_no_teacher_overlap exclude using gist (
    teacher_id with =,
    public.booking_range(starts_at, duration_mins) with &&
  ) where (status not in ('cancelled', 'late_cancelled', 'system_cancelled', 'rejected') and is_deleted = false)
  deferrable initially immediate,
  add constraint bookings_no_student_overlap exclude using gist (
    student_id with =,
    public.booking_range(starts_at, duration_mins) with &&
  ) where (status not in ('cancelled', 'late_cancelled', 'system_cancelled', 'rejected') and is_deleted = false)
  deferrable initially immediate;

-- ---------------------------------------------------------------------------
-- 6. purchases / credit_ledger
-- ---------------------------------------------------------------------------
create table public.purchases (
  id                uuid primary key default gen_random_uuid(),
  student_id        uuid not null references public.students(id),
  purchased_credits int  not null check (purchased_credits > 0),
  purchase_date     date not null default current_date,
  note              text,
  actor_id          uuid references public.teachers(id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  created_by        uuid references public.teachers(id) on delete set null,
  updated_by        uuid references public.teachers(id) on delete set null
);
create index purchases_student_idx on public.purchases (student_id);

create table public.credit_ledger (
  id          uuid primary key default gen_random_uuid(),
  student_id  uuid not null references public.students(id),
  booking_id  uuid references public.bookings(id),
  delta       int  not null check (delta <> 0),
  reason      text not null check (reason in (
                'purchase', 'signed', 'makeup_signed', 'system_signed', 'undo_settlement', 'adjustment')),
  actor_id    uuid references public.teachers(id),
  -- 被 Undo 作廢的扣堂列：保留帳本歷史，但讓同一堂課撤銷後可重新扣堂
  voided_at   timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  created_by  uuid references public.teachers(id) on delete set null,
  updated_by  uuid references public.teachers(id) on delete set null
);
create index credit_ledger_student_idx on public.credit_ledger (student_id);
create index credit_ledger_booking_idx on public.credit_ledger (booking_id);

-- 同一堂課不得重複扣堂
create unique index credit_ledger_one_deduction_per_booking
  on public.credit_ledger (booking_id)
  where delta < 0
    and reason in ('signed', 'makeup_signed', 'system_signed')
    and voided_at is null;

-- 學員剩餘堂數 = ledger 加總（快取於 students.credits）
create or replace function public.apply_ledger_to_student()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.students set credits = credits + new.delta where id = new.student_id;
  return new;
end;
$$;

create trigger credit_ledger_apply_credits
  after insert on public.credit_ledger
  for each row execute function public.apply_ledger_to_student();

-- ledger 為 append-only：只允許 RPC 將 voided_at 由 null 設為時間
create or replace function public.credit_ledger_guard()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'credit_ledger is append-only';
  end if;
  if (to_jsonb(new) - 'voided_at' - 'updated_at' - 'updated_by')
     is distinct from (to_jsonb(old) - 'voided_at' - 'updated_at' - 'updated_by')
     or old.voided_at is not null then
    raise exception 'credit_ledger is append-only (only voided_at may be set once)';
  end if;
  return new;
end;
$$;
create trigger credit_ledger_append_only
  before update or delete on public.credit_ledger
  for each row execute function public.credit_ledger_guard();

-- ---------------------------------------------------------------------------
-- 7. review_requests / review_bookings / settlements
-- ---------------------------------------------------------------------------
create table public.review_requests (
  id                   uuid primary key default gen_random_uuid(),
  kind                 text not null default 'non_priority' check (kind in ('non_priority')),
  requester_id         uuid not null references public.teachers(id),   -- 申請老師
  priority_teacher_id  uuid references public.teachers(id),            -- 該時段優先老師
  student_id           uuid not null references public.students(id),
  is_batch             boolean not null default false,                 -- 自動排課批次單
  status               text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  auto_closed          boolean not null default false,                 -- 系統自動結案（不可撤銷）
  resolved_at          timestamptz,
  resolved_by          uuid references public.teachers(id),
  resolved_note        text,
  revoked_at           timestamptz,                                    -- 管理員撤銷審核（退回待審）
  revoked_by           uuid references public.teachers(id),
  snapshot             jsonb,                                          -- 裁決前快照（撤銷還原用）
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  created_by           uuid references public.teachers(id) on delete set null,
  updated_by           uuid references public.teachers(id) on delete set null
);
create index review_requests_status_idx on public.review_requests (status);
create index review_requests_requester_idx on public.review_requests (requester_id);

create table public.review_bookings (
  review_request_id uuid not null references public.review_requests(id) on delete cascade,
  booking_id        uuid not null references public.bookings(id),
  prior_status      text,           -- 加入審核單時 / 裁決前的課堂狀態（撤銷還原用）
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  created_by        uuid references public.teachers(id) on delete set null,
  updated_by        uuid references public.teachers(id) on delete set null,
  primary key (review_request_id, booking_id)
);
create index review_bookings_booking_idx on public.review_bookings (booking_id);

create table public.settlements (
  id             uuid primary key default gen_random_uuid(),
  booking_id     uuid not null references public.bookings(id),
  action         text not null check (action in ('system_sign', 'system_cancel')),
  snapshot       jsonb not null,                    -- 操作前課堂快照
  credits_delta  int  not null default 0,           -- 扣堂數（系統代簽 = -1）
  ledger_id      uuid references public.credit_ledger(id),
  note           text,                              -- 事由備註
  actor_id       uuid references public.teachers(id),
  notification_id uuid,                             -- 對應通知（Undo 按鈕所在）；於下方補 FK
  revoked_at     timestamptz,
  revoked_by     uuid references public.teachers(id),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  created_by     uuid references public.teachers(id) on delete set null,
  updated_by     uuid references public.teachers(id) on delete set null
);
create index settlements_booking_idx on public.settlements (booking_id);

-- ---------------------------------------------------------------------------
-- 8. notifications / notification_reads / studio_settings
-- ---------------------------------------------------------------------------
create table public.notifications (
  id           uuid primary key default gen_random_uuid(),
  severity     text not null default 'gray' check (severity in ('red', 'yellow', 'gray')),
  category     text not null,
  title        text not null,
  body         text,
  actor_id     uuid references public.teachers(id),
  recipient_id uuid references public.teachers(id),   -- null = 全館廣播
  booking_id   uuid references public.bookings(id),
  metadata     jsonb not null default '{}'::jsonb,    -- 教室色點、撤銷連結（settlement_id）等
  revoked_at   timestamptz,                           -- 已撤銷標籤
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  created_by   uuid references public.teachers(id) on delete set null,
  updated_by   uuid references public.teachers(id) on delete set null
);
create index notifications_recipient_idx on public.notifications (recipient_id, created_at desc);
create index notifications_created_idx   on public.notifications (created_at desc);

alter table public.settlements
  add constraint settlements_notification_fk
  foreign key (notification_id) references public.notifications(id) on delete set null;

create table public.notification_reads (
  notification_id uuid not null references public.notifications(id) on delete cascade,
  teacher_id      uuid not null references public.teachers(id) on delete cascade,
  read_at         timestamptz not null default now(),
  primary key (notification_id, teacher_id)
);

create table public.studio_settings (
  key        text primary key,          -- 例如 'studio_rules'
  value      jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.teachers(id) on delete set null,
  updated_by uuid references public.teachers(id) on delete set null
);

-- ---------------------------------------------------------------------------
-- 9. 掛載稽核 / 版本 trigger
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'teachers', 'priority_slots', 'students', 'student_rules', 'purchases', 'credit_ledger',
    'bookings', 'review_requests', 'review_bookings', 'settlements', 'notifications', 'studio_settings'
  ] loop
    execute format(
      'create trigger %I before insert or update on public.%I
         for each row execute function public.set_audit_fields()',
      t || '_audit', t);
  end loop;
end $$;

create trigger bookings_bump_version before update on public.bookings
  for each row execute function public.bump_version();
-- 僅堂數快取變動（ledger trigger）時不推進版本，避免與前端樂觀鎖衝突
create trigger students_bump_version before update on public.students
  for each row when (old.credits = new.credits) execute function public.bump_version();

-- ---------------------------------------------------------------------------
-- 10. 隱私遮罩 View：calendar_bookings_masked
--     以 view owner 權限讀取全館課堂（繞過 bookings RLS），再依 auth.uid() 遮罩。
--     可見完整資訊：管理員、授課老師、學員負責老師。其他老師：學員姓名 → '已預約'，
--     隱藏備註 / 改期歷程 / 學員 id，待審狀態以 confirmed 呈現。
-- ---------------------------------------------------------------------------
create or replace view public.calendar_bookings_masked
with (security_invoker = false) as
select
  b.id,
  b.teacher_id,
  b.room,
  b.lesson_type,
  b.starts_at,
  b.duration_mins,
  case when v.can_see then b.status
       when b.status = 'special_pending' then 'confirmed'
       else b.status end                                  as status,
  case when v.can_see then b.student_id end               as student_id,
  case when v.can_see then s.name else '已預約' end         as student_name,
  case when v.can_see then b.notes end                    as notes,
  case when v.can_see then b.rescheduled_info end         as rescheduled_info,
  b.signed_at,
  b.cancelled_at,
  not v.can_see                                           as is_masked
from public.bookings b
join public.students s on s.id = b.student_id
cross join lateral (
  select (
    public.is_admin()
    or b.teacher_id = public.current_teacher_id()
    or s.assigned_teacher_id = public.current_teacher_id()
  ) as can_see
) v
where b.is_deleted = false
  and auth.uid() is not null;

-- ---------------------------------------------------------------------------
-- 11. 權限與 RLS
-- ---------------------------------------------------------------------------
-- 先全部收回，再逐一授權
revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated, public;

alter table public.teachers           enable row level security;
alter table public.priority_slots     enable row level security;
alter table public.students           enable row level security;
alter table public.student_rules      enable row level security;
alter table public.purchases          enable row level security;
alter table public.credit_ledger      enable row level security;
alter table public.bookings           enable row level security;
alter table public.review_requests    enable row level security;
alter table public.review_bookings    enable row level security;
alter table public.settlements        enable row level security;
alter table public.notifications      enable row level security;
alter table public.notification_reads enable row level security;
alter table public.studio_settings    enable row level security;

-- RLS helper 需可被 authenticated 呼叫
grant execute on function public.current_teacher_id() to authenticated;
grant execute on function public.is_admin()           to authenticated;
grant execute on function public.booking_range(timestamptz, int) to authenticated;

-- 純讀取（寫入僅限 RPC / service_role）：
grant select on public.bookings, public.credit_ledger, public.settlements,
                public.review_requests, public.review_bookings, public.purchases,
                public.notifications to authenticated;
grant select on public.calendar_bookings_masked to authenticated;

-- teachers：所有人可讀；僅可改自己的 name / phone（角色、色彩、狀態、email 由 RPC / service_role）
grant select on public.teachers to authenticated;
grant update (name, phone) on public.teachers to authenticated;
create policy teachers_select on public.teachers for select to authenticated using (true);
create policy teachers_update_self on public.teachers for update to authenticated
  using (id = public.current_teacher_id()) with check (id = public.current_teacher_id());

-- priority_slots / studio_settings：全員可讀、管理員可寫
grant select on public.priority_slots, public.studio_settings to authenticated;
grant insert, update, delete on public.priority_slots, public.studio_settings to authenticated;
create policy priority_slots_select on public.priority_slots for select to authenticated using (true);
create policy priority_slots_admin_write on public.priority_slots for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
create policy studio_settings_select on public.studio_settings for select to authenticated using (true);
create policy studio_settings_admin_write on public.studio_settings for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- students：管理員全讀；老師僅自己名下。credits 欄位不可直接寫入（僅 ledger trigger）。
grant select on public.students to authenticated;
grant insert (assigned_teacher_id, name, phone, student_type, schedule_mode,
              auto_reschedule_on_cancel, notes, status)
  on public.students to authenticated;
grant update (assigned_teacher_id, name, phone, student_type, schedule_mode,
              auto_reschedule_on_cancel, notes, status)
  on public.students to authenticated;
create policy students_select on public.students for select to authenticated
  using (public.is_admin() or assigned_teacher_id = public.current_teacher_id());
create policy students_insert on public.students for insert to authenticated
  with check (public.is_admin() or assigned_teacher_id = public.current_teacher_id());
create policy students_update on public.students for update to authenticated
  using (public.is_admin() or assigned_teacher_id = public.current_teacher_id())
  with check (public.is_admin() or assigned_teacher_id = public.current_teacher_id());

-- student_rules：隨學員歸屬
grant select, insert, update, delete on public.student_rules to authenticated;
create policy student_rules_all on public.student_rules for all to authenticated
  using (exists (select 1 from public.students s where s.id = student_id
                 and (public.is_admin() or s.assigned_teacher_id = public.current_teacher_id())))
  with check (exists (select 1 from public.students s where s.id = student_id
                      and (public.is_admin() or s.assigned_teacher_id = public.current_teacher_id())));

-- bookings：管理員 / 授課老師 / 學員負責老師可讀（其他老師走遮罩 View）
create policy bookings_select on public.bookings for select to authenticated
  using (
    public.is_admin()
    or teacher_id = public.current_teacher_id()
    or exists (select 1 from public.students s
               where s.id = student_id and s.assigned_teacher_id = public.current_teacher_id())
  );

-- purchases / credit_ledger：管理員或學員負責老師可讀
create policy purchases_select on public.purchases for select to authenticated
  using (public.is_admin() or exists (select 1 from public.students s
         where s.id = student_id and s.assigned_teacher_id = public.current_teacher_id()));
create policy credit_ledger_select on public.credit_ledger for select to authenticated
  using (public.is_admin() or exists (select 1 from public.students s
         where s.id = student_id and s.assigned_teacher_id = public.current_teacher_id()));

-- review_requests / review_bookings：管理員、申請老師、優先老師
create policy review_requests_select on public.review_requests for select to authenticated
  using (public.is_admin()
         or requester_id = public.current_teacher_id()
         or priority_teacher_id = public.current_teacher_id());
create policy review_bookings_select on public.review_bookings for select to authenticated
  using (exists (select 1 from public.review_requests r
                 where r.id = review_request_id
                   and (public.is_admin()
                        or r.requester_id = public.current_teacher_id()
                        or r.priority_teacher_id = public.current_teacher_id())));

-- settlements：管理員或該堂授課老師
create policy settlements_select on public.settlements for select to authenticated
  using (public.is_admin() or exists (select 1 from public.bookings b
         where b.id = booking_id and b.teacher_id = public.current_teacher_id()));

-- notifications：管理員看全部；老師看廣播與自己的
create policy notifications_select on public.notifications for select to authenticated
  using (public.is_admin()
         or recipient_id is null
         or recipient_id = public.current_teacher_id());

-- notification_reads：各人獨立已讀，只能操作自己的紀錄
grant select, insert, update, delete on public.notification_reads to authenticated;
create policy notification_reads_own on public.notification_reads for all to authenticated
  using (teacher_id = public.current_teacher_id())
  with check (
    teacher_id = public.current_teacher_id()
    and exists (select 1 from public.notifications n where n.id = notification_id)  -- 受 notifications RLS 約束
  );

-- ---------------------------------------------------------------------------
-- 12. 背景自動核准：auto_approve_pending()
--     台北時區下，距開課日 < 14 天的 special_pending → confirmed，
--     結案對應審核單（僅當其涵蓋課堂皆不再待審），並寫入黃色通知。
-- ---------------------------------------------------------------------------
create or replace function public.auto_approve_pending()
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  today_tpe   date := (now() at time zone 'Asia/Taipei')::date;
  r           record;
  approved    int := 0;
  lesson_txt  text;
  rid         uuid;
begin
  -- 1) 課堂轉 confirmed，逐堂收集資訊
  for r in
    with due as (
      update public.bookings b
         set status = 'confirmed'
       where b.status = 'special_pending'
         and b.is_deleted = false
         and (b.starts_at at time zone 'Asia/Taipei')::date - today_tpe < 14
      returning b.id, b.teacher_id, b.student_id, b.room, b.lesson_type, b.starts_at
    )
    select d.*, t.name as teacher_name, s.name as student_name
      from due d
      join public.teachers t on t.id = d.teacher_id
      join public.students s on s.id = d.student_id
  loop
    approved := approved + 1;
    lesson_txt := '[[' || r.room || ']] '
                  || to_char(r.starts_at at time zone 'Asia/Taipei', 'FMMM/FMDD HH24:MI')
                  || ' ' || r.lesson_type;

    -- 通知申請老師（含學員姓名）。審核單可能已不存在（防呆），則收件人為授課老師。
    select rr.id into rid
      from public.review_bookings rb
      join public.review_requests rr on rr.id = rb.review_request_id
     where rb.booking_id = r.id and rr.status = 'pending'
     limit 1;

    insert into public.notifications (severity, category, title, body, recipient_id, booking_id, metadata)
    values ('yellow', '自動核准',
            r.teacher_name || '・' || r.student_name || '（' || lesson_txt || '）',
            '已進入 14 天內免審核期，系統自動核准',
            r.teacher_id, r.id,
            jsonb_build_object('room', r.room, 'review_request_id', rid));

    -- 通知該時段優先老師（不含學員姓名）；與申請老師為同一人則略過
    insert into public.notifications (severity, category, title, body, recipient_id, booking_id, metadata)
    select 'yellow', '自動核准',
           r.teacher_name || '（' || lesson_txt || '）',
           '他人於您的優先時段之預約，已進入 14 天內免審核期，系統自動核准',
           rr.priority_teacher_id, r.id,
           jsonb_build_object('room', r.room, 'review_request_id', rr.id)
      from public.review_requests rr
     where rr.id = rid
       and rr.priority_teacher_id is not null
       and rr.priority_teacher_id <> r.teacher_id;
  end loop;

  -- 2) 結案：審核單涵蓋的課堂已無任何待審
  update public.review_requests rr
     set status        = 'approved',
         auto_closed   = true,
         resolved_at   = now(),
         resolved_note = '已進入 14 天內免審核期，系統自動核准'
   where rr.status = 'pending'
     and exists (select 1 from public.review_bookings rb where rb.review_request_id = rr.id)
     and not exists (
       select 1 from public.review_bookings rb
       join public.bookings b on b.id = rb.booking_id
       where rb.review_request_id = rr.id and b.status = 'special_pending' and b.is_deleted = false
     );

  return approved;
end;
$$;

revoke all on function public.auto_approve_pending() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 13. pg_cron 排程（pg_cron 以 UTC 計時；台北 00:00 = UTC 16:00）
-- ---------------------------------------------------------------------------
do $$
begin
  perform cron.unschedule(jobname) from cron.job
   where jobname in ('auto-approve-pending-midnight-tpe', 'auto-approve-pending-hourly');
  perform cron.schedule('auto-approve-pending-midnight-tpe', '0 16 * * *', 'select public.auto_approve_pending()');
  perform cron.schedule('auto-approve-pending-hourly',       '0 * * * *',  'select public.auto_approve_pending()');
end $$;
