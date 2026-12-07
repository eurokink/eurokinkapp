-- Soirées en journée entière : toujours de minuit à 23h59, heure du lieu (évite le décalage d'une heure à Londres, Dublin, Lisbonne…)
create or replace function public.events_allday_local() returns trigger language plpgsql set search_path = public as $f$
declare v_tz text; d1 date; d2 date;
begin
  if not new.all_day or new.starts_at is null then return new; end if;
  select coalesce(c.timezone, 'Europe/Paris') into v_tz from venues v left join countries c on c.code = v.country where v.id = new.venue_id;
  v_tz := coalesce(v_tz, 'Europe/Paris');
  d1 := ((new.starts_at at time zone 'UTC') + interval '3 hours')::date;
  d2 := greatest(d1, coalesce((new.ends_at at time zone 'UTC')::date, d1));
  new.starts_at := (d1::timestamp) at time zone v_tz;
  new.ends_at := (d2::timestamp + interval '23 hours 59 minutes') at time zone v_tz;
  return new;
end $f$;
revoke execute on function public.events_allday_local() from public, anon, authenticated;
drop trigger if exists events_allday_local on public.events;
create trigger events_allday_local before insert or update of starts_at, ends_at, all_day, venue_id on public.events
  for each row execute function public.events_allday_local();
