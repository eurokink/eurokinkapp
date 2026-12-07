-- =====================================================================
-- EuroKink — « Multi-fetish » ne se combine jamais avec un autre style
-- * nettoyage des soirées existantes (on garde « multi » seul)
-- * garde-fou : toute insertion qui combinerait « multi » et un autre style est ramenée à « multi » seul
-- * badge Explorateur (et sa progression dans le passeport) : « multi » ne compte pas comme un style
-- =====================================================================

delete from public.event_event_types et
using public.event_types t
where t.id = et.type_id and t.slug <> 'multi'
  and exists (select 1 from public.event_event_types m join public.event_types mt on mt.id = m.type_id
              where m.event_id = et.event_id and mt.slug = 'multi');

create or replace function public.event_types_multi_exclusive()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_multi smallint := (select id from public.event_types where slug = 'multi');
begin
  if new.type_id = v_multi then
    delete from public.event_event_types where event_id = new.event_id and type_id <> v_multi;
  elsif exists (select 1 from public.event_event_types where event_id = new.event_id and type_id = v_multi) then
    return null;  -- la soirée est déjà « multi » : on ignore l'autre style
  end if;
  return new;
end $$;
revoke execute on function public.event_types_multi_exclusive() from public, anon, authenticated;

drop trigger if exists event_types_multi_exclusive on public.event_event_types;
create trigger event_types_multi_exclusive before insert on public.event_event_types
  for each row execute function public.event_types_multi_exclusive();

do $$ declare f text; d text; o text; begin
  foreach f in array array['award_badges(uuid)', 'passport(uuid)'] loop
    d := pg_get_functiondef(('public.' || f)::regprocedure); o := d;
    d := regexp_replace(d, 'count\(distinct et\.type_id\)',
           'count(distinct et.type_id) filter (where et.type_id is distinct from (select xt.id from public.event_types xt where xt.slug = ''multi''))', 'g');
    if d = o then raise exception 'patch introuvable : %', f; end if;
    execute d;
  end loop;
end $$;
