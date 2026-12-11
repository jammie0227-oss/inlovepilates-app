-- =============================================================================
-- InLove Pilates — 0013 價目表設定（管理員於「規範」頁調整，全館顯示為參考價格）
--   studio_settings key = 'pricing'，value = { "1v1": {trial,p10,p20}, "1v2": {trial,p10,p20} }
-- =============================================================================
create or replace function public.rpc_save_pricing(p_pricing jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor public.teachers := public._require_actor();
  k text;
  f text;
begin
  if v_actor.role <> 'admin' then
    raise exception '僅管理員可更新價目表' using errcode = '42501';
  end if;
  if p_pricing is null or jsonb_typeof(p_pricing) <> 'object' then
    raise exception '價目表格式不正確' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
  end if;
  foreach k in array array['1v1', '1v2'] loop
    foreach f in array array['trial', 'p10', 'p20'] loop
      if jsonb_typeof(p_pricing -> k -> f) is distinct from 'number'
         or (p_pricing -> k ->> f)::numeric < 0 or (p_pricing -> k ->> f)::numeric <> trunc((p_pricing -> k ->> f)::numeric) then
        raise exception '價格必須為大於等於 0 的整數' using errcode = 'P0001', detail = 'INVALID_ARGUMENT';
      end if;
    end loop;
  end loop;

  insert into public.studio_settings (key, value)
  values ('pricing', jsonb_build_object(
    '1v1', jsonb_build_object('trial', p_pricing->'1v1'->'trial', 'p10', p_pricing->'1v1'->'p10', 'p20', p_pricing->'1v1'->'p20'),
    '1v2', jsonb_build_object('trial', p_pricing->'1v2'->'trial', 'p10', p_pricing->'1v2'->'p10', 'p20', p_pricing->'1v2'->'p20')))
  on conflict (key) do update set value = excluded.value;

  return jsonb_build_object('changed', true);
end;
$$;

revoke all on function public.rpc_save_pricing(jsonb) from public, anon;
grant execute on function public.rpc_save_pricing(jsonb) to authenticated;

NOTIFY pgrst, 'reload schema';
