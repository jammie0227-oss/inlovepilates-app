-- 0018 管理員換負責老師時，新老師只收一則紅色「更換負責老師」通知
--
-- 背景：換老師會把未開課預排轉給新老師，每堂寫一筆 booking.teacher_change 稽核；
-- 0014 / 0017 的「管理員異動」黃色通知因此另外送給新老師，內容與紅色通知重複。
-- 作法：booking.teacher_change 比照 student.transfer，不再觸發黃色「管理員異動」通知
--（稽核紀錄仍照常寫入 audit_log）。僅調整 _audit_emit 的略過清單，其餘邏輯不變。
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
     and p_event not in ('student.transfer', 'booking.teacher_change', 'auto_schedule.skipped', 'student.privacy_toggle')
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

NOTIFY pgrst, 'reload schema';
