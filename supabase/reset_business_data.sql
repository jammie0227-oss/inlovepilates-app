-- 清空所有業務資料，並刪除老師 Alan、Test；保留其餘老師、優先時段（priority_slots）、館內設定（studio_settings）。
-- 在 Supabase 後台 SQL Editor 貼上執行；可重複執行（試營運清一次、正式開帳前再清一次）。
-- 用 TRUNCATE 以繞過 credit_ledger 的 append-only 防護（該防護只擋逐筆 DELETE）。

begin;

truncate table
  public.notification_reads,
  public.notifications,
  public.settlements,
  public.review_bookings,
  public.review_requests,
  public.credit_ledger,
  public.purchases,
  public.bookings,
  public.student_rules,
  public.students
restart identity;

-- 移除不再使用的老師：先前「已刪除」的佔位老師、Alan、Test（含其登入帳號）
-- 要刪除其他老師時，把 Email 加進下面兩處 in (...) 清單即可
create temp table _doomed on commit drop as
  select id, auth_user_id from public.teachers
  where email like '%@invalid.local'
     or lower(email) in ('alan576alan576@gmail.com', 'lifestarhaha@gmail.com');

-- 稽核觸發器會鎖住 created_by/updated_by，需先暫停才能清掉對這些老師的引用
alter table public.teachers disable trigger user;
alter table public.priority_slots disable trigger user;
alter table public.studio_settings disable trigger user;

update public.teachers set created_by = null where created_by in (select id from _doomed);
update public.teachers set updated_by = null where updated_by in (select id from _doomed);
update public.priority_slots set created_by = null where created_by in (select id from _doomed);
update public.priority_slots set updated_by = null where updated_by in (select id from _doomed);
update public.studio_settings set created_by = null where created_by in (select id from _doomed);
update public.studio_settings set updated_by = null where updated_by in (select id from _doomed);

delete from public.priority_slots where teacher_id in (select id from _doomed);
delete from public.teachers where id in (select id from _doomed);
delete from auth.users where id in (select auth_user_id from _doomed where auth_user_id is not null);

alter table public.teachers enable trigger user;
alter table public.priority_slots enable trigger user;
alter table public.studio_settings enable trigger user;

commit;

-- 檢查：各表應為 0（teachers 為剩下的老師數）
select 'students' t, count(*) from public.students
union all select 'bookings', count(*) from public.bookings
union all select 'credit_ledger', count(*) from public.credit_ledger
union all select 'teachers', count(*) from public.teachers;
select name, email, role, status from public.teachers order by role, name;
