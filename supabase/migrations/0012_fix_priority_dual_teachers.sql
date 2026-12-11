-- =============================================================================
-- InLove Pilates — 0012 修復優先時段雙老師 + 邀請中老師可設定優先時段（冪等）
--
--   1. 移除 priority_slots 上所有「不是 (weekday, hour, teacher_id)」的 unique 約束 / unique index
--      （例如 0001 的 unique (weekday, hour) 殘留），確保同一時段可放任意 2 位不同老師。
--   2. 移除任何依 role 限制的 check constraint / trigger（本專案僅保留 _priority_slots_limit：同時段最多 2 位）。
--   2b. 修正上限 trigger 的誤判：重送整張網格時，已存在的同一位老師那列被算成第 2 位，導致
--       「最多只能設定 2 位」誤報（同一格已有 1 位、再加 1 位就失敗）。
--   3. 唯一鍵僅為 (weekday, hour, teacher_id)。
--   4. rpc_update_priority_slots：指派對象由「status = 'active'」放寬為「非封存」（含邀請中）。
-- =============================================================================

-- 1. 移除多餘的 unique 約束
do $$
declare c record;
begin
  for c in
    select con.conname
      from pg_constraint con
     where con.conrelid = 'public.priority_slots'::regclass
       and con.contype = 'u'
       and con.conname <> 'priority_slots_slot_teacher_key'
  loop
    execute format('alter table public.priority_slots drop constraint %I', c.conname);
  end loop;
end $$;

-- 1b. 移除多餘的 unique index（非約束形式）
do $$
declare i record;
begin
  for i in
    select ic.relname as idxname
      from pg_index ix
      join pg_class ic on ic.oid = ix.indexrelid
     where ix.indrelid = 'public.priority_slots'::regclass
       and ix.indisunique
       and not ix.indisprimary
       and not exists (select 1 from pg_constraint con where con.conindid = ix.indexrelid)
  loop
    execute format('drop index public.%I', i.idxname);
  end loop;
end $$;

-- 2. 移除任何參照 role 的 check constraint
do $$
declare c record;
begin
  for c in
    select con.conname
      from pg_constraint con
     where con.conrelid = 'public.priority_slots'::regclass
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%role%'
  loop
    execute format('alter table public.priority_slots drop constraint %I', c.conname);
  end loop;
end $$;

-- 3. 唯一鍵 (weekday, hour, teacher_id)
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.priority_slots'::regclass and conname = 'priority_slots_slot_teacher_key') then
    alter table public.priority_slots
      add constraint priority_slots_slot_teacher_key unique (weekday, hour, teacher_id);
  end if;
end $$;

-- 上限 trigger 維持「同時段最多 2 位」，與角色無關
create or replace function public._priority_slots_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtext('priority_slot:' || new.weekday || '-' || new.hour));
  if (select count(*) from public.priority_slots p
       where p.weekday = new.weekday and p.hour = new.hour and p.id <> new.id
          and p.teacher_id <> new.teacher_id) >= 2 then
    raise exception '同一個星期＋時段最多只能設定 2 位優先老師'
      using errcode = 'P0001', detail = 'PRIORITY_SLOT_FULL';
  end if;
  return new;
end;
$$;

-- 4. RPC：非封存老師（含邀請中）皆可指派
create or replace function public.rpc_update_priority_slots(p_slots jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor   public.teachers := public._require_actor();
  v_added   int;
  v_removed int;
  v_after   jsonb;
  v_detail  text;
  v_add_txt text;
  v_del_txt text;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可更新優先時段' using errcode = '42501';
  end if;
  if p_slots is null or jsonb_typeof(p_slots) <> 'array' then
    raise exception 'p_slots 必須為 JSON 陣列' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  perform public._lock_schedule();

  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              where x.weekday is null or x.weekday not between 0 and 6
                 or x.hour is null or x.hour not between 0 and 23
                 or x.teacher_id is null) then
    raise exception '優先時段格式不正確（weekday 0-6、hour 0-23、teacher_id 必填）'
      using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              group by x.weekday, x.hour, x.teacher_id having count(*) > 1) then
    raise exception '同一時段不可重複設定同一位老師' using errcode = 'P0001', detail = 'DUPLICATE_SLOT';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              group by x.weekday, x.hour having count(*) > 2) then
    raise exception '同一個星期＋時段最多只能設定 2 位優先老師' using errcode = 'P0001', detail = 'PRIORITY_SLOT_FULL';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
              where not exists (select 1 from public.teachers t where t.id = x.teacher_id and t.status <> 'archived')) then
    raise exception '指派對象不可為已封存老師' using errcode = 'P0001', detail = 'INVALID_TEACHER';
  end if;

  with new_slots as (
    select distinct x.weekday, x.hour, x.teacher_id
      from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid))
  select count(*) filter (where o.id is null),
         count(*) filter (where n.weekday is null)
    into v_added, v_removed
    from public.priority_slots o
    full join new_slots n on n.weekday = o.weekday and n.hour = o.hour and n.teacher_id = o.teacher_id;

  if v_added = 0 and v_removed = 0 then
    return jsonb_build_object('changed', false, 'added', 0, 'removed', 0, 'modified', 0);
  end if;

  -- 明細：逐格列出「新增 / 移除」的老師（一次儲存只產生一則通知）
  with new_slots as (
    select distinct x.weekday, x.hour, x.teacher_id
      from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)),
  diff as (
    select coalesce(n.weekday, o.weekday) as weekday, coalesce(n.hour, o.hour) as hour,
           coalesce(n.teacher_id, o.teacher_id) as teacher_id,
           case when o.id is null then '＋' else '－' end as op
      from public.priority_slots o
      full join new_slots n on n.weekday = o.weekday and n.hour = o.hour and n.teacher_id = o.teacher_id
     where o.id is null or n.weekday is null)
  select string_agg(lbl, '；' order by weekday, hour, tname) filter (where op = '＋'),
         string_agg(lbl, '；' order by weekday, hour, tname) filter (where op = '－')
    into v_add_txt, v_del_txt
    from (select d.weekday, d.hour, d.op, coalesce(t.name, '未知老師') as tname,
                 '週' || (array['日','一','二','三','四','五','六'])[d.weekday + 1] || ' '
                   || lpad(d.hour::text, 2, '0') || ':00 ' || d.op || coalesce(t.name, '未知老師') as lbl
            from diff d left join public.teachers t on t.id = d.teacher_id) q;
  v_detail := concat_ws(E'\n',
                case when v_add_txt is not null then '新增：' || v_add_txt end,
                case when v_del_txt is not null then '刪除：' || v_del_txt end);

  delete from public.priority_slots ps
   where not exists (select 1 from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
                      where x.weekday = ps.weekday and x.hour = ps.hour and x.teacher_id = ps.teacher_id);

  -- 只插入尚未存在的列（已存在的列不重複觸發上限檢查）
  insert into public.priority_slots (weekday, hour, room, teacher_id)
  select distinct x.weekday, x.hour, 'any', x.teacher_id
    from jsonb_to_recordset(p_slots) as x(weekday int, hour int, teacher_id uuid)
   where not exists (select 1 from public.priority_slots e
                      where e.weekday = x.weekday and e.hour = x.hour and e.teacher_id = x.teacher_id)
  on conflict (weekday, hour, teacher_id) do nothing;

  select coalesce(jsonb_agg(jsonb_build_object('weekday', weekday, 'hour', hour, 'teacher_id', teacher_id)
                            order by weekday, hour, created_at), '[]'::jsonb)
    into v_after from public.priority_slots;

  perform public._notify(
    'red', '規範更新', '優先時段設定已更新',
    v_detail,
    null, null,
    jsonb_build_object('event_type', 'priority_slots.update', 'added', v_added, 'removed', v_removed,
                       'detail', v_detail, 'slots_after', v_after));

  return jsonb_build_object('changed', true, 'added', v_added, 'removed', v_removed, 'modified', 0);
end;
$$;

NOTIFY pgrst, 'reload schema';
