-- =============================================================================
-- InLove Pilates — 0016 通知保留 6 個月：每日自動清除
--
-- · purge_old_notifications()：刪除 created_at 早於 6 個月的通知（不論已讀未讀）。
--   notification_reads 隨通知 cascade 刪除；settlements.notification_id 為 on delete set null。
-- · 稽核列（metadata->>'audit' = 'true'）暫時排除，待稽核獨立成 audit_log（階段 3）搬完後再放寬。
-- · pg_cron 以 UTC 計時：台北 03:00 = UTC 19:00。
-- · 回傳刪除筆數。僅供 cron / 管理者從 SQL editor 呼叫，前端角色不可呼叫。
-- =============================================================================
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
       and coalesce(n.metadata ->> 'audit', '') <> 'true'
    returning 1)
  select count(*)::int into v_n from del;
  return v_n;
end;
$$;

revoke all on function public.purge_old_notifications() from public, anon, authenticated;

do $$
begin
  perform cron.unschedule(jobname) from cron.job where jobname = 'purge-old-notifications-0300-tpe';
  perform cron.schedule('purge-old-notifications-0300-tpe', '0 19 * * *', 'select public.purge_old_notifications()');
end $$;

NOTIFY pgrst, 'reload schema';
