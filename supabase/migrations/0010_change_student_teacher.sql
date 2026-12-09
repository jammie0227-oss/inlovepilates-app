-- 0010 更換負責老師：一次完成「改負責老師 + 尚未開課預排自動轉給新老師 + 寫入通知」（取代 0009 的獨立轉移 RPC）
-- 新老師同時段已有課堂者保留原老師；異動明細（轉移 / 保留）寫入通知，新舊老師與管理員皆可見。
drop function if exists public.rpc_transfer_student_upcoming(uuid, uuid);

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
  select * into v_to from public.teachers where id = p_to_teacher and status = 'active';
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

revoke all on function public.rpc_change_student_teacher(uuid, uuid) from public, anon;
grant execute on function public.rpc_change_student_teacher(uuid, uuid) to authenticated;
NOTIFY pgrst, 'reload schema';
