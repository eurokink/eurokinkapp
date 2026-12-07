-- =====================================================================
-- EuroKink — validation de présence plus tolérante
-- * marge pour l'imprécision du GPS (envoyée par le téléphone, plafonnée)
-- * lieu sans adresse (point au centre-ville) : rayon élargi
-- * validation possible jusqu'à 2 h après la fin, avec un résultat « ended » distinct
-- =====================================================================

insert into public.app_settings (key, value, description) values
  ('checkin_late_minutes',    '120',  'Minutes après la fin de la soirée pendant lesquelles la validation reste possible'),
  ('checkin_approx_radius_m', '3000', 'Distance maximale (m) quand le lieu exact est inconnu (pas d''adresse : point au centre-ville)'),
  ('checkin_max_accuracy_m',  '500',  'Marge maximale (m) ajoutée pour l''imprécision du GPS du téléphone')
on conflict (key) do nothing;

drop function if exists public.check_in(uuid, double precision, double precision);

create function public.check_in(p_event uuid, p_lat double precision, p_lon double precision,
                                p_acc double precision default null)
returns table(result text, distance_m integer, new_badges text[])
language plpgsql security definer set search_path = public as $$
declare
  v_user     uuid := auth.uid();
  v_event    record;
  v_dist     double precision;
  v_allowed  double precision;
  v_radius   integer := public.setting_int('checkin_radius_m', 300);
  v_early    integer := public.setting_int('checkin_early_minutes', 60);
  v_late     integer := public.setting_int('checkin_late_minutes', 120);
  v_approx_r integer := public.setting_int('checkin_approx_radius_m', 3000);
  v_max_acc  integer := public.setting_int('checkin_max_accuracy_m', 500);
  v_inserted integer;
  v_badges   text[];
begin perform public.assert_not_suspended();
  if v_user is null then
    raise exception 'Connexion requise';
  end if;

  select e.status, e.starts_at, coalesce(e.ends_at, e.starts_at + interval '6 hours') as ends_at,
         v.latitude, v.longitude, (v.address is null or btrim(v.address) = '') as approx
    into v_event
  from public.events e join public.venues v on v.id = e.venue_id where e.id = p_event;

  if not found or v_event.status <> 'published' then
    raise exception 'Soirée introuvable';
  end if;
  if now() < v_event.starts_at - make_interval(mins => v_early) then
    return query select 'outside_time_window'::text, null::integer, '{}'::text[];
    return;
  end if;
  if now() > v_event.ends_at + make_interval(mins => v_late) then
    return query select 'ended'::text, null::integer, '{}'::text[];
    return;
  end if;

  v_dist := public.distance_m(p_lat, p_lon, v_event.latitude, v_event.longitude);
  v_allowed := (case when v_event.approx then greatest(v_approx_r, v_radius) else v_radius end)
               + least(greatest(coalesce(p_acc, 0), 0), v_max_acc);
  if v_dist > v_allowed then
    return query select 'too_far'::text, round(v_dist)::integer, '{}'::text[];
    return;
  end if;

  insert into public.checkins (user_id, event_id) values (v_user, p_event) on conflict do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return query select 'already_validated'::text, round(v_dist)::integer, '{}'::text[];
    return;
  end if;

  select coalesce(array_agg(b), '{}') into v_badges from public.award_badges(v_user) b;
  return query select 'validated'::text, round(v_dist)::integer, v_badges;
end $$;

revoke execute on function public.check_in(uuid, double precision, double precision, double precision) from public, anon;
grant  execute on function public.check_in(uuid, double precision, double precision, double precision) to authenticated;
