-- Agenda public (pages statiques eurokink.eu/agenda) : uniquement des infos déjà publiques chez les organisateurs, ni photos ni membres.
create or replace function public.public_agenda()
returns jsonb language sql stable security definer set search_path = public as $f$
  select coalesce(jsonb_agg(x order by x->>'starts_at'), '[]'::jsonb) from (
    select jsonb_build_object('id', e.id, 'title', e.title, 'starts_at', e.starts_at, 'ends_at', e.ends_at, 'all_day', e.all_day,
      'price', e.price, 'price_kind', e.price_kind, 'currency', e.currency, 'venue', v.name, 'city', v.city, 'country', v.country,
      'org', o.name, 'types', (select coalesce(jsonb_agg(t.slug order by t.slug), '[]'::jsonb) from event_event_types et join event_types t on t.id = et.type_id where et.event_id = e.id)) x
    from events e join venues v on v.id = e.venue_id left join organizers o on o.id = e.organizer_id
    where e.status = 'published' and e.ends_at > now() and v.city is not null
  ) s
$f$;
revoke execute on function public.public_agenda() from public;
grant execute on function public.public_agenda() to anon, authenticated;
