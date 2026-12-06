-- =============================================================================
-- InLove Pilates — 0002 RPC functions
-- 依據 REFACTOR_SPEC.md。全站寫入 bookings / credit_ledger / settlements /
-- review_* / notifications / priority_slots 一律走本檔的 SECURITY DEFINER RPC。
--
-- 慣例：
--   * 時間一律以 Asia/Taipei 判定「今天」「24 小時」「14 天」；課堂時刻以 timestamptz 傳入。
--   * weekday：0 = 週日 … 6 = 週六（與 PG extract(dow) / JS getDay() 相同）。
--   * 錯誤：業務錯誤 errcode P0001，detail 為錯誤代碼（例：QUOTA_EXCEEDED）；
--     權限錯誤 errcode 42501；未登入 28000。
--   * 以底線開頭的函式為內部 helper，不授權給 authenticated（僅被 RPC 於 definer 身分呼叫）。
--   * 所有排課類 RPC 先取 advisory lock 序列化，避免教室調度與衝堂檢查的競態；
--     0001 的 EXCLUDE 約束仍是最後一道防線。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. 內部 helper
-- ---------------------------------------------------------------------------

create or replace function public._lock_schedule()
returns void
language sql
set search_path = public, pg_temp
as $$ select pg_advisory_xact_lock(hashtextextended('inlove_schedule', 0)) $$;

-- 取得目前登入者的在職老師列；未登入 / 無對應老師則拋錯
create or replace function public._require_actor()
returns public.teachers
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  t public.teachers;
begin
  if auth.uid() is null then
    raise exception '請先登入' using errcode = '28000';
  end if;
  select * into t from public.teachers
   where auth_user_id = auth.uid() and status = 'active';
  if not found then
    raise exception '找不到對應的在職老師帳號' using errcode = '42501';
  end if;
  return t;
end;
$$;

create or replace function public._is_live(p_status text, p_deleted boolean)
returns boolean
language sql
immutable
parallel safe
as $$
  select not p_deleted and p_status not in ('cancelled', 'late_cancelled', 'system_cancelled', 'rejected')
$$;

create or replace function public._today_tpe()
returns date
language sql
stable
as $$ select (now() at time zone 'Asia/Taipei')::date $$;

create or replace function public._tpe_date(p_ts timestamptz)
returns date
language sql
stable
as $$ select (p_ts at time zone 'Asia/Taipei')::date $$;

-- 操作時間全站格式 YYYY/MM/DD HH:mm
create or replace function public._stamp(p_ts timestamptz)
returns text
language sql
stable
as $$ select to_char(p_ts at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI') $$;

-- （[[room]] M/D HH:mm 1v1）
create or replace function public._lesson_ref(p_room text, p_ts timestamptz, p_lt text)
returns text
language sql
stable
as $$
  select '（[[' || p_room || ']] '
         || to_char(p_ts at time zone 'Asia/Taipei', 'FMMM/FMDD HH24:MI')
         || ' ' || p_lt || '）'
$$;

-- 老師名・學生名（色點 M/D HH:mm 1v1）；學生名為 null / 空字串時省略（優先時段提醒）
create or replace function public._lesson_title(
  p_teacher text, p_student text, p_room text, p_ts timestamptz, p_lt text)
returns text
language sql
stable
as $$
  select concat_ws('・', nullif(p_teacher, ''), nullif(p_student, '')) || public._lesson_ref(p_room, p_ts, p_lt)
$$;

-- 多堂明細：items = [{room, lt, at, sname}]
create or replace function public._items_text(p_items jsonb, p_with_student boolean)
returns text
language sql
stable
as $$
  select coalesce(string_agg(
           x.ord || '. '
           || case when p_with_student and coalesce(x.it ->> 'sname', '') <> '' then (x.it ->> 'sname') || ' ' else '' end
           || public._lesson_ref(x.it ->> 'room', (x.it ->> 'at')::timestamptz, x.it ->> 'lt'),
           E'\n' order by x.ord), '')
    from jsonb_array_elements(p_items) with ordinality as x(it, ord)
$$;

-- 單堂 → 單堂標題；多堂 → 「老師名・學生名 共 N 堂」
create or replace function public._items_title(p_teacher text, p_student text, p_items jsonb)
returns text
language sql
stable
as $$
  select case
    when jsonb_array_length(p_items) = 1 then
      public._lesson_title(p_teacher, p_student, p_items -> 0 ->> 'room',
                           (p_items -> 0 ->> 'at')::timestamptz, p_items -> 0 ->> 'lt')
    else concat_ws('・', nullif(p_teacher, ''), nullif(p_student, '')) || ' 共 ' || jsonb_array_length(p_items) || ' 堂'
  end
$$;

-- 由課堂 id 組出 items（依開課時間排序）
create or replace function public._items_of(p_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'room', b.room, 'lt', b.lesson_type, 'at', b.starts_at, 'sname', s.name) order by b.starts_at), '[]'::jsonb)
    from public.bookings b
    join public.students s on s.id = b.student_id
   where b.id = any (p_ids)
$$;

create or replace function public._notify(
  p_severity  text,
  p_category  text,
  p_title     text,
  p_body      text,
  p_recipient uuid,
  p_booking   uuid  default null,
  p_metadata  jsonb default '{}'::jsonb,
  p_actor     uuid  default public.current_teacher_id())
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  insert into public.notifications (severity, category, title, body, actor_id, recipient_id, booking_id, metadata)
  values (p_severity, p_category, p_title, p_body, p_actor, p_recipient, p_booking, coalesce(p_metadata, '{}'::jsonb))
  returning id into v_id;
  return v_id;
end;
$$;

-- 樂觀鎖：呼叫端傳入 expected version 時才檢查
create or replace function public._check_version(p_current int, p_expected int)
returns void
language plpgsql
as $$
begin
  if p_expected is not null and p_expected <> p_current then
    raise exception '課堂資料已被其他人更新，請重新整理後再試' using errcode = 'P0001', detail = 'VERSION_CONFLICT';
  end if;
end;
$$;

-- 完整區間（逐整點格）涵蓋之他人優先時段老師；以最終教室比對，room = 'any' 涵蓋大小教室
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
   where (ps.room = 'any' or ps.room = p_room)
     and ps.teacher_id <> p_teacher
   order by g.h
   limit 1
$$;

-- 學員額度（spec 第五節 1）
--   逾期 = 已開課、未簽未取消；待審 = 尚未開課的 special_pending；已預排 = 尚未開課的 confirmed
--   剩餘可排 = max(0, 剩餘堂數 − (逾期 + 待審 + 已預排))
create or replace function public._student_quota(
  p_student uuid,
  out o_credits   int,
  out o_overdue   int,
  out o_pending   int,
  out o_scheduled int,
  out o_occupied  int,
  out o_remaining int)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select s.credits, x.overdue, x.pending, x.scheduled,
         x.overdue + x.pending + x.scheduled,
         greatest(0, s.credits - (x.overdue + x.pending + x.scheduled))
    from public.students s
    cross join lateral (
      select count(*) filter (where b.starts_at <= now())::int                                  as overdue,
             count(*) filter (where b.starts_at > now() and b.status = 'special_pending')::int  as pending,
             count(*) filter (where b.starts_at > now() and b.status = 'confirmed')::int        as scheduled
        from public.bookings b
       where b.student_id = s.id and not b.is_deleted and b.status in ('confirmed', 'special_pending')
    ) x
   where s.id = p_student
$$;

-- 預約落位規劃（教室調度 + 老師 / 學員衝堂）。不寫入任何資料。
--   o_ok     是否可排
--   o_room   最終教室
--   o_swaps  需由大教室讓位移至小教室的既有 1v1 課堂 id
--   p_flex_room：自動排課 / 順延補排，1v1 撞教室而另一間有空時改排另一間
create or replace function public._plan_slot(
  p_student uuid, p_teacher uuid, p_starts timestamptz, p_dur int,
  p_lt text, p_room text, p_exclude uuid default null, p_flex_room boolean default false,
  out o_ok boolean, out o_room text, out o_swaps uuid[], out o_reason text, out o_notice text)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_range      tstzrange := public.booking_range(p_starts, p_dur);
  v_large      uuid[];
  v_large_free boolean;
  v_small_free boolean;
  v_room_full  boolean := false;
begin
  o_ok := false;
  o_swaps := '{}';

  -- 老師 / 學員衝堂（隱私：不揭露他人姓名）
  if exists (select 1 from public.bookings b
              where b.teacher_id = p_teacher and public._is_live(b.status, b.is_deleted)
                and b.id is distinct from p_exclude
                and public.booking_range(b.starts_at, b.duration_mins) && v_range) then
    o_reason := '授課老師該時段已有課堂';
    return;
  end if;
  if exists (select 1 from public.bookings b
              where b.student_id = p_student and public._is_live(b.status, b.is_deleted)
                and b.id is distinct from p_exclude
                and public.booking_range(b.starts_at, b.duration_mins) && v_range) then
    o_reason := '該學員該時段已有課堂';
    return;
  end if;

  select coalesce(array_agg(b.id), '{}') into v_large
    from public.bookings b
   where b.room = 'large' and public._is_live(b.status, b.is_deleted)
     and b.id is distinct from p_exclude
     and public.booking_range(b.starts_at, b.duration_mins) && v_range;
  v_large_free := cardinality(v_large) = 0;
  v_small_free := not exists (
    select 1 from public.bookings b
     where b.room = 'small' and public._is_live(b.status, b.is_deleted)
       and b.id is distinct from p_exclude
       and public.booking_range(b.starts_at, b.duration_mins) && v_range);

  if p_lt = '1v1' then
    if p_room = 'small' then
      o_room := 'small';
      v_room_full := not v_small_free;
    elsif v_large_free then
      o_room := 'large';
    else
      o_room := 'small';
      o_notice := '大教室該時段已滿，系統已自動為您改排至小教室';
      v_room_full := not v_small_free;
    end if;
    if v_room_full and p_flex_room and o_room = 'small' and v_large_free then
      o_room := 'large';
      v_room_full := false;
    end if;
    if v_room_full then
      o_reason := '該時段教室已有預約';
      return;
    end if;
  else
    -- 1v2 一律大教室
    o_room := 'large';
    if p_room = 'small' then
      o_notice := '1v2 課程已由系統導回大教室';
    end if;
    if not v_large_free then
      -- 大教室智慧讓位：所有重疊課堂皆為「有效、未簽、尚未開課」的 1v1，
      -- 且每一堂都能以自己完整區間搬進小教室（小教室、任課老師、學員皆無衝堂）；否則整體放棄。
      if exists (select 1 from public.bookings m
                  where m.id = any (v_large)
                    and not (m.lesson_type = '1v1' and m.status = 'confirmed' and m.starts_at > now()))
         or exists (select 1 from public.bookings m
                     where m.id = any (v_large)
                       and exists (select 1 from public.bookings o
                                    where o.id <> m.id and o.id is distinct from p_exclude
                                      and public._is_live(o.status, o.is_deleted)
                                      and public.booking_range(o.starts_at, o.duration_mins)
                                          && public.booking_range(m.starts_at, m.duration_mins)
                                      and (o.room = 'small' or o.teacher_id = m.teacher_id or o.student_id = m.student_id)))
      then
        o_reason := '大教室該時段已滿且無法調度，空間不足，無法預約 1v2';
        return;
      end if;
      o_swaps := v_large;
      o_notice := coalesce(o_notice || '，', '') || '原大教室 ' || cardinality(v_large) || ' 堂 1v1 已自動移至小教室';
    end if;
  end if;

  o_ok := true;
end;
$$;

-- 大教室讓位：搬至小教室，並逐堂通知原授課老師（🟡 自動改室）
create or replace function public._apply_swaps(p_ids uuid[], p_by_teacher text, p_new_lt text)
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  n int := 0;
begin
  if p_ids is null or cardinality(p_ids) = 0 then
    return 0;
  end if;
  for r in
    select b.id, b.room as old_room, b.starts_at, b.lesson_type, b.teacher_id, t.name as tname, s.name as sname
      from public.bookings b
      join public.teachers t on t.id = b.teacher_id
      join public.students s on s.id = b.student_id
     where b.id = any (p_ids)
     order by b.starts_at
       for update of b
  loop
    update public.bookings set room = 'small' where id = r.id;
    perform public._notify(
      'yellow', '自動改室',
      public._lesson_title(r.tname, r.sname, 'small', r.starts_at, r.lesson_type),
      '原定課程：' || public._lesson_ref(r.old_room, r.starts_at, r.lesson_type)
        || E'\n因 ' || p_by_teacher || ' 老師的 ' || p_new_lt || ' 預約，系統自動調度至小教室',
      r.teacher_id, r.id, jsonb_build_object('room', 'small'));
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- 依學員固定時段規則產生候選時段（開課時刻 > p_after、日期 <= p_until，由早到晚）
create or replace function public._rule_slots(p_student uuid, p_after timestamptz, p_until date)
returns table (o_starts_at timestamptz, o_lesson_type text, o_room text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select y.ts, r.lesson_type, r.room
    from public.student_rules r
    cross join lateral generate_series(0, p_until - (p_after at time zone 'Asia/Taipei')::date) as g(i)
    cross join lateral (
      select (p_after at time zone 'Asia/Taipei')::date + g.i as dt,
             r.start_date + ((r.weekday - extract(dow from r.start_date)::int + 7) % 7) as first_occ
    ) x
    cross join lateral (
      select (x.dt + make_time(r.start_hour, r.start_min, 0)) at time zone 'Asia/Taipei' as ts
    ) y
   where r.student_id = p_student
     and extract(dow from x.dt)::int = r.weekday
     and x.dt >= x.first_occ
     and (r.frequency = 'weekly' or ((x.dt - x.first_occ) / 7) % 2 = 0)
     and y.ts > p_after
   order by y.ts
$$;

-- 自動排課 / 順延補排的單堂落位（遵守讓位規則；他人優先時段 14 天（含）以上者以 special_pending 排入）
-- 無法落位時兩個 out 皆為 null。
create or replace function public._place_auto_booking(
  p_student uuid, p_teacher uuid, p_actor_admin boolean,
  p_starts timestamptz, p_lt text, p_room text,
  out o_booking_id uuid, out o_status text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_t      public.teachers;
  v_plan   record;
  v_owner  uuid;
  v_status text := 'confirmed';
begin
  select * into v_t from public.teachers where id = p_teacher;
  select * into v_plan from public._plan_slot(p_student, p_teacher, p_starts, 50, p_lt, p_room, null, true);
  if not v_plan.o_ok then
    return;
  end if;
  if v_t.role <> 'admin' and not p_actor_admin then
    v_owner := public._priority_owner(p_starts, 50, v_plan.o_room, p_teacher);
    if v_owner is not null and public._tpe_date(p_starts) - public._today_tpe() >= 14 then
      v_status := 'special_pending';
    end if;
  end if;
  perform public._apply_swaps(v_plan.o_swaps, v_t.name, p_lt);
  insert into public.bookings (student_id, teacher_id, room, lesson_type, starts_at, duration_mins, status, is_auto_scheduled)
  values (p_student, p_teacher, v_plan.o_room, p_lt, p_starts, 50, v_status, true)
  returning id, status into o_booking_id, o_status;
end;
$$;

-- 建立審核單（單堂或批次）
create or replace function public._create_review(
  p_requester uuid, p_priority uuid, p_student uuid, p_ids uuid[], p_batch boolean)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  insert into public.review_requests (requester_id, priority_teacher_id, student_id, is_batch)
  values (p_requester, p_priority, p_student, p_batch)
  returning id into v_id;
  insert into public.review_bookings (review_request_id, booking_id, prior_status)
  select v_id, b.id, b.status from public.bookings b where b.id = any (p_ids);
  return v_id;
end;
$$;

-- 新排入課堂的後續：待審者建立審核單（🔴 送審通知）；直接生效且為他人優先時段者通知優先老師（🟡，不含學員姓名，依優先老師合併）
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
  v_owner_t   public.teachers;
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
    select * into v_owner_t from public.teachers where id = v_owner;
    perform public._notify(
      'red', '非優先審核',
      public._items_title(v_t.name, v_s.name, v_items),
      '預約他人優先時段（' || coalesce(v_owner_t.name, '其他老師') || '，14 天前預約），已送交管理員審核'
        || E'\n' || public._items_text(v_items, false),
      p_teacher, v_pend[1],
      jsonb_build_object('room', v_first.room, 'review_request_id', v_review));
  end if;

  -- 直接生效：通知優先老師
  if v_t.role <> 'admin' and not p_actor_admin then
    for v_owner in
      select distinct o from (
        select public._priority_owner(b.starts_at, b.duration_mins, b.room, p_teacher) as o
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
         and public._priority_owner(b.starts_at, b.duration_mins, b.room, p_teacher) = v_owner;
      perform public._notify(
        'yellow', '優先時段提醒',
        public._items_title(v_t.name, null, v_items),
        '他人於您的優先時段新增預約，已直接生效（14 天內免審核）'
          || E'\n' || public._items_text(v_items, false),
        v_owner, v_first.id, '{}'::jsonb);
    end loop;
  end if;

  return v_review;
end;
$$;

-- 審核單自動結案：涵蓋課堂皆已不再待審（簽到或取消）時結案（不可撤銷）。
-- 任一堂已成立（簽到 / 已核准生效）記 approved，否則 rejected。
create or replace function public._autoclose_reviews(p_booking_ids uuid[])
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r        record;
  v_ok     boolean;
  n        int := 0;
begin
  for r in
    select distinct rr.id, rr.requester_id, rr.student_id,
           t.name as tname, s.name as sname
      from public.review_bookings rb
      join public.review_requests rr on rr.id = rb.review_request_id
      join public.teachers t on t.id = rr.requester_id
      join public.students s on s.id = rr.student_id
     where rb.booking_id = any (p_booking_ids) and rr.status = 'pending'
  loop
    if exists (select 1 from public.review_bookings rb join public.bookings b on b.id = rb.booking_id
                where rb.review_request_id = r.id and b.status = 'special_pending' and not b.is_deleted) then
      continue;
    end if;
    select exists (select 1 from public.review_bookings rb join public.bookings b on b.id = rb.booking_id
                    where rb.review_request_id = r.id and not b.is_deleted
                      and b.status in ('confirmed', 'signed', 'makeup_signed', 'system_signed'))
      into v_ok;
    update public.review_requests
       set status = case when v_ok then 'approved' else 'rejected' end,
           auto_closed = true, resolved_at = now(),
           resolved_note = '涵蓋課堂皆已簽到或取消，系統自動結案'
     where id = r.id;
    perform public._notify('yellow', '自動結案',
      concat_ws('・', r.tname, r.sname) || ' 審核單自動結案',
      '涵蓋課堂皆已簽到或取消，審核單自動結案（' || case when v_ok then '已核准' else '已駁回' end || '）',
      r.requester_id, null, jsonb_build_object('review_request_id', r.id));
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- 課堂是否與其他有效課堂衝突（教室 / 老師 / 學員）
create or replace function public._has_conflict(p_booking_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.bookings b
    join public.bookings o on o.id <> b.id and public._is_live(o.status, o.is_deleted)
     and public.booking_range(o.starts_at, o.duration_mins) && public.booking_range(b.starts_at, b.duration_mins)
     and (o.room = b.room or o.teacher_id = b.teacher_id or o.student_id = b.student_id)
   where b.id = p_booking_id)
$$;

-- ---------------------------------------------------------------------------
-- 2. 修正 auto_approve_pending()：同批待審課堂合併為單一則黃色通知
--    分組：同一張審核單；無審核單者依同一位老師。
--    通知收件人：申請老師（含學員姓名）、該時段優先老師（不含學員姓名，與申請老師同人則略過）。
-- ---------------------------------------------------------------------------
create or replace function public.auto_approve_pending()
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  today_tpe date := (now() at time zone 'Asia/Taipei')::date;
  g         record;
  approved  int := 0;
  v_sname   text;
begin
  for g in
    with due as (
      update public.bookings b
         set status = 'confirmed'
       where b.status = 'special_pending'
         and b.is_deleted = false
         and (b.starts_at at time zone 'Asia/Taipei')::date - today_tpe < 14
      returning b.id, b.teacher_id, b.student_id, b.room, b.lesson_type, b.starts_at
    ),
    enriched as (
      select d.*, t.name as tname, s.name as sname, rr.id as rid, rr.priority_teacher_id as pid
        from due d
        join public.teachers t on t.id = d.teacher_id
        join public.students s on s.id = d.student_id
        left join lateral (
          select r.id, r.priority_teacher_id
            from public.review_bookings rb
            join public.review_requests r on r.id = rb.review_request_id
           where rb.booking_id = d.id and r.status = 'pending'
           order by r.created_at
           limit 1
        ) rr on true
    )
    select e.teacher_id, e.tname, e.rid, e.pid,
           count(*)::int                         as n,
           count(distinct e.student_id)::int     as n_students,
           min(e.sname)                          as sname,
           (array_agg(e.id order by e.starts_at))[1] as first_booking,
           (array_agg(e.room order by e.starts_at))[1] as first_room,
           jsonb_agg(jsonb_build_object('room', e.room, 'lt', e.lesson_type, 'at', e.starts_at, 'sname', e.sname)
                     order by e.starts_at)       as items
      from enriched e
     group by e.teacher_id, e.tname, e.rid, e.pid
  loop
    approved := approved + g.n;
    v_sname := case when g.n_students = 1 then g.sname end;

    -- 申請老師：一則合併通知
    perform public._notify(
      'yellow', '自動核准',
      public._items_title(g.tname, v_sname, g.items),
      '共 ' || g.n || ' 堂自動轉為已核准（已進入 14 天內免審核期，系統自動核准）'
        || E'\n' || public._items_text(g.items, g.n_students > 1 or g.n > 1),
      g.teacher_id, g.first_booking,
      jsonb_build_object('room', g.first_room, 'review_request_id', g.rid, 'booking_count', g.n),
      null);

    -- 優先老師：不含學員姓名
    if g.pid is not null and g.pid <> g.teacher_id then
      perform public._notify(
        'yellow', '自動核准',
        public._items_title(g.tname, null, g.items),
        '他人於您的優先時段之預約已進入 14 天內免審核期，共 ' || g.n || ' 堂自動轉為已核准'
          || E'\n' || public._items_text(g.items, false),
        g.pid, g.first_booking,
        jsonb_build_object('room', g.first_room, 'review_request_id', g.rid, 'booking_count', g.n),
        null);
    end if;
  end loop;

  -- 結案：審核單涵蓋的課堂已無任何待審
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
-- 3. rpc_create_booking：單堂新增預約
-- ---------------------------------------------------------------------------
create or replace function public.rpc_create_booking(
  p_student_id      uuid,
  p_starts_at       timestamptz,
  p_lesson_type     text,
  p_teacher_id      uuid    default null,   -- null = 登入者本人；管理員可指定授課老師
  p_room            text    default null,   -- null = 依預設教室規則
  p_duration_mins   int     default 50,
  p_notes           text    default null,
  p_allow_overdraft boolean default false   -- 堂數不足時，使用者已確認強制預排（透支）
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor    public.teachers := public._require_actor();
  v_admin    boolean := (v_actor.role = 'admin');
  v_teacher  public.teachers;
  v_student  public.students;
  v_local    timestamp;
  v_days     int;
  v_room     text;
  v_plan     record;
  v_q        record;
  v_rb       public.bookings;
  v_rebated  boolean := false;
  v_owner    uuid;
  v_review   boolean := false;
  v_booking  public.bookings;
  v_review_id uuid;
  v_ids      uuid[];
begin
  perform public._lock_schedule();

  if p_lesson_type is null or p_lesson_type not in ('1v1', '1v2') then
    raise exception '課程類別必須為 1v1 或 1v2' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_room is not null and p_room not in ('large', 'small') then
    raise exception '教室必須為 large 或 small' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_starts_at is null then
    raise exception '請選擇預約日期與時間' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_duration_mins is null or p_duration_mins <= 0 or p_duration_mins > 240 then
    raise exception '課堂時長不正確' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  v_local := p_starts_at at time zone 'Asia/Taipei';
  if extract(second from v_local) <> 0 or mod(extract(minute from v_local)::int, 10) <> 0 then
    raise exception '開始時間需為 10 分鐘的倍數' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  select * into v_teacher from public.teachers
   where id = coalesce(p_teacher_id, v_actor.id) and status = 'active';
  if not found then
    raise exception '找不到授課老師' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if not v_admin and v_teacher.id <> v_actor.id then
    raise exception '僅管理員可代其他老師新增預約' using errcode = '42501';
  end if;

  select * into v_student from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if v_student.assigned_teacher_id <> v_teacher.id then
    raise exception '該學員不屬於所選授課老師' using errcode = '42501';
  end if;
  if v_student.status = 'archived' then
    raise exception '已封存學員不可再排課' using errcode = 'P0001', detail = 'STUDENT_ARCHIVED';
  end if;

  v_days := v_local::date - public._today_tpe();
  if not v_admin and v_days > 90 then
    raise exception '一般老師最多只能預約未來 90 天內的課堂' using errcode = 'P0001', detail = 'TOO_FAR';
  end if;

  v_room := coalesce(p_room,
    case when v_teacher.role = 'admin' then 'large'
         when p_lesson_type = '1v1' then 'small'
         else 'large' end);

  select * into v_plan from public._plan_slot(
    p_student_id, v_teacher.id, p_starts_at, p_duration_mins, p_lesson_type, v_room, null, false);
  if not v_plan.o_ok then
    raise exception '%', v_plan.o_reason using errcode = 'P0001', detail = 'SLOT_UNAVAILABLE';
  end if;

  -- 優先時段：授課老師為一般老師才適用；14 天（含）以上送審
  if v_teacher.role <> 'admin' then
    v_owner := public._priority_owner(p_starts_at, p_duration_mins, v_plan.o_room, v_teacher.id);
    v_review := v_owner is not null and v_days >= 14;
  end if;

  -- 額度：超額時優先回扣「最遠一堂 confirmed、自動預排、距開課 > 24 小時」；否則需使用者確認透支
  select * into v_q from public._student_quota(p_student_id);
  if v_q.o_occupied + 1 > v_q.o_credits then
    if v_q.o_credits > 0 then
      select * into v_rb from public.bookings b
       where b.student_id = p_student_id and not b.is_deleted
         and b.status in ('confirmed', 'special_pending')
         and b.starts_at > now() and b.is_auto_scheduled
       order by b.starts_at desc
       limit 1;
      if v_rb.id is not null and v_rb.status = 'confirmed'
         and v_rb.starts_at - now() > interval '24 hours' then
        update public.bookings set is_deleted = true, deleted_reason = '臨時加課回扣' where id = v_rb.id;
        v_rebated := true;
      end if;
    end if;
    if not v_rebated and not coalesce(p_allow_overdraft, false) then
      raise exception '%', format('學員「%s」目前剩餘堂數為 %s 堂，已佔用 %s 堂，%s',
        v_student.name, v_q.o_credits, v_q.o_occupied,
        case when v_rb.id is not null and v_rb.status = 'confirmed'
             then '最遠一堂預排課程已在 24 小時內，無法自動回扣' else '無可替換的自動預排課堂' end)
        using errcode = 'P0001', detail = 'QUOTA_EXCEEDED';
    end if;
  end if;

  perform public._apply_swaps(v_plan.o_swaps, v_teacher.name, p_lesson_type);

  insert into public.bookings (student_id, teacher_id, room, lesson_type, starts_at, duration_mins, status, notes)
  values (p_student_id, v_teacher.id, v_plan.o_room, p_lesson_type, p_starts_at, p_duration_mins,
          case when v_review then 'special_pending' else 'confirmed' end, p_notes)
  returning * into v_booking;

  v_ids := array[v_booking.id];

  if v_rebated then
    perform public._notify(
      'yellow', '調度',
      public._lesson_title(v_teacher.name, v_student.name, v_rb.room, v_rb.starts_at, v_rb.lesson_type),
      '因臨時加課' || public._lesson_ref(v_booking.room, v_booking.starts_at, v_booking.lesson_type)
        || '，系統自動回扣最遠日期的這堂預排',
      v_teacher.id, v_rb.id, jsonb_build_object('room', v_rb.room), null);
  end if;

  if not v_review then
    perform public._notify(
      'gray', '預約',
      public._lesson_title(v_teacher.name, v_student.name, v_booking.room, v_booking.starts_at, v_booking.lesson_type),
      '預約成立' || case when v_actor.id <> v_teacher.id then '（管理員 ' || v_actor.name || ' 代為新增）' else '' end,
      v_teacher.id, v_booking.id, jsonb_build_object('room', v_booking.room));
  end if;

  v_review_id := public._finalize_new_bookings(v_ids, p_student_id, v_teacher.id, false, false);

  return jsonb_build_object(
    'booking_id', v_booking.id,
    'status', v_booking.status,
    'room', v_booking.room,
    'room_notice', v_plan.o_notice,
    'review_request_id', v_review_id,
    'swapped_booking_ids', to_jsonb(v_plan.o_swaps),
    'rebated_booking_id', case when v_rebated then v_rb.id end,
    'priority_teacher_id', v_owner);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. rpc_update_booking：變更課堂（改期 / 改室 / 改課程類別）
-- ---------------------------------------------------------------------------
create or replace function public.rpc_update_booking(
  p_booking_id       uuid,
  p_starts_at        timestamptz default null,
  p_room             text        default null,
  p_lesson_type      text        default null,
  p_expected_version int         default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor    public.teachers := public._require_actor();
  v_admin    boolean := (v_actor.role = 'admin');
  b          public.bookings;
  v_teacher  public.teachers;
  v_student  public.students;
  v_start    timestamptz;
  v_room     text;
  v_lt       text;
  v_local    timestamp;
  v_days     int;
  v_plan     record;
  v_time_changed boolean;
  v_lt_changed   boolean;
  v_action   text;
  v_sev      text;
  v_admin_other boolean;
  v_owner    uuid;
  v_body     text;
  v_new      public.bookings;
begin
  perform public._lock_schedule();

  select * into b from public.bookings where id = p_booking_id for update;
  if not found or b.is_deleted then
    raise exception '找不到課堂' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if not v_admin and b.teacher_id <> v_actor.id then
    raise exception '無權限變更此課堂' using errcode = '42501';
  end if;
  if b.status = 'special_pending' then
    raise exception '非優先審核中的課堂在審核完成前不可改期 / 改室，請改為取消' using errcode = 'P0001', detail = 'REVIEW_PENDING';
  end if;
  if b.status <> 'confirmed' then
    raise exception '已簽到或已取消的課堂不可變更' using errcode = 'P0001', detail = 'NOT_EDITABLE';
  end if;
  perform public._check_version(b.version, p_expected_version);

  if p_room is not null and p_room not in ('large', 'small') then
    raise exception '教室必須為 large 或 small' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_lesson_type is not null and p_lesson_type not in ('1v1', '1v2') then
    raise exception '課程類別必須為 1v1 或 1v2' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  v_start := coalesce(p_starts_at, b.starts_at);
  v_room  := coalesce(p_room, b.room);
  v_lt    := coalesce(p_lesson_type, b.lesson_type);

  if v_start = b.starts_at and v_room = b.room and v_lt = b.lesson_type then
    return jsonb_build_object('changed', false, 'booking_id', b.id, 'notice', '課堂未變更');
  end if;

  v_local := v_start at time zone 'Asia/Taipei';
  v_time_changed := v_start <> b.starts_at;
  v_lt_changed := v_lt <> b.lesson_type;
  if v_time_changed
     and (extract(second from v_local) <> 0 or mod(extract(minute from v_local)::int, 10) <> 0) then
    raise exception '開始時間需為 10 分鐘的倍數' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  v_days := v_local::date - public._today_tpe();
  if not v_admin and v_time_changed and v_days > 90 then
    raise exception '一般老師最多只能改期至未來 90 天內' using errcode = 'P0001', detail = 'TOO_FAR';
  end if;

  select * into v_plan from public._plan_slot(
    b.student_id, b.teacher_id, v_start, b.duration_mins, v_lt, v_room, b.id, false);
  if not v_plan.o_ok then
    raise exception '%', v_plan.o_reason using errcode = 'P0001', detail = 'SLOT_UNAVAILABLE';
  end if;

  -- 系統教室調度把結果導回原值：不寫紀錄、不發通知
  if v_start = b.starts_at and v_plan.o_room = b.room and v_lt = b.lesson_type then
    return jsonb_build_object('changed', false, 'booking_id', b.id, 'notice', '課堂未變更', 'room_notice', v_plan.o_notice);
  end if;

  select * into v_teacher from public.teachers where id = b.teacher_id;
  select * into v_student from public.students where id = b.student_id;

  -- 一般老師：不可改進他人優先時段（14 天含以上）；14 天內改入則通知該優先老師
  if not v_admin and v_time_changed then
    v_owner := public._priority_owner(v_start, b.duration_mins, v_plan.o_room, b.teacher_id);
    if v_owner is not null and v_days >= 14 then
      raise exception '無法將課堂改期至他人的優先時段（14 天前），請聯絡管理員處理，或另行新增預約送審'
        using errcode = 'P0001', detail = 'PRIORITY_SLOT';
    end if;
  end if;

  perform public._apply_swaps(v_plan.o_swaps, v_teacher.name, v_lt);

  update public.bookings
     set starts_at = v_start,
         room = v_plan.o_room,
         lesson_type = v_lt,
         rescheduled_info = case when v_time_changed then jsonb_build_object(
             'updatedAt', public._stamp(now()),
             'originalDate', to_char(b.starts_at at time zone 'Asia/Taipei', 'YYYY-MM-DD'),
             'originalStartTime', to_char(b.starts_at at time zone 'Asia/Taipei', 'HH24:MI'),
             'originalRoomId', b.room)
           else rescheduled_info end
   where id = b.id
   returning * into v_new;

  -- 通知分級（不論距開課是否超過 24 小時）
  v_action := case when v_time_changed or v_lt_changed then '改期' else '改室' end;
  v_admin_other := v_admin and b.teacher_id <> v_actor.id;
  v_sev := case
             when v_admin_other then case when v_action = '改室' then 'yellow' else 'red' end
             when v_admin then 'gray'
             else 'yellow' end;
  v_body := '原定課程：' || public._lesson_ref(b.room, b.starts_at, b.lesson_type)
            || case when v_admin_other then E'\n管理員 ' || v_actor.name || ' 代為' || v_action else '' end;

  perform public._notify(
    v_sev, v_action,
    public._lesson_title(v_teacher.name, v_student.name, v_new.room, v_new.starts_at, v_new.lesson_type),
    v_body, b.teacher_id, b.id, jsonb_build_object('room', v_new.room));

  if v_owner is not null then
    perform public._notify(
      'yellow', '優先時段提醒',
      public._lesson_title(v_teacher.name, null, v_new.room, v_new.starts_at, v_new.lesson_type),
      '他人將課堂改期至您的優先時段，已直接生效（14 天內免審核）',
      v_owner, b.id, jsonb_build_object('room', v_new.room));
  end if;

  return jsonb_build_object(
    'changed', true,
    'booking_id', v_new.id,
    'room', v_new.room,
    'room_notice', v_plan.o_notice,
    'version', v_new.version,
    'swapped_booking_ids', to_jsonb(v_plan.o_swaps));
end;
$$;

-- 上課狀況筆記（不影響版本以外的任何業務狀態，不發通知）
create or replace function public.rpc_update_booking_notes(p_booking_id uuid, p_notes text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  b       public.bookings;
begin
  select * into b from public.bookings where id = p_booking_id and not is_deleted for update;
  if not found then
    raise exception '找不到課堂' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if v_actor.role <> 'admin' and b.teacher_id <> v_actor.id then
    raise exception '無權限編輯此課堂筆記' using errcode = '42501';
  end if;
  update public.bookings set notes = p_notes where id = b.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. rpc_cancel_booking：取消課堂（免審核、不扣堂），可選擇順延補排 1 堂
-- ---------------------------------------------------------------------------
create or replace function public.rpc_cancel_booking(
  p_booking_id       uuid,
  p_reschedule       boolean default false,
  p_expected_version int     default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor    public.teachers := public._require_actor();
  v_admin    boolean := (v_actor.role = 'admin');
  b          public.bookings;
  v_teacher  public.teachers;
  v_student  public.students;
  v_late     boolean;
  v_status   text;
  v_sev      text;
  v_q        record;
  v_after    timestamptz;
  v_until    date;
  v_slot     record;
  v_pl       record;
  v_new      public.bookings;
  v_result   jsonb := jsonb_build_object('postponed', false);
  v_reason   text;
begin
  perform public._lock_schedule();

  select * into b from public.bookings where id = p_booking_id for update;
  if not found or b.is_deleted then
    raise exception '找不到課堂' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if not v_admin and b.teacher_id <> v_actor.id then
    raise exception '無權限取消此課堂' using errcode = '42501';
  end if;
  if b.status not in ('confirmed', 'special_pending') then
    raise exception '已簽到或已取消的課堂不可再取消' using errcode = 'P0001', detail = 'NOT_CANCELLABLE';
  end if;
  perform public._check_version(b.version, p_expected_version);

  select * into v_teacher from public.teachers where id = b.teacher_id;
  select * into v_student from public.students where id = b.student_id;

  -- 開課前 24 小時內（含已開課）為超時取消：僅標註，不扣堂、無罰則
  v_late := b.starts_at - now() < interval '24 hours';
  v_status := case when v_late then 'late_cancelled' else 'cancelled' end;

  update public.bookings set status = v_status, cancelled_at = now() where id = b.id;
  perform public._autoclose_reviews(array[b.id]);

  v_sev := case
             when v_admin and b.teacher_id <> v_actor.id then 'red'
             when not v_admin and v_late then 'yellow'
             else 'gray' end;
  perform public._notify(
    v_sev, '取消',
    public._lesson_title(v_teacher.name, v_student.name, b.room, b.starts_at, b.lesson_type),
    case when v_late then '超時取消（開課前 24 小時內），不扣堂' else '取消課堂，不扣堂' end
      || case when v_admin and b.teacher_id <> v_actor.id then E'\n管理員 ' || v_actor.name || ' 代為取消' else '' end,
    b.teacher_id, b.id, jsonb_build_object('room', b.room, 'late', v_late));

  -- 順延補排 1 堂
  if p_reschedule then
    if v_student.status = 'archived'
       or v_student.schedule_mode <> 'fixed'
       or not exists (select 1 from public.student_rules r where r.student_id = b.student_id) then
      v_reason := '此學員無固定排課時段（或已封存），無法自動順延';
    else
      select * into v_q from public._student_quota(b.student_id);
      if v_q.o_remaining <= 0 then
        v_reason := '學員額度已排滿，無法補排';
      else
        -- 自「最後一堂預排」與「被取消課堂」較晚者之後往後找，不補回剛取消的時段
        select greatest(max(x.starts_at), b.starts_at, now()) into v_after
          from public.bookings x
         where x.student_id = b.student_id and not x.is_deleted
           and x.status in ('confirmed', 'special_pending') and x.starts_at > now();
        v_after := greatest(coalesce(v_after, b.starts_at), b.starts_at, now());
        v_until := public._today_tpe() + case when v_admin then 1100 else 90 end;
        for v_slot in select * from public._rule_slots(b.student_id, v_after, v_until) loop
          select * into v_pl from public._place_auto_booking(
            b.student_id, b.teacher_id, v_admin, v_slot.o_starts_at, v_slot.o_lesson_type, v_slot.o_room);
          exit when v_pl.o_booking_id is not null;
        end loop;
        if v_pl.o_booking_id is null then
          v_reason := '找不到可補排的時段';
        else
          select * into v_new from public.bookings where id = v_pl.o_booking_id;
          perform public._notify(
            'gray', '系統預排',
            public._lesson_title(v_teacher.name, v_student.name, v_new.room, v_new.starts_at, v_new.lesson_type),
            '因' || public._lesson_ref(b.room, b.starts_at, b.lesson_type)
              || '取消，故自動延後預排 1 堂' || public._lesson_ref(v_new.room, v_new.starts_at, v_new.lesson_type),
            b.teacher_id, v_new.id, jsonb_build_object('room', v_new.room), null);
          perform public._finalize_new_bookings(array[v_new.id], b.student_id, b.teacher_id, v_admin, false);
          v_result := jsonb_build_object('postponed', true, 'new_booking_id', v_new.id,
                                         'new_starts_at', v_new.starts_at, 'new_status', v_new.status);
        end if;
      end if;
    end if;
    if v_reason is not null then
      v_result := jsonb_build_object('postponed', false, 'postpone_reason', v_reason);
    end if;
  end if;

  return v_result || jsonb_build_object('booking_id', b.id, 'status', v_status, 'late_cancel', v_late);
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. rpc_sign_booking：學員簽到 / 補簽
-- ---------------------------------------------------------------------------
create or replace function public.rpc_sign_booking(
  p_booking_id       uuid,
  p_signature_path   text,
  p_expected_version int default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor   public.teachers := public._require_actor();
  b         public.bookings;
  v_teacher public.teachers;
  v_student public.students;
  v_status  text;
  v_was_pending boolean;
  v_credits int;
  v_end     timestamptz;
begin
  if p_signature_path is null or btrim(p_signature_path) = '' then
    raise exception '缺少簽名檔案' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  select * into b from public.bookings where id = p_booking_id and not is_deleted for update;
  if not found then
    raise exception '找不到課堂' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if v_actor.role <> 'admin' and b.teacher_id <> v_actor.id then
    raise exception '無權限簽到此課堂' using errcode = '42501';
  end if;
  if b.status not in ('confirmed', 'special_pending') then
    raise exception '此課堂已簽到或已取消' using errcode = 'P0001', detail = 'NOT_SIGNABLE';
  end if;
  perform public._check_version(b.version, p_expected_version);

  -- 簽名時間窗：開課前 1 小時 ～ 結束後 1 小時為正常簽到；晚於結束 1 小時為補簽
  v_end := b.starts_at + b.duration_mins * interval '1 minute';
  if b.starts_at - now() > interval '1 hour' then
    raise exception '尚未開放簽到（開課前 1 小時才可簽名）' using errcode = 'P0001', detail = 'TOO_EARLY';
  end if;
  v_status := case when now() - v_end > interval '1 hour' then 'makeup_signed' else 'signed' end;
  v_was_pending := b.status = 'special_pending';

  select * into v_teacher from public.teachers where id = b.teacher_id;
  select * into v_student from public.students where id = b.student_id for update;

  update public.bookings
     set status = v_status, signature_path = p_signature_path, signed_at = now()
   where id = b.id;

  begin
    insert into public.credit_ledger (student_id, booking_id, delta, reason, actor_id)
    values (b.student_id, b.id, -1, v_status, v_actor.id);
  exception when unique_violation then
    raise exception '此課堂已扣堂' using errcode = 'P0001', detail = 'ALREADY_DEDUCTED';
  end;

  select credits into v_credits from public.students where id = b.student_id;
  perform public._autoclose_reviews(array[b.id]);

  perform public._notify(
    case when v_status = 'makeup_signed' or v_was_pending then 'yellow' else 'gray' end,
    case when v_was_pending then '審核中簽到' when v_status = 'makeup_signed' then '補簽' else '簽到' end,
    public._lesson_title(v_teacher.name, v_student.name, b.room, b.starts_at, b.lesson_type),
    case when v_status = 'makeup_signed' then '逾期補簽' else '簽到完成' end
      || '，扣除 1 堂，學員剩餘 ' || v_credits || ' 堂',
    b.teacher_id, b.id, jsonb_build_object('room', b.room));

  return jsonb_build_object('booking_id', b.id, 'status', v_status, 'signed_at', now(), 'credits_after', v_credits);
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. rpc_system_sign_booking / rpc_undo_settlement：逾期系統代簽與撤銷
-- ---------------------------------------------------------------------------
create or replace function public.rpc_system_sign_booking(
  p_booking_id       uuid,
  p_note             text default null,
  p_expected_version int  default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor   public.teachers := public._require_actor();
  v_admin   boolean := (v_actor.role = 'admin');
  b         public.bookings;
  v_teacher public.teachers;
  v_student public.students;
  v_snapshot jsonb;
  v_ledger  uuid;
  v_settle  uuid;
  v_notif   uuid;
  v_credits int;
begin
  select * into b from public.bookings where id = p_booking_id and not is_deleted for update;
  if not found then
    raise exception '找不到課堂' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  -- canSettleBooking：管理員或該堂任課老師
  if not v_admin and b.teacher_id <> v_actor.id then
    raise exception '無權限處理此課堂' using errcode = '42501';
  end if;
  perform public._check_version(b.version, p_expected_version);
  -- 寫入前再次確認仍為逾期未處理（開課時間 <= 現在、未簽未取消）
  if b.status not in ('confirmed', 'special_pending') or b.starts_at > now() then
    raise exception '此課堂已非逾期未處理狀態' using errcode = 'P0001', detail = 'NOT_OVERDUE';
  end if;

  select * into v_teacher from public.teachers where id = b.teacher_id;
  select * into v_student from public.students where id = b.student_id for update;
  v_snapshot := to_jsonb(b);

  update public.bookings set status = 'system_signed', signed_at = now() where id = b.id;

  insert into public.credit_ledger (student_id, booking_id, delta, reason, actor_id)
  values (b.student_id, b.id, -1, 'system_signed', v_actor.id)
  returning id into v_ledger;

  insert into public.settlements (booking_id, action, snapshot, credits_delta, ledger_id, note, actor_id)
  values (b.id, 'system_sign', v_snapshot, -1, v_ledger, nullif(btrim(p_note), ''), v_actor.id)
  returning id into v_settle;

  select credits into v_credits from public.students where id = b.student_id;
  perform public._autoclose_reviews(array[b.id]);

  v_notif := public._notify(
    'yellow', '系統代簽',
    public._lesson_title(v_teacher.name, v_student.name, b.room, b.starts_at, b.lesson_type),
    case when v_admin and b.teacher_id <> v_actor.id
         then '管理員 ' || v_actor.name || ' 協助 ' || v_teacher.name || E' 老師處理逾期課堂\n' else '' end
      || '逾期未處理課堂執行【系統代簽】，扣除 1 堂，學員剩餘 ' || v_credits || ' 堂',
    b.teacher_id, b.id,
    jsonb_build_object('room', b.room, 'settlement_id', v_settle));

  update public.settlements set notification_id = v_notif where id = v_settle;

  return jsonb_build_object('booking_id', b.id, 'settlement_id', v_settle,
                            'notification_id', v_notif, 'credits_after', v_credits);
end;
$$;

create or replace function public.rpc_undo_settlement(p_settlement_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  s       public.settlements;
  b       public.bookings;
  v_credits int;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可撤銷系統代簽' using errcode = '42501';
  end if;

  select * into s from public.settlements where id = p_settlement_id for update;
  if not found then
    raise exception '找不到結算紀錄' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if s.revoked_at is not null then
    raise exception '此筆系統代簽已撤銷' using errcode = 'P0001', detail = 'ALREADY_REVOKED';
  end if;
  if s.action <> 'system_sign' then
    raise exception '目前僅支援撤銷系統代簽' using errcode = 'P0001', detail = 'UNSUPPORTED';
  end if;

  select * into b from public.bookings where id = s.booking_id for update;
  -- 禁止撤銷：課堂在系統處理後已有其他變動
  if b.is_deleted or b.status <> 'system_signed'
     or b.starts_at <> (s.snapshot ->> 'starts_at')::timestamptz
     or b.room <> s.snapshot ->> 'room'
     or b.teacher_id <> (s.snapshot ->> 'teacher_id')::uuid
     or b.lesson_type <> s.snapshot ->> 'lesson_type' then
    raise exception '課堂在系統處理後已有其他變動，無法撤銷' using errcode = 'P0001', detail = 'CHANGED_AFTER_SETTLEMENT';
  end if;

  perform 1 from public.students where id = b.student_id for update;

  -- 作廢原扣堂列（保留帳本歷史），並回補 1 堂
  update public.credit_ledger set voided_at = now() where id = s.ledger_id and voided_at is null;
  insert into public.credit_ledger (student_id, booking_id, delta, reason, actor_id)
  values (b.student_id, b.id, 1, 'undo_settlement', v_actor.id);

  -- 課堂還原為逾期未處理（confirmed、未簽到）
  update public.bookings set status = 'confirmed', signed_at = null, signature_path = null where id = b.id;

  update public.settlements set revoked_at = now(), revoked_by = v_actor.id where id = s.id;
  if s.notification_id is not null then
    update public.notifications set revoked_at = now() where id = s.notification_id;
  end if;

  select credits into v_credits from public.students where id = b.student_id;
  return jsonb_build_object('booking_id', b.id, 'settlement_id', s.id, 'credits_after', v_credits);
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. rpc_resolve_review / rpc_undo_review：非優先審核裁決與撤銷
-- ---------------------------------------------------------------------------
create or replace function public.rpc_resolve_review(
  p_review_id uuid,
  p_decision  text,            -- 'approve' | 'reject'
  p_note      text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor  public.teachers := public._require_actor();
  rr       public.review_requests;
  v_req    public.teachers;
  v_stu    public.students;
  v_snap   jsonb;
  v_ids    uuid[];
  v_items  jsonb;
  v_first  public.bookings;
  v_target text;
  v_id     uuid;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可裁決審核單' using errcode = '42501';
  end if;
  if p_decision not in ('approve', 'reject') then
    raise exception 'decision 必須為 approve 或 reject' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  perform public._lock_schedule();

  select * into rr from public.review_requests where id = p_review_id for update;
  if not found then
    raise exception '找不到審核單' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if rr.status <> 'pending' then
    raise exception '此審核單已裁決' using errcode = 'P0001', detail = 'ALREADY_RESOLVED';
  end if;

  -- 僅影響仍待審的課堂
  select coalesce(array_agg(b.id order by b.starts_at), '{}'),
         coalesce(jsonb_agg(jsonb_build_object(
           'booking_id', b.id, 'status', b.status, 'starts_at', b.starts_at, 'room', b.room,
           'lesson_type', b.lesson_type, 'teacher_id', b.teacher_id) order by b.starts_at), '[]'::jsonb)
    into v_ids, v_snap
    from public.review_bookings rb
    join public.bookings b on b.id = rb.booking_id
   where rb.review_request_id = rr.id and b.status = 'special_pending' and not b.is_deleted;
  if cardinality(v_ids) = 0 then
    raise exception '此審核單已無待審課堂' using errcode = 'P0001', detail = 'NOTHING_PENDING';
  end if;

  perform 1 from public.bookings where id = any (v_ids) for update;

  v_target := case when p_decision = 'approve' then 'confirmed' else 'rejected' end;

  if p_decision = 'approve' then
    -- 核准前重跑衝堂檢查，衝堂則禁止核准
    foreach v_id in array v_ids loop
      if public._has_conflict(v_id) then
        raise exception '課堂時段已與其他預約衝突，無法核准' using errcode = 'P0001', detail = 'CONFLICT';
      end if;
    end loop;
    update public.bookings set status = 'confirmed' where id = any (v_ids);
  else
    update public.bookings set status = 'rejected', cancelled_at = now() where id = any (v_ids);
  end if;

  update public.review_bookings set prior_status = 'special_pending'
   where review_request_id = rr.id and booking_id = any (v_ids);

  update public.review_requests
     set status = case when p_decision = 'approve' then 'approved' else 'rejected' end,
         resolved_at = now(), resolved_by = v_actor.id,
         resolved_note = nullif(btrim(p_note), ''),
         snapshot = v_snap
   where id = rr.id;

  select * into v_req from public.teachers where id = rr.requester_id;
  select * into v_stu from public.students where id = rr.student_id;
  select * into v_first from public.bookings where id = v_ids[1];
  v_items := public._items_of(v_ids);

  perform public._notify(
    case when p_decision = 'approve' then 'yellow' else 'red' end,
    case when p_decision = 'approve' then '審核核准' else '審核駁回' end,
    public._items_title(v_req.name, v_stu.name, v_items),
    case when p_decision = 'approve' then '非優先審核已核准' else '非優先審核已駁回（不計入取消統計）' end
      || coalesce(E'\n事由：' || nullif(btrim(p_note), ''), '')
      || case when jsonb_array_length(v_items) > 1 then E'\n' || public._items_text(v_items, false) else '' end,
    rr.requester_id, v_ids[1],
    jsonb_build_object('room', v_first.room, 'review_request_id', rr.id));

  return jsonb_build_object('review_request_id', rr.id, 'status', v_target, 'affected_bookings', to_jsonb(v_ids));
end;
$$;

create or replace function public.rpc_undo_review(p_review_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  rr      public.review_requests;
  v_item  jsonb;
  b       public.bookings;
  v_expect text;
  v_ids   uuid[] := '{}';
  v_req   public.teachers;
  v_stu   public.students;
  v_items jsonb;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可撤銷審核' using errcode = '42501';
  end if;
  perform public._lock_schedule();

  select * into rr from public.review_requests where id = p_review_id for update;
  if not found then
    raise exception '找不到審核單' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if rr.status = 'pending' then
    raise exception '此審核單尚未裁決' using errcode = 'P0001', detail = 'NOT_RESOLVED';
  end if;
  if rr.auto_closed then
    raise exception '系統自動結案的審核單不可撤銷' using errcode = 'P0001', detail = 'AUTO_CLOSED';
  end if;
  if rr.snapshot is null or jsonb_typeof(rr.snapshot) <> 'array' or jsonb_array_length(rr.snapshot) = 0 then
    raise exception '缺少裁決前快照，無法撤銷' using errcode = 'P0001', detail = 'NO_SNAPSHOT';
  end if;

  v_expect := case when rr.status = 'approved' then 'confirmed' else 'rejected' end;

  -- 先逐堂驗證，全部通過才還原
  for v_item in select * from jsonb_array_elements(rr.snapshot) loop
    select * into b from public.bookings where id = (v_item ->> 'booking_id')::uuid for update;
    if not found or b.is_deleted
       or b.status <> v_expect
       or b.starts_at <> (v_item ->> 'starts_at')::timestamptz
       or b.room <> v_item ->> 'room'
       or b.lesson_type <> v_item ->> 'lesson_type'
       or b.teacher_id <> (v_item ->> 'teacher_id')::uuid then
      raise exception '課堂在審核後已有變動，無法撤銷' using errcode = 'P0001', detail = 'CHANGED_AFTER_REVIEW';
    end if;
    if public._tpe_date(b.starts_at) - public._today_tpe() < 14 then
      raise exception '課堂已進入開課前 14 天內，撤銷會立即被自動核准，無法撤銷' using errcode = 'P0001', detail = 'IN_FREE_WINDOW';
    end if;
    if rr.status = 'rejected' and public._has_conflict(b.id) then
      raise exception '原時段已被其他預約使用，無法撤銷駁回' using errcode = 'P0001', detail = 'CONFLICT';
    end if;
    v_ids := v_ids || b.id;
  end loop;

  update public.bookings set status = 'special_pending', cancelled_at = null where id = any (v_ids);

  update public.review_requests
     set status = 'pending', resolved_at = null, resolved_by = null, resolved_note = null,
         revoked_at = now(), revoked_by = v_actor.id, snapshot = null
   where id = rr.id;

  select * into v_req from public.teachers where id = rr.requester_id;
  select * into v_stu from public.students where id = rr.student_id;
  v_items := public._items_of(v_ids);
  perform public._notify(
    'yellow', '撤銷審核',
    public._items_title(v_req.name, v_stu.name, v_items),
    '管理員 ' || v_actor.name || ' 已撤銷審核，課堂退回待審'
      || case when jsonb_array_length(v_items) > 1 then E'\n' || public._items_text(v_items, false) else '' end,
    rr.requester_id, v_ids[1],
    jsonb_build_object('review_request_id', rr.id));

  return jsonb_build_object('review_request_id', rr.id, 'status', 'pending', 'restored_bookings', to_jsonb(v_ids));
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. rpc_auto_schedule_student / rpc_clear_student_upcoming
-- ---------------------------------------------------------------------------
create or replace function public.rpc_auto_schedule_student(
  p_student_id uuid,
  p_mode       text default 'continue'   -- 'continue' 接續順延排課 | 'restart' 全部重新排課
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor   public.teachers := public._require_actor();
  v_admin   boolean := (v_actor.role = 'admin');
  v_stu     public.students;
  v_teacher public.teachers;
  v_q       record;
  v_n       int;
  v_created int := 0;
  v_cleared int := 0;
  v_after   timestamptz;
  v_until   date;
  v_slot    record;
  v_pl      record;
  v_ids     uuid[] := '{}';
  v_items   jsonb;
  v_first_ts timestamptz;
  v_last_ts  timestamptz;
  v_pending int;
begin
  if p_mode not in ('continue', 'restart') then
    raise exception 'mode 必須為 continue 或 restart' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  perform public._lock_schedule();

  select * into v_stu from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if not v_admin and v_stu.assigned_teacher_id <> v_actor.id then
    raise exception '無權限為此學員排課' using errcode = '42501';
  end if;
  if v_stu.status = 'archived' then
    raise exception '已封存學員不可再排課' using errcode = 'P0001', detail = 'STUDENT_ARCHIVED';
  end if;
  if v_stu.schedule_mode <> 'fixed'
     or not exists (select 1 from public.student_rules r where r.student_id = p_student_id) then
    raise exception '此學員無固定排課時段，無法自動排課' using errcode = 'P0001', detail = 'NO_RULES';
  end if;
  select * into v_teacher from public.teachers where id = v_stu.assigned_teacher_id;

  -- 保護區：重排只清除「尚未開課、未簽、confirmed」的預約（軟刪除，不計入取消統計）
  if p_mode = 'restart' then
    with d as (
      update public.bookings
         set is_deleted = true, deleted_reason = '重新排課'
       where student_id = p_student_id and not is_deleted
         and status = 'confirmed' and starts_at > now()
      returning id)
    select count(*)::int into v_cleared from d;
    v_after := now();
  else
    select greatest(max(b.starts_at), now()) into v_after
      from public.bookings b
     where b.student_id = p_student_id and not b.is_deleted
       and b.status in ('confirmed', 'special_pending') and b.starts_at > now();
    v_after := coalesce(v_after, now());
  end if;

  -- 剩餘可排 = max(0, 剩餘 − (逾期 + 待審 + 已預排))；重排清除後已預排為 0，兩種模式同一公式
  select * into v_q from public._student_quota(p_student_id);
  v_n := v_q.o_remaining;
  v_until := public._today_tpe() + case when v_admin then 1100 else 90 end;

  if v_n > 0 then
    for v_slot in select * from public._rule_slots(p_student_id, v_after, v_until) loop
      exit when v_created >= v_n;
      select * into v_pl from public._place_auto_booking(
        p_student_id, v_teacher.id, v_admin, v_slot.o_starts_at, v_slot.o_lesson_type, v_slot.o_room);
      continue when v_pl.o_booking_id is null;   -- 衝堂 / 無法讓位：跳過該時段往後順延
      v_created := v_created + 1;
      v_ids := v_ids || v_pl.o_booking_id;
    end loop;
  end if;

  if v_created > 0 then
    v_items := public._items_of(v_ids);
    select min(b.starts_at), max(b.starts_at) into v_first_ts, v_last_ts
      from public.bookings b where b.id = any (v_ids);
    -- 合併通知：不論排入幾堂只寫一筆
    perform public._notify(
      'gray', '系統預排',
      v_teacher.name || '・' || v_stu.name || ' 自動排入 ' || v_created || ' 堂（'
        || to_char(v_first_ts at time zone 'Asia/Taipei', 'FMMM/FMDD') || ' ～ '
        || to_char(v_last_ts at time zone 'Asia/Taipei', 'FMMM/FMDD') || '）',
      '共排入 ' || v_created || ' 堂，' || to_char(v_first_ts at time zone 'Asia/Taipei', 'FMMM/FMDD')
        || ' ～ ' || to_char(v_last_ts at time zone 'Asia/Taipei', 'FMMM/FMDD')
        || case when p_mode = 'restart' then '（全部重新排課，已清除 ' || v_cleared || ' 堂未開課預排）' else '' end
        || E'\n' || public._items_text(v_items, false),
      v_teacher.id, v_ids[1],
      jsonb_build_object('room', v_items -> 0 ->> 'room', 'booking_count', v_created), null);
    perform public._finalize_new_bookings(v_ids, p_student_id, v_teacher.id, v_admin, true);
  end if;

  select count(*)::int into v_pending
    from public.bookings b where b.id = any (v_ids) and b.status = 'special_pending';

  return jsonb_build_object(
    'mode', p_mode, 'requested', v_n, 'created', v_created, 'cleared', v_cleared,
    'pending_review', v_pending, 'booking_ids', to_jsonb(v_ids),
    'shortfall', greatest(0, v_n - v_created));
end;
$$;

create or replace function public.rpc_clear_student_upcoming(p_student_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor   public.teachers := public._require_actor();
  v_admin   boolean := (v_actor.role = 'admin');
  v_stu     public.students;
  v_ids     uuid[];
  g         record;
  v_cleared int := 0;
  v_late    int := 0;
  v_sev     text;
begin
  perform public._lock_schedule();

  select * into v_stu from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if not v_admin and v_stu.assigned_teacher_id <> v_actor.id then
    raise exception '無權限清空此學員的預排' using errcode = '42501';
  end if;

  -- 所有尚未開課、佔額度的課堂（逾期未處理不受影響）；不扣堂、不順延
  select coalesce(array_agg(b.id), '{}') into v_ids
    from public.bookings b
   where b.student_id = p_student_id and not b.is_deleted
     and b.status in ('confirmed', 'special_pending') and b.starts_at > now();

  if cardinality(v_ids) = 0 then
    return jsonb_build_object('cleared', 0, 'late_cancelled', 0);
  end if;

  perform 1 from public.bookings where id = any (v_ids) for update;

  update public.bookings b
     set status = case when b.starts_at - now() < interval '24 hours' then 'late_cancelled' else 'cancelled' end,
         cancelled_at = now()
   where b.id = any (v_ids);
  perform public._autoclose_reviews(v_ids);

  -- 每位授課老師一筆合併通知
  for g in
    select b.teacher_id, t.name as tname,
           count(*)::int as n,
           count(*) filter (where b.status = 'late_cancelled')::int as n_late,
           (array_agg(b.id order by b.starts_at))[1] as first_id,
           public._items_of(array_agg(b.id)) as items
      from public.bookings b
      join public.teachers t on t.id = b.teacher_id
     where b.id = any (v_ids)
     group by b.teacher_id, t.name
  loop
    v_cleared := v_cleared + g.n;
    v_late := v_late + g.n_late;
    v_sev := case
               when v_admin and g.teacher_id <> v_actor.id then 'red'
               when not v_admin and g.n_late > 0 then 'yellow'
               else 'gray' end;
    perform public._notify(
      v_sev, '清空預排',
      g.tname || '・' || v_stu.name || ' 清空 ' || g.n || ' 堂預排',
      '清空所有未開課預排，共 ' || g.n || ' 堂（含超時取消 ' || g.n_late || ' 堂），不扣堂、不順延補排'
        || case when v_admin and g.teacher_id <> v_actor.id then E'\n管理員 ' || v_actor.name || ' 代為清空' else '' end
        || E'\n' || public._items_text(g.items, false),
      g.teacher_id, g.first_id,
      jsonb_build_object('room', g.items -> 0 ->> 'room', 'booking_count', g.n));
  end loop;

  return jsonb_build_object('cleared', v_cleared, 'late_cancelled', v_late, 'booking_ids', to_jsonb(v_ids));
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. rpc_mark_notifications_read / rpc_update_priority_slots
-- ---------------------------------------------------------------------------
-- 為目前登入老師標記已讀（各人獨立）。p_notification_ids 為 null = 全部可見通知。
create or replace function public.rpc_mark_notifications_read(p_notification_ids uuid[] default null)
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  v_n     int;
begin
  with ins as (
    insert into public.notification_reads (notification_id, teacher_id)
    select n.id, v_actor.id
      from public.notifications n
     where (p_notification_ids is null or n.id = any (p_notification_ids))
       and (v_actor.role = 'admin' or n.recipient_id is null or n.recipient_id = v_actor.id)
    on conflict do nothing
    returning 1)
  select count(*)::int into v_n from ins;
  return v_n;
end;
$$;

-- 管理員整格更新優先時段網格。p_slots = [{weekday, hour, room?, teacher_id}]，內容有變動才發全館 🔴 規範更新。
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
  v_changed int;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可更新優先時段' using errcode = '42501';
  end if;
  if p_slots is null or jsonb_typeof(p_slots) <> 'array' then
    raise exception 'p_slots 必須為 JSON 陣列' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  perform public._lock_schedule();

  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, room text, teacher_id uuid)
              where x.weekday is null or x.weekday not between 0 and 6
                 or x.hour is null or x.hour not between 0 and 23
                 or coalesce(x.room, 'any') not in ('large', 'small', 'any')
                 or x.teacher_id is null) then
    raise exception '優先時段格式不正確（weekday 0-6、hour 0-23、room large/small/any、teacher_id 必填）'
      using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, room text, teacher_id uuid)
              group by x.weekday, x.hour having count(*) > 1) then
    raise exception '同一組「星期＋小時」只能指派一位老師' using errcode = 'P0001', detail = 'DUPLICATE_SLOT';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, room text, teacher_id uuid)
              where not exists (select 1 from public.teachers t where t.id = x.teacher_id and t.status = 'active')) then
    raise exception '指派對象必須為在職老師' using errcode = 'P0001', detail = 'INVALID_TEACHER';
  end if;

  with new_slots as (
    select x.weekday, x.hour, coalesce(x.room, 'any') as room, x.teacher_id
      from jsonb_to_recordset(p_slots) as x(weekday int, hour int, room text, teacher_id uuid))
  select count(*) filter (where o.weekday is null),
         count(*) filter (where n.weekday is null),
         count(*) filter (where o.weekday is not null and n.weekday is not null
                            and (o.room, o.teacher_id) is distinct from (n.room, n.teacher_id))
    into v_added, v_removed, v_changed
    from public.priority_slots o
    full join new_slots n on n.weekday = o.weekday and n.hour = o.hour;

  if v_added = 0 and v_removed = 0 and v_changed = 0 then
    return jsonb_build_object('changed', false, 'added', 0, 'removed', 0, 'modified', 0);
  end if;

  delete from public.priority_slots ps
   where not exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, room text, teacher_id uuid)
                      where x.weekday = ps.weekday and x.hour = ps.hour);

  insert into public.priority_slots (weekday, hour, room, teacher_id)
  select x.weekday, x.hour, coalesce(x.room, 'any'), x.teacher_id
    from jsonb_to_recordset(p_slots) as x(weekday int, hour int, room text, teacher_id uuid)
  on conflict (weekday, hour) do update
     set room = excluded.room, teacher_id = excluded.teacher_id
   where (public.priority_slots.room, public.priority_slots.teacher_id)
         is distinct from (excluded.room, excluded.teacher_id);

  -- 規範更新：全館廣播（recipient null），各人各自計算未讀
  perform public._notify(
    'red', '規範更新', '優先時段設定已更新',
    '管理員 ' || v_actor.name || ' 更新優先時段指派：新增 ' || v_added || ' 格、修改 ' || v_changed
      || ' 格、移除 ' || v_removed || ' 格',
    null, null, '{}'::jsonb);

  return jsonb_build_object('changed', true, 'added', v_added, 'removed', v_removed, 'modified', v_changed);
end;
$$;

-- ---------------------------------------------------------------------------
-- 11. 權限收斂
-- ---------------------------------------------------------------------------
-- 之後新建的函式不再自動授權給 anon / authenticated
alter default privileges in schema public revoke execute on functions from anon, authenticated;

-- 隱私遮罩 View：anon 不可讀，僅 authenticated 可 SELECT
REVOKE ALL ON public.calendar_bookings_masked FROM anon;
GRANT SELECT ON public.calendar_bookings_masked TO authenticated;

-- priority_slots 改由 rpc_update_priority_slots 寫入，收回直接寫入權限
revoke insert, update, delete on public.priority_slots from authenticated;
drop policy if exists priority_slots_admin_write on public.priority_slots;

do $$
declare
  f record;
begin
  -- 內部 helper 與 cron 函式：任何前端角色皆不可呼叫
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
     where p.prokind = 'f'
       and (p.proname like E'\\_%' or p.proname = 'auto_approve_pending')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;

  -- 對外 RPC：僅 authenticated 可執行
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

-- 驗證：受保護資料表不得有 authenticated 直接寫入權限；anon 不得有任何資料表 / 函式權限
do $$
declare
  v_bad text;
begin
  select string_agg(c.relname || ':' || p.priv, ', ') into v_bad
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
    cross join (values ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) as p(priv)
   where c.relkind in ('r', 'p')
     and c.relname in ('bookings', 'credit_ledger', 'settlements', 'review_requests', 'review_bookings',
                       'purchases', 'notifications', 'priority_slots')
     and has_table_privilege('authenticated', c.oid, p.priv);
  if v_bad is not null then
    raise exception '受保護資料表仍有 authenticated 直接寫入權限：%', v_bad;
  end if;

  select string_agg(c.relname, ', ') into v_bad
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
   where c.relkind in ('r', 'p', 'v')
     and (has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('anon', c.oid, 'INSERT')
          or has_table_privilege('anon', c.oid, 'UPDATE') or has_table_privilege('anon', c.oid, 'DELETE'));
  if v_bad is not null then
    raise exception 'anon 仍有資料表權限：%', v_bad;
  end if;

  select string_agg(p.proname, ', ') into v_bad
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
   where p.prokind = 'f' and has_function_privilege('anon', p.oid, 'EXECUTE');
  if v_bad is not null then
    raise exception 'anon 仍可執行函式：%', v_bad;
  end if;

  select string_agg(p.proname, ', ') into v_bad
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
   where p.prokind = 'f' and p.proname like E'\\_%' and has_function_privilege('authenticated', p.oid, 'EXECUTE');
  if v_bad is not null then
    raise exception '內部 helper 不應授權給 authenticated：%', v_bad;
  end if;
end $$;
