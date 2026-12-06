-- =============================================================================
-- InLove Pilates — 0007 管理員排課同樣通知優先老師（冪等，可重複執行）
--
-- 0002 的 _finalize_new_bookings 對「管理員操作 / 管理員為任課老師」不通知優先時段擁有者。
-- 改為：凡新排入且直接生效、落在他人優先時段的課堂，一律通知優先老師（🟡 優先時段提醒，依優先老師合併、不含學員姓名）；
-- 文案不區分老師或管理員排課：「他人於您的優先時段新增預約，已直接生效」（不再標註「14 天內免審核」，因管理員排入不受 14 天限制）。
-- 另：rpc_update_booking 改期進他人優先時段時，管理員操作同樣通知優先老師，且文案統一為同一句。
-- 審核流程（special_pending）不變：管理員排課仍免審。
-- =============================================================================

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

  -- 直接生效：通知優先老師（不分老師或管理員排課，文案一致）
  if true then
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
        '他人於您的優先時段新增預約，已直接生效'
          || E'\n' || public._items_text(v_items, false),
        v_owner, v_first.id, '{}'::jsonb);
    end loop;
  end if;

  return v_review;
end;
$$;

-- rpc_update_booking（同 0002；管理員改期也通知優先老師，文案統一）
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

  -- 一般老師：不可改進他人優先時段（14 天含以上）；其餘（含管理員）改入則通知該優先老師，文案與新增預約一致
  if v_time_changed then
    v_owner := public._priority_owner(v_start, b.duration_mins, v_plan.o_room, b.teacher_id);
    if not v_admin and v_owner is not null and v_days >= 14 then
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
      '他人於您的優先時段新增預約，已直接生效',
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
