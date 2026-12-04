-- =============================================================================
-- InLove Pilates — 0004 管理員老師異動 RPC（冪等，可重複執行）
-- rpc_update_teacher：編輯姓名 / Email / 電話 / 角色 / 代表色 / 狀態（封存、重新啟用）
-- 新增老師走 /api/teachers/invite（service role 建立 auth 帳號並寄邀請信），不需 RPC。
-- 取代 0003_student_rpcs.sql 第 7 節的同名函式（簽章與回傳型別相同）。
-- =============================================================================

DROP FUNCTION IF EXISTS public.rpc_update_teacher(uuid, jsonb);

create or replace function public.rpc_update_teacher(p_teacher_id uuid, p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor      public.teachers;
  t            public.teachers;
  v_new_status text;
  v_new_role   text;
  v_has_upd    boolean;
begin
  -- 1. 權限：呼叫者必須是在職管理員
  select * into v_actor from public.teachers
   where auth_user_id = auth.uid() and role = 'admin' and status = 'active';
  if auth.uid() is null or not found then
    raise exception '僅管理員可編輯老師資料' using errcode = '42501';
  end if;

  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'p_patch 必須為 JSON 物件' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;

  select * into t from public.teachers where id = p_teacher_id for update;
  if not found then
    raise exception '找不到老師' using errcode = 'P0001', detail = 'NOT_FOUND';
  end if;

  -- 2. 欄位驗證
  if p_patch ? 'name' and btrim(coalesce(p_patch ->> 'name', '')) = '' then
    raise exception '老師姓名不可為空' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if p_patch ? 'email' then
    if btrim(coalesce(p_patch ->> 'email', '')) = '' then
      raise exception 'Email 不可為空' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
    if lower(btrim(p_patch ->> 'email')) <> lower(t.email) and t.auth_user_id is not null then
      raise exception '老師已開通帳號，無法變更 Email' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
  end if;

  v_new_role := t.role;
  if p_patch ? 'role' then
    if (p_patch ->> 'role') not in ('admin', 'teacher') then
      raise exception '角色必須為 admin 或 teacher' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
    if (p_patch ->> 'role') = 'teacher' and t.id = v_actor.id then
      raise exception '不可降級自己的管理員身分' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
    v_new_role := p_patch ->> 'role';
  end if;

  v_new_status := t.status;
  if p_patch ? 'status' then
    if (p_patch ->> 'status') not in ('active', 'archived') then
      raise exception '狀態必須為 active 或 archived' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
    end if;
    if (p_patch ->> 'status') = 'archived' then
      if t.id = v_actor.id then
        raise exception '不可停用自己的帳號' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
      end if;
      v_new_status := 'archived';
    elsif t.status = 'archived' then
      -- 重新啟用：已綁定帳號者回到在職，否則回到「已邀請」
      v_new_status := case when t.auth_user_id is not null then 'active' else 'invited' end;
    end if;
  end if;

  -- 3. 寫入（updated_at 欄位存在才寫入）
  select exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'teachers' and column_name = 'updated_at'
  ) into v_has_upd;

  execute format(
    'update public.teachers set
       name     = %L,
       phone    = %L,
       email    = %L,
       role     = %L,
       color_id = %L,
       status   = %L%s
     where id = %L',
    case when p_patch ? 'name'  then btrim(p_patch ->> 'name') else t.name end,
    case when p_patch ? 'phone' then nullif(btrim(coalesce(p_patch ->> 'phone', '')), '') else t.phone end,
    case when p_patch ? 'email' then lower(btrim(p_patch ->> 'email')) else t.email end,
    v_new_role,
    coalesce(nullif(p_patch ->> 'color_id', ''), t.color_id),
    v_new_status,
    case when v_has_upd then ', updated_at = now()' else '' end,
    p_teacher_id
  );

  return jsonb_build_object('teacher_id', p_teacher_id, 'status', v_new_status);
end;
$$;

revoke all on function public.rpc_update_teacher(uuid, jsonb) from public, anon;
grant execute on function public.rpc_update_teacher(uuid, jsonb) to authenticated;
