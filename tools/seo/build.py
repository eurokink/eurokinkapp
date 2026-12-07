#!/usr/bin/env python3
"""Agenda public d'EuroKink : pages HTML statiques, lisibles par Google, en français, anglais et allemand.
Usage : python3 tools/seo/build.py events.json DOSSIER_SORTIE
events.json : liste des soirées publiées à venir (champs : id, title, starts_at, ends_at, all_day, price, price_kind,
currency, venue, city, country, org, types)."""
import json, sys, os, re, html, unicodedata
from datetime import datetime, date
from zoneinfo import ZoneInfo

SITE = 'https://eurokink.eu'
TZ = {'GB': 'Europe/London', 'IE': 'Europe/Dublin', 'PT': 'Europe/Lisbon', 'FI': 'Europe/Helsinki', 'GR': 'Europe/Athens', 'RO': 'Europe/Bucharest', 'BG': 'Europe/Sofia'}
CITY = {  # nom en base (fr) -> (en, de)
    'Londres': ('London', 'London'), 'Cologne': ('Cologne', 'Köln'), 'Anvers': ('Antwerp', 'Antwerpen'), 'Barcelone': ('Barcelona', 'Barcelona'),
    'Varsovie': ('Warsaw', 'Warschau'), 'Vienne': ('Vienna', 'Wien'), 'Naples': ('Naples', 'Neapel'), 'Rome': ('Rome', 'Rom'), 'Palerme': ('Palermo', 'Palermo'),
    'Milan': ('Milan', 'Mailand'), 'Munich': ('Munich', 'München'), 'Bruxelles': ('Brussels', 'Brüssel'), 'Genève': ('Geneva', 'Genf'), 'Copenhague': ('Copenhagen', 'Kopenhagen'),
    'Prague': ('Prague', 'Prag'), 'Lisbonne': ('Lisbon', 'Lissabon'), 'Athènes': ('Athens', 'Athen'), 'Nice': ('Nice', 'Nizza'), 'Zurich': ('Zurich', 'Zürich')}
COUNTRY = {'FR': ('France', 'France', 'Frankreich'), 'DE': ('Allemagne', 'Germany', 'Deutschland'), 'GB': ('Royaume-Uni', 'United Kingdom', 'Großbritannien'),
    'IT': ('Italie', 'Italy', 'Italien'), 'ES': ('Espagne', 'Spain', 'Spanien'), 'BE': ('Belgique', 'Belgium', 'Belgien'), 'NL': ('Pays-Bas', 'Netherlands', 'Niederlande'),
    'PL': ('Pologne', 'Poland', 'Polen'), 'AT': ('Autriche', 'Austria', 'Österreich'), 'IE': ('Irlande', 'Ireland', 'Irland'), 'CH': ('Suisse', 'Switzerland', 'Schweiz'),
    'PT': ('Portugal', 'Portugal', 'Portugal'), 'CZ': ('Tchéquie', 'Czechia', 'Tschechien'), 'DK': ('Danemark', 'Denmark', 'Dänemark'), 'SE': ('Suède', 'Sweden', 'Schweden')}
TYPES = {'leather': ('Cuir', 'Leather', 'Leder'), 'rubber': ('Rubber', 'Rubber', 'Rubber'), 'sportswear': ('Sportswear', 'Sportswear', 'Sportswear'),
    'sneaker': ('Sneakers', 'Sneakers', 'Sneakers'), 'puppy': ('Puppy', 'Puppy', 'Puppy'), 'skin-lads': ('Skin/Lads', 'Skin/Lads', 'Skin/Lads'),
    'multi': ('Multi-fetish', 'Multi-fetish', 'Multi-Fetisch'), 'uniform': ('Uniforme', 'Uniform', 'Uniform'), 'workwear': ('Workwear', 'Workwear', 'Workwear'),
    'abdl': ('ABDL', 'ABDL', 'ABDL'), 'military': ('Militaire', 'Military', 'Militär'), 'gear': ('Gear', 'Gear', 'Gear'), 'bears': ('Bears', 'Bears', 'Bears')}
MONTHS = [['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'],
          ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
          ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember']]
DAYS = [['lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.', 'dim.'], ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], ['Mo.', 'Di.', 'Mi.', 'Do.', 'Fr.', 'Sa.', 'So.']]
L = {
 'fr': dict(i=0, base='/agenda/', html='fr', title='Agenda des soirées fetish gay en Europe', city_title='Soirées fetish gay à {c}',
   intro='Toutes les soirées fetish gay d’Europe au même endroit : cuir, rubber, sportswear, puppy, skin, uniforme et bien plus. Mis à jour chaque jour.',
   city_intro='Les prochaines soirées fetish gay à {c} ({n}), mises à jour chaque jour.', cities='Par ville', all='Toute l’Europe',
   details='Détails dans l’appli', by='par', free='Gratuit', fromp='dès {p}', open='Ouvrir l’appli',
   cta_t='Toutes les infos dans l’appli gratuite', cta_p='Dress code, billets, vestiaire, alertes avant chaque soirée et les membres qui y vont : rejoins la communauté EuroKink, gratuite et sans pub.',
   cta_b='Créer mon compte gratuit', soon='Bientôt sur Google Play', adult='Réservé aux adultes (18 ans et plus).', contact='Contact', upd='Mis à jour le {d}',
   n_ev='{n} soirée|{n} soirées', allday='Toute la journée', more='Voir toute l’Europe'),
 'en': dict(i=1, base='/en/agenda/', html='en', title='Gay fetish party calendar for Europe', city_title='Gay fetish parties in {c}',
   intro='All the gay fetish parties in Europe in one place: leather, rubber, sportswear, puppy, skin, uniform and more. Updated every day.',
   city_intro='The next gay fetish parties in {c} ({n}), updated every day.', cities='By city', all='All of Europe',
   details='Details in the app', by='by', free='Free', fromp='from {p}', open='Open the app',
   cta_t='All the details in the free app', cta_p='Dress code, tickets, cloakroom, alerts before each party and the members going: join the EuroKink community, free and ad-free.',
   cta_b='Create my free account', soon='Coming soon on Google Play', adult='Adults only (18+).', contact='Contact', upd='Updated {d}',
   n_ev='{n} party|{n} parties', allday='All day', more='See all of Europe'),
 'de': dict(i=2, base='/de/agenda/', html='de', title='Kalender der schwulen Fetisch-Partys in Europa', city_title='Schwule Fetisch-Partys in {c}',
   intro='Alle schwulen Fetisch-Partys Europas an einem Ort: Leder, Rubber, Sportswear, Puppy, Skin, Uniform und mehr. Täglich aktualisiert.',
   city_intro='Die nächsten schwulen Fetisch-Partys in {c} ({n}), täglich aktualisiert.', cities='Nach Stadt', all='Ganz Europa',
   details='Details in der App', by='von', free='Kostenlos', fromp='ab {p}', open='App öffnen',
   cta_t='Alle Infos in der kostenlosen App', cta_p='Dresscode, Tickets, Garderobe, Erinnerungen vor jeder Party und wer hingeht: werde Teil der EuroKink-Community, kostenlos und werbefrei.',
   cta_b='Kostenloses Konto erstellen', soon='Bald bei Google Play', adult='Nur für Erwachsene (ab 18).', contact='Kontakt', upd='Aktualisiert am {d}',
   n_ev='{n} Party|{n} Partys', allday='Ganztägig', more='Ganz Europa ansehen')}
CUR = {'EUR': '€', 'GBP': '£', 'PLN': 'zł', 'CHF': 'CHF', 'CZK': 'Kč', 'DKK': 'kr', 'SEK': 'kr'}
e_ = html.escape

def slug(s):
    s = unicodedata.normalize('NFKD', s).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]+', '-', s).strip('-')
def cname(c, lang): return c if lang == 'fr' else (CITY.get(c, (c, c))[L[lang]['i'] - 1])
def plural(tpl, n): one, many = tpl.split('|'); return (one if n == 1 else many).format(n=n)
def price(ev, lang):
    k, p, cur = ev.get('price_kind'), ev.get('price'), CUR.get(ev.get('currency') or 'EUR', ev.get('currency'))
    if k == 'free' or (k == 'fixed' and p == 0): return L[lang]['free']
    if p in (None, 0) or k == 'unknown': return ''
    amount = f"{p:g} {cur}" if lang != 'en' else (f"{cur}{p:g}" if cur in '€£' else f"{p:g} {cur}")
    return L[lang]['fromp'].format(p=amount) if k == 'from' else amount
def local(ev, key):
    tz = ZoneInfo(TZ.get(ev['country'], 'Europe/Paris'))
    return datetime.fromisoformat(ev[key]).astimezone(tz)
def when(ev, lang):
    i = L[lang]['i']; s, en = local(ev, 'starts_at'), local(ev, 'ends_at')
    d = lambda x: (f"{DAYS[i][x.weekday()]} {x.day} {MONTHS[i][x.month-1]}" if lang != 'de' else f"{DAYS[i][x.weekday()]} {x.day}. {MONTHS[i][x.month-1]}")
    if s.date() != en.date() and (en - s).total_seconds() > 86400 * 0.75 or ev.get('all_day') and s.date() != en.date():
        return f"{d(s)} → {d(en)}"
    if ev.get('all_day'): return f"{d(s)} · {L[lang]['allday']}"
    return f"{d(s)} · {s:%H:%M}"

LOGO = ('<svg viewBox="0 0 120 120" width="34" height="34" aria-hidden="true"><g fill="#BDBDBD">' +
        ''.join(f'<circle cx="{60+46*__import__("math").cos(a/12*6.2832):.1f}" cy="{60+46*__import__("math").sin(a/12*6.2832):.1f}" r="5"/>' for a in range(12)) +
        '</g><g fill="#D0142C"><rect x="38" y="32" width="15" height="56"/><polygon points="53,54 72,32 89,32 62,65"/><polygon points="58,60 68,50 90,88 73,88"/></g></svg>')
CSS = """@font-face{font-family:Inter;font-weight:400;font-display:swap;src:url(/fonts/Inter-Regular.woff) format('woff')}
@font-face{font-family:Inter;font-weight:700;font-display:swap;src:url(/fonts/Inter-Bold.woff) format('woff')}
@font-face{font-family:'Inter Display';font-weight:900;font-display:swap;src:url(/fonts/InterDisplay-Black.woff) format('woff')}
*{box-sizing:border-box}body{margin:0;background:#0E0E0E;color:#EDEDED;font:15px/1.5 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}.wrap{max-width:760px;margin:0 auto;padding:0 18px}
header{display:flex;align-items:center;justify-content:space-between;padding:16px 0}.brand{display:flex;align-items:center;gap:8px;text-decoration:none;font:900 21px 'Inter Display',Inter,sans-serif;letter-spacing:-.3px}.brand span{color:#9A9A9A}
.btn{display:inline-block;background:#D0142C;color:#fff;text-decoration:none;font-weight:700;border-radius:12px;padding:10px 16px;font-size:14px}
.langs{display:flex;gap:6px;font-size:13px}.langs a{color:#9A9A9A;text-decoration:none;padding:4px 6px;border-radius:6px}.langs a.on{color:#fff;background:#202020}
h1{font:900 30px/1.15 'Inter Display',Inter,sans-serif;letter-spacing:-.5px;margin:10px 0 8px}.intro{color:#9A9A9A;margin:0 0 18px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 24px}.chips a{font-size:13px;text-decoration:none;background:#181818;border:1px solid #2A2A2A;border-radius:999px;padding:6px 12px}
.chips a b{color:#FF5A6A;font-weight:700;margin-left:4px}.chips a.on{background:#D0142C;border-color:#D0142C}.chips a.on b{color:#fff}
h2{font-size:13px;letter-spacing:1.2px;text-transform:uppercase;color:#9A9A9A;margin:26px 0 10px}
.ev{display:flex;gap:14px;background:#181818;border:1px solid #2A2A2A;border-radius:16px;padding:14px;margin:0 0 10px;text-decoration:none}
.ev:hover{border-color:#D0142C}.d{flex:none;width:52px;text-align:center;background:#2A0B10;border-radius:12px;padding:8px 0;align-self:flex-start}
.d b{display:block;font:900 22px/1 'Inter Display',Inter,sans-serif;color:#fff}.d small{font-size:11px;text-transform:uppercase;color:#FF5A6A;font-weight:700}
.ev h3{margin:0 0 2px;font-size:16px;line-height:1.3}.m{color:#9A9A9A;font-size:13px}.t{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;align-items:center}
.t span{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;background:#2A0B10;color:#FF5A6A;border-radius:6px;padding:3px 7px}
.t .p{background:none;color:#EDEDED;text-transform:none;letter-spacing:0;font-size:13px}.go{color:#FF5A6A;font-size:13px;font-weight:700;margin-top:8px;display:block}
.cta{background:linear-gradient(135deg,#2A0B10,#181818);border:1px solid #3a1a20;border-radius:20px;padding:22px;margin:30px 0;text-align:center}
.cta h2{all:unset;display:block;font:900 22px/1.2 'Inter Display',Inter,sans-serif;margin-bottom:8px}.cta p{color:#bbb;margin:0 0 16px}.cta small{display:block;color:#9A9A9A;margin-top:12px}
footer{color:#777;font-size:12px;padding:20px 0 40px;border-top:1px solid #222;margin-top:20px}footer a{color:#9A9A9A}"""

def page(lang, title, h1, intro, events, cities, city_slug, alt, upd, canonical):
    T = L[lang]; i = T['i']; out = []
    month = None
    for ev in events:
        s = local(ev, 'starts_at'); key = (s.year, s.month)
        if key != month:
            month = key; out.append(f"<h2>{MONTHS[i][s.month-1].capitalize()} {s.year}</h2>")
        tags = ''.join(f"<span>{e_(TYPES.get(t, (t, t, t))[i])}</span>" for t in (ev.get('types') or [])[:4])
        pr = price(ev, lang)
        place = ', '.join(x for x in [ev.get('venue') if ev.get('venue') and ev.get('venue') != ev['city'] and not ev['venue'].lower().startswith(('lieu', 'several', 'various')) and '(' not in ev['venue'] else '', cname(ev['city'], lang)] if x)
        out.append(f"""<a class="ev" href="{SITE}/#/soiree/{ev['id']}"><div class="d"><small>{MONTHS[i][s.month-1][:3]}</small><b>{s.day}</b></div><div>
<h3>{e_(ev['title'])}</h3><div class="m">{e_(when(ev, lang))} · {e_(place)}</div><div class="m">{T['by']} {e_(ev.get('org') or '')}</div>
<div class="t">{tags}{f'<span class="p">{e_(pr)}</span>' if pr else ''}</div><span class="go">{T['details']} →</span></div></a>""")
    chips = [f'<a href="{T["base"]}"{" class=on" if not city_slug else ""}>{T["all"]}</a>'] + [
        f'<a href="{T["base"]}{sl}/"{" class=on" if sl == city_slug else ""}>{e_(nm)}<b>{n}</b></a>' for nm, sl, n in cities]
    ld = [{'@context': 'https://schema.org', '@type': 'Event', 'name': ev['title'], 'startDate': ev['starts_at'], 'endDate': ev['ends_at'],
           'eventStatus': 'https://schema.org/EventScheduled', 'eventAttendanceMode': 'https://schema.org/OfflineEventAttendanceMode',
           'location': {'@type': 'Place', 'name': ev.get('venue') or ev['city'], 'address': {'@type': 'PostalAddress', 'addressLocality': cname(ev['city'], lang), 'addressCountry': ev['country']}},
           'organizer': {'@type': 'Organization', 'name': ev.get('org') or ''}, 'url': f"{SITE}/#/soiree/{ev['id']}",
           **({'offers': {'@type': 'Offer', 'price': ev['price'], 'priceCurrency': ev.get('currency') or 'EUR', 'url': f"{SITE}/#/soiree/{ev['id']}"}} if ev.get('price') else {})} for ev in events[:40]]
    hl = ''.join(f'<link rel="alternate" hreflang="{k}" href="{SITE}{v}">' for k, v in alt.items()) + f'<link rel="alternate" hreflang="x-default" href="{SITE}{alt["en"]}">'
    langs = ''.join(f'<a href="{v}"{" class=on" if k == lang else ""} hreflang="{k}">{k.upper()}</a>' for k, v in alt.items())
    return f"""<!doctype html><html lang="{T['html']}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{e_(title)} | EuroKink</title><meta name="description" content="{e_(intro)}"><meta name="rating" content="adult">
<link rel="canonical" href="{SITE}{canonical}">{hl}<link rel="icon" href="/icons/favicon.svg"><meta name="theme-color" content="#0E0E0E">
<meta property="og:title" content="{e_(title)}"><meta property="og:description" content="{e_(intro)}"><meta property="og:image" content="{SITE}/icons/og-image.png"><meta property="og:url" content="{SITE}{canonical}">
<style>{CSS}</style><script type="application/ld+json">{json.dumps(ld, ensure_ascii=False)}</script></head><body><div class="wrap">
<header><a class="brand" href="{SITE}/">{LOGO}<div><span>EURO</span>KINK</div></a><div class="langs">{langs}</div></header>
<h1>{e_(h1)}</h1><p class="intro">{e_(intro)}</p><nav class="chips" aria-label="{T['cities']}">{''.join(chips)}</nav>
{''.join(out)}
<section class="cta"><h2>{T['cta_t']}</h2><p>{T['cta_p']}</p><a class="btn" href="{SITE}/">{T['cta_b']}</a><small>{T['soon']}</small></section>
<footer>{T['adult']} {T['upd'].format(d=upd)} · {T['contact']} : <a href="mailto:contact@eurokink.eu">contact@eurokink.eu</a> · <a href="{SITE}/">eurokink.eu</a></footer>
</div></body></html>"""

def build(events, outdir):
    today = date.today()
    events = sorted(events, key=lambda e: e['starts_at'])
    by_city = {}
    for ev in events: by_city.setdefault(ev['city'], []).append(ev)
    urls = []
    for lang, T in L.items():
        cities = sorted(((cname(c, lang), slug(cname(c, lang)), len(v)) for c, v in by_city.items()), key=lambda x: (-x[2], x[0]))
        upd = today.strftime('%d/%m/%Y') if lang != 'en' else today.strftime('%d %b %Y')
        alt = {k: L[k]['base'] for k in L}
        p = os.path.join(outdir, T['base'].strip('/')); os.makedirs(p, exist_ok=True)
        open(os.path.join(p, 'index.html'), 'w').write(page(lang, T['title'], T['title'], T['intro'], events, cities, None, alt, upd, T['base']))
        urls.append(T['base'])
        for c, evs in by_city.items():
            nm = cname(c, lang); sl = slug(nm)
            alt = {k: f"{L[k]['base']}{slug(cname(c, k))}/" for k in L}
            os.makedirs(os.path.join(p, sl), exist_ok=True)
            t = T['city_title'].format(c=nm)
            open(os.path.join(p, sl, 'index.html'), 'w').write(page(lang, t, t, T['city_intro'].format(c=nm, n=plural(T['n_ev'], len(evs))), evs, cities, sl, alt, upd, f"{T['base']}{sl}/"))
            urls.append(f"{T['base']}{sl}/")
    sm = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          f'  <url><loc>{SITE}/</loc><lastmod>{today}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>']
    sm += [f'  <url><loc>{SITE}{u}</loc><lastmod>{today}</lastmod><changefreq>daily</changefreq><priority>{0.9 if u.count("/") == 2 or u.count("/") == 3 and u.startswith(("/en/", "/de/")) else 0.7}</priority></url>' for u in urls]
    open(os.path.join(outdir, 'sitemap.xml'), 'w').write('\n'.join(sm + ['</urlset>']) + '\n')
    return urls

if __name__ == '__main__':
    urls = build(json.load(open(sys.argv[1])), sys.argv[2]); print(len(urls), 'pages')
