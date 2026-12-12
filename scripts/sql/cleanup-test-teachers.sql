-- =============================================================================
-- 刪除「測試-」開頭的測試老師帳號（例如 e2e 留下的「測試-邀請老師」）及其 auth 登入帳號
-- 請先執行 cleanup-test-data.sql（刪學員），再執行本檔。
-- 只比對名稱開頭「測試-」。Alan（archived）、Test 等帳號不在範圍，要不要刪請看底部說明。
-- 若仍有真實資料參照該老師（預約、學員、優先時段…），外鍵會讓 DELETE 失敗、整段回滾，不會誤刪。
-- =============================================================================

-- ───────────── 步驟 1：預覽（唯讀）─────────────
-- 全部老師一覽：確認只有「測試-」開頭的會被刪
select t.id, t.name, t.email, t.role, t.status, (t.name like '測試-%') as will_delete,
       (select count(*) from public.bookings b       where b.teacher_id = t.id)           as bookings,
       (select count(*) from public.students s       where s.assigned_teacher_id = t.id)  as students,
       (select count(*) from public.priority_slots p where p.teacher_id = t.id)           as priority_slots
  from public.teachers t
 order by will_delete desc, t.created_at;

-- ───────────── 步驟 2：刪除 ─────────────
begin;

create temp table _t_teachers on commit drop as
  select id, auth_user_id from public.teachers
   where name like '測試-%' and role <> 'admin';   -- 保險：絕不刪管理員

-- 與該老師有關的通知（收件 / 發出）、已讀紀錄
create temp table _t_tnotifs on commit drop as
  select id from public.notifications
   where recipient_id in (select id from _t_teachers)
      or actor_id     in (select id from _t_teachers);
update public.settlements set notification_id = null where notification_id in (select id from _t_tnotifs);
delete from public.notification_reads
 where notification_id in (select id from _t_tnotifs) or teacher_id in (select id from _t_teachers);
delete from public.notifications where id in (select id from _t_tnotifs);

-- 稽核紀錄裡由該老師發出的事件（actor_id 無外鍵，順手清掉）
delete from public.audit_log where actor_id in (select id from _t_teachers);

-- 老師本人（created_by / updated_by 皆為 on delete set null）
delete from public.teachers where id in (select id from _t_teachers);

-- 對應的登入帳號（Supabase Auth）；identities / sessions 會連動刪除
delete from auth.users where id in (select auth_user_id from _t_teachers where auth_user_id is not null);

-- 驗證（應為 0）
select (select count(*) from public.teachers where name like '測試-%' and role <> 'admin') as left_test_teachers;

commit;  -- 數字不對就改成 rollback;

-- ───────────── 選用：Alan / Test 等測試帳號 ─────────────
-- 這些是你決定要不要保留的帳號（Alan 目前 archived；Test 為測試管理員時不會被上面刪到）。
-- 想一併刪除時，把步驟 2 的 where 條件改成明確的 email，例如：
--   where email in ('alan576alan576@gmail.com') and role <> 'admin'
-- 並先確認步驟 1 的 bookings / students / priority_slots 都是 0。
