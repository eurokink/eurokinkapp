-- =====================================================================
-- EuroKink — sécurité et performance (audit du 7 décembre 2026)
-- * fonctions de déclencheur : plus appelables directement par l'API
-- * chemin de recherche fixé sur 6 fonctions utilitaires
-- * règles d'accès : auth.uid() évalué une seule fois par requête, plus une fois par ligne
-- * règles « admin » en doublon sur la lecture : scindées en ajout / modification / suppression
-- =====================================================================

revoke execute on function public.events_fill_org_country()    from public, anon, authenticated;
revoke execute on function public.org_members_protect_owner()  from public, anon, authenticated;
revoke execute on function public.profiles_official_org()      from public, anon, authenticated;
revoke execute on function public.profiles_protect_owner()     from public, anon, authenticated;

alter function public.assert_not_owner(uuid) set search_path = public;
alter function public.fold_name(text)        set search_path = public;
alter function public.is_owner()             set search_path = public;
alter function public.org_key(text)          set search_path = public;
alter function public.owner_id()             set search_path = public;
alter function public.system_id()            set search_path = public;

-- auth.uid() / auth.role() / auth.jwt() → (select …) dans toutes les règles d'accès du schéma public
do $$ declare r record; q text; c text; begin
  for r in select tablename, policyname, cmd, qual, with_check from pg_policies
           where schemaname = 'public' and (coalesce(qual, '') ~ 'auth\.(uid|role|jwt)\(\)' or coalesce(with_check, '') ~ 'auth\.(uid|role|jwt)\(\)') loop
    q := regexp_replace(r.qual,       '(?<!SELECT )auth\.(uid|role|jwt)\(\)', '(SELECT auth.\1())', 'g');
    c := regexp_replace(r.with_check, '(?<!SELECT )auth\.(uid|role|jwt)\(\)', '(SELECT auth.\1())', 'g');
    if q is not null and c is not null then
      execute format('alter policy %I on public.%I using (%s) with check (%s)', r.policyname, r.tablename, q, c);
    elsif q is not null then
      execute format('alter policy %I on public.%I using (%s)', r.policyname, r.tablename, q);
    elsif c is not null then
      execute format('alter policy %I on public.%I with check (%s)', r.policyname, r.tablename, c);
    end if;
  end loop;
end $$;

-- Règle « admin » (FOR ALL) + règle de lecture qui couvre déjà les admins → la règle admin ne garde que l'écriture
do $$ declare r record; roles text; begin
  for r in select p.tablename, p.policyname, p.qual, p.with_check, p.roles from pg_policies p
           where p.schemaname = 'public' and p.cmd = 'ALL'
             and (p.tablename, p.policyname) in (values ('app_settings','settings_admin'), ('badges','badges_admin'), ('countries','countries_admin'),
                                                       ('event_types','types_admin'), ('organizer_members','org_members_admin'),
                                                       ('event_event_types','event_types_link_write')) loop
    select string_agg(case when x = 'public' then 'public' else quote_ident(x) end, ', ') into roles from unnest(r.roles) x;
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
    execute format('create policy %I on public.%I for insert to %s with check (%s)', r.policyname || '_ins', r.tablename, roles, r.with_check);
    execute format('create policy %I on public.%I for update to %s using (%s) with check (%s)', r.policyname || '_upd', r.tablename, roles, r.qual, r.with_check);
    execute format('create policy %I on public.%I for delete to %s using (%s)', r.policyname || '_del', r.tablename, roles, r.qual);
  end loop;
end $$;
