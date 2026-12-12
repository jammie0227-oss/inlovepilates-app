-- 0019 (1) 1v1 教室自動互補：偏好教室被佔、另一間空閒時自動改排另一間（兩間教室盡可能被使用）
--      原本指定小教室被佔會直接回報衝堂，改為自動排大教室並附通知；兩間都被佔才算滿。
--      僅調整 _plan_slot 的 1v1 區塊，其餘（老師 / 學員衝堂、1v2 讓位）不變。
--  (2) 邀請中（invited）的老師也可以被指定為負責老師（rpc_change_student_teacher）。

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
    -- 兩間教室盡可能被使用：先採偏好教室（指定教室；未指定時偏好大教室），
    -- 偏好教室被佔而另一間有空 → 自動改排另一間；兩間都被佔才算滿。
    if coalesce(p_room, 'large') = 'small' then
      if v_small_free then
        o_room := 'small';
      elsif v_large_free then
        o_room := 'large';
        o_notice := '小教室該時段已滿，系統已自動為您改排至大教室';
      else
        o_room := 'small';
        v_room_full := true;
      end if;
    else
      if v_large_free then
        o_room := 'large';
      elsif v_small_free then
        o_room := 'small';
        o_notice := '大教室該時段已滿，系統已自動為您改排至小教室';
      else
        o_room := 'small';
        v_room_full := true;
      end if;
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
create or replace function public.rpc_change_student_teacher(p_student_id uuid, p_to_teacher uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  s       public.students;
  v_from  public.teachers;
  v_to    public.teachers;
  b       record;
  v_moved int := 0;
  v_skipped int := 0;
  v_lines_moved text := '';
  v_lines_skipped text := '';
  v_label text;
  v_body  text;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可變更負責老師' using errcode = '42501';
  end if;
  perform public._lock_schedule();
  select * into s from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if v_actor.role = 'admin' and s.assigned_teacher_id <> v_actor.id and not s.is_shared_with_admin then
    raise exception '此學員已上鎖，管理員無權限操作' using errcode = '42501';
  end if;
  select * into v_to from public.teachers where id = p_to_teacher and status in ('active', 'invited');
  if not found then
    raise exception '找不到在職的老師' using errcode = 'P0001', detail = 'INVALID_TEACHER';
  end if;
  if s.assigned_teacher_id = p_to_teacher then
    return jsonb_build_object('moved', 0, 'skipped', 0);
  end if;
  select * into v_from from public.teachers where id = s.assigned_teacher_id;

  update public.students set assigned_teacher_id = p_to_teacher where id = p_student_id;

  for b in
    select * from public.bookings
     where student_id = p_student_id and not is_deleted
       and status in ('confirmed', 'special_pending') and starts_at > now()
       and teacher_id <> p_to_teacher
     order by starts_at
       for update
  loop
    v_label := to_char(b.starts_at at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI');
    if exists (select 1 from public.bookings o
                where o.teacher_id = p_to_teacher and not o.is_deleted and o.id <> b.id
                  and o.status not in ('cancelled', 'late_cancelled', 'system_cancelled', 'rejected')
                  and public.booking_range(o.starts_at, o.duration_mins) && public.booking_range(b.starts_at, b.duration_mins)) then
      v_skipped := v_skipped + 1;
      v_lines_skipped := v_lines_skipped || E'\n  ・' || v_label;
    else
      update public.bookings set teacher_id = p_to_teacher where id = b.id;
      v_moved := v_moved + 1;
      v_lines_moved := v_lines_moved || E'\n  ・' || v_label;
    end if;
  end loop;

  v_body := '負責老師：' || coalesce(v_from.name, '—') || ' ➔ ' || v_to.name
         || E'\n預排課堂轉移：' || v_moved || ' 堂' || v_lines_moved
         || case when v_skipped > 0
                 then E'\n因新老師同時段已有課而保留原老師：' || v_skipped || ' 堂' || v_lines_skipped
                 else '' end;

  perform public._notify('gray', '學員資料', '更換負責老師・' || s.name, v_body, p_to_teacher, null,
                         jsonb_build_object('student_id', s.id, 'moved', v_moved, 'skipped', v_skipped));
  if v_from.id is not null then
    perform public._notify('gray', '學員資料', '更換負責老師・' || s.name, v_body, v_from.id, null,
                           jsonb_build_object('student_id', s.id, 'moved', v_moved, 'skipped', v_skipped));
  end if;

  return jsonb_build_object('moved', v_moved, 'skipped', v_skipped);
end;
$$;

NOTIFY pgrst, 'reload schema';
