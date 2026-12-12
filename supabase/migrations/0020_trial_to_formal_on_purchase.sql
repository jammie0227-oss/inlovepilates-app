-- =============================================================================
-- InLove Pilates — 0020 體驗學員任何一次購課即轉正式學員
--
-- rpc_purchase_credits：購課成功後，若學員為 trial，同一交易內改為 formal 並寫 audit_log。
-- 只改 student_type；固定時段 / 順延等設定仍由老師在學員管理手動設定。
-- =============================================================================

create or replace function public.rpc_purchase_credits(
  p_student_id     uuid,
  p_credits        int,
  p_price          int  default 0,
  p_signature_path text default null,
  p_note           text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor    public.teachers := public._require_actor();
  s          public.students;
  v_before   int;
  v_after    int;
  v_purchase uuid;
  v_promoted boolean := false;
begin
  if p_credits is null or p_credits <= 0 then
    raise exception '購買堂數必須大於 0' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if coalesce(p_price, 0) < 0 then
    raise exception '金額不可為負數' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  select * into s from public.students where id = p_student_id for update;
  if not found then
    raise exception '找不到學員' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;
  if v_actor.role <> 'admin' and s.assigned_teacher_id <> v_actor.id then
    raise exception '無權限為此學員購課' using errcode = '42501';
  end if;
  if s.status = 'archived' then
    raise exception '已封存學員不可購課' using errcode = 'P0001', detail = 'STUDENT_ARCHIVED';
  end if;
  v_before := s.credits;

  insert into public.purchases (student_id, purchased_credits, purchase_date, note, actor_id, price, signature_path)
  values (p_student_id, p_credits, public._today_tpe(), nullif(btrim(coalesce(p_note, '')), ''),
          v_actor.id, coalesce(p_price, 0), nullif(btrim(coalesce(p_signature_path, '')), ''))
  returning id into v_purchase;

  -- 緊接著寫入 ledger；trigger 會產生「購課」通知
  insert into public.credit_ledger (student_id, delta, reason, actor_id)
  values (p_student_id, p_credits, 'purchase', v_actor.id);

  -- 體驗學員任何一次購課即轉正式
  if s.student_type = 'trial' then
    update public.students set student_type = 'formal' where id = p_student_id;
    v_promoted := true;
    insert into public.audit_log (event_type, title, body, actor_id, student_id, metadata)
    values ('student_promoted', '體驗學員轉正式學員',
            s.name || ' 購課 ' || p_credits || ' 堂，體驗學員自動轉為正式學員',
            v_actor.id, p_student_id,
            jsonb_build_object('event_type', 'student_promoted', 'purchase_id', v_purchase, 'from', 'trial', 'to', 'formal'));
  end if;

  select credits into v_after from public.students where id = p_student_id;
  return jsonb_build_object('purchase_id', v_purchase, 'credits_before', v_before, 'credits_after', v_after,
                            'promoted_to_formal', v_promoted);
end;
$$;

-- 一次性補正：已有購課紀錄（含初始體驗課之外的購買）但仍是 trial 的學員
-- 建檔時的體驗課本身也會產生一筆 purchases（備註「體驗課」），故以「第二筆以上購買」判定續課。
update public.students st
   set student_type = 'formal'
 where st.student_type = 'trial'
   and (select count(*) from public.purchases p where p.student_id = st.id) >= 2;

-- 補正已寫入的 student_promoted 稽核列：metadata 補上 event_type（與其他稽核列一致）
update public.audit_log
   set metadata = metadata || jsonb_build_object('event_type', 'student_promoted')
 where event_type = 'student_promoted' and metadata->>'event_type' is null;
