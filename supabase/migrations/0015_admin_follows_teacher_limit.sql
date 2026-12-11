-- =============================================================================
-- InLove Pilates — 0015 管理員代一般老師排課時，沿用「一般老師」的預約上限（未來 90 天）
--
-- 原本只要操作者是管理員就放寬到 1100 天；改為「操作者是管理員 且 授課老師也是管理員」才放寬。
-- 以 pg_get_functiondef 取得目前實際定義後做文字取代，避免重寫整支函式。
-- 涵蓋：rpc_create_booking（新增預約）、rpc_update_booking（改期）、rpc_auto_schedule_student（自動排課）、
--       rpc_cancel_booking（取消後順延補排）。
-- =============================================================================
do $$
declare
  r record;
  def text;
  newdef text;
begin
  for r in
    select p.oid, p.proname from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
     where p.proname in ('rpc_create_booking', 'rpc_update_booking', 'rpc_auto_schedule_student', 'rpc_cancel_booking')
  loop
    def := pg_get_functiondef(r.oid);
    newdef := def;
    if r.proname = 'rpc_create_booking' then
      newdef := replace(newdef, 'if not v_admin and v_days > 90 then',
                        'if (not v_admin or v_teacher.role <> ''admin'') and v_days > 90 then');
    elsif r.proname = 'rpc_update_booking' then
      newdef := replace(newdef, 'if not v_admin and v_time_changed and v_days > 90 then',
                        'if (not v_admin or coalesce((select t.role from public.teachers t where t.id = b.teacher_id), '''') <> ''admin'') and v_time_changed and v_days > 90 then');
    elsif r.proname = 'rpc_auto_schedule_student' then
      newdef := replace(newdef, 'case when v_admin then 1100 else 90 end',
                        'case when v_admin and v_teacher.role = ''admin'' then 1100 else 90 end');
    elsif r.proname = 'rpc_cancel_booking' then
      newdef := replace(newdef, 'case when v_admin then 1100 else 90 end',
                        'case when v_admin and coalesce((select t.role from public.teachers t where t.id = b.teacher_id), '''') = ''admin'' then 1100 else 90 end');
    end if;
    if newdef = def then
      raise warning '% 未找到可取代的上限判斷（可能已被修改），略過', r.proname;
    else
      execute newdef;
    end if;
  end loop;
end $$;

NOTIFY pgrst, 'reload schema';
