-- =============================================================================
-- 刪除「測試-」學員及其所有關聯紀錄（不動真實學員、老師、固定時段、館內設定）
-- 於 Supabase SQL Editor 執行。分兩步：先跑【步驟 1 預覽】確認筆數，再跑【步驟 2 刪除】。
-- credit_ledger 有 append-only trigger，DELETE 會被擋；步驟 2 在同一交易內暫時停用該 trigger，
-- 刪完立刻啟用，任何一步出錯整段回滾（trigger 狀態也會一起回復）。
-- =============================================================================

-- ───────────── 步驟 1：預覽（唯讀）─────────────
with s as (select id from public.students where name like '測試-%'),
     b as (select id from public.bookings where student_id in (select id from s))
select
  (select count(*) from s)                                                                   as students,
  (select count(*) from b)                                                                   as bookings,
  (select count(*) from public.credit_ledger where student_id in (select id from s))         as ledger,
  (select count(*) from public.purchases     where student_id in (select id from s))         as purchases,
  (select count(*) from public.student_rules where student_id in (select id from s))         as rules,
  (select count(*) from public.review_requests where student_id in (select id from s))       as review_requests,
  (select count(*) from public.settlements   where booking_id in (select id from b))         as settlements,
  (select count(*) from public.notifications
     where booking_id in (select id from b)
        or (metadata->>'student_id')::text in (select id::text from s))                      as notifications,
  (select count(*) from public.audit_log
     where student_id in (select id from s) or booking_id in (select id from b))             as audit_log;

-- 確認「測試-」學員名單都是測試用的（避免誤傷真實學員）
select id, name, status, credits, created_at from public.students where name like '測試-%' order by created_at;

-- ───────────── 步驟 2：刪除（確認步驟 1 無誤後再執行）─────────────
begin;

create temp table _t_students on commit drop as
  select id from public.students where name like '測試-%';
create temp table _t_bookings on commit drop as
  select id from public.bookings where student_id in (select id from _t_students);
create temp table _t_ledger on commit drop as
  select id from public.credit_ledger where student_id in (select id from _t_students);
create temp table _t_notifs on commit drop as
  select id from public.notifications
   where booking_id in (select id from _t_bookings)
      or (metadata->>'student_id') in (select id::text from _t_students);

-- 通知（notification_reads 會連動刪除；settlements.notification_id 為 on delete set null）
delete from public.notification_reads where notification_id in (select id from _t_notifs);
delete from public.notifications      where id in (select id from _t_notifs);

-- 審核單（review_bookings 連動刪除）、結算紀錄
delete from public.review_bookings  where booking_id in (select id from _t_bookings);
delete from public.review_requests  where student_id in (select id from _t_students);
delete from public.settlements      where booking_id in (select id from _t_bookings)
                                       or ledger_id  in (select id from _t_ledger);

-- 帳本：暫停 append-only trigger → 刪除 → 立刻恢復
alter table public.credit_ledger disable trigger credit_ledger_append_only;
delete from public.credit_ledger where id in (select id from _t_ledger);
alter table public.credit_ledger enable trigger credit_ledger_append_only;

delete from public.purchases     where student_id in (select id from _t_students);
delete from public.bookings      where id         in (select id from _t_bookings);
delete from public.student_rules where student_id in (select id from _t_students);
delete from public.students      where id         in (select id from _t_students);

-- 稽核紀錄放最後：前面的 DELETE 可能又觸發新的稽核列，一併清掉
delete from public.audit_log
 where student_id in (select id from _t_students)
    or booking_id in (select id from _t_bookings);

-- 驗證（應全為 0），且 trigger 必須是啟用狀態（tgenabled = 'O'）
select
  (select count(*) from public.students where name like '測試-%')                  as left_students,
  (select count(*) from public.bookings where id in (select id from _t_bookings))   as left_bookings,
  (select count(*) from public.credit_ledger where id in (select id from _t_ledger)) as left_ledger,
  (select tgenabled from pg_trigger where tgname = 'credit_ledger_append_only')     as ledger_trigger_state;

commit;  -- 數字不對就改成 rollback;
