-- =============================================================================
-- InLove Pilates — 0005 固定排課規則衝突偵測 + 自動排課衝堂確認（冪等，可重複執行）
--
-- 1. rpc_check_rule_conflicts：儲存固定排課規則前，檢查是否與「同一位老師」其他上課中學員的固定規則重疊
--    （每週 weekly / 隔週 biweekly；隔週與隔週僅在同一奇偶週才算重疊）。
-- 2. rpc_auto_schedule_student：新增 p_force_skip_conflicts（預設 false）。
--    - 逐一檢查候選時段，無法排入時記錄明細：
--        TEACHER_CONFLICT 老師時段衝堂（附衝突學員姓名）
--        ROOM_FULL        教室滿堂 / 無法調度
--        STUDENT_CONFLICT 學員本人該時段已有其他課堂
--    - false：遇到任何一筆即整筆 rollback（不寫入、不清除既有預排），回傳
--             { status: 'CONFLICTS_FOUND', conflicts: [...], intended_count }
--    - true ：略過衝突日期往後順延排滿，回傳 skipped_conflicts（實際略過清單）
--
-- 註：資料庫目前沒有「教室上限」設定列（studio_settings 只存 studio_rules 文字），
--     教室容量即大 / 小教室各一間；ROOM_FULL 沿用 _plan_slot 的教室占用與 1v2 讓位判斷。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. rpc_check_rule_conflicts
-- ---------------------------------------------------------------------------
-- p_rules：[{frequency?, weekday, start_hour, start_min?, start_date?, ...}]（與 rpc_update_student 的 rules 同格式）
-- 回傳：[{rule_index, student_id, student_name, weekday, hour, minute, frequency,
--         other_weekday, other_hour, other_minute, other_frequency}]
create or replace function public.rpc_check_rule_conflicts(
  p_student_id uuid,
  p_teacher_id uuid,
  p_rules      jsonb
) returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor  public.teachers := public._require_actor();
  v_result jsonb;
begin
  if v_actor.role <> 'admin' and p_teacher_id is distinct from v_actor.id then
    raise exception '無權限檢查其他老師的排課規則' using errcode = '42501';
  end if;
  if p_rules is null or jsonb_typeof(p_rules) <> 'array' then
    return '[]'::jsonb;
  end if;

  with new_rules as (
    select (e.ord - 1)::int as idx,
           coalesce(e.elem ->> 'frequency', 'weekly') as frequency,
           (e.elem ->> 'weekday')::int as weekday,
           (e.elem ->> 'start_hour')::int as start_hour,
           coalesce((e.elem ->> 'start_min')::int, 0) as start_min,
           case when nullif(e.elem ->> 'start_date', '') is null then null
                else (e.elem ->> 'start_date')::date
                     + ((((e.elem ->> 'weekday')::int) - extract(dow from (e.elem ->> 'start_date')::date)::int + 7) % 7)
           end as first_occ
      from jsonb_array_elements(p_rules) with ordinality as e(elem, ord)
     where (e.elem ->> 'weekday')::int between 0 and 6
       and (e.elem ->> 'start_hour')::int between 0 and 23
  ),
  others as (
    select s.id as student_id, s.name as student_name,
           r.frequency, r.weekday, r.start_hour, r.start_min,
           r.start_date + ((r.weekday - extract(dow from r.start_date)::int + 7) % 7) as first_occ
      from public.students s
      join public.student_rules r on r.student_id = s.id
     where s.assigned_teacher_id = p_teacher_id
       and s.status = 'active'
       and s.id is distinct from p_student_id
  ),
  hits as (
    select n.idx, o.*,
           n.weekday as n_weekday, n.start_hour as n_hour, n.start_min as n_min, n.frequency as n_freq
      from new_rules n
      join others o
        on o.weekday = n.weekday
       -- 50 分鐘課堂：開始時間相距不足 50 分鐘即視為時間重疊（同小時必定重疊）
       and abs((o.start_hour * 60 + o.start_min) - (n.start_hour * 60 + n.start_min)) < 50
       and (
            o.frequency = 'weekly' or n.frequency = 'weekly'            -- 任一方每週 → 必有重疊日
         or n.first_occ is null                                          -- 缺起算日：保守視為重疊
         or ((n.first_occ - o.first_occ) / 7) % 2 = 0                    -- 隔週 vs 隔週：同奇偶週才重疊
       )
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'rule_index',      h.idx,
           'student_id',      h.student_id,
           'student_name',    h.student_name,
           'weekday',         h.n_weekday,
           'hour',            h.n_hour,
           'minute',          h.n_min,
           'frequency',       h.n_freq,
           'other_weekday',   h.weekday,
           'other_hour',      h.start_hour,
           'other_minute',    h.start_min,
           'other_frequency', h.frequency)
         order by h.idx, h.student_name), '[]'::jsonb)
    into v_result
    from hits h;

  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. rpc_auto_schedule_student（新增 p_force_skip_conflicts）
-- ---------------------------------------------------------------------------
-- 簽章改變，須先移除舊的 (uuid, text) 版本，避免兩個多載並存造成 PostgREST 呼叫歧義。
drop function if exists public.rpc_auto_schedule_student(uuid, text);

create or replace function public.rpc_auto_schedule_student(
  p_student_id          uuid,
  p_mode                text    default 'continue',   -- 'continue' 接續順延排課 | 'restart' 全部重新排課
  p_force_skip_conflicts boolean default false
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

  -- 內層區塊：發現衝突且未同意略過時 raise 'CF001'，讓區塊內所有寫入（含重排的軟刪除、預約、通知）整筆 rollback。
  -- PL/pgSQL 區域變數不受 rollback 影響，v_conflicts 仍可在 handler 內回傳。
  begin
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
      return jsonb_build_object(
        'status', 'CONFLICTS_FOUND',
        'mode', p_mode, 'requested', v_n, 'intended_count', v_n,
        'conflicts', v_conflicts);
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. 權限：僅 authenticated 可執行對外 RPC
-- ---------------------------------------------------------------------------
revoke all on function public.rpc_check_rule_conflicts(uuid, uuid, jsonb) from public, anon;
grant execute on function public.rpc_check_rule_conflicts(uuid, uuid, jsonb) to authenticated;
revoke all on function public.rpc_auto_schedule_student(uuid, text, boolean) from public, anon;
grant execute on function public.rpc_auto_schedule_student(uuid, text, boolean) to authenticated;
