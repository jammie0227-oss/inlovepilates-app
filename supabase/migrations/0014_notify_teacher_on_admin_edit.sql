-- =============================================================================
-- InLove Pilates — 0014 管理員異動他人學生資料時，通知該學生的負責老師
--
-- 做法：在 _audit_emit（所有稽核事件的唯一出口）內，當
--   · 事件為稽核類（p_audit = true；購課 / 調整堂數本來就通知負責老師，不重複），
--   · 操作者是管理員，且對象學生的負責老師不是管理員本人，
-- 就另外對該老師寫一則「管理員異動」通知（黃色、非稽核，會出現在老師的通知列表）。
-- 學生由 meta.student_id 或課堂 id 反查。
-- 略過：student.transfer（0010 已通知新舊老師）、auto_schedule.skipped、student.privacy_toggle。
-- 自動排課（booking.auto_create）也會通知，同一次排課只留一則，逐行列出預排課堂。
-- 同一個交易內（例如一次清除多堂預排）對同一位老師、同一位學生只留一則通知，
-- 後續異動以逐行附加在同一則通知內，避免洗版。
-- =============================================================================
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
  insert into public.notifications (severity, category, title, body, actor_id, recipient_id, booking_id, metadata)
  values ('gray', p_category, p_title, p_body, v_actor, p_recipient,
          case when p_booking is not null and exists (select 1 from public.bookings b where b.id = p_booking)
               then p_booking end,
          coalesce(p_meta, '{}'::jsonb)
            || jsonb_build_object('event_type', p_event, 'audit', p_audit,
                                  'occurred_at', to_char(now() at time zone 'Asia/Taipei', 'YYYY/MM/DD HH24:MI:SS')))
  returning id into v_id;

  if p_audit
     and v_actor is not null
     and p_event not in ('student.transfer', 'auto_schedule.skipped', 'student.privacy_toggle')
     and exists (select 1 from public.teachers t where t.id = v_actor and t.role = 'admin') then
    begin
      v_sid := nullif(p_meta ->> 'student_id', '')::uuid;
    exception when others then
      v_sid := null;
    end;
    if v_sid is null and p_booking is not null then
      select b.student_id into v_sid from public.bookings b where b.id = p_booking;
    end if;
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
-- 「清空預排」「系統預排」本來就會通知負責老師：管理員代操作時，不另外產生第二則，
-- 而是在原本那則通知加上 admin_edit 旗標（畫面多顯示一個「管理員異動」標籤），
-- 並移除同一交易內上面產生的合併通知。原通知的標題 / 內容 / 分級都不變。
-- -----------------------------------------------------------------------------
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
  v_id   uuid;
  v_meta jsonb := coalesce(p_metadata, '{}'::jsonb);
  -- 部分呼叫端（自動排課）把 p_actor 明確傳 null：判斷操作者時改用目前登入者
  v_who  uuid  := coalesce(p_actor, public.current_teacher_id());
begin
  if p_category in ('清空預排', '系統預排')
     and p_recipient is not null and v_who is not null and p_recipient <> v_who
     and exists (select 1 from public.teachers t where t.id = v_who and t.role = 'admin')
     and not exists (select 1 from public.teachers t where t.id = p_recipient and t.role = 'admin') then
    v_meta := v_meta || jsonb_build_object('admin_edit', true);
    delete from public.notifications n
     where n.recipient_id = p_recipient
       and n.metadata ->> 'event_type' = 'admin_edit_notice'
       and n.metadata ->> 'txid' = txid_current()::text;
  end if;
  insert into public.notifications (severity, category, title, body, actor_id, recipient_id, booking_id, metadata)
  values (p_severity, p_category, p_title, p_body, p_actor, p_recipient, p_booking, v_meta)
  returning id into v_id;
  return v_id;
end;
$$;

NOTIFY pgrst, 'reload schema';
