-- 0011 學員隱私鎖頭：伺服器端（RLS）強制
-- 0008 只在前端隱藏上鎖學員，管理員的 API 仍會回傳全部學員個資。
-- 改為：管理員僅能讀取「鎖頭開啟（is_shared_with_admin = true）」或「自己負責」的學員及其規則 / 購課 / 堂數帳本。
-- 週課表走 calendar_bookings_masked（view owner 權限），不受影響，上鎖學員的課堂仍正常顯示。
-- 冪等，可重複執行。

drop policy if exists students_select on public.students;
create policy students_select on public.students for select to authenticated
  using (assigned_teacher_id = public.current_teacher_id()
         or (public.is_admin() and is_shared_with_admin));

drop policy if exists student_rules_select on public.student_rules;
create policy student_rules_select on public.student_rules for select to authenticated
  using (exists (select 1 from public.students s where s.id = student_id
                 and (s.assigned_teacher_id = public.current_teacher_id()
                      or (public.is_admin() and s.is_shared_with_admin))));

drop policy if exists purchases_select on public.purchases;
create policy purchases_select on public.purchases for select to authenticated
  using (exists (select 1 from public.students s where s.id = student_id
                 and (s.assigned_teacher_id = public.current_teacher_id()
                      or (public.is_admin() and s.is_shared_with_admin))));

drop policy if exists credit_ledger_select on public.credit_ledger;
create policy credit_ledger_select on public.credit_ledger for select to authenticated
  using (exists (select 1 from public.students s where s.id = student_id
                 and (s.assigned_teacher_id = public.current_teacher_id()
                      or (public.is_admin() and s.is_shared_with_admin))));


-- ---------------------------------------------------------------------------
-- 上鎖學員：管理員不可經由 RPC 修改 / 更換負責老師（僅負責老師本人可操作）
-- 以下兩個函式內容同 0008 / 0010，僅在讀到學員後新增上鎖檢查。
-- ---------------------------------------------------------------------------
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
  if v_actor.role = 'admin' and s.assigned_teacher_id <> v_actor.id and not s.is_shared_with_admin then
    raise exception '此學員已上鎖，管理員無權限操作' using errcode = '42501';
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

revoke all on function public.rpc_update_student(uuid, jsonb, text) from public, anon;
grant execute on function public.rpc_update_student(uuid, jsonb, text) to authenticated;
revoke all on function public.rpc_change_student_teacher(uuid, uuid) from public, anon;
grant execute on function public.rpc_change_student_teacher(uuid, uuid) to authenticated;

NOTIFY pgrst, 'reload schema';
