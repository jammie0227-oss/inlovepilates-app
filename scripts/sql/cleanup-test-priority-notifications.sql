-- =============================================================================
-- 清除 e2e（scripts/e2e-rpc.ts K 區塊）殘留的「優先時段設定已更新」通知
-- 於 Supabase SQL Editor 執行。分兩步：先跑【步驟 1 預覽】確認清單，再跑【步驟 2 刪除】。
--
-- 辨識特徵：e2e 只會對「週日 23:00」這一格做一次新增、一次還原，
-- 所以測試產生的通知，內容 (body / metadata.detail) 剛好只有「週日 23:00」一格的異動。
-- 真實的設定異動通常是多格或其他時段；若你曾手動只動過「週日 23:00」一格，預覽裡會看到，請自行剔除。
-- 只刪這類通知與其 notification_reads，不動 priority_slots 本身。
-- =============================================================================

-- ───────────── 步驟 1：預覽（唯讀）─────────────
-- 逐筆列出，確認每一筆都是測試產生的
select id, created_at, title, body
  from public.notifications
 where metadata->>'event_type' = 'priority_slots.update'
   and (
        -- 單格「新增」或單格「刪除」，且只有週日 23:00
        body ~ '^(新增|刪除)：週日 23:00 [＋－][^；\n]+$'
        -- 同一則內同時新增 + 刪除（兩行）也只出現週日 23:00
        or body ~ '^新增：週日 23:00 ＋[^；\n]+\n刪除：週日 23:00 －[^；\n]+$'
       )
 order by created_at;

-- 對照：全部優先時段通知（看有沒有被誤判 / 漏判）
select id, created_at, left(replace(body, E'\n', ' / '), 80) as body
  from public.notifications
 where metadata->>'event_type' = 'priority_slots.update'
 order by created_at desc;

-- ───────────── 步驟 2：刪除（確認步驟 1 無誤後再執行）─────────────
begin;

create temp table _t_prio_notifs on commit drop as
  select id from public.notifications
   where metadata->>'event_type' = 'priority_slots.update'
     and (
          body ~ '^(新增|刪除)：週日 23:00 [＋－][^；\n]+$'
          or body ~ '^新增：週日 23:00 ＋[^；\n]+\n刪除：週日 23:00 －[^；\n]+$'
         );

delete from public.notification_reads where notification_id in (select id from _t_prio_notifs);
update public.settlements set notification_id = null where notification_id in (select id from _t_prio_notifs);
delete from public.notifications      where id in (select id from _t_prio_notifs);

-- 驗證：應為 0
select count(*) as left_test_priority_notifs
  from public.notifications
 where metadata->>'event_type' = 'priority_slots.update'
   and (body ~ '^(新增|刪除)：週日 23:00 [＋－][^；\n]+$'
        or body ~ '^新增：週日 23:00 ＋[^；\n]+\n刪除：週日 23:00 －[^；\n]+$');

commit;  -- 數字不對就改成 rollback;
