-- =============================================================================
-- InLove Pilates — 0017 稽核獨立成 audit_log
--
-- 1. 新表 audit_log：稽核事件不再放在 notifications。僅管理員可讀；寫入只由 security definer 函式。
--    booking_id / actor_id / student_id 皆不加外鍵：預約、學員刪除後稽核仍要保留。
-- 2. 改寫 _audit_emit：所有事件一律寫 audit_log（含購課 / 調整堂數，確保搬遷資料庫時動作與時間點完整）；
--    p_audit = true 不再寫灰色稽核通知；p_audit = false（購課 / 調整堂數）另外照舊寫 notifications 通知負責老師。
--    保留 0014：管理員異動他人學生資料時，另寫黃色 admin_edit_notice 給負責老師（同交易合併）。
-- 3. 搬遷既有 notifications 中 metadata->>'audit' = 'true' 的列到 audit_log（並從 notifications 刪除）；
--    購課 / 調整堂數通知（audit = false）則「複製」一份進 audit_log、原通知保留。同一交易，輸出前後筆數；
--    筆數不符則整段回滾。
-- 4. purge_old_notifications() 放寬：稽核列已搬走，不再排除。
-- =============================================================================

create table if not exists public.audit_log (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  event_type  text not null,
  category    text not null default '稽核紀錄',
  title       text not null,
  body        text,
  actor_id    uuid,
  booking_id  uuid,
  student_id  uuid,
  metadata    jsonb not null default '{}'::jsonb
);
create index if not exists audit_log_created_idx on public.audit_log (created_at desc);
create index if not exists audit_log_student_idx on public.audit_log (student_id);

alter table public.audit_log enable row level security;
revoke all on public.audit_log from public, anon, authenticated;
grant select on public.audit_log to authenticated;
drop policy if exists audit_log_select on public.audit_log;
create policy audit_log_select on public.audit_log for select to authenticated
  using (public.is_admin());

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
  v_id      uuid;
  v_actor   uuid := public.current_teacher_id();
  v_sid     uuid;
  v_owner   uuid;
  v_sname   text;
  v_aname   text;
  v_tx      text := txid_current()::text;
  v_nid     uuid;
  v_label   text := case p_event
                      when 'booking.auto_create' then '系統預排'
                      when 'booking.delete'      then '清空預排'
                      when 'booking.cancel'      then '取消'
                      when 'booking.reschedule'  then '改期'
                      when 'booking.room_change' then '改室'
                      when 'booking.sign'        then '簽到'
                      when 'booking.create'      then '預約'
                      when 'credit.deduct'       then '簽到'
                      when 'credit.refund'       then '堂數'
                      when 'credit.void'         then '堂數'
                      when 'rule.create'         then '排課規則'
                      when 'rule.update'         then '排課規則'
                      when 'rule.delete'         then '排課規則'
                      else '學員資料' end;
  v_line    text := case when p_event = 'booking.auto_create' then '預排：' || coalesce(p_title, '')
                         else regexp_replace(coalesce(p_body, ''), '；(未簽到|是否自動).*$|（扣堂與.*$', '') end;
begin
  -- 所有事件一律寫入獨立的 audit_log（稽核與還原用，不受通知 6 個月清理影響）
  begin
    v_sid := nullif(p_meta ->> 'student_id', '')::uuid;
  exception when others then
    v_sid := null;
  end;
  if v_sid is null and p_booking is not null then
    select b.student_id into v_sid from public.bookings b where b.id = p_booking;
  end if;

  insert into public.audit_log (event_type, category, title, body, actor_id, booking_id, student_id, metadata)
  values (p_event, p_category, p_title, p_body, v_actor, p_booking, v_sid,
          coalesce(p_meta, '{}'::jsonb)
            || jsonb_build_object('event_type', p_event, 'audit', p_audit,
                                  'occurred_at', to_char(now() at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI:SS')))
  returning id into v_id;

  -- 非稽核（購課 / 調整堂數）：另外寫一則通知給負責老師
  if not p_audit then
    insert into public.notifications (severity, category, title, body, actor_id, recipient_id, booking_id, metadata)
    values ('gray', p_category, p_title, p_body, v_actor, p_recipient,
            case when p_booking is not null and exists (select 1 from public.bookings b where b.id = p_booking)
                 then p_booking end,
            coalesce(p_meta, '{}'::jsonb)
              || jsonb_build_object('event_type', p_event, 'audit', false,
                                    'occurred_at', to_char(now() at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI:SS')));
  end if;

  if p_audit
     and v_actor is not null
     and p_event not in ('student.transfer', 'auto_schedule.skipped', 'student.privacy_toggle')
     and exists (select 1 from public.teachers t where t.id = v_actor and t.role = 'admin') then
    if v_sid is not null then
      select s.assigned_teacher_id, s.name into v_owner, v_sname from public.students s where s.id = v_sid;
      if v_owner is not null and v_owner <> v_actor then
        select n.id into v_nid from public.notifications n
         where n.recipient_id = v_owner and n.metadata ->> 'event_type' = 'admin_edit_notice'
           and n.metadata ->> 'txid' = v_tx and n.metadata ->> 'student_id' = v_sid::text
         limit 1;
        if v_nid is not null then
          update public.notifications
             set body = left(body || E'\n' || v_line, 4000),
                 metadata = jsonb_set(metadata, '{count}', to_jsonb(coalesce((metadata ->> 'count')::int, 1) + 1))
           where id = v_nid;
        else
          select t.name into v_aname from public.teachers t where t.id = v_actor;
          insert into public.notifications (severity, category, title, body, actor_id, recipient_id, booking_id, metadata)
          values ('yellow', v_label, '管理員 ' || coalesce(v_aname, '') || ' 更改了你的學生資料・' || coalesce(v_sname, '?'),
                  v_line,
                  v_actor, v_owner, null,
                  jsonb_build_object('event_type', 'admin_edit_notice', 'source_event', p_event,
                                     'student_id', v_sid, 'txid', v_tx, 'count', 1));
        end if;
      end if;
    end if;
  end if;

  return v_id;
end;
$$;

-- -----------------------------------------------------------------------------
-- 搬遷既有稽核列（同一交易；筆數不符即回滾）
-- -----------------------------------------------------------------------------
do $$
declare
  v_notif_before int; v_audit_src int; v_audit_before int;
  v_moved int; v_copied int; v_deleted int; v_notif_after int; v_audit_after int; v_left int;
begin
  select count(*) into v_notif_before from public.notifications;
  select count(*) into v_audit_src    from public.notifications where metadata ->> 'audit' = 'true';
  select count(*) into v_audit_before from public.audit_log;

  with src as (
    select n.id, n.created_at, n.metadata ->> 'event_type' as event_type, n.category, n.title, n.body,
           n.actor_id, n.booking_id, n.metadata,
           coalesce(
             case when n.metadata ->> 'student_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  then (n.metadata ->> 'student_id')::uuid end,
             b.student_id) as student_id
      from public.notifications n
      left join public.bookings b on b.id = n.booking_id
     where n.metadata ->> 'audit' = 'true'),
  ins as (
    insert into public.audit_log (id, created_at, event_type, category, title, body, actor_id, booking_id, student_id, metadata)
    select id, created_at, coalesce(event_type, 'legacy'), category, title, body, actor_id, booking_id, student_id, metadata
      from src
    on conflict (id) do nothing
    returning 1)
  select count(*) into v_moved from ins;

  -- 購課 / 調整堂數通知（audit = false）：複製進 audit_log，原通知保留（通知本身 6 個月後仍會被清理）
  with ins2 as (
    insert into public.audit_log (id, created_at, event_type, category, title, body, actor_id, booking_id, student_id, metadata)
    select n.id, n.created_at, n.metadata ->> 'event_type', n.category, n.title, n.body, n.actor_id, n.booking_id,
           case when n.metadata ->> 'student_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then (n.metadata ->> 'student_id')::uuid end,
           n.metadata
      from public.notifications n
     where n.metadata ->> 'event_type' in ('credit_purchase', 'credit_adjustment')
    on conflict (id) do nothing
    returning 1)
  select count(*) into v_copied from ins2;

  delete from public.notifications n
   where n.metadata ->> 'audit' = 'true' and exists (select 1 from public.audit_log a where a.id = n.id);
  get diagnostics v_deleted = row_count;

  select count(*) into v_notif_after from public.notifications;
  select count(*) into v_audit_after from public.audit_log;
  select count(*) into v_left from public.notifications where metadata ->> 'audit' = 'true';

  raise notice '搬遷核對：notifications 前=% 後=%；稽核列來源=% 搬入=% 從 notifications 刪除=% 殘留=%；購課/調整複製=%；audit_log 前=% 後=%',
    v_notif_before, v_notif_after, v_audit_src, v_moved, v_deleted, v_left, v_copied, v_audit_before, v_audit_after;

  if v_left <> 0 or v_deleted <> v_audit_src or v_audit_after - v_audit_before <> v_moved + v_copied then
    raise exception '稽核搬遷筆數不符，整段回滾（來源 %、搬入 %、刪除 %、殘留 %）', v_audit_src, v_moved, v_deleted, v_left;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 清理函式放寬：稽核列已不在 notifications，不再排除
-- -----------------------------------------------------------------------------
create or replace function public.purge_old_notifications()
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n int;
begin
  with del as (
    delete from public.notifications n
     where n.created_at < now() - interval '6 months'
    returning 1)
  select count(*)::int into v_n from del;
  return v_n;
end;
$$;

NOTIFY pgrst, 'reload schema';
