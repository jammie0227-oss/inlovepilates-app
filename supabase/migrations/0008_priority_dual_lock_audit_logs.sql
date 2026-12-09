-- =============================================================================
-- InLove Pilates — 0008 優先時段雙老師 / 學員隱私鎖頭 / 購課通知 / 完整稽核日誌（冪等，可重複執行）
--
--   1. priority_slots：不分教室，同一「星期＋整點」最多 2 位不同優先老師
--      （唯一鍵改為 (weekday, hour, teacher_id)；上限 2 位由 trigger 與 RPC 雙重把關）。
--   2. students.is_shared_with_admin（預設 true = 🔓 開放給管理員）；rpc_update_student 支援切換。
--   3. 購課 / 手動調整堂數一律由 credit_ledger trigger 寫入「購課」通知（含老師、學員、課程類型、
--      堂數、異動前後餘額、金額、備註）；新增 rpc_adjust_credits（管理員手動調整）。
--   4. 稽核日誌：對 teachers / priority_slots / students / student_rules / bookings / credit_ledger /
--      review_* / settlements / studio_settings 掛 AFTER trigger，每次異動寫入一筆 notifications
--      （category = '稽核紀錄'，僅管理員可見），metadata 含 event_type 與異動前後完整列（old / new），
--      僅憑下載的通知紀錄即可還原全部資料與堂數軌跡。
--   5. rpc_log_audit：前端回報資料庫看不到的事件（自動排課略過的衝堂紀錄）。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. 優先時段：同一時段最多 2 位老師、不分教室
-- ---------------------------------------------------------------------------
do $$
declare
  c record;
begin
  -- 移除舊的 unique (weekday, hour)（僅這兩欄的唯一約束）
  for c in
    select con.conname
      from pg_constraint con
     where con.conrelid = 'public.priority_slots'::regclass
       and con.contype = 'u'
       and (select array_agg(a.attname::text order by a.attname)
              from unnest(con.conkey) k
              join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k) = array['hour', 'weekday']
  loop
    execute format('alter table public.priority_slots drop constraint %I', c.conname);
  end loop;
end $$;

-- 不分教室：既有的大 / 小教室限定一律視為整個時段
alter table public.priority_slots disable trigger user;
update public.priority_slots set room = 'any' where room <> 'any';
alter table public.priority_slots enable trigger user;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.priority_slots'::regclass and conname = 'priority_slots_slot_teacher_key') then
    alter table public.priority_slots
      add constraint priority_slots_slot_teacher_key unique (weekday, hour, teacher_id);
  end if;
end $$;

create or replace function public._priority_slots_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtext('priority_slot:' || new.weekday || '-' || new.hour));
  if (select count(*) from public.priority_slots p
       where p.weekday = new.weekday and p.hour = new.hour and p.id <> new.id) >= 2 then
    raise exception '同一個星期＋時段最多只能設定 2 位優先老師'
      using errcode = 'P0001', detail = 'PRIORITY_SLOT_FULL';
  end if;
  return new;
end;
$$;

drop trigger if exists priority_slots_limit on public.priority_slots;
create trigger priority_slots_limit
  before insert or update of weekday, hour on public.priority_slots
  for each row execute function public._priority_slots_limit();

-- 該時段涵蓋的整點格中，「優先老師名單不含 p_teacher」之格的全部優先老師（p_room 保留簽章相容，不分教室）
create or replace function public._priority_owners(
  p_starts timestamptz, p_dur int, p_room text, p_teacher uuid)
returns uuid[]
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(array_agg(distinct ps.teacher_id), '{}'::uuid[])
    from generate_series(
           date_trunc('hour', p_starts at time zone 'Asia/Taipei'),
           date_trunc('hour', (p_starts + (p_dur - 1) * interval '1 minute') at time zone 'Asia/Taipei'),
           interval '1 hour') as g(h)
    join public.priority_slots ps
      on ps.weekday = extract(dow from g.h)::int
     and ps.hour    = extract(hour from g.h)::int
   where not exists (select 1 from public.priority_slots me
                      where me.weekday = ps.weekday and me.hour = ps.hour and me.teacher_id = p_teacher)
$$;

-- 第一個「他人優先」老師（任一優先老師就是自己 → 該格視為自己的優先時段，不回傳）
create or replace function public._priority_owner(
  p_starts timestamptz, p_dur int, p_room text, p_teacher uuid)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select ps.teacher_id
    from generate_series(
           date_trunc('hour', p_starts at time zone 'Asia/Taipei'),
           date_trunc('hour', (p_starts + (p_dur - 1) * interval '1 minute') at time zone 'Asia/Taipei'),
           interval '1 hour') as g(h)
    join public.priority_slots ps
      on ps.weekday = extract(dow from g.h)::int
     and ps.hour    = extract(hour from g.h)::int
   where not exists (select 1 from public.priority_slots me
                      where me.weekday = ps.weekday and me.hour = ps.hour and me.teacher_id = p_teacher)
   order by g.h, ps.created_at, ps.teacher_id
   limit 1
$$;

-- 管理員整格更新優先時段。p_slots = [{weekday, hour, teacher_id}]（room 已不使用，相容舊格式）
create or replace function public.rpc_update_priority_slots(p_slots jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor   public.teachers := public._require_actor();
  v_added   int;
  v_removed int;
  v_after   jsonb;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可更新優先時段' using errcode = '42501';
  end if;
  if p_slots is null or jsonb_typeof(p_slots) <> 'array' then
    raise exception 'p_slots 必須為 JSON 陣列' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  perform public._lock_schedule();

  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              where x.weekday is null or x.weekday not between 0 and 6
                 or x.hour is null or x.hour not between 0 and 23
                 or x.teacher_id is null) then
    raise exception '優先時段格式不正確（weekday 0-6、hour 0-23、teacher_id 必填）'
      using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              group by x.weekday, x.hour, x.teacher_id having count(*) > 1) then
    raise exception '同一時段不可重複設定同一位老師' using errcode = 'P0001', detail = 'DUPLICATE_SLOT';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              group by x.weekday, x.hour having count(*) > 2) then
    raise exception '同一個星期＋時段最多只能設定 2 位優先老師' using errcode = 'P0001', detail = 'PRIORITY_SLOT_FULL';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              where not exists (select 1 from public.teachers t where t.id = x.teacher_id and t.status = 'active')) then
    raise exception '指派對象必須為在職老師' using errcode = 'P0001', detail = 'INVALID_TEACHER';
  end if;

  with new_slots as (
    select distinct x.weekday, x.hour, x.teacher_id
      from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid))
  select count(*) filter (where o.id is null),
         count(*) filter (where n.weekday is null)
    into v_added, v_removed
    from public.priority_slots o
    full join new_slots n on n.weekday = o.weekday and n.hour = o.hour and n.teacher_id = o.teacher_id;

  if v_added = 0 and v_removed = 0 then
    return jsonb_build_object('changed', false, 'added', 0, 'removed', 0, 'modified', 0);
  end if;

  delete from public.priority_slots ps
   where not exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
                      where x.weekday = ps.weekday and x.hour = ps.hour and x.teacher_id = ps.teacher_id);

  insert into public.priority_slots (weekday, hour, room, teacher_id)
  select distinct x.weekday, x.hour, 'any', x.teacher_id
    from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
  on conflict (weekday, hour, teacher_id) do nothing;

  select coalesce(jsonb_agg(jsonb_build_object('weekday', weekday, 'hour', hour, 'teacher_id', teacher_id)
                            order by weekday, hour, created_at), '[]'::jsonb)
    into v_after from public.priority_slots;

  -- 規範更新：全館廣播，各人各自計算未讀；metadata 附整張優先時段快照
  perform public._notify(
    'red', '規範更新', '優先時段設定已更新',
    '管理員 ' || v_actor.name || ' 更新優先時段指派（同一時段最多 2 位老師、不分教室）：新增 ' || v_added
      || ' 位次、移除 ' || v_removed || ' 位次',
    null, null,
    jsonb_build_object('event_type', 'priority_slots.update', 'added', v_added, 'removed', v_removed,
                       'slots_after', v_after));

  return jsonb_build_object('changed', true, 'added', v_added, 'removed', v_removed, 'modified', 0);
end;
$$;

-- 通知給所有優先老師；待審單顯示全部優先老師姓名（取代 0007 版）
create or replace function public._finalize_new_bookings(
  p_ids uuid[], p_student uuid, p_teacher uuid, p_actor_admin boolean, p_batch boolean)
returns uuid  -- 審核單 id（無則 null）
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_t         public.teachers;
  v_s         public.students;
  v_pend      uuid[];
  v_owner     uuid;
  v_owner_names text;
  v_review    uuid;
  v_items     jsonb;
  v_first     public.bookings;
begin
  select * into v_t from public.teachers where id = p_teacher;
  select * into v_s from public.students where id = p_student;

  -- 待審
  select coalesce(array_agg(b.id order by b.starts_at), '{}') into v_pend
    from public.bookings b where b.id = any (p_ids) and b.status = 'special_pending';
  if cardinality(v_pend) > 0 then
    select * into v_first from public.bookings where id = v_pend[1];
    v_owner := public._priority_owner(v_first.starts_at, v_first.duration_mins, v_first.room, p_teacher);
    v_review := public._create_review(p_teacher, v_owner, p_student, v_pend, p_batch);
    v_items := public._items_of(v_pend);
    select string_agg(t.name, '、' order by t.name) into v_owner_names
      from public.teachers t
     where t.id = any (public._priority_owners(v_first.starts_at, v_first.duration_mins, v_first.room, p_teacher));
    perform public._notify(
      'red', '非優先審核',
      public._items_title(v_t.name, v_s.name, v_items),
      '預約他人優先時段（' || coalesce(v_owner_names, '其他老師') || '，14 天前預約），已送交管理員審核'
        || E'\n' || public._items_text(v_items, false),
      p_teacher, v_pend[1],
      jsonb_build_object('room', v_first.room, 'review_request_id', v_review));
  end if;

  -- 直接生效：通知優先老師（不分老師或管理員排課，文案一致）
  if true then
    for v_owner in
      select distinct o from (
        select unnest(public._priority_owners(b.starts_at, b.duration_mins, b.room, p_teacher)) as o
          from public.bookings b
         where b.id = any (p_ids) and b.status = 'confirmed') x
       where o is not null
    loop
      select coalesce(jsonb_agg(jsonb_build_object('room', b.room, 'lt', b.lesson_type, 'at', b.starts_at, 'sname', '')
                                order by b.starts_at), '[]'::jsonb),
             (array_agg(b.id order by b.starts_at))[1]
        into v_items, v_first.id
        from public.bookings b
       where b.id = any (p_ids) and b.status = 'confirmed'
         and v_owner = any (public._priority_owners(b.starts_at, b.duration_mins, b.room, p_teacher));
      perform public._notify(
        'yellow', '優先時段提醒',
        public._items_title(v_t.name, null, v_items),
        '他人於您的優先時段新增預約，已直接生效'
          || E'\n' || public._items_text(v_items, false),
        v_owner, v_first.id, '{}'::jsonb);
    end loop;
  end if;

  return v_review;
end;
$$;



-- ---------------------------------------------------------------------------
-- 2. 學員隱私鎖頭
-- ---------------------------------------------------------------------------
alter table public.students
  add column if not exists is_shared_with_admin boolean not null default true;

-- 更新學員（同 0003，新增 is_shared_with_admin：僅負責老師可切換）
create or replace function public.rpc_update_student(
  p_student_id uuid,
  p_patch      jsonb,
  p_log        text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  s       public.students;
  v_teacher public.teachers;
  v_mode  text;
  v_rules jsonb;
begin
  select * into s from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if v_actor.role <> 'admin' and s.assigned_teacher_id <> v_actor.id then
    raise exception '無權限修改此學員' using errcode = '42501';
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'p_patch 必須為 JSON 物件' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  if p_patch ? 'assigned_teacher_id' and (p_patch ->> 'assigned_teacher_id')::uuid <> s.assigned_teacher_id then
    if v_actor.role <> 'admin' then
      raise exception '僅管理員可變更負責老師' using errcode = '42501';
    end if;
    if not exists (select 1 from public.teachers where id = (p_patch ->> 'assigned_teacher_id')::uuid
                    and status = 'active') then
      raise exception '找不到在職的負責老師' using errcode = 'P0001', detail = 'INVALID_TEACHER';
    end if;
  end if;
  if p_patch ? 'is_shared_with_admin'
     and (p_patch ->> 'is_shared_with_admin')::boolean is distinct from s.is_shared_with_admin
     and s.assigned_teacher_id <> v_actor.id then
    raise exception '僅負責老師可切換學員隱私鎖頭' using errcode = '42501';
  end if;
  if p_patch ? 'status' and (p_patch ->> 'status') not in ('active', 'archived') then
    raise exception '狀態必須為 active 或 archived' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  v_mode := coalesce(p_patch ->> 'schedule_mode', s.schedule_mode);
  if v_mode not in ('fixed', 'flexible') then
    raise exception '排課模式不正確' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_patch ? 'name' and btrim(coalesce(p_patch ->> 'name', '')) = '' then
    raise exception '學員姓名不可為空' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  update public.students set
    name = case when p_patch ? 'name' then btrim(p_patch ->> 'name') else name end,
    phone = case when p_patch ? 'phone' then nullif(btrim(coalesce(p_patch ->> 'phone', '')), '') else phone end,
    notes = case when p_patch ? 'notes' then nullif(btrim(coalesce(p_patch ->> 'notes', '')), '') else notes end,
    assigned_teacher_id = case when p_patch ? 'assigned_teacher_id'
                               then (p_patch ->> 'assigned_teacher_id')::uuid else assigned_teacher_id end,
    status = coalesce(p_patch ->> 'status', status),
    is_shared_with_admin = case when p_patch ? 'is_shared_with_admin'
                                then (p_patch ->> 'is_shared_with_admin')::boolean
                                else is_shared_with_admin end,
    schedule_mode = v_mode,
    auto_reschedule_on_cancel = case when p_patch ? 'auto_reschedule_on_cancel'
                                     then (p_patch ->> 'auto_reschedule_on_cancel')::boolean
                                     else auto_reschedule_on_cancel end
   where id = p_student_id
   returning * into s;

  if p_patch ? 'rules' then
    v_rules := case when v_mode = 'flexible' then '[]'::jsonb else coalesce(p_patch -> 'rules', '[]'::jsonb) end;
    if jsonb_typeof(v_rules) <> 'array' then
      raise exception 'rules 必須為 JSON 陣列' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(v_rules) as x(frequency text, weekday int, start_hour int, start_min int,
                                                     lesson_type text, room text, start_date date)
       where coalesce(x.frequency, 'weekly') not in ('weekly', 'biweekly')
          or x.weekday is null or x.weekday not between 0 and 6
          or x.start_hour is null or x.start_hour not between 0 and 23
          or coalesce(x.start_min, 0) not between 0 and 59
          or x.lesson_type not in ('1v1', '1v2') or x.room not in ('large', 'small')
          or x.start_date is null
          or (x.lesson_type = '1v2' and x.room <> 'large')) then
      raise exception '固定時段格式不正確（1v2 僅能使用大教室）' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
    delete from public.student_rules where student_id = p_student_id;
    insert into public.student_rules (student_id, frequency, weekday, start_hour, start_min, lesson_type, room, start_date)
    select p_student_id, coalesce(x.frequency, 'weekly'), x.weekday, x.start_hour, coalesce(x.start_min, 0),
           x.lesson_type, x.room, x.start_date
      from jsonb_to_recordset(v_rules) as x(frequency text, weekday int, start_hour int, start_min int,
                                            lesson_type text, room text, start_date date);
  elsif v_mode = 'flexible' then
    delete from public.student_rules where student_id = p_student_id;
  end if;

  if nullif(btrim(coalesce(p_log, '')), '') is not null then
    select * into v_teacher from public.teachers where id = s.assigned_teacher_id;
    perform public._notify('gray', '學員資料', v_teacher.name || '・' || s.name, p_log,
                           s.assigned_teacher_id, null, jsonb_build_object('student_id', s.id));
  end if;

  return jsonb_build_object('student_id', s.id, 'version', s.version);
end;
$$;


-- ---------------------------------------------------------------------------
-- 3. 購課 / 堂數異動
-- ---------------------------------------------------------------------------
alter table public.credit_ledger add column if not exists note text;

-- rpc_purchase_credits：通知改由 credit_ledger trigger 統一寫入（含初始購課），此處不再重複通知
create or replace function public.rpc_purchase_credits(
  p_student_id     uuid,
  p_credits        int,
  p_price          int  default 0,
  p_signature_path text default null,
  p_note           text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor    public.teachers := public._require_actor();
  s          public.students;
  v_before   int;
  v_after    int;
  v_purchase uuid;
begin
  if p_credits is null or p_credits <= 0 then
    raise exception '購買堂數必須大於 0' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if coalesce(p_price, 0) < 0 then
    raise exception '金額不可為負數' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  select * into s from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if v_actor.role <> 'admin' and s.assigned_teacher_id <> v_actor.id then
    raise exception '無權限為此學員購課' using errcode = '42501';
  end if;
  if s.status = 'archived' then
    raise exception '已封存學員不可購課' using errcode = 'P0001', detail = 'STUDENT_ARCHIVED';
  end if;
  v_before := s.credits;

  insert into public.purchases (student_id, purchased_credits, purchase_date, note, actor_id, price, signature_path)
  values (p_student_id, p_credits, public._today_tpe(), nullif(btrim(coalesce(p_note, '')), ''),
          v_actor.id, coalesce(p_price, 0), nullif(btrim(coalesce(p_signature_path, '')), ''))
  returning id into v_purchase;

  -- 緊接著寫入 ledger；trigger 會產生「購課」通知
  insert into public.credit_ledger (student_id, delta, reason, actor_id)
  values (p_student_id, p_credits, 'purchase', v_actor.id);

  select credits into v_after from public.students where id = p_student_id;
  return jsonb_build_object('purchase_id', v_purchase, 'credits_before', v_before, 'credits_after', v_after);
end;
$$;

-- 管理員手動調整堂數（可正可負；備註必填）
create or replace function public.rpc_adjust_credits(p_student_id uuid, p_delta int, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor  public.teachers := public._require_actor();
  s        public.students;
  v_after  int;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可手動調整堂數' using errcode = '42501';
  end if;
  if p_delta is null or p_delta = 0 then
    raise exception '調整堂數不可為 0' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if btrim(coalesce(p_note, '')) = '' then
    raise exception '請填寫調整原因' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  select * into s from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  insert into public.credit_ledger (student_id, delta, reason, actor_id, note)
  values (p_student_id, p_delta, 'adjustment', v_actor.id, btrim(p_note));
  select credits into v_after from public.students where id = p_student_id;
  return jsonb_build_object('credits_before', s.credits, 'credits_after', v_after);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. 稽核日誌
-- ---------------------------------------------------------------------------
-- 稽核紀錄僅管理員可見；一般通知規則不變
drop policy if exists notifications_select on public.notifications;
create policy notifications_select on public.notifications for select to authenticated
  using (public.is_admin()
         or (coalesce(metadata ->> 'audit', '') <> 'true'
             and (recipient_id is null or recipient_id = public.current_teacher_id())));

create or replace function public._tname(p_id uuid)
returns text language sql stable security definer set search_path = public, pg_temp
as $$ select name from public.teachers where id = p_id $$;

create or replace function public._sname(p_id uuid)
returns text language sql stable security definer set search_path = public, pg_temp
as $$ select name from public.students where id = p_id $$;

-- 寫入一筆稽核 / 事件通知。p_audit = true → 稽核紀錄（僅管理員可見）
create or replace function public._audit_emit(
  p_event     text,
  p_title     text,
  p_body      text,
  p_meta      jsonb,
  p_booking   uuid    default null,
  p_audit     boolean default true,
  p_category  text    default '稽核紀錄',
  p_recipient uuid    default null)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  insert into public.notifications (severity, category, title, body, actor_id, recipient_id, booking_id, metadata)
  values ('gray', p_category, p_title, p_body, public.current_teacher_id(), p_recipient,
          case when p_booking is not null and exists (select 1 from public.bookings b where b.id = p_booking)
               then p_booking end,
          coalesce(p_meta, '{}'::jsonb)
            || jsonb_build_object('event_type', p_event, 'audit', p_audit,
                                  'occurred_at', to_char(now() at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI:SS')))
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public._diff_text(p_old jsonb, p_new jsonb, p_keys text[])
returns text
language sql
immutable
as $$
  select coalesce(string_agg(k || '：' || coalesce(p_old ->> k, '空') || ' ➔ ' || coalesce(p_new ->> k, '空'), '；'), '')
    from unnest(p_keys) k
   where (p_old -> k) is distinct from (p_new -> k)
$$;

create or replace function public._wd_label(p_wd int)
returns text language sql immutable as $$ select (array['日','一','二','三','四','五','六'])[p_wd + 1] $$;

create or replace function public._room_label(p_room text)
returns text language sql immutable
as $$ select case p_room when 'large' then '大教室' when 'small' then '小教室' else coalesce(p_room, '不分教室') end $$;

create or replace function public._booking_text(b public.bookings)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(public._tname(b.teacher_id), '?') || '・' || coalesce(public._sname(b.student_id), '?')
         || '（' || to_char(b.starts_at at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI') || ' '
         || public._room_label(b.room) || ' ' || b.lesson_type || '）'
$$;

-- 通用稽核 trigger：依資料表產生 event_type / 中文說明，metadata 帶異動前後完整列
create or replace function public._audit_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_new     jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_old     jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_row     jsonb := coalesce(v_new, v_old);
  v_changed text[];
  v_event   text;
  v_title   text;
  v_body    text;
  v_meta    jsonb;
  v_booking uuid;
  v_bk      public.bookings;
  v_ignore  text[] := array['updated_at', 'updated_by', 'created_at', 'created_by', 'version'];
begin
  if tg_op = 'UPDATE' then
    if tg_table_name = 'students' then v_ignore := v_ignore || 'credits'::text; end if;
    select coalesce(array_agg(n.key order by n.key), '{}') into v_changed
      from jsonb_each(v_new) n
     where n.key <> all (v_ignore) and (v_old -> n.key) is distinct from n.value;
    if cardinality(v_changed) = 0 then
      return null;
    end if;
  end if;

  v_meta := jsonb_build_object('table', tg_table_name, 'op', tg_op, 'row_id', v_row ->> 'id',
                               'old', v_old, 'new', v_new, 'changed_fields', to_jsonb(v_changed));

  if tg_table_name = 'teachers' then
    if tg_op = 'INSERT' then
      v_event := 'teacher.create'; v_title := '新增老師：' || new.name;
      v_body := '新增老師帳號 ' || new.name || '（' || new.email || '，' || new.role || '，色彩 ' || new.color_id || '）';
    elsif old.status <> 'archived' and new.status = 'archived' then
      v_event := 'teacher.archive'; v_title := '停用老師：' || new.name; v_body := '老師 ' || new.name || ' 已停用（封存）';
    elsif old.status = 'archived' and new.status <> 'archived' then
      v_event := 'teacher.restore'; v_title := '復職老師：' || new.name; v_body := '老師 ' || new.name || ' 已復職';
    elsif old.status = 'invited' and new.status = 'active' then
      v_event := 'teacher.activate'; v_title := '老師啟用帳號：' || new.name; v_body := '老師 ' || new.name || ' 已完成帳號設定';
    elsif old.email is distinct from new.email then
      v_event := 'teacher.email_change'; v_title := '老師更改 Email：' || new.name;
      v_body := '老師 ' || new.name || ' 的 Email：' || old.email || ' ➔ ' || new.email;
    else
      v_event := 'teacher.update'; v_title := '編輯老師：' || new.name;
      v_body := '老師 ' || new.name || ' 資料異動：' || public._diff_text(v_old, v_new, v_changed);
    end if;

  elsif tg_table_name = 'priority_slots' then
    v_meta := v_meta || jsonb_build_object('teacher_id', v_row ->> 'teacher_id');
    if tg_op = 'INSERT' then
      v_event := 'priority_slot.add';
      v_title := '優先時段新增：週' || public._wd_label(new.weekday) || ' ' || lpad(new.hour::text, 2, '0') || ':00';
      v_body := '週' || public._wd_label(new.weekday) || ' ' || lpad(new.hour::text, 2, '0') || ':00 新增優先老師 '
                || coalesce(public._tname(new.teacher_id), '?') || '（不分教室）';
    elsif tg_op = 'DELETE' then
      v_event := 'priority_slot.remove';
      v_title := '優先時段移除：週' || public._wd_label(old.weekday) || ' ' || lpad(old.hour::text, 2, '0') || ':00';
      v_body := '週' || public._wd_label(old.weekday) || ' ' || lpad(old.hour::text, 2, '0') || ':00 移除優先老師 '
                || coalesce(public._tname(old.teacher_id), '?');
    else
      v_event := 'priority_slot.update';
      v_title := '優先時段異動：週' || public._wd_label(new.weekday) || ' ' || lpad(new.hour::text, 2, '0') || ':00';
      v_body := public._diff_text(v_old, v_new, v_changed);
    end if;

  elsif tg_table_name = 'students' then
    v_meta := v_meta || jsonb_build_object('student_id', v_row ->> 'id', 'teacher_id', v_row ->> 'assigned_teacher_id');
    if tg_op = 'INSERT' then
      v_event := 'student.create';
      v_title := public._tname(new.assigned_teacher_id) || '・' || new.name;
      v_body := '新增' || case new.student_type when 'trial' then '體驗' else '正式' end || '學員 ' || new.name
                || '（負責老師 ' || coalesce(public._tname(new.assigned_teacher_id), '?') || '，'
                || case new.schedule_mode when 'fixed' then '固定時段' else '無固定時間' end
                || '，隱私鎖頭 ' || case when new.is_shared_with_admin then '🔓 開放' else '🔒 上鎖' end || '）';
    else
      v_title := public._tname(new.assigned_teacher_id) || '・' || new.name;
      if old.is_shared_with_admin is distinct from new.is_shared_with_admin then
        v_event := 'student.privacy_toggle';
        v_body := '學員 ' || new.name || ' 隱私鎖頭：' || case when new.is_shared_with_admin then '🔒 上鎖 ➔ 🔓 開放給管理員' else '🔓 開放 ➔ 🔒 上鎖（管理員不可見）' end;
      elsif old.status <> new.status then
        v_event := case when new.status = 'archived' then 'student.archive' else 'student.restore' end;
        v_body := '學員 ' || new.name || case when new.status = 'archived' then ' 已封存' else ' 已復原' end;
      elsif old.assigned_teacher_id <> new.assigned_teacher_id then
        v_event := 'student.transfer';
        v_body := '學員 ' || new.name || ' 負責老師：' || coalesce(public._tname(old.assigned_teacher_id), '?')
                  || ' ➔ ' || coalesce(public._tname(new.assigned_teacher_id), '?');
      else
        v_event := 'student.update';
        v_body := '學員 ' || new.name || ' 資料異動：' || public._diff_text(v_old, v_new, v_changed);
      end if;
    end if;

  elsif tg_table_name = 'student_rules' then
    v_meta := v_meta || jsonb_build_object('student_id', v_row ->> 'student_id');
    v_event := case tg_op when 'INSERT' then 'rule.create' when 'DELETE' then 'rule.delete' else 'rule.update' end;
    v_title := '固定排課規則' || case tg_op when 'INSERT' then '新增' when 'DELETE' then '刪除' else '修改' end
               || '：' || coalesce(public._sname((v_row ->> 'student_id')::uuid), '?');
    v_body := coalesce(public._sname((v_row ->> 'student_id')::uuid), '?') || ' 固定時段'
              || case tg_op when 'INSERT' then '新增' when 'DELETE' then '刪除' else '修改' end || '：'
              || case v_row ->> 'frequency' when 'biweekly' then '隔週' else '每週' end
              || ' 週' || public._wd_label((v_row ->> 'weekday')::int) || ' '
              || lpad(v_row ->> 'start_hour', 2, '0') || ':' || lpad(v_row ->> 'start_min', 2, '0')
              || ' ' || (v_row ->> 'lesson_type') || ' ' || public._room_label(v_row ->> 'room')
              || '（起算 ' || (v_row ->> 'start_date') || '）'
              || case when tg_op = 'UPDATE' then '；' || public._diff_text(v_old, v_new, v_changed) else '' end;

  elsif tg_table_name = 'bookings' then
    if tg_op = 'DELETE' then v_bk := old; else v_bk := new; end if;
    v_booking := v_bk.id;
    v_meta := v_meta || jsonb_build_object('student_id', v_bk.student_id, 'teacher_id', v_bk.teacher_id);
    v_title := public._booking_text(v_bk);
    if tg_op = 'INSERT' then
      v_event := case when new.is_auto_scheduled then 'booking.auto_create' else 'booking.create' end;
      v_body := case when new.is_auto_scheduled then '系統預排 / 順延補排' else '新增預約' end || '：' || v_title
                || '（狀態 ' || new.status || '）';
    elsif tg_op = 'DELETE' then
      v_event := 'booking.delete'; v_body := '課堂資料被刪除：' || v_title;
    elsif not old.is_deleted and new.is_deleted then
      v_event := 'booking.delete'; v_body := '課堂軟刪除：' || v_title || '；原因：' || coalesce(new.deleted_reason, '未填');
    elsif old.status not in ('cancelled', 'late_cancelled', 'system_cancelled', 'rejected')
          and new.status in ('cancelled', 'late_cancelled', 'system_cancelled', 'rejected') then
      v_event := 'booking.cancel';
      v_meta := v_meta || jsonb_build_object('cancel_type', new.status, 'credit_refunded', false,
                                             'cancelled_at', new.cancelled_at);
      v_body := case new.status when 'late_cancelled' then '超時取消（開課前 24 小時內）'
                                when 'system_cancelled' then '系統取消'
                                when 'rejected' then '審核駁回'
                                else '取消預約' end
                || '：' || v_title || '；未簽到不扣堂、無需退還堂數；'
                || '是否自動順延補排：見同時間之「booking.auto_create」紀錄';
    elsif old.status not in ('signed', 'makeup_signed', 'system_signed')
          and new.status in ('signed', 'makeup_signed', 'system_signed') then
      v_event := 'booking.sign';
      v_meta := v_meta || jsonb_build_object('sign_type', new.status, 'signed_at', new.signed_at);
      v_body := case new.status when 'makeup_signed' then '補簽到' when 'system_signed' then '系統代簽' else '課堂完成簽到' end
                || '：' || v_title || '；簽到時間 '
                || to_char(new.signed_at at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI')
                || '（扣堂與剩餘堂數見同時間「credit.deduct」紀錄）';
    elsif old.status = 'special_pending' and new.status = 'confirmed' then
      v_event := 'booking.review_approve'; v_body := '非優先審核核准：' || v_title;
    elsif old.status <> new.status and new.status = 'special_pending' then
      v_event := 'booking.review_pending'; v_body := '轉為待審：' || v_title;
    elsif old.starts_at is distinct from new.starts_at then
      v_event := 'booking.reschedule';
      v_body := '改期 / 改時段：' || public._sname(new.student_id) || ' '
                || to_char(old.starts_at at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI') || ' ➔ '
                || to_char(new.starts_at at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI')
                || '（' || public._tname(new.teacher_id) || '・' || public._room_label(new.room) || '）';
    elsif old.room is distinct from new.room then
      v_event := 'booking.room_change';
      v_body := '改教室：' || v_title || '；' || public._room_label(old.room) || ' ➔ ' || public._room_label(new.room);
    elsif old.teacher_id is distinct from new.teacher_id then
      v_event := 'booking.teacher_change';
      v_body := '改老師：' || public._sname(new.student_id) || ' ' || coalesce(public._tname(old.teacher_id), '?')
                || ' ➔ ' || coalesce(public._tname(new.teacher_id), '?');
    else
      v_event := 'booking.update';
      v_body := '課堂資料異動：' || v_title || '；' || public._diff_text(v_old, v_new, v_changed);
    end if;

  elsif tg_table_name = 'review_requests' then
    v_title := '非優先審核單';
    if tg_op = 'INSERT' then
      v_event := 'review.create';
      v_body := '送審：' || coalesce(public._tname(new.requester_id), '?') || ' 預約 ' || coalesce(public._tname(new.priority_teacher_id), '?')
                || ' 的優先時段（學員 ' || coalesce(public._sname(new.student_id), '?') || '）';
    elsif old.revoked_at is null and new.revoked_at is not null then
      v_event := 'review.revoke'; v_body := '管理員撤銷審核裁決，退回待審';
    elsif old.status <> new.status then
      v_event := case new.status when 'approved' then 'review.approve' when 'rejected' then 'review.reject' else 'review.pending' end;
      v_body := '審核' || case new.status when 'approved' then '核准' when 'rejected' then '駁回' else '退回待審' end
                || case when new.auto_closed then '（系統自動結案）' else '' end
                || '；申請老師 ' || coalesce(public._tname(new.requester_id), '?')
                || coalesce('；備註：' || new.resolved_note, '');
    else
      v_event := 'review.update'; v_body := '審核單異動：' || public._diff_text(v_old, v_new, v_changed);
    end if;

  elsif tg_table_name = 'review_bookings' then
    v_event := 'review.booking_link'; v_title := '審核單加入課堂';
    v_body := '課堂 ' || (v_row ->> 'booking_id') || ' 加入審核單 ' || (v_row ->> 'review_request_id');

  elsif tg_table_name = 'settlements' then
    v_booking := (v_row ->> 'booking_id')::uuid;
    if tg_op = 'INSERT' then
      v_event := 'settlement.create'; v_title := '逾期處理';
      v_body := case new.action when 'system_sign' then '系統代簽（扣 ' || abs(new.credits_delta) || ' 堂）' else '系統取消' end
                || coalesce('；事由：' || new.note, '');
    elsif old.revoked_at is null and new.revoked_at is not null then
      v_event := 'settlement.revoke'; v_title := '撤銷逾期處理';
      v_body := '管理員撤銷' || case new.action when 'system_sign' then '系統代簽（回補 ' || abs(new.credits_delta) || ' 堂）' else '系統取消' end;
    else
      v_event := 'settlement.update'; v_title := '逾期處理異動'; v_body := public._diff_text(v_old, v_new, v_changed);
    end if;

  elsif tg_table_name = 'studio_settings' then
    v_event := 'settings.update'; v_title := '工作室規範設定：' || (v_row ->> 'key');
    v_body := '管理員更新設定「' || (v_row ->> 'key') || '」（完整內容見 metadata.new）';

  else
    v_event := tg_table_name || '.' || lower(tg_op); v_title := tg_table_name; v_body := tg_op;
  end if;

  perform public._audit_emit(v_event, v_title, v_body, v_meta, v_booking);
  return null;
end;
$$;

-- 資料表掛載（zz_ 前綴確保在其他 AFTER trigger 之後執行）
do $$
declare
  t text;
begin
  foreach t in array array[
    'teachers', 'students', 'bookings', 'review_requests', 'settlements', 'studio_settings'
  ] loop
    execute format('drop trigger if exists zz_audit_event on public.%I', t);
    execute format(
      'create trigger zz_audit_event after insert or update on public.%I
         for each row execute function public._audit_trigger()', t);
  end loop;
  -- 這些表會有 DELETE（整組取代時）
  foreach t in array array['priority_slots', 'student_rules', 'review_bookings'] loop
    execute format('drop trigger if exists zz_audit_event on public.%I', t);
    execute format(
      'create trigger zz_audit_event after insert or update or delete on public.%I
         for each row execute function public._audit_trigger()', t);
  end loop;
end $$;

-- credit_ledger：所有堂數異動（購課 / 手動調整 / 簽到扣堂 / 撤銷回補 / 作廢），含異動前後餘額
create or replace function public._audit_ledger_trigger()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  s         public.students;
  v_after   int;
  v_before  int;
  v_tname   text;
  v_lt      text;
  v_pur     public.purchases;
  v_event   text;
  v_body    text;
  v_title   text;
  v_meta    jsonb;
  v_bk      public.bookings;
begin
  select * into s from public.students where id = new.student_id;
  v_tname := coalesce(public._tname(s.assigned_teacher_id), '?');

  if tg_op = 'UPDATE' then
    if old.voided_at is null and new.voided_at is not null then
      perform public._audit_emit('credit.void', '堂數帳本作廢：' || s.name,
        '學員 ' || s.name || ' 的一筆堂數異動（' || old.reason || '，' || old.delta || ' 堂）已作廢',
        jsonb_build_object('table', 'credit_ledger', 'op', 'UPDATE', 'student_id', s.id,
                           'teacher_id', s.assigned_teacher_id, 'old', to_jsonb(old), 'new', to_jsonb(new)));
    end if;
    return null;
  end if;

  -- AFTER INSERT：students.credits 已由 credit_ledger_apply_credits 更新
  v_after := s.credits;
  v_before := v_after - new.delta;

  v_meta := jsonb_build_object(
    'table', 'credit_ledger', 'op', 'INSERT', 'row_id', new.id, 'new', to_jsonb(new),
    'student_id', s.id, 'student_name', s.name, 'teacher_id', s.assigned_teacher_id, 'teacher_name', v_tname,
    'reason', new.reason, 'credits_delta', new.delta, 'credits_before', v_before, 'credits_after', v_after,
    'remaining_credits', v_after);

  if new.reason in ('purchase', 'adjustment') then
    select coalesce(
             (select r.lesson_type from public.student_rules r where r.student_id = s.id order by r.created_at limit 1),
             (select b.lesson_type from public.bookings b where b.student_id = s.id order by b.starts_at desc limit 1),
             '1v1') into v_lt;
    v_meta := v_meta || jsonb_build_object('lesson_type', v_lt);
    v_title := v_tname || '・' || s.name;
    if new.reason = 'purchase' then
      select * into v_pur from public.purchases p where p.student_id = s.id order by p.created_at desc limit 1;
      v_meta := v_meta || jsonb_build_object('purchase', to_jsonb(v_pur), 'price', coalesce(v_pur.price, 0),
                                             'note', v_pur.note);
      v_body := '購課簽約：負責老師 ' || v_tname || '・學員 [' || s.name || ']（' || v_lt || '）購買 ' || new.delta
                || ' 堂 (NT$ ' || coalesce(v_pur.price, 0) || ') · 堂數由 ' || v_before || ' 堂 ➔ 增為 ' || v_after
                || ' 堂 · 承辦：' || coalesce(public._tname(new.actor_id), '系統')
                || coalesce(' · 備註：' || v_pur.note, '');
      perform public._audit_emit('credit_purchase', v_title, v_body, v_meta, null, false, '購課', s.assigned_teacher_id);
    else
      v_body := '手動調整堂數：負責老師 ' || v_tname || '・學員 [' || s.name || ']（' || v_lt || '）'
                || case when new.delta > 0 then '增加 ' else '扣除 ' end || abs(new.delta)
                || ' 堂 · 堂數由 ' || v_before || ' 堂 ➔ ' || v_after || ' 堂 · 承辦：'
                || coalesce(public._tname(new.actor_id), '系統') || coalesce(' · 原因：' || new.note, '');
      v_meta := v_meta || jsonb_build_object('note', new.note);
      perform public._audit_emit('credit_adjustment', v_title, v_body, v_meta, null, false, '購課', s.assigned_teacher_id);
    end if;
  else
    v_event := case when new.delta < 0 then 'credit.deduct' else 'credit.refund' end;
    select * into v_bk from public.bookings b where b.id = new.booking_id;
    v_body := case new.reason
                when 'signed' then '簽到扣堂' when 'makeup_signed' then '補簽扣堂'
                when 'system_signed' then '系統代簽扣堂' when 'undo_settlement' then '撤銷代簽回補'
                else new.reason end
              || '：' || v_tname || '・' || s.name || ' ' || new.delta || ' 堂 · 堂數 ' || v_before || ' ➔ ' || v_after
              || case when v_bk.id is not null then ' · 課堂 ' || public._booking_text(v_bk) else '' end;
    perform public._audit_emit(v_event, v_tname || '・' || s.name, v_body, v_meta, new.booking_id);
  end if;
  return null;
end;
$$;

drop trigger if exists zz_audit_event on public.credit_ledger;
create trigger zz_audit_event after insert or update on public.credit_ledger
  for each row execute function public._audit_ledger_trigger();

-- 前端回報資料庫看不到的事件（目前僅：自動排課略過的衝堂紀錄）
create or replace function public.rpc_log_audit(p_event text, p_title text, p_body text, p_meta jsonb default '{}'::jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
begin
  if p_event not in ('auto_schedule.skipped') then
    raise exception '不支援的稽核事件' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  return public._audit_emit(p_event, left(coalesce(p_title, p_event), 200), left(coalesce(p_body, ''), 4000),
                            coalesce(p_meta, '{}'::jsonb) || jsonb_build_object('reported_by', v_actor.id));
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. 權限：內部 helper 不開放；對外 RPC 僅 authenticated
-- ---------------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
     where p.prokind = 'f'
       and (p.proname like E'\\_%' or p.proname like E'zz\\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
     where p.prokind = 'f' and p.proname like 'rpc\_%'
  loop
    execute format('revoke all on function %s from public, anon', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

NOTIFY pgrst, 'reload schema';
