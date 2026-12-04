-- =============================================================================
-- InLove Pilates — 0003 學員 / 購課 / 老師管理 RPC、簽名 Storage、邀請狀態
-- 接續 0002：前端不再直接寫入 students / student_rules / purchases / credit_ledger，
-- 一律走本檔的 SECURITY DEFINER RPC（權限與稽核行為與 0002 一致）。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. teachers.status 新增 'invited'（已寄邀請信、尚未設定密碼）
--    綁定帳號並完成設定密碼（/api/auth/bind）後才轉為 'active'。
-- ---------------------------------------------------------------------------
do $$
declare
  c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'public.teachers'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) like '%status%'
  loop
    execute format('alter table public.teachers drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.teachers
  add constraint teachers_status_check check (status in ('invited', 'active', 'archived'));

-- ---------------------------------------------------------------------------
-- 2. purchases：補上實收金額與學員簽名（Storage 路徑）
-- ---------------------------------------------------------------------------
alter table public.purchases
  add column if not exists price          int  not null default 0 check (price >= 0),
  add column if not exists signature_path text;

-- ---------------------------------------------------------------------------
-- 3. signatures 私有 Storage bucket
--    路徑慣例：{teacher_id}/{booking_id}_{timestamp}.png（購課簽約：{teacher_id}/purchase_{student_id}_{ts}.png）
--    老師只能上傳到自己的資料夾；管理員可讀全部、老師只能讀自己資料夾。不開放 update / delete。
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('signatures', 'signatures', false, 2097152, array['image/png'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists signatures_insert on storage.objects;
create policy signatures_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'signatures'
    and (storage.foldername(name))[1] = public.current_teacher_id()::text
  );

drop policy if exists signatures_select on storage.objects;
create policy signatures_select on storage.objects for select to authenticated
  using (
    bucket_id = 'signatures'
    and (public.is_admin() or (storage.foldername(name))[1] = public.current_teacher_id()::text)
  );

-- ---------------------------------------------------------------------------
-- 4. rpc_create_student：建立學員（含固定時段、期初堂數；體驗學員可同時排入體驗課）
--    p_rules = [{frequency, weekday, start_hour, start_min, lesson_type, room, start_date}]
--    p_trial_booking = {starts_at, lesson_type, room}（僅 trial；與建檔同一交易，排課失敗整筆還原）
-- ---------------------------------------------------------------------------
create or replace function public.rpc_create_student(
  p_name            text,
  p_phone           text    default null,
  p_notes           text    default null,
  p_type            text    default 'formal',
  p_schedule_mode   text    default 'fixed',
  p_auto_reschedule boolean default true,
  p_rules           jsonb   default '[]'::jsonb,
  p_initial_credits int     default 0,
  p_teacher_id      uuid    default null,
  p_trial_booking   jsonb   default null,
  p_purchase_note   text    default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor   public.teachers := public._require_actor();
  v_teacher public.teachers;
  v_id      uuid;
  v_credits int := coalesce(p_initial_credits, 0);
  v_mode    text := p_schedule_mode;
  v_auto    boolean := coalesce(p_auto_reschedule, true);
  v_booking jsonb;
begin
  if btrim(coalesce(p_name, '')) = '' then
    raise exception '請輸入學員姓名' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_type not in ('formal', 'trial') or v_mode not in ('fixed', 'flexible') then
    raise exception '學員類型或排課模式不正確' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if v_credits < 0 then
    raise exception '期初堂數不可為負數' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  select * into v_teacher from public.teachers
   where id = coalesce(p_teacher_id, v_actor.id) and status = 'active';
  if not found then
    raise exception '找不到在職的負責老師' using errcode = 'P0001', detail = 'INVALID_TEACHER';
  end if;
  if v_actor.role <> 'admin' and v_teacher.id <> v_actor.id then
    raise exception '一般老師只能建立自己名下的學員' using errcode = '42501';
  end if;

  -- 體驗學員：固定 1 堂、無固定時間、取消不順延
  if p_type = 'trial' then
    v_credits := 1;
    v_mode := 'flexible';
    v_auto := false;
  end if;
  if v_mode = 'flexible' then
    p_rules := '[]'::jsonb;
    v_auto := false;
  end if;

  if jsonb_typeof(coalesce(p_rules, '[]'::jsonb)) <> 'array' then
    raise exception 'p_rules 必須為 JSON 陣列' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_rules) as x(frequency text, weekday int, start_hour int, start_min int,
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
  if v_mode = 'fixed' and p_type = 'formal' and jsonb_array_length(coalesce(p_rules, '[]'::jsonb)) = 0 then
    -- 固定時段模式至少一個時段，否則自動排課沒有依據
    v_mode := 'flexible';
    v_auto := false;
  end if;

  insert into public.students (assigned_teacher_id, name, phone, student_type, schedule_mode,
                               auto_reschedule_on_cancel, notes)
  values (v_teacher.id, btrim(p_name), nullif(btrim(coalesce(p_phone, '')), ''), p_type, v_mode, v_auto,
          nullif(btrim(coalesce(p_notes, '')), ''))
  returning id into v_id;

  insert into public.student_rules (student_id, frequency, weekday, start_hour, start_min, lesson_type, room, start_date)
  select v_id, coalesce(x.frequency, 'weekly'), x.weekday, x.start_hour, coalesce(x.start_min, 0),
         x.lesson_type, x.room, x.start_date
    from jsonb_to_recordset(p_rules) as x(frequency text, weekday int, start_hour int, start_min int,
                                          lesson_type text, room text, start_date date);

  if v_credits > 0 then
    insert into public.purchases (student_id, purchased_credits, purchase_date, note, actor_id, price)
    values (v_id, v_credits, public._today_tpe(),
            coalesce(p_purchase_note, case when p_type = 'trial' then '體驗課' else '期初堂數' end),
            v_actor.id, 0);
    insert into public.credit_ledger (student_id, delta, reason, actor_id)
    values (v_id, v_credits, 'purchase', v_actor.id);
  end if;

  perform public._notify(
    'gray', '學員資料',
    v_teacher.name || '・' || btrim(p_name),
    case when p_type = 'trial'
         then '新增體驗學員：' || btrim(p_name)
         else '新增正式學員：' || btrim(p_name) || '（初始 ' || v_credits || ' 堂）' end,
    v_teacher.id, null,
    jsonb_build_object('student_id', v_id));

  if p_trial_booking is not null and p_type = 'trial' then
    -- 與建檔同一交易：預約失敗（衝堂、優先時段等）整筆還原，不留下沒有課的體驗學員
    v_booking := public.rpc_create_booking(
      v_id,
      (p_trial_booking ->> 'starts_at')::timestamptz,
      coalesce(p_trial_booking ->> 'lesson_type', '1v1'),
      v_teacher.id,
      p_trial_booking ->> 'room',
      50, null, true);
  end if;

  return jsonb_build_object('student_id', v_id, 'credits', v_credits, 'booking', v_booking);
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. rpc_update_student：編輯基本資料 / 排課規則 / 封存狀態
--    p_patch 僅處理出現的欄位：name, phone, notes, assigned_teacher_id（僅管理員）, status,
--    schedule_mode, auto_reschedule_on_cancel, rules（整組取代）
--    p_log：前端組好的變更摘要，非空時寫入一筆灰色「學員資料」通知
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
-- 6. rpc_purchase_credits：購課加堂（purchases + credit_ledger 同一交易）
-- ---------------------------------------------------------------------------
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
  v_actor   public.teachers := public._require_actor();
  s         public.students;
  v_teacher public.teachers;
  v_before  int;
  v_after   int;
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

  insert into public.credit_ledger (student_id, delta, reason, actor_id)
  values (p_student_id, p_credits, 'purchase', v_actor.id);

  select credits into v_after from public.students where id = p_student_id;
  select * into v_teacher from public.teachers where id = s.assigned_teacher_id;

  perform public._notify(
    'gray', '購課',
    v_teacher.name || '・' || s.name,
    '購課簽約：[' || s.name || '] 購買 ' || p_credits || ' 堂 (NT$ ' || coalesce(p_price, 0)
      || ') · 堂數由 ' || v_before || ' 堂 ➔ 增為 ' || v_after || ' 堂 · 承辦：' || v_actor.name,
    s.assigned_teacher_id, null,
    jsonb_build_object('student_id', s.id, 'purchase_id', v_purchase, 'remaining_credits', v_after));

  return jsonb_build_object('purchase_id', v_purchase, 'credits_before', v_before, 'credits_after', v_after);
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. rpc_update_teacher：管理員編輯老師資料 / 色彩 / 停用與復職
--    p_patch：name, phone, email（僅尚未綁定帳號者）, color_id, status（active | archived）
-- ---------------------------------------------------------------------------
create or replace function public.rpc_update_teacher(p_teacher_id uuid, p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  t       public.teachers;
  v_new_status text;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可編輯老師資料' using errcode = '42501';
  end if;
  select * into t from public.teachers where id = p_teacher_id for update;
  if not found then
    raise exception '找不到老師' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'p_patch 必須為 JSON 物件' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  if p_patch ? 'email' and lower(btrim(p_patch ->> 'email')) <> lower(t.email) and t.auth_user_id is not null then
    raise exception '老師已開通帳號，無法變更 Email' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_patch ? 'name' and btrim(coalesce(p_patch ->> 'name', '')) = '' then
    raise exception '老師姓名不可為空' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  v_new_status := t.status;
  if p_patch ? 'status' then
    if (p_patch ->> 'status') not in ('active', 'archived') then
      raise exception '狀態必須為 active 或 archived' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
    if (p_patch ->> 'status') = 'archived' then
      if t.id = v_actor.id then
        raise exception '不可停用自己的帳號' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
      end if;
      v_new_status := 'archived';
    elsif t.status = 'archived' then
      -- 復職：已綁定帳號者回到在職，否則回到「已邀請」
      v_new_status := case when t.auth_user_id is not null then 'active' else 'invited' end;
    end if;
  end if;

  update public.teachers set
    name = case when p_patch ? 'name' then btrim(p_patch ->> 'name') else name end,
    phone = case when p_patch ? 'phone' then nullif(btrim(coalesce(p_patch ->> 'phone', '')), '') else phone end,
    email = case when p_patch ? 'email' then lower(btrim(p_patch ->> 'email')) else email end,
    color_id = coalesce(nullif(p_patch ->> 'color_id', ''), color_id),
    status = v_new_status
   where id = p_teacher_id;

  return jsonb_build_object('teacher_id', p_teacher_id, 'status', v_new_status);
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. rpc_save_studio_rules：管理員更新館內規範（內容有變動才發全館 🔴 規範更新）
-- ---------------------------------------------------------------------------
create or replace function public.rpc_save_studio_rules(p_rules text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  v_old   text;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可更新館內規範' using errcode = '42501';
  end if;
  select value ->> 'text' into v_old from public.studio_settings where key = 'studio_rules';
  if v_old is not distinct from coalesce(p_rules, '') then
    return jsonb_build_object('changed', false);
  end if;

  insert into public.studio_settings (key, value)
  values ('studio_rules', jsonb_build_object('text', coalesce(p_rules, '')))
  on conflict (key) do update set value = excluded.value;

  perform public._notify('red', '規範更新', '館內排課與使用規範已更新',
                         '管理員 ' || v_actor.name || E' 更新館內規範\n' || coalesce(nullif(p_rules, ''), '（已清空）'),
                         null, null, '{}'::jsonb);
  return jsonb_build_object('changed', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. 權限：新增的 rpc_* 僅 authenticated 可執行（與 0002 第 11 節一致）
-- ---------------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
     where p.prokind = 'f' and p.proname in
       ('rpc_create_student', 'rpc_update_student', 'rpc_purchase_credits', 'rpc_update_teacher',
        'rpc_save_studio_rules')
  loop
    execute format('revoke all on function %s from public, anon', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

-- 學員 / 規則的直接寫入權限一併收回（老師本人改自己的 name / phone 維持 0001 的 RLS），統一走 RPC
revoke insert, update, delete on public.students, public.student_rules from authenticated;
drop policy if exists students_insert on public.students;
drop policy if exists students_update on public.students;
drop policy if exists student_rules_all on public.student_rules;
grant select on public.student_rules to authenticated;
create policy student_rules_select on public.student_rules for select to authenticated
  using (exists (select 1 from public.students s where s.id = student_id
                 and (public.is_admin() or s.assigned_teacher_id = public.current_teacher_id())));

-- studio_settings 改由 rpc_save_studio_rules 寫入
revoke insert, update, delete on public.studio_settings from authenticated;
drop policy if exists studio_settings_admin_write on public.studio_settings;
