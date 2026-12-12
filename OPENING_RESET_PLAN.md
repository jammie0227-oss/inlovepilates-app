# 開帳前：正式資料清空與匯入驗證計畫（只是計畫，尚未執行）

> 來源：第 4 層測試 E 區。以下內容依 `supabase/migrations/` 的實際結構整理；**沒有任何一步被執行過**，也沒有跑 `import:opening`。

## 0. 先決條件

1. Supabase Dashboard → Database → Backups：確認每日備份（或 PITR）已開啟，並在清空前**手動留一份**（無法從腳本確認，需人工）。
2. 凍結：清空期間請全員登出 / 暫停使用（清空與匯入之間不要有人排課）。
3. 決定保留範圍（建議保留 `teachers`、`priority_slots`、`studio_settings`）：
   - 測試用老師帳號（Test、Alan archived）是否保留，請你決定；`students.assigned_teacher_id` 等外鍵只指向 teachers，清空學員後可自由刪除老師。
   - `天天`（invited）是真實邀請中的老師，**不要刪**。

## 1. 要清的表與順序

`credit_ledger` 有 `BEFORE UPDATE OR DELETE` 的 append-only trigger（`credit_ledger_append_only`），所以 `DELETE` 一定失敗；
但 `TRUNCATE` 不會觸發 row-level trigger，可直接清。所有有外鍵互相參照的表必須在**同一個 TRUNCATE 敘述**內一起列出（或加 `CASCADE`）：

```sql
-- 於 Supabase SQL Editor（postgres 角色）執行；整段在一個交易內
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
    public.students,
    public.audit_log
  restart identity;
  -- 驗證空了再 commit
  select (select count(*) from public.students) s, (select count(*) from public.bookings) b,
         (select count(*) from public.credit_ledger) l, (select count(*) from public.audit_log) a;
commit;  -- 數字不對就 rollback
```

- 不動：`teachers`、`priority_slots`、`studio_settings`（館內規範、定價）。
- 注意 `audit_log`：清空後會留下「資料清空」的空白，建議清空前先匯出 CSV / JSON 備查（Tab5 匯出）。
- Storage：`signatures` bucket 的簽名圖不會被 TRUNCATE 影響，需另外在 Dashboard → Storage 清空（或保留）。
- `pg_cron` 排程（`auto-approve-pending-*`、`purge-old-notifications-0300-tpe`）是資料庫物件，不受影響。

可重複執行性：以上為冪等（空表再 TRUNCATE 無副作用）。**不要**用 `DELETE`、也不要 `ALTER TABLE ... DISABLE TRIGGER`（會讓整個 append-only 保護失效，且忘記恢復風險高）。

## 2. 匯入（`npm run import:opening`）— 只做設計，不執行

腳本流程（靜態閱讀）：`rpc_create_student`（建學員、固定時段、期初堂數 → purchases + credit_ledger）→ `rpc_auto_schedule_student(restart)` 排課。同老師名下同名學員會略過（可重複執行）。以管理員帳號（`IMPORT_ADMIN_*`）登入，**不是** service role。

建議步驟：
1. 先 `--dry-run --report dry.csv`：只解析與檢查，確認姓名、堂數、固定時段、衝堂報告。
2. dry-run 的衝堂 / 超過 90 天上限清單由你確認後，再正式匯入（`--report real.csv`）。
3. 注意：預排受 90 天上限（管理員同樣受限，0015 設計）；匯入後固定時段只會排到未來 90 天內，之後靠「續排」。
4. 注意規則決定：同時段兩個 1v1 會自動互補成大 / 小教室（0019）；兩間都被佔才會被列為衝突。

## 3. 匯入後驗證查詢（唯讀）

```sql
-- 1. 堂數 = 帳本加總（應為 0 列）
select s.id, s.name, s.credits, coalesce(sum(l.delta),0) as ledger
  from public.students s left join public.credit_ledger l on l.student_id = s.id
 group by s.id having s.credits <> coalesce(sum(l.delta),0);

-- 2. 期初堂數 = 試算表的「剩餘堂數」：逐位對照（有 purchases 的 opening 紀錄）
select s.name, s.credits, p.credits as purchased
  from public.students s left join public.purchases p on p.student_id = s.id order by s.name;

-- 3. 預排堂數不超過額度（應為 0 列）
select s.name, s.credits, count(*) as upcoming
  from public.students s join public.bookings b on b.student_id = s.id
 where not b.is_deleted and b.status in ('confirmed','special_pending') and b.starts_at > now()
 group by s.id having count(*) > s.credits;

-- 4. 同老師 / 同學員 / 同教室同時段不得重疊（應為 0 列）
select a.id, b.id from public.bookings a join public.bookings b
  on a.id < b.id and not a.is_deleted and not b.is_deleted
 and a.status not in ('cancelled','late_cancelled','system_cancelled','rejected')
 and b.status not in ('cancelled','late_cancelled','system_cancelled','rejected')
 and public.booking_range(a.starts_at,a.duration_mins) && public.booking_range(b.starts_at,b.duration_mins)
 and (a.teacher_id=b.teacher_id or a.student_id=b.student_id or a.room=b.room);

-- 5. 固定時段筆數與稽核一致
select (select count(*) from public.student_rules) as rules,
       (select count(*) from public.audit_log where event_type = 'rule.create') as rule_audits,
       (select count(*) from public.students) as students,
       (select count(*) from public.audit_log where event_type = 'student.create') as student_audits;

-- 6. 沒有遺留「測試-」學員
select count(*) from public.students where name like '測試-%';
```

## 4. 上線前人工確認清單

- [ ] 備份（每日 / PITR）已開啟並手動留一份
- [ ] 清空前匯出 audit_log
- [ ] dry-run 報告已由你逐項確認
- [ ] 匯入後 §3 查詢 1、3、4、6 皆為 0 列；2、5 與試算表一致
- [ ] 以 Daisy / 一位老師帳號登入，抽查週課表與學員清單
- [ ] 把 Alan 保持 archived、Test 帳號依你的決定處理
