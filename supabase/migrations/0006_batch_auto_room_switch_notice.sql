-- =============================================================================
-- InLove Pilates — 0006 自動排課「自動改室」通知合併（冪等，可重複執行）
--
-- 現況：「自動改室」通知不是 Trigger，而是 _apply_swaps（0002）迴圈內逐堂 _notify；
--       _place_auto_booking 每排一堂 1v2 就呼叫一次，批次自動排課會洗出數十則通知。
--
-- 作法：
--   * _apply_swaps 新增 p_by_student（預設 null）；偵測到交易層級旗標 app.in_auto_schedule = 'true' 時，
--     不寫 notifications，改把明細 append 到交易層級暫存 app.auto_swaps（jsonb 陣列）。
--   * _place_auto_booking 傳入觸發改室的學員姓名。
--   * rpc_auto_schedule_student 開始時設定旗標，迴圈後依「受影響老師」各合併成一則 自動改室 通知
--     （收件人 = 該老師，管理員依 RLS 可見全部），並於結束 / 衝堂 rollback 時清除旗標。
--   * 單堂手動新增 / 編輯預約、取消後順延等其他呼叫路徑不設旗標 → 維持原本單筆通知。
-- =============================================================================

-- 簽章改變：先移除舊三參數版本，避免多載歧義
drop function if exists public._apply_swaps(uuid[], text, text);

create or replace function public._apply_swaps(
  p_ids uuid[], p_by_teacher text, p_new_lt text, p_by_student text default null)
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  n int := 0;
  v_batch boolean := coalesce(current_setting('app.in_auto_schedule', true), '') = 'true';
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
    if v_batch then
      perform set_config('app.auto_swaps',
        (coalesce(nullif(current_setting('app.auto_swaps', true), ''), '[]')::jsonb
          || jsonb_build_array(jsonb_build_object(
               'booking_id', r.id, 'teacher_id', r.teacher_id, 'teacher_name', r.tname,
               'student_name', r.sname, 'lt', r.lesson_type, 'at', r.starts_at,
               'by_teacher', p_by_teacher, 'by_student', coalesce(p_by_student, ''), 'new_lt', p_new_lt)))::text,
        true);
    else
      perform public._notify(
        'yellow', '自動改室',
        public._lesson_title(r.tname, r.sname, 'small', r.starts_at, r.lesson_type),
        '原定課程：' || public._lesson_ref(r.old_room, r.starts_at, r.lesson_type)
          || E'\n因 ' || p_by_teacher || ' 老師的 ' || p_new_lt || ' 預約，系統自動調度至小教室',
        r.teacher_id, r.id, jsonb_build_object('room', 'small'));
    end if;
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- _place_auto_booking：僅多傳一個學員姓名給 _apply_swaps（其餘同 0002）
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
  v_sname  text;
begin
  select * into v_t from public.teachers where id = p_teacher;
  select name into v_sname from public.students where id = p_student;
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
  perform public._apply_swaps(v_plan.o_swaps, v_t.name, p_lt, v_sname);
  insert into public.bookings (student_id, teacher_id, room, lesson_type, starts_at, duration_mins, status, is_auto_scheduled)
  values (p_student, p_teacher, v_plan.o_room, p_lt, p_starts, 50, v_status, true)
  returning id, status into o_booking_id, o_status;
end;
$$;

-- _rule_slots：新增 p_ignore_start（預設 false）。true 時忽略規則「起始排課日」下限（隔週的奇偶週仍以起始日為基準）。
-- 先移除舊三參數版本；既有 3 參數呼叫（0002 的順延補排等）以預設值 false 沿用原行為。
drop function if exists public._rule_slots(uuid, timestamptz, date);

create or replace function public._rule_slots(
  p_student uuid, p_after timestamptz, p_until date, p_ignore_start boolean default false)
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
     and (p_ignore_start or x.dt >= x.first_occ)
     and (r.frequency = 'weekly' or ((x.dt - x.first_occ) / 7) % 2 = 0)
     and y.ts > p_after
   order by y.ts
$$;

-- rpc_auto_schedule_student（同 0005，加入批次合併「自動改室」通知）
-- 簽章新增 p_from_today、p_start_date：先移除舊版本，避免多載歧義
--   p_start_date 有值：忽略規則起始日，從該日 00:00（台北）起排；早於今天則以台北當下時刻為準
--   p_from_today = true：忽略規則起始日，從台北當下時刻往後排
--   皆未指定（預設）：依排課規則的「起始排課日」（起始日已過則自然等同今天）
drop function if exists public.rpc_auto_schedule_student(uuid, text, boolean);
drop function if exists public.rpc_auto_schedule_student(uuid, text, boolean, boolean);
drop function if exists public.rpc_auto_schedule_student(uuid, text, boolean, boolean, date);

create or replace function public.rpc_auto_schedule_student(
  p_student_id          uuid,
  p_mode                text    default 'continue',   -- 'continue' 接續順延排課 | 'restart' 全部重新排課
  p_force_skip_conflicts boolean default false,
  p_from_today          boolean default false,        -- false = 依規則起始排課日；true = 忽略起始日，從今天（台北）起
  p_start_date          date    default null          -- 指定起始日（優先於 p_from_today 與規則起始日）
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
  v_plan    record;
  v_range   tstzrange;
  v_ids     uuid[] := '{}';
  v_items   jsonb;
  v_first_ts timestamptz;
  v_last_ts  timestamptz;
  v_pending int;
  v_conflicts jsonb := '[]'::jsonb;
  v_names   text[];
  v_code    text;
  v_msg     text;
  v_local   timestamp;
  v_swaps   jsonb;
  g         record;
  -- 台灣時區當下完整時間（timestamp without tz）；候選堂次的 (日期 + 開始時間) 必須嚴格大於它
  v_now_tw  timestamp := timezone('Asia/Taipei', now());
  v_floor   timestamptz;
begin
  if p_mode not in ('continue', 'restart') then
    raise exception 'mode 必須為 continue 或 restart' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  perform public._lock_schedule();

  -- 排課下界：嚴格晚於「台北當下時刻」；_rule_slots 以 (日期 + 規則開始時間) > v_floor 嚴格比較：
  -- 週五 20:00 時，週五 14:00 已過 → 跳下週五；週五 21:00 → 可排今天。規則起始日在未來時由 _rule_slots 負責擋。
  v_floor := v_now_tw at time zone 'Asia/Taipei';
  if p_start_date is not null and p_start_date > v_now_tw::date then
    -- 指定未來日期：從該日 00:00（台北）起，當日所有尚未開始的時段皆可排
    v_floor := (p_start_date::timestamp - interval '1 microsecond') at time zone 'Asia/Taipei';
  end if;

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

  -- 內層區塊：發現衝突且未同意略過時 raise 'CF001'，讓區塊內所有寫入（含重排的軟刪除、預約、通知）整筆 rollback。
  -- PL/pgSQL 區域變數不受 rollback 影響，v_conflicts 仍可在 handler 內回傳。
  begin
    -- 批次模式：_apply_swaps 不逐堂寫通知，改收集到 app.auto_swaps，迴圈後依老師合併成一則
    perform set_config('app.in_auto_schedule', 'true', true);
    perform set_config('app.auto_swaps', '[]', true);

    -- 保護區：重排只清除「尚未開課、未簽、confirmed」的預約（軟刪除，不計入取消統計）
    if p_mode = 'restart' then
      with d as (
        update public.bookings
           set is_deleted = true, deleted_reason = '重新排課'
         where student_id = p_student_id and not is_deleted
           and status = 'confirmed' and starts_at > now()
        returning id)
      select count(*)::int into v_cleared from d;
      v_after := v_floor;
    else
      select greatest(max(b.starts_at), v_floor) into v_after
        from public.bookings b
       where b.student_id = p_student_id and not b.is_deleted
         and b.status in ('confirmed', 'special_pending') and b.starts_at > now();
      v_after := coalesce(v_after, v_floor);
    end if;

    -- 剩餘可排 = max(0, 剩餘 − (逾期 + 待審 + 已預排))；重排清除後已預排為 0，兩種模式同一公式
    select * into v_q from public._student_quota(p_student_id);
    v_n := v_q.o_remaining;
    v_until := public._today_tpe() + case when v_admin then 1100 else 90 end;

    if v_n > 0 then
      for v_slot in select * from public._rule_slots(p_student_id, v_after, v_until, coalesce(p_from_today, false) or p_start_date is not null) loop
        exit when v_created >= v_n;

        select * into v_plan from public._plan_slot(
          p_student_id, v_teacher.id, v_slot.o_starts_at, 50, v_slot.o_lesson_type, v_slot.o_room, null, true);

        if v_plan.o_ok then
          select * into v_pl from public._place_auto_booking(
            p_student_id, v_teacher.id, v_admin, v_slot.o_starts_at, v_slot.o_lesson_type, v_slot.o_room);
          if v_pl.o_booking_id is not null then
            v_created := v_created + 1;
            v_ids := v_ids || v_pl.o_booking_id;
            continue;
          end if;
        end if;

        -- ── 無法排入：判定原因 ──
        v_range := public.booking_range(v_slot.o_starts_at, 50);
        v_local := v_slot.o_starts_at at time zone 'Asia/Taipei';
        v_names := null;
        v_code := null;

        -- (a) 老師該時段已有「其他學員」的有效預約
        select array_agg(distinct s.name order by s.name) into v_names
          from public.bookings b
          join public.students s on s.id = b.student_id
         where b.teacher_id = v_teacher.id
           and public._is_live(b.status, b.is_deleted)
           and b.student_id <> p_student_id
           and public.booking_range(b.starts_at, b.duration_mins) && v_range;

        if v_names is not null then
          v_code := 'TEACHER_CONFLICT';
          v_msg := '老師該時段已有' || (select string_agg('【' || n || '】', '、') from unnest(v_names) n) || '的課程';
        elsif exists (select 1 from public.bookings b
                       where b.student_id = p_student_id
                         and public._is_live(b.status, b.is_deleted)
                         and public.booking_range(b.starts_at, b.duration_mins) && v_range) then
          v_code := 'STUDENT_CONFLICT';
          v_msg := '學員該時段已有其他課堂';
        else
          v_code := 'ROOM_FULL';
          v_msg := '當日 ' || to_char(v_local, 'HH24:MI') || ' 教室已滿堂';
        end if;

        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
          'date',              to_char(v_local, 'YYYY-MM-DD'),
          'weekday',           extract(dow from v_local)::int,
          'time',              to_char(v_local, 'HH24:MI'),
          'code',              v_code,
          'message',           v_msg,
          'conflict_students', to_jsonb(coalesce(v_names, '{}'::text[]))));
      end loop;
    end if;

    -- 有衝突且未同意略過：整筆 rollback
    if jsonb_array_length(v_conflicts) > 0 and not coalesce(p_force_skip_conflicts, false) then
      raise exception 'auto schedule conflicts' using errcode = 'CF001';
    end if;

    -- 合併「自動改室」通知：每位受影響老師一則（老師本人 + 管理員可見）
    v_swaps := coalesce(nullif(current_setting('app.auto_swaps', true), ''), '[]')::jsonb;
    perform set_config('app.in_auto_schedule', 'false', true);
    perform set_config('app.auto_swaps', '[]', true);
    if jsonb_array_length(v_swaps) > 0 then
      for g in
        select x.teacher_id, max(x.teacher_name) as teacher_name,
               count(*)::int as n,
               count(distinct x.student_name)::int as n_students,
               min(x.student_name) as one_student,
               min(x.at) as first_at, max(x.at) as last_at,
               (array_agg(x.booking_id order by x.at))[1] as first_booking,
               string_agg(
                 x.ord || '. ' || to_char(x.at at time zone 'Asia/Taipei', 'FMMM/FMDD HH24:MI') || ' ' || x.lt
                 || '（' || x.teacher_name || '・' || x.student_name || '）➔ [[small]] 小教室，因 '
                 || x.by_teacher || case when x.by_student <> '' then '・' || x.by_student else '' end
                 || ' 的 ' || x.new_lt || ' 預約',
                 E'\n' order by x.at) as lines
          from (
            select e.elem ->> 'teacher_id' as teacher_id,
                   e.elem ->> 'teacher_name' as teacher_name,
                   e.elem ->> 'student_name' as student_name,
                   e.elem ->> 'lt' as lt,
                   (e.elem ->> 'at')::timestamptz as at,
                   (e.elem ->> 'booking_id')::uuid as booking_id,
                   e.elem ->> 'by_teacher' as by_teacher,
                   coalesce(e.elem ->> 'by_student', '') as by_student,
                   e.elem ->> 'new_lt' as new_lt,
                   row_number() over (partition by e.elem ->> 'teacher_id'
                                      order by (e.elem ->> 'at')::timestamptz) as ord
              from jsonb_array_elements(v_swaps) as e(elem)) x
         group by x.teacher_id
         order by min(x.at)
      loop
        perform public._notify(
          'yellow', '自動改室',
          case when g.n_students = 1
               then g.teacher_name || '・' || g.one_student || ' 共 ' || g.n || ' 堂自動調度至小教室'
               else '共 ' || g.n || ' 堂課程因自動排課調度至小教室' end
            || '（' || to_char(g.first_at at time zone 'Asia/Taipei', 'FMMM/FMDD')
            || case when public._tpe_date(g.first_at) <> public._tpe_date(g.last_at)
                    then ' ~ ' || to_char(g.last_at at time zone 'Asia/Taipei', 'FMMM/FMDD') else '' end || '）',
          '自動排課共調度 ' || g.n || ' 堂課程至小教室：' || E'\n' || g.lines,
          g.teacher_id::uuid, g.first_booking,
          jsonb_build_object('room', 'small', 'booking_count', g.n));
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
          || case when jsonb_array_length(v_conflicts) > 0
                  then '（已略過 ' || jsonb_array_length(v_conflicts) || ' 個衝堂 / 滿堂日期）' else '' end
          || E'\n' || public._items_text(v_items, false),
        v_teacher.id, v_ids[1],
        jsonb_build_object('room', v_items -> 0 ->> 'room', 'booking_count', v_created), null);
      perform public._finalize_new_bookings(v_ids, p_student_id, v_teacher.id, v_admin, true);
    end if;

    select count(*)::int into v_pending
      from public.bookings b where b.id = any (v_ids) and b.status = 'special_pending';

    return jsonb_build_object(
      'status', 'OK',
      'mode', p_mode, 'requested', v_n, 'intended_count', v_n, 'created', v_created, 'cleared', v_cleared,
      'pending_review', v_pending, 'booking_ids', to_jsonb(v_ids),
      'shortfall', greatest(0, v_n - v_created),
      'skipped_conflicts', v_conflicts);
  exception
    when sqlstate 'CF001' then
      perform set_config('app.in_auto_schedule', 'false', true);
      perform set_config('app.auto_swaps', '[]', true);
      return jsonb_build_object(
        'status', 'CONFLICTS_FOUND',
        'mode', p_mode, 'requested', v_n, 'intended_count', v_n,
        'conflicts', v_conflicts);
  end;
end;
$$;

revoke all on function public.rpc_auto_schedule_student(uuid, text, boolean, boolean, date) from public, anon;
grant execute on function public.rpc_auto_schedule_student(uuid, text, boolean, boolean, date) to authenticated;
