-- Message de bonne année envoyé automatiquement à tous les membres le 1er janvier à 00h05 (heure de Paris), chaque année.
create or replace function public.newyear_text(p_lang text, p_pseudo text, p_year int)
returns text language sql immutable set search_path = public as $f$
select case coalesce(p_lang, 'fr')
when 'en' then format($t$Happy New Year %s, %s! 🥂🖤

Midnight has struck: good manners off, bad intentions on. Our resolutions for you, way more fun to keep than the gym:

🔥 Say yes to your cravings more often than to your boss.
😈 Wear the outfit that makes guys turn around, and leave the rest at the cloakroom.
🔒 Let go, or take the reins: everyone has a role, as long as everyone comes back for more.
🌍 Explore new parties, new cities and new bodies.
💦 Sweat more at parties than at the gym.

We wish you a hot, intense, no-taboo year, full of encounters that leave marks (the good kind). May your nights be long and your mornings after forgiving!

All of %s’s parties are already waiting in the app. Gear up, go out!

The EuroKink team$t$, p_year, p_pseudo, p_year)
when 'de' then format($t$Frohes neues Jahr %s, %s! 🥂🖤

Mitternacht ist durch: gute Manieren aus, schlechte Absichten an. Unsere Vorsätze für dich, viel schöner als das Fitnessstudio:

🔥 Öfter Ja zu deiner Lust sagen als zu deinem Chef.
😈 Das Outfit tragen, nach dem sich die Kerle umdrehen, und den Rest an der Garderobe lassen.
🔒 Loslassen oder die Zügel in die Hand nehmen: Jeder hat seine Rolle, Hauptsache, alle wollen mehr.
🌍 Neue Partys, neue Städte und neue Körper entdecken.
💦 Auf Partys mehr schwitzen als im Fitnessstudio.

Wir wünschen dir ein heißes, intensives Jahr ohne Tabus, voller Begegnungen, die Spuren hinterlassen (die guten). Mögen deine Nächte lang und deine Morgen danach gnädig sein!

Alle Partys %s warten schon in der App. Gear up, go out!

Das EuroKink-Team$t$, p_year, p_pseudo, p_year)
else format($t$Bonne année %s, %s ! 🥂🖤

Minuit a sonné : on range les bonnes manières et on sort les mauvaises intentions. Nos résolutions pour toi, bien plus agréables à tenir que la salle de sport :

🔥 Dire oui à tes envies plus souvent qu’à ton patron.
😈 Mettre ta tenue préférée, celle qui fait se retourner les mecs, et laisser le reste au vestiaire.
🔒 Lâcher prise, ou tenir les rênes : chacun son rôle, du moment que tout le monde en redemande.
🌍 Explorer de nouvelles soirées, de nouvelles villes et de nouveaux corps.
💦 Transpirer plus en soirée qu’à la salle.

On te souhaite une année chaude, intense, sans tabou, et pleine de rencontres qui laissent des traces (les bonnes). Que tes nuits soient longues et tes lendemains indulgents !

Les soirées de %s t’attendent déjà dans l’appli. Gear up, go out!

L’équipe EuroKink$t$, p_year, p_pseudo, p_year)
end $f$;

create or replace function public.send_newyear()
returns int language plpgsql security definer set search_path = public as $f$
declare v_sys uuid := public.system_id(); v_year int := extract(year from now() at time zone 'Europe/Paris')::int;
  v_start timestamptz := make_timestamptz(v_year, 1, 1, 0, 0, 0, 'Europe/Paris'); p record; v_conv uuid; v_body text; n int := 0;
begin
  for p in select id, pseudo, lang from profiles where id <> v_sys loop
    select id into v_conv from conversations where user_a = least(v_sys, p.id) and user_b = greatest(v_sys, p.id);
    if v_conv is null then
      insert into conversations (user_a, user_b, created_by, status, accepted_at)
      values (least(v_sys, p.id), greatest(v_sys, p.id), v_sys, 'active', now()) returning id into v_conv;
    elsif exists (select 1 from messages where conversation_id = v_conv and sender_id = v_sys and created_at >= v_start
                  and (body like 'Bonne année%' or body like 'Happy New Year%' or body like 'Frohes neues Jahr%')) then
      continue; -- déjà envoyé cette année
    end if;
    v_body := public.newyear_text(p.lang, p.pseudo, v_year);
    insert into messages (conversation_id, sender_id, body) values (v_conv, v_sys, v_body);
    update conversations set status = 'active', last_message_at = now(), last_sender = v_sys, last_preview = left(v_body, 140),
      a_read_at = case when user_a = v_sys then now() else a_read_at end, b_read_at = case when user_b = v_sys then now() else b_read_at end,
      a_hidden_at = null, b_hidden_at = null
     where id = v_conv;
    n := n + 1;
  end loop;
  return n;
end $f$;
revoke execute on function public.send_newyear() from public, anon, authenticated;

-- 00h05 à Paris le 1er janvier = 23h05 UTC le 31 décembre (heure d'hiver)
select cron.schedule('eurokink-bonne-annee', '5 23 31 12 *', 'select public.send_newyear()');
