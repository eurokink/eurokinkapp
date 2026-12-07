// EuroKink — application (étape 2 : soirées et comptes dans Supabase)
import { EVENT_TYPES, CITIES, BADGES } from './data.js';
import * as sb from './supabase.js';
import { PAGES, CONTACT_EMAIL, LEGAL_UPDATED } from './legal.js';
import { mountMap, setEnabledCountries } from './map.js';
import { mountGame } from './game.js';
import { mountMemory } from './memory.js';
import { LANG, LOCALE, LANGS, setLang, startI18n, t } from './i18n.js';

const VERSION = '0.55.0';
const BRAND = 'EuroKink™';   // passer à ® une fois la marque déposée (INPI / EUIPO)
const COPYRIGHT_YEAR = 2026;
const STORE_KEY = 'ek.state.v1';
const CHECKIN_RADIUS_M = 300;
const CHECKIN_EARLY_MIN = 60;
const CHECKIN_LATE_MIN = 120;     // validation possible jusqu'à 2 h après la fin
const CHECKIN_MAX_ACCURACY_M = 500; // marge maximale pour l'imprécision du GPS

// ---------------------------------------------------------------------------
// État : réglages sur l'appareil + données du compte (synchronisées avec Supabase)
// ---------------------------------------------------------------------------
let EVENTS = [];            // soirées publiées à venir, chargées depuis Supabase
let eventsReady = false;
let eventsError = '';
let profile = null;         // profil du membre connecté
let userChecked = false;    // le profil a-t-il été chargé au démarrage ?
let serverPassport = null;  // progression des badges calculée par le serveur
let checkinInfo = [];       // présences validées : { id, city, country }
const EVENTS_CACHE = 'ek.events.v1';
const isUuid = (x) => /^[0-9a-f-]{36}$/i.test(String(x));
const imgSrc = (path) => (!path ? '' : /^https:\/\//i.test(path) ? path : sb.publicUrl('event-images', path));
const orgLogo = (o, cls = '') => (o && o.logo
  ? `<img class="org-logo ${cls}" src="${esc(imgSrc(o.logo))}" alt="" loading="lazy" referrerpolicy="no-referrer">`
  : `<span class="org-logo org-initial ${cls}">${esc(((o && o.name) || '?').charAt(0).toUpperCase())}</span>`);
const salesEnded = (e) => !!(e.salesCloseAt && new Date(e.salesCloseAt) <= new Date());
const heroImg = (e, zoom = false) => (e.image ? `<img class="hero-img" src="${esc(imgSrc(e.image))}" style="object-position:${e.imageX}% ${e.imageY}%" alt="" loading="lazy" referrerpolicy="no-referrer"${zoom ? ` data-act="img-view" data-src="${esc(imgSrc(e.image))}"` : ''} data-err="hero">` : '');
const loggedIn = () => !!(sb.getSession() && profile);
const defaults = {
  adult: false, pseudo: '', city: 'Nantes', visibility: 'everyone', invisible: false, neutralNotifs: true, testMode: false,
  remindersOn: true, reminderTiming: 'eve18', ticketAlertsOn: true, defaultRadius: 100,
  favorites: [], reminders: [], alerts: [], attending: [], checkins: []
};
let state = load();

function load() {
  let st;
  try { st = { ...defaults, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') }; } catch (e) { st = { ...defaults }; }
  // Les identifiants des anciennes soirées de démonstration (v0.1 à v0.3) ne sont plus valables
  ['favorites', 'reminders', 'alerts', 'attending'].forEach((k) => { st[k] = (st[k] || []).filter(isUuid); });
  st.checkins = (st.checkins || []).filter((c) => isUuid(c.id));
  return st;
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* stockage indisponible */ }
}
function toggleIn(list, id) {
  const has = state[list].includes(id);
  state[list] = has ? state[list].filter((x) => x !== id) : [...state[list], id];
  save();
  return !has;
}

// ---------------------------------------------------------------------------
// Outils
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const typeName = (slug) => (EVENT_TYPES.find((t) => t.slug === slug) || {}).name || slug;
const eventById = (id) => EVENTS.find((e) => e.id === id);
const cityObj = () => (state.cityLat != null && state.cityLon != null
  ? { name: state.city, lat: state.cityLat, lon: state.cityLon }
  : CITIES.find((c) => c.name === state.city) || CITIES.find((c) => c.name === 'Nantes'));
// Ville choisie dans « Autour de » sur l'écran Explorer (vide = ma ville)
const aroundObj = () => (filters.around && CITIES.find((c) => c.name === filters.around)) || cityObj();

function distanceKm(lat1, lon1, lat2, lon2) {
  const r = (d) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}
const kmFromMe = (e) => { const c = cityObj(); return distanceKm(c.lat, c.lon, e.venue.lat, e.venue.lon); };

const fmt = (opts) => new Intl.DateTimeFormat(LOCALE, opts);
const fDayLong = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
const fDayShort = fmt({ weekday: 'short' });
const fTime = fmt({ hour: '2-digit', minute: '2-digit' });
const fDate = fmt({ day: 'numeric', month: 'long' });
// Fuseau horaire du lieu d'une soirée (pays), pour afficher l'heure locale de la soirée
const COUNTRY_TZ = { GB: 'Europe/London', IE: 'Europe/Dublin', PT: 'Europe/Lisbon', IS: 'Atlantic/Reykjavik', FI: 'Europe/Helsinki', EE: 'Europe/Tallinn',
  LV: 'Europe/Riga', LT: 'Europe/Vilnius', GR: 'Europe/Athens', RO: 'Europe/Bucharest', BG: 'Europe/Sofia', CY: 'Asia/Nicosia', UA: 'Europe/Kyiv', TR: 'Europe/Istanbul' };
const evTz = (e) => (e && (COUNTRY_TZ[e.country] || COUNTRY_TZ[e.venue && e.venue.country])) || 'Europe/Paris';
const _fmtTz = {};
const fmtTz = (key, opts, tz) => {
  const k = `${key}|${tz || ''}`;
  if (!_fmtTz[k]) { try { _fmtTz[k] = new Intl.DateTimeFormat(LOCALE, tz ? { ...opts, timeZone: tz } : opts); } catch (err) { _fmtTz[k] = new Intl.DateTimeFormat(LOCALE, opts); } }
  return _fmtTz[k];
};
const dateKey = (iso, tz) => fmtTz('key', { year: 'numeric', month: '2-digit', day: '2-digit' }, tz).format(new Date(iso));
// Vrai quand l'heure du lieu n'est pas celle du téléphone
const otherZone = (iso, tz) => !!tz && fmtTz('t', { hour: '2-digit', minute: '2-digit' }, tz).format(new Date(iso)) !== fTime.format(new Date(iso));
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const dayLabel = (iso, tz) => cap(fmtTz('dl', { weekday: 'long', day: 'numeric', month: 'long' }, tz).format(new Date(iso)));
const dateLabel = (iso, tz) => fmtTz('d', { day: 'numeric', month: 'long' }, tz).format(new Date(iso));
const shortDay = (iso, tz) => fmtTz('ds', { weekday: 'short' }, tz).format(new Date(iso)).replace('.', '').toUpperCase();
const dayNum = (iso, tz) => Number(fmtTz('dn', { day: 'numeric' }, tz).format(new Date(iso)));
const MONTHS3 = { fr: ['JAN', 'FÉV', 'MAR', 'AVR', 'MAI', 'JUN', 'JUL', 'AOÛ', 'SEP', 'OCT', 'NOV', 'DÉC'],
  en: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
  de: ['JAN', 'FEB', 'MÄR', 'APR', 'MAI', 'JUN', 'JUL', 'AUG', 'SEP', 'OKT', 'NOV', 'DEZ'] };
const monthShort = (iso, tz) => (MONTHS3[LANG] || MONTHS3.fr)[Number(fmtTz('mn', { month: 'numeric' }, tz).format(new Date(iso))) - 1];
const timeLabel = (iso, tz) => fmtTz('t', { hour: '2-digit', minute: '2-digit' }, tz).format(new Date(iso));
// Date d'une soirée (à l'heure du lieu), avec l'heure seulement si elle est connue
const whenLine = (startIso, endIso, allDay, tz) => {
  const multi = dateKey(endIso, tz) !== dateKey(startIso, tz);
  if (allDay) return multi ? `Du ${dateLabel(startIso, tz)} au ${dateLabel(endIso, tz)}` : dayLabel(startIso, tz);
  return `${dayLabel(startIso, tz)} · ${timeLabel(startIso, tz)}${otherZone(startIso, tz) ? ' · heure locale' : ''}`;
};
// Valeur « AAAA-MM-JJ » locale d'une date ISO (champ date)
const toLocalDay = (iso) => (iso ? toLocalInput(iso).slice(0, 10) : '');
// Tarif d'une soirée selon son type : prix unique, « dès » (plusieurs prix), gratuit, non communiqué
const evPrice = (e, long) => (e.priceKind === 'free' ? 'Gratuit' : e.priceKind === 'unknown' ? (long ? 'Prix non communiqué' : 'Prix ?')
  : e.priceKind === 'from' ? `Dès ${priceLabel(e.price, e.currency)}` : priceLabel(e.price, e.currency));
const priceLabel = (p, cur = 'EUR') => {
  if (p === 0) return 'Gratuit';
  const sym = { EUR: '€', GBP: '£' }[cur];
  return `${Number(p).toLocaleString(LOCALE)} ${sym || cur || '€'}`;
};
const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const REMINDER_TIMINGS = { eve18: 'la veille à 18 h', day14: 'le jour même à 14 h', h2: '2 heures avant' };
const reminderLabel = () => REMINDER_TIMINGS[state.reminderTiming] || REMINDER_TIMINGS.eve18;
const DRESS = { required: 'Obligatoire', recommended: 'Conseillé', free: 'Libre' };
const BOOKING = { required: 'Obligatoire', recommended: 'Conseillée', door_only: 'Sur place' };
const FREQ = { once: 'Unique', weekly: 'Hebdomadaire', monthly: 'Mensuelle', yearly: 'Annuelle' };

function weekendWindow() {
  const now = new Date();
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  const dow = d.getDay();
  const start = new Date(d);
  if (dow >= 1 && dow <= 4) start.setDate(d.getDate() + (5 - dow));          // lun–jeu : vendredi prochain
  else if (dow === 6) start.setDate(d.getDate() - 1);                           // samedi : depuis vendredi
  else if (dow === 0) start.setDate(d.getDate() - 2);                           // dimanche : depuis vendredi
  const end = new Date(start); end.setDate(start.getDate() + 3);               // jusqu'à lundi 0 h
  return { start, end };
}
const upcoming = () => EVENTS.filter((e) => new Date(e.endsAt) > new Date()).sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
const isLive = (e) => {
  const now = Date.now();
  const start = new Date(e.startsAt).getTime();
  const end = e.endsAt ? new Date(e.endsAt).getTime() : start + 6 * 3600000;
  return now >= start - CHECKIN_EARLY_MIN * 60000 && now <= end + CHECKIN_LATE_MIN * 60000;
};

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

// ---------------------------------------------------------------------------
// Icônes (trait, style Feather)
// ---------------------------------------------------------------------------
const ic = (d, extra = '') => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`;
const I = {
  expand: ic('<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/>'),
  image: ic('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>'),
  pencil: ic('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  home: ic('<path d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z"/>'),
  compass: ic('<circle cx="12" cy="12" r="10"/><polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9"/>'),
  heart: ic('<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/>'),
  users: ic('<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>'),
  user: ic('<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'),
  bell: ic('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
  ticket: ic('<path d="M3 7h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4z"/><path d="M14 7v10" stroke-dasharray="2 2"/>'),
  check: ic('<path d="M20 6 9 17l-5-5"/>'),
  search: ic('<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>'),
  sliders: ic('<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>'),
  back: ic('<path d="M15 18l-6-6 6-6"/>'),
  chevron: ic('<path d="M9 18l6-6-6-6"/>'),
  calendar: ic('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>'),
  pin: ic('<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>'),
  bed: ic('<path d="M2 20v-8a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v8M2 16h20M6 10V7a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3"/>'),
  share: ic('<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M16 6l-4-4-4 4M12 2v13"/>'),
  flag: ic('<path d="M4 22V4M4 4h12l-2 4 2 4H4"/>'),
  plus: ic('<path d="M12 5v14M5 12h14"/>'),
  star: ic('<path d="M12 3l2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.4 6.7 19.4l1.2-6L3.4 9.3l6-.7z"/>'),
  insta: ic('<rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="0.6" fill="currentColor"/>'),
  globe: ic('<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20"/>'),
  chat: ic('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>'),
  send: ic('<path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z"/>'),
  dots: ic('<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>'),
  lock: ic('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  gear: ic('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  doc: ic('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>'),
  mail: ic('<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 6-10 7L2 6"/>'),
  download: ic('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>'),
  trash: ic('<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>'),
  map: ic('<polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><path d="M8 2v16M16 6v16"/>'),
  eye: ic('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
  close: ic('<path d="M18 6 6 18M6 6l12 12"/>'),
  list: ic('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
  route: ic('<path d="M3 11l19-9-9 19-2-8-8-2z"/>'),
  locate: ic('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/>'),
  verified: '<svg class="verified" viewBox="0 0 24 24" role="img" aria-label="Organisateur vérifié"><circle cx="12" cy="12" r="11" fill="#D0142C"/><path d="M7 12.5l3.2 3L17 9" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
};

function studs(r = 50, dotR = 5.5) {
  let s = '';
  for (let i = 0; i < 12; i++) {
    const a = ((i * 30 - 90) * Math.PI) / 180;
    s += `<circle cx="${(60 + r * Math.cos(a)).toFixed(1)}" cy="${(60 + r * Math.sin(a)).toFixed(1)}" r="${dotR}"/>`;
  }
  return s;
}
const LOGO_MARK = `<svg class="mark" viewBox="0 0 120 120" aria-hidden="true"><g fill="#BDBDBD">${studs()}</g><g fill="#D0142C"><rect x="38" y="32" width="15" height="56"/><polygon points="53,54 72,32 89,32 62,65"/><polygon points="58,60 68,50 90,88 73,88"/></g></svg>`;
const MAP_MARKER = `<svg class="mm" viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="58" fill="#0E0E0E" stroke="#D0142C" stroke-width="5"/><g fill="#BDBDBD">${studs(42, 5.5)}</g><g fill="#D0142C" transform="translate(12 12) scale(0.8)"><rect x="38" y="32" width="15" height="56"/><polygon points="53,54 72,32 89,32 62,65"/><polygon points="58,60 68,50 90,88 73,88"/></g></svg>`;
const WORDMARK = '<span class="wordmark"><span class="wm-euro">EURO</span>KINK</span>';
// Logo enneigé (décembre) : neige posée sur le K et sur le mot EUROKINK
const LOGO_MARK_SNOW = LOGO_MARK.replace('</svg>', '<g fill="#FFFFFF"><path d="M35 33 Q35 25 41 26 Q45 22 50 26 Q56 25 56 33 Z"/><path d="M69 34 Q69 26 75 27 Q80 23 85 27 Q92 26 92 34 Z"/></g></svg>');

// ---------------------------------------------------------------------------
// Fragments réutilisables
// ---------------------------------------------------------------------------
function eventRow(e) {
  const meta = [e.venue.city, e.types.map(typeName).join(', ')];
  if (salesEnded(e)) meta.push('Billetterie fermée');
  else if (e.booking === 'required') meta.push('Réservation');
  return `<a class="row-card" href="#/soiree/${e.id}">
    <div class="date-chip" data-no-i18n><span>${shortDay(e.startsAt, evTz(e))}</span><strong>${dayNum(e.startsAt, evTz(e))}</strong><em>${monthShort(e.startsAt, evTz(e))}</em></div>
    <div class="row-main"><div class="row-title">${esc(e.title)}</div><div class="row-meta">${esc(meta.join(' · '))}</div></div>
    <div class="price-pill">${e.soldOut ? 'Complet' : evPrice(e)}</div>
  </a>`;
}

function featuredCard(e) {
  return `<a class="feature-card" href="#/soiree/${e.id}">
    <div class="feature-hero${e.image ? ' has-img' : ''}">${heroImg(e)}<svg class="hero-studs" viewBox="0 0 120 120" aria-hidden="true"><g fill="currentColor">${studs(50, 3)}</g></svg>
      <span class="tag tag-red">${esc(typeName(e.types[0]).toUpperCase())}</span>
      ${e.organizer.verified ? '<span class="tag tag-dark tag-right">Vérifié</span>' : ''}
      <div class="feature-title">${esc(e.title)}</div></div>
    <div class="feature-body">
      <div class="feature-line"><span>${whenLine(e.startsAt, e.endsAt, e.allDay, evTz(e))}</span><span>${esc(e.venue.city)}</span></div>
      <div class="feature-line muted"><span>${evPrice(e, true)} · Réservation ${BOOKING[e.booking].toLowerCase()}</span><span class="accent">${attendeesLabel(attendeesOf(e))}</span></div>
    </div></a>`;
}

const attendeesOf = (e) => e.attendees + (!loggedIn() && state.attending.includes(e.id) ? 1 : 0);
const attendeesLabel = (n) => (n === 0 ? 'Sois le premier à y aller' : `${n} participant${n > 1 ? 's' : ''}`);
const empty = (msg) => `<div class="empty">${msg}</div>`;

// ---------------------------------------------------------------------------
// Écrans
// ---------------------------------------------------------------------------
function viewWelcome() {
  return `<section class="gate">
    <div class="gate-logo">${LOGO_MARK}${WORDMARK}</div>
    <p class="gate-slogan" data-no-i18n>Gear up, <span>go out!</span></p>
    <p class="gate-tag">Toutes les soirées fetish, partout en Europe.</p>
    ${inviteBanner()}
    <div class="card gate-card">
      <h1>Réservé aux adultes</h1>
      <p class="muted">EuroKink est réservée aux membres majeurs. Crée ton compte ou connecte-toi pour découvrir les soirées.</p>
      <a class="btn btn-red btn-block" href="#/compte/inscription">Créer un compte</a>
      <a class="btn btn-ghost btn-block" href="#/compte/connexion">Me connecter</a>
      <p class="tiny muted center"><a class="accent" href="#/infos/charte">Charte</a> · <a class="accent" href="#/infos/cgu">CGU</a> · <a class="accent" href="#/infos/confidentialite">Confidentialité</a></p>
    </div>
  </section>`;
}


// Thèmes saisonniers, mis en place automatiquement selon la date (heure locale), désactivables dans Paramètres.
// Aperçu possible avec ?theme=nouvelan|paques|musique|ete|halloween|noel (?theme=0 pour arrêter l'aperçu ; ?noel=1 reste accepté).
function easterSunday(y) { // calcul grégorien (Meeus / Jones / Butcher)
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(y, month - 1, day);
}
const SEASONS = {
  nouvelan: { ico: '🥂', deco: 'sparkle', fx: 'confetti', colors: ['#FFD166', '#F4F4F4', '#E9C46A', '#FF2A44'],
    when: (d) => d.getMonth() === 0,
    title: () => `Bonne année ${new Date().getFullYear()} !`, sub: 'Les premières soirées de l’année', subEmpty: 'Toute l’équipe EuroKink te souhaite une belle année',
    range: (y) => [new Date(y, 0, 1), new Date(y, 0, 12)] },
  paques: { ico: '🐣', deco: 'eggs', fx: 'petals', colors: ['#FFB5C8', '#B8E0D2', '#FFE5A3', '#C9B6F2'],
    when: (d) => { const p = easterSunday(d.getFullYear()); const from = new Date(p); from.setDate(p.getDate() - 7); const to = new Date(p); to.setDate(p.getDate() + 2); return d >= from && d < to; },
    title: () => 'Joyeuses Pâques !', sub: 'Les soirées du week-end de Pâques', subEmpty: 'Toute l’équipe EuroKink te souhaite de joyeuses Pâques',
    range: (y) => { const p = easterSunday(y); const f = new Date(p); f.setDate(p.getDate() - 3); const t = new Date(p); t.setDate(p.getDate() + 2); return [f, t]; } },
  musique: { ico: '🎶', deco: 'eq', fx: 'notes', colors: ['#FF2A44', '#FFD166', '#4CC9F0', '#F4F4F4'],
    when: (d) => d.getMonth() === 5 && d.getDate() >= 14 && d.getDate() <= 22,
    title: () => 'Fête de la musique', sub: 'Les soirées autour du 21 juin', subEmpty: 'Le 21 juin, la musique est partout : bonne fête !',
    range: (y) => [new Date(y, 5, 19), new Date(y, 5, 23)] },
  ete: { ico: '☀️', deco: 'waves', fx: 'sun', colors: ['#FFD166', '#FFB347', '#4CC9F0', '#F4F4F4'],
    when: (d) => d.getMonth() === 6 || d.getMonth() === 7,
    title: () => 'Bel été !', sub: 'Les soirées et les Prides de l’été', subEmpty: 'Toute l’équipe EuroKink te souhaite un bel été',
    range: (y) => [new Date(), new Date(y, 8, 1)] },
  halloween: { ico: '🎃', deco: 'web', fx: 'bats', colors: ['#FF7A1A', '#B25CFF', '#F4F4F4'],
    when: (d) => (d.getMonth() === 9 && d.getDate() >= 15) || (d.getMonth() === 10 && d.getDate() === 1),
    title: () => 'Halloween', sub: 'Les soirées d’Halloween', subEmpty: 'Sors ton plus beau costume !',
    range: (y) => [new Date(y, 9, 24), new Date(y, 10, 2)] },
  noel: { ico: '🎄', deco: 'garland', fx: 'snow', colors: ['#FFFFFF'],
    when: (d) => d.getMonth() === 11,
    title: () => 'Joyeuses fêtes !', sub: 'Les soirées de Noël et du Nouvel An', subEmpty: 'Toute l’équipe EuroKink te souhaite de belles fêtes',
    range: (y) => [new Date(y, 11, 20), new Date(y + 1, 0, 2)] }
};
function season() {
  try {
    const m = /[?&]theme=(\w+)/.exec(location.search);
    if (m) { if (SEASONS[m[1]]) localStorage.setItem('ek.themePreview', m[1]); else localStorage.removeItem('ek.themePreview'); }
    if (/[?&]noel=1/.test(location.search)) localStorage.setItem('ek.themePreview', 'noel');
    if (/[?&]noel=0/.test(location.search)) localStorage.removeItem('ek.themePreview');
  } catch (e) { /* stockage indisponible */ }
  if (state.xmas === false) return null;
  let id = null;
  try { id = localStorage.getItem('ek.themePreview'); } catch (e) { /* stockage indisponible */ }
  if (!SEASONS[id]) { const d = new Date(); id = Object.keys(SEASONS).find((k) => SEASONS[k].when(d)) || null; }
  return id ? { id, ...SEASONS[id] } : null;
}
const isXmas = () => (season() || {}).id === 'noel';
function seasonDeco(s) {
  if (s.deco === 'garland') return `<div class="garland" aria-hidden="true">${Array.from({ length: 14 }, (_, i) => `<i style="--d:${(i % 5) * 0.35}s"></i>`).join('')}</div>`;
  if (s.deco === 'sparkle') return `<div class="sdeco sparkle" aria-hidden="true">${Array.from({ length: 13 }, (_, i) => `<i style="--d:${(i % 6) * 0.3}s"></i>`).join('')}</div>`;
  if (s.deco === 'eggs') return `<div class="sdeco eggs" aria-hidden="true">${Array.from({ length: 11 }, (_, i) => `<i style="--d:${(i % 4) * 0.4}s"></i>`).join('')}</div>`;
  if (s.deco === 'eq') return `<div class="sdeco eq" aria-hidden="true">${Array.from({ length: 34 }, (_, i) => `<i style="--d:${((i * 7) % 10) * 0.09}s"></i>`).join('')}</div>`;
  if (s.deco === 'waves') return `<div class="sdeco waves" aria-hidden="true"></div>`;
  if (s.deco === 'web') return `<div class="garland halloween" aria-hidden="true">${Array.from({ length: 12 }, (_, i) => `<i style="--d:${(i % 5) * 0.35}s"></i>`).join('')}<span class="web"></span><span class="spider"></span></div>`;
  return '';
}
function seasonCard(list) {
  const s = season();
  if (!s) return '';
  const [from, to] = s.range(new Date().getFullYear());
  const fest = list.filter((e) => new Date(e.startsAt) >= from && new Date(e.startsAt) < to).slice(0, 3);
  return `<div class="card season-card s-${s.id}"><div class="season-head"><span class="season-ico" aria-hidden="true">${s.ico}</span><div><strong>${s.title()}</strong><div class="muted tiny">${fest.length ? s.sub : s.subEmpty}</div></div></div>
    ${fest.length ? `<div class="list">${fest.map(eventRow).join('')}</div>` : ''}</div>`;
}
let snowRaf = 0, snowId = '';
function updateSnow() {
  const s = season();
  const on = !!s && !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  let c = document.getElementById('snow');
  if (c && (!on || snowId !== s.id)) { c.remove(); cancelAnimationFrame(snowRaf); snowRaf = 0; c = null; }
  if (!on || c) return;
  snowId = s.id;
  c = document.createElement('canvas'); c.id = 'snow'; c.setAttribute('aria-hidden', 'true'); document.body.appendChild(c);
  const ctx = c.getContext('2d'); const dpr = Math.min(2, window.devicePixelRatio || 1);
  let W = 0, H = 0; const P = [];
  const size = () => { W = innerWidth; H = innerHeight; c.width = W * dpr; c.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
  size(); addEventListener('resize', size);
  const fx = s.fx, up = fx === 'notes' || fx === 'sun', n = { snow: 42, confetti: 38, petals: 26, notes: 18, sun: 22, bats: 9 }[fx] || 30;
  const rnd = (a, b) => a + Math.random() * (b - a);
  for (let i = 0; i < n; i++) P.push({ x: rnd(0, W), y: rnd(0, H), r: fx === 'snow' ? rnd(0.8, 3) : fx === 'bats' ? rnd(6, 10) : rnd(3, 6), s: fx === 'bats' ? rnd(0.6, 1.3) : rnd(0.25, 0.85), w: rnd(0, 6.28), rot: rnd(0, 6.28), a: rnd(0.35, 0.8),
    col: s.colors[i % s.colors.length], g: '♪♫♬'[i % 3] });
  const reset = (p) => { if (fx === 'bats') { p.x = -20; p.y = rnd(20, H * 0.6); } else { p.y = up ? H + 10 : -10; p.x = rnd(0, W); } };
  const tick = () => {
    snowRaf = requestAnimationFrame(tick);
    if (document.visibilityState !== 'visible') return;
    ctx.clearRect(0, 0, W, H);
    for (const p of P) {
      p.w += 0.02;
      if (fx === 'bats') { p.x += p.s * 1.6; p.y += Math.sin(p.w * 2) * 0.6; if (p.x > W + 20) reset(p); }
      else { p.y += up ? -p.s : p.s; p.x += Math.sin(p.w) * 0.4; p.rot += 0.03; if (p.y > H + 12 || p.y < -12) reset(p); }
      ctx.save(); ctx.globalAlpha = p.a; ctx.translate(p.x, p.y); ctx.fillStyle = p.col;
      if (fx === 'snow') { ctx.beginPath(); ctx.arc(0, 0, p.r, 0, 6.283); ctx.fill(); }
      else if (fx === 'confetti') { ctx.rotate(p.rot); ctx.scale(1, Math.cos(p.w * 3)); ctx.fillRect(-p.r / 2, -p.r / 4, p.r, p.r / 2); }
      else if (fx === 'petals') { ctx.rotate(p.rot); ctx.beginPath(); ctx.ellipse(0, 0, p.r * 0.9, p.r * 0.5, 0, 0, 6.283); ctx.fill(); }
      else if (fx === 'notes') { ctx.rotate(Math.sin(p.w) * 0.3); ctx.font = `${p.r * 3.4}px system-ui, sans-serif`; ctx.fillText(p.g, 0, 0); }
      else if (fx === 'sun') { ctx.globalAlpha = p.a * (0.5 + 0.5 * Math.sin(p.w * 2)); ctx.beginPath(); ctx.arc(0, 0, p.r * 0.45, 0, 6.283); ctx.fill(); ctx.fillRect(-p.r, -0.5, p.r * 2, 1); ctx.fillRect(-0.5, -p.r, 1, p.r * 2); }
      else if (fx === 'bats') { const f = Math.sin(p.w * 9) * 0.6 + 0.4, k = p.r / 4; ctx.fillStyle = '#3a1a55'; ctx.strokeStyle = '#ff7a1a'; ctx.lineWidth = 0.8; ctx.beginPath(); ctx.moveTo(0, 0);
        ctx.quadraticCurveTo(-5 * k, -6 * k * f, -12 * k, -2 * k * f); ctx.quadraticCurveTo(-8 * k, 0, -6 * k, 3 * k); ctx.quadraticCurveTo(-3 * k, 1 * k, 0, 3 * k);
        ctx.quadraticCurveTo(3 * k, 1 * k, 6 * k, 3 * k); ctx.quadraticCurveTo(8 * k, 0, 12 * k, -2 * k * f); ctx.quadraticCurveTo(5 * k, -6 * k * f, 0, 0); ctx.fill(); ctx.stroke(); }
      ctx.restore();
    }
  };
  tick();
}

function viewHome() {
  const { start, end } = weekendWindow();
  const list = upcoming();
  const weekend = list.filter((e) => new Date(e.startsAt) < end && new Date(e.endsAt) > start && kmFromMe(e) <= 150);
  const featured = list.find((e) => e.featured) || list[0];
  const nearest = weekend.length ? [] : list.filter((e) => e !== featured).sort((x, y) => kmFromMe(x) - kmFromMe(y)).slice(0, 3);
  const later = list.filter((e) => !weekend.includes(e) && !nearest.includes(e) && e !== featured).slice(0, 6);
  return `<section class="screen">
    <header class="topbar${isXmas() ? ' xmas' : ''}${season() ? ` theme-${season().id}` : ''}"><div class="brand">${isXmas() ? LOGO_MARK_SNOW : LOGO_MARK}${WORDMARK}</div>
      <div class="top-actions"><a class="icon-btn msg-btn" href="#/messages" aria-label="Messages">${I.chat}${msgBadge()}</a><a class="icon-btn" href="#/carte" aria-label="Carte des soirées">${I.map}</a><a class="icon-btn" href="#/favoris" aria-label="Mes favoris et alertes">${I.bell}${state.alerts.length ? '<span class="dot"></span>' : ''}</a></div></header>
    ${season() ? seasonDeco(season()) : ''}
    <div class="hello"><h1>${state.pseudo ? `Salut ${esc(state.pseudo)}` : 'Salut'}</h1>
      <p class="muted">${weekend.length ? `${weekend.length} soirée${weekend.length > 1 ? 's' : ''} ce week-end autour de ${esc(state.city)}` : `${list.length} soirée${list.length > 1 ? 's' : ''} à venir en Europe`}</p></div>
    ${orgTodo() ? `<a class="card propose-cta org-todo" href="#/devenir-organisateur"><div><strong>Il te reste à créer la page de ton organisation</strong><div class="muted tiny">Une minute suffit : ensuite, tu publies tes soirées toi-même.</div></div>${I.chevron}</a>` : ''}
    ${seasonCard(list)}
    ${gamePromoCard()}
    ${cityCard()}
    ${installCard()}
    ${homeMsgCard()}
    ${earlyCard()}
    ${newsCard()}
    ${donateCard()}
    ${reviewCard()}
    ${featured ? `<div class="section-head"><h2>À la une</h2><a href="#/explorer" class="link">Tout voir</a></div>${featuredCard(featured)}` : ''}
    ${weekend.length ? `<h2 class="section-title">Ce week-end près de toi</h2><div class="list">${weekend.map(eventRow).join('')}</div>`
      : nearest.length ? `<h2 class="section-title">Les plus proches de toi</h2><div class="list">${nearest.map(eventRow).join('')}</div>` : ''}
    <h2 class="section-title">Prochainement</h2>
    <div class="list">${later.map(eventRow).join('')}</div>
    ${orgTodo() ? '' : `<a class="card propose-cta" href="#/${isOrganizer() ? 'orga' : 'devenir-organisateur'}"><div><strong>Tu organises une soirée ?</strong><div class="muted tiny">Deviens organisateur : publie tes soirées et suis tes statistiques.</div></div>${I.chevron}</a>`}
  </section>`;
}

// Filtres de l'écran Explorer (gardés en mémoire pendant la session)
const freshFilters = () => ({ q: '', around: '', radius: state.defaultRadius, period: 'all', types: [], budget: 100, noBooking: false, cloakroom: false, orgs: [] });
let typesOpen = false;
// Recherche tolérante : sans accents, sans majuscules, sans espaces ni ponctuation (« eventstorm » trouve « Event Storm »)
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const filters = freshFilters();

function filtered({ ignoreRadius = false } = {}) {
  const now = new Date();
  const { start, end } = weekendWindow();
  const horizon = { week: 7, month: 31 }[filters.period];
  const q = filters.q.trim().toLowerCase(), qf = fold(filters.q);
  return upcoming().filter((e) => {
    if (filters.orgs.length && !filters.orgs.includes(e.organizer.id)) return false;
    const s = new Date(e.startsAt);
    if (filters.period === 'weekend' && !(s < end && new Date(e.endsAt) > start)) return false;
    if (horizon && s - now > horizon * 86400000) return false;
    if (!ignoreRadius && filters.radius && !qf) { const c = aroundObj(); if (distanceKm(c.lat, c.lon, e.venue.lat, e.venue.lon) > filters.radius) return false; }
    // Une soirée multi-fetish accueille tous les styles : elle ressort quel que soit le type choisi
    if (filters.types.length && !e.types.some((t) => t === 'multi' || filters.types.includes(t))) return false;
    if (filters.budget === 0 && e.priceKind !== 'free') return false;
    if (filters.budget < 100 && e.priceKind !== 'unknown' && inEuros(e) > filters.budget) return false;
    if (filters.noBooking && e.booking !== 'door_only') return false;
    if (filters.cloakroom && !e.hasCloakroom) return false;
    if (q && ![e.title, e.organizer.name, e.venue.city, e.venue.name].some((x) => x.toLowerCase().includes(q) || (qf && fold(x).includes(qf)))) return false;
    return true;
  });
}
const budgetLabel = () => (filters.budget >= 100 ? 'Tous budgets' : filters.budget === 0 ? 'Gratuit uniquement' : `Jusqu’à ${filters.budget} €`);

function viewExplorer() {
  const byCountry = new Map();
  CITIES.filter((c) => c.name !== state.city).forEach((c) => { const k = c.country || 'FR'; if (!byCountry.has(k)) byCountry.set(k, []); byCountry.get(k).push(c); });
  const cname = (k) => COUNTRY_NAMES[k] || k;
  const cityOpts = `<option value="" ${filters.around ? '' : 'selected'}>${esc(state.city)} (ma ville)</option>`
    + [...byCountry.keys()].sort((a, b) => (a === 'FR' ? -1 : b === 'FR' ? 1 : cname(a).localeCompare(cname(b), 'fr')))
      .map((k) => `<optgroup label="${esc(cname(k))}">${byCountry.get(k).map((c) => `<option ${c.name === filters.around ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('');
  const radii = [[25, '25 km'], [50, '50 km'], [100, '100 km'], [200, '200 km'], [0, 'Partout']];
  const periods = [['weekend', 'Ce week-end'], ['week', '7 jours'], ['month', '30 jours'], ['all', 'Toutes les dates']];
  return `<section class="screen">
    <div class="explore-top"><h1 class="page-title">Events</h1>${segmented('list')}</div>
    <label class="search"><span>${I.search}</span><input id="fQ" type="search" placeholder="Ville, soirée, organisateur…" value="${esc(filters.q)}" aria-label="Rechercher"></label>
    <div class="grid2">
      <label class="select-card"><span class="sc-label">${I.pin} Autour de</span><select id="fCity">${cityOpts}</select></label>
      <label class="select-card"><span class="sc-label">${I.compass} Rayon</span><select id="fRadius">${radii.map(([v, l]) => `<option value="${v}" ${v === filters.radius ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>
    <label class="select-card"><span class="sc-label">${I.calendar} Quand</span><select id="fPeriod">${periods.map(([v, l]) => `<option value="${v}" ${v === filters.period ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    ${orgFilterCard()}
    <div class="label-up">Type de soirée</div>
    <div class="chips wrap" id="fTypes">${typeChips()}</div>
    <div class="budget-head"><label for="fBudget" class="label-up">Budget max</label><strong id="budgetLabel" class="accent">${budgetLabel()}</strong></div>
    <div class="card budget-card"><input id="fBudget" type="range" min="0" max="100" step="5" value="${filters.budget}">
      <div class="ticks"><span>Gratuit</span><span>25 €</span><span>50 €</span><span>75 €</span><span>100 €+</span></div></div>
    <div class="card toggles">
      <label class="toggle-line"><span>Sans réservation</span><input type="checkbox" class="switch" id="fNoBooking" ${filters.noBooking ? 'checked' : ''}></label>
      <label class="toggle-line"><span>Vestiaire sur place</span><input type="checkbox" class="switch" id="fCloak" ${filters.cloakroom ? 'checked' : ''}></label>
    </div>
    <div class="section-head"><h2 id="resultCount"></h2><button class="link" id="fReset">Réinitialiser</button></div>
    <div class="list" id="results"></div>
  </section>`;
}

function typeChips() {
  const shown = typesOpen ? EVENT_TYPES : EVENT_TYPES.filter((t, i) => i < 5 || filters.types.includes(t.slug));
  return shown.map((t) => `<button class="chip ${filters.types.includes(t.slug) ? 'on' : ''}" data-type="${t.slug}" aria-pressed="${filters.types.includes(t.slug)}">${esc(t.name)}</button>`).join('')
    + (EVENT_TYPES.length > 5 ? `<button class="chip chip-more" data-act="types-toggle">${typesOpen ? 'Réduire' : `+ ${EVENT_TYPES.length - shown.length} autres`}</button>` : '')
    + (filters.types.some((t) => t !== 'multi') ? `<p class="hint types-hint">${t('Les soirées multi-fetish sont incluses : elles accueillent tous les styles.')}</p>` : '');
}
// Organisateurs ayant des soirées à venir (pour le filtre de l'onglet Events)
function eventOrgs() {
  const m = new Map();
  upcoming().forEach((e) => { const o = m.get(e.organizer.id) || { ...e.organizer, n: 0 }; o.n++; m.set(e.organizer.id, o); });
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
}
function orgFilterCard() {
  const sel = eventOrgs().filter((o) => filters.orgs.includes(o.id));
  return `<button class="select-card org-filter" data-act="orgs-open"><span class="sc-label">${I.users} Organisateurs</span>
    <span class="org-filter-val">${sel.length ? sel.map((o) => `${orgLogo(o, 'xs')}<span>${esc(o.name)}</span>`).join('') : '<span class="muted">Voir les organisateurs</span>'}</span>${I.chevron}</button>`;
}
function orgsSheet() {
  const list = eventOrgs();
  const pick = new Set(filters.orgs);
  const row = (o) => `<button class="org-pick ${pick.has(o.id) ? 'on' : ''}" data-org="${o.id}">${orgLogo(o)}<span class="op-name">${esc(o.name)}${o.verified ? ` <span class="accent">${I.check}</span>` : ''}<span class="muted tiny block">${o.n} soirée${o.n > 1 ? 's' : ''} à venir</span></span><span class="op-check">${I.check}</span></button>`;
  const el = sheet(`<div class="sheet-head"><h2>Organisateurs</h2><button class="icon-btn small" data-sheet-close aria-label="Fermer">${I.close}</button></div>
    <div class="org-pick-list">${list.length ? list.map(row).join('') : '<p class="muted">Aucun organisateur pour le moment.</p>'}</div>
    <div class="adm-actions"><button class="btn btn-red" data-orgs-apply>Afficher les soirées</button><button class="btn btn-ghost" data-orgs-clear>Tout effacer</button></div>`);
  el.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-org]');
    if (b) { const id = b.dataset.org; if (pick.has(id)) pick.delete(id); else pick.add(id); b.classList.toggle('on', pick.has(id)); return; }
    if (ev.target.closest('[data-orgs-clear]')) { pick.clear(); el.querySelectorAll('.org-pick.on').forEach((x) => x.classList.remove('on')); return; }
    if (ev.target.closest('[data-orgs-apply]')) { filters.orgs = [...pick]; if (filters.orgs.length) filters.radius = 0; closeOverlay(); render(); }
  });
}

function renderResults() {
  const list = filtered();
  $('#resultCount').textContent = `${list.length} soirée${list.length > 1 ? 's' : ''} trouvée${list.length > 1 ? 's' : ''}`;
  $('#results').innerHTML = list.length ? list.map(eventRow).join('') : empty('Aucune soirée avec ces filtres. Élargis le rayon, les dates ou le budget.');
}

function viewEvent(id) {
  const e = eventById(id);
  if (!e) return `<section class="screen">${empty('Cette soirée n’existe plus.')}<a class="btn btn-ghost" href="#/">Retour à l’accueil</a></section>`;
  const fav = state.favorites.includes(id), rem = state.reminders.includes(id), al = state.alerts.includes(id), att = state.attending.includes(id);
  const checked = state.checkins.some((c) => c.id === id);
  const salesLater = e.salesOpenAt && new Date(e.salesOpenAt) > new Date();
  const soon = e.ticketsSoon && !salesLater;
  const salesClosed = salesEnded(e);
  const km = Math.round(kmFromMe(e));
  const tz = evTz(e);
  const multiDay = dateKey(e.endsAt, tz) !== dateKey(e.startsAt, tz) && (e.allDay || new Date(e.endsAt) - new Date(e.startsAt) > 24 * 3600000);
  const when = multiDay ? `Du ${dateLabel(e.startsAt, tz)} au ${dateLabel(e.endsAt, tz)}` : dayLabel(e.startsAt, tz);
  const infos = [
    ['Dress code', DRESS[e.dressCode]],
    ['Réservation', soon ? `${BOOKING[e.booking]} · billetterie pas encore ouverte` : salesClosed ? 'Billetterie fermée' : e.salesCloseAt ? `${BOOKING[e.booking]}, jusqu’au ${fDate.format(new Date(e.salesCloseAt))}` : BOOKING[e.booking]], ['Vestiaire', e.hasCloakroom == null ? 'Non précisé' : e.hasCloakroom ? (e.cloakroomPaid ? (e.cloakroomPrice ? `Oui, payant · ${priceLabel(e.cloakroomPrice, e.currency)}` : 'Oui, payant') : 'Oui, gratuit') : 'Non'],
    ['Fréquence', FREQ[e.frequency]], ['Langues', e.languages.join(', ')]
  ];
  let cta;
  if (e.soldOut) cta = `<button class="btn btn-red btn-grow" data-act="alert">${al ? 'Alerte activée' : 'Complet : m’alerter'}</button>`;
  else if (salesClosed) cta = '<span class="btn btn-ghost btn-grow static">Billetterie fermée</span>';
  else if (soon) cta = `<button class="btn btn-red btn-grow" data-act="alert">${al ? 'Alerte activée' : 'Billetterie bientôt : m’alerter'}</button>`;
  else if (salesLater) cta = `<button class="btn btn-red btn-grow" data-act="alert">${al ? 'Alerte activée' : `Billets le ${fDate.format(new Date(e.salesOpenAt))}`}</button>`;
  else if (e.booking === 'door_only' || !e.ticketUrl) cta = '<span class="btn btn-ghost btn-grow static">Entrée sur place</span>';
  else cta = `<a class="btn btn-red btn-grow" href="${esc(e.ticketUrl)}" target="_blank" rel="noopener">Réserver ma place</a>`;
  const showCheckin = !checked && (isLive(e) || (state.testMode && !loggedIn()));
  return `<section class="screen screen-event">
    <div class="event-hero${e.image ? ' has-img' : ''}">${heroImg(e, true)}${e.image ? `<button class="icon-btn hero-btn hero-zoom" data-act="img-view" data-src="${esc(imgSrc(e.image))}" aria-label="Voir la photo en entier">${I.expand}</button>` : ''}${!e.image && e.organizer.logo ? `<img class="hero-logo" src="${esc(imgSrc(e.organizer.logo))}" alt="" referrerpolicy="no-referrer" data-err="remove">` : ''}<svg class="hero-studs${!e.image && e.organizer.logo ? ' hidden' : ''}" viewBox="0 0 120 120" aria-hidden="true"><g fill="currentColor">${studs(50, 3)}</g></svg>
      <button class="icon-btn hero-btn hero-left" data-act="back" aria-label="Retour">${I.back}</button>
      <button class="icon-btn hero-btn hero-right" data-act="share" aria-label="Partager">${I.share}</button>
      <div class="hero-tags${e.types.length > 3 ? ' many' : ''}">${e.types.map((t) => `<span class="tag tag-red">${esc(typeName(t).toUpperCase())}</span>`).join('')}<span class="tag tag-dark">${FREQ[e.frequency]}</span>${e.soldOut ? '<span class="tag tag-light">Complet</span>' : ''}</div>
    </div>
    <div class="event-body">
      <div class="title-row"><h1 class="event-title">${esc(e.title)}</h1><span class="price-badge">${e.soldOut ? 'Complet' : evPrice(e)}</span></div>
      <div class="org-line">${e.organizer.logo ? orgLogo(e.organizer, 'xs') : ''}par <a class="org-link" href="#/organisateur/${e.organizer.id}"><strong>${esc(e.organizer.name)}</strong></a>${e.organizer.verified ? I.verified : ''}<span class="muted">· ${esc(e.organizer.kind)}</span></div>
      <div class="facts">
        <div class="fact"><span class="fact-ic">${I.calendar}</span><div><strong>${when}</strong><div class="muted">${e.allDay ? 'Horaires non communiqués' : `${timeLabel(e.startsAt, tz)} – ${timeLabel(e.endsAt, tz)}${otherZone(e.startsAt, tz) ? ` · heure locale (chez toi : ${timeLabel(e.startsAt)})` : ''}`}</div></div></div>
        <div class="fact"><span class="fact-ic">${I.pin}</span><div class="fact-main"><strong>${esc(e.venue.name)}</strong><div class="muted">${esc(e.venue.city)} · à ${km} km de ${esc(state.city)}</div></div>
          <a class="route-btn" href="${mapsUrl(e)}" target="_blank" rel="noopener">${I.route}<span>Itinéraire</span></a></div>
      </div>
      ${showCheckin ? `<div class="checkin card"><div><strong>Tu es à la soirée ?</strong><div class="muted">Valide ta présence pour ton passeport.${state.testMode && !loggedIn() ? ' (mode test : sans GPS)' : ''}</div></div><button class="btn btn-red" data-act="checkin">${I.locate} Je suis sur place</button></div>` : ''}
      ${checked ? `<div class="checkin card done">${I.check}<div><strong>Présence validée</strong><div class="muted">Elle compte dans ton passeport.</div></div></div>` : ''}
      <div class="info-grid">${infos.map(([l, v]) => `<div class="info"><span>${l}</span><strong>${esc(v)}</strong></div>`).join('')}</div>
      ${e.dressCodeDetails ? `<p class="dress muted">Dress code : <span data-no-i18n>${esc(e.dressCodeDetails)}</span></p>` : ''}
      <div class="actions">
        ${actionBtn('fav', fav, I.heart, 'Favori')}
        ${actionBtn('reminder', rem, I.bell, 'Rappel')}
        ${actionBtn('alert', al, I.ticket, 'Alerte billets')}
        ${actionBtn('attend', att, I.check, 'J’y vais')}
      </div>
      ${whoCardHtml(e)}
      <h2 class="section-title">À propos</h2>
      <p class="about">${ut(e.description)}</p>
      <h2 class="section-title">Pratique</h2>
      <div class="practical">
        <a class="line-btn" href="${mapsUrl(e)}" target="_blank" rel="noopener">${I.route}<span>Itinéraire jusqu’au lieu</span>${I.chevron}</a>
        <button class="line-btn" data-act="ics">${I.calendar}<span>Ajouter à mon calendrier</span>${I.chevron}</button>
        <a class="line-btn" href="${bookingUrl(e)}" target="_blank" rel="noopener">${I.bed}<span>Trouver un hébergement à proximité</span>${I.chevron}</a>
        <button class="line-btn" data-act="report">${I.flag}<span>Signaler une erreur sur cette soirée</span>${I.chevron}</button>
        ${isAdmin() || myOrgs().some((o) => o.id === e.organizer.id) ? `<button class="line-btn" data-act="ev-edit" data-id="${e.id}">${I.pencil}<span>Modifier cette soirée</span>${I.chevron}</button>` : ''}
        ${isAdmin() ? `<button class="line-btn danger" data-act="adm-withdraw">${I.trash}<span>Retirer cette soirée (admin)</span>${I.chevron}</button>` : ''}
      </div>
    </div>
    <div class="event-bar">
      <div><div class="bar-price">${evPrice(e)}</div>${e.presalePrice ? `<div class="muted tiny">${priceLabel(e.presalePrice, e.currency)} en prévente</div>` : ''}</div>
      ${cta}
    </div>
  </section>`;
}
const actionBtn = (act, on, icon, label) => `<button class="action ${on ? 'on' : ''}" data-act="${act}" aria-pressed="${on}">${icon}<span>${label}</span></button>`;

function mapsUrl(e) {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
  return ios ? `https://maps.apple.com/?daddr=${e.venue.lat},${e.venue.lon}` : `https://www.google.com/maps/dir/?api=1&destination=${e.venue.lat},${e.venue.lon}`;
}
function bookingUrl(e) {
  const s = new Date(e.startsAt);
  if (s.getHours() < 6) s.setDate(s.getDate() - 1);   // soirée qui démarre après minuit : nuit de la veille
  const out = new Date(e.endsAt);
  if (isoDate(out) <= isoDate(s)) out.setDate(s.getDate() + 1);
  const p = new URLSearchParams({ ss: `${e.venue.city}`, checkin: isoDate(s), checkout: isoDate(out), group_adults: '1', no_rooms: '1' });
  return `https://www.booking.com/searchresults.fr.html?${p}`;
}

function viewFavorites() {
  const block = (title, ids, msg) => {
    const list = ids.map(eventById).filter(Boolean).filter((e) => new Date(e.endsAt) > new Date()).sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
    return `<h2 class="section-title">${title}</h2><div class="list">${list.length ? list.map(eventRow).join('') : empty(msg)}</div>`;
  };
  return `<section class="screen"><h1 class="page-title">Mes soirées</h1>
    ${block('Où je vais', state.attending, 'Touche « J’y vais » sur une soirée pour la retrouver ici.')}
    ${block('Favoris', state.favorites, 'Touche le cœur d’une soirée pour la mettre de côté.')}
    ${block('Alertes billetterie', state.alerts, 'Active une alerte sur une soirée complète ou dont la billetterie n’est pas encore ouverte.')}
    ${block('Rappels', state.reminders, `Les rappels te préviennent ${reminderLabel()}.`)}
  </section>`;
}

// Communauté : carte des membres, placés sur la ville indiquée dans leur profil
let members = null; let membersAt = 0; let membersError = '';
const teamBadge = (on) => (on ? `<span class="team-badge" data-no-i18n>${I.check}${{ fr: 'Équipe EuroKink', en: 'EuroKink team', de: 'EuroKink-Team' }[LANG]}</span>` : '');
const officialBadge = () => `<span class="team-badge org-badge">${I.check}${t('Compte officiel')}</span>`;
const orgBadge = (names, long) => (names && names.length ? `<span class="team-badge org-badge" data-no-i18n${long ? '' : ` title="${esc(names.join(', '))}"`}>${I.check}${{ fr: 'Organisateur', en: 'Organiser', de: 'Veranstalter' }[LANG]}${long ? ` · ${esc(names.join(', '))}` : ''}</span>` : '');
// Défi de la semaine : champions en titre (badge 🏆 sur leur profil)
let champIds = new Set();
function loadChamps() { sb.rpc('game_champions', {}).then((r) => { const n = new Set(r || []); if ([...n].join() !== [...champIds].join()) { champIds = n; if (/^#\/(communaute|membre|profil)/.test(location.hash || '')) render(); } }).catch(() => {}); }
const champBadge = (id) => (champIds.has(id) ? `<span class="team-badge champ-badge" data-no-i18n><span aria-hidden="true">🏆</span>${{ fr: 'Champion de la semaine', en: 'Champion of the week', de: 'Champion der Woche' }[LANG]}</span>` : '');
function memberListHtml() {
  const q = memberQ.trim().toLowerCase();
  const list = (members || []).filter((m) => !q || [m.pseudo, m.city, m.postal_code || '', ...(m.interests || []).map(typeName)].some((x) => String(x).toLowerCase().includes(q)))
    .map((m) => ({ m, km: memberKm(m) })).sort((a, b) => a.km - b.km || a.m.pseudo.localeCompare(b.m.pseudo));
  if (!list.length) return empty(q ? 'Aucun membre ne correspond à ta recherche.' : 'Aucun membre visible pour le moment.');
  return list.map(({ m, km }) => `<a class="member-row card" href="#/membre/${m.id}">${memberAv(m)}<div class="mr-main"><strong>${esc(m.pseudo)}</strong>${teamBadge(m.role === 'admin')}${champBadge(m.id)}${orgBadge(m.org_names)}${profile && m.id === profile.id ? ' <span class="muted tiny">(toi)</span>' : ''}
    <div class="muted tiny">${esc(m.city)}${profile && m.id === profile.id ? '' : ` · ${km} km`}</div>${(m.interests || []).length ? `<div class="chips mini">${interestChips(m.interests, 3)}</div>` : ''}</div>${I.chevron}</a>`).join('');
}
async function loadMembers(force) {
  loadChamps();
  if (!force && members && Date.now() - membersAt < 120000) return;
  try {
    members = await sb.select('profiles', 'select=id,pseudo,avatar_path,city,postal_code,latitude,longitude,interests,last_seen_at,role,org_names&is_invisible=eq.false&official_org=is.null&latitude=not.is.null&longitude=not.is.null&order=created_at.desc&limit=5000');
    membersAt = Date.now(); membersError = '';
  } catch (e) { membersError = e.message || 'Impossible de charger les membres.'; }
}
// Présence : « en ligne » si l'appli a donné signe de vie il y a moins de 2 min 30 (réciproque : masqué si je me cache)
const isOnline = (m) => !!(m && profile && profile.show_online !== false && (m.id === profile.id || (m.last_seen_at && Date.now() - Date.parse(m.last_seen_at) < 150000)));
function lastSeenLabel(m) {
  if (!m || !profile || profile.show_online === false) return '';
  if (isOnline(m)) return 'En ligne';
  if (!m.last_seen_at) return '';
  const d = new Date(m.last_seen_at); const mins = Math.round((Date.now() - d) / 60000);
  if (mins < 60) return `Vu il y a ${mins} min`;
  if (d.toDateString() === new Date().toDateString()) return `Vu à ${fTime.format(d)}`;
  return `Vu le ${fShort.format(d)}`;
}
async function presenceTick() {
  if (!loggedIn() || document.visibilityState !== 'visible') return;
  try { await sb.rpc('touch_presence'); } catch (e) { /* hors ligne */ }
}
setInterval(presenceTick, 60000);
document.addEventListener('visibilitychange', presenceTick);
// Typographie : pas de « ? », « ! », « : » ou « » » seul en début de ligne
const nbsp = (s) => String(s || '').replace(/ ([?!:;»])/g, '\u00a0$1').replace(/« /g, '«\u00a0');
// Compte système « EuroKink » (messages automatiques, sans réponse possible)
const SYSTEM_ID = 'e0e0e0e0-0000-4000-8000-000000000001';
const OWNER_ID = '42907178-7fbe-4143-b3f0-50c8512c1fa7'; // fondateur (membre n° 1) : compte protégé
const isOwner = () => !!profile && profile.id === OWNER_ID;
const memberAv = (m, cls = '') => m && m.id === SYSTEM_ID ? `<span class="mini-av sys-av ${cls}"><img src="icons/icon-192.png" alt=""></span>` : `<span class="mini-av ${cls}${isOnline(m) ? ' is-online' : ''}">${m.avatar_path ? `<img src="${esc(sb.publicUrl('avatars', m.avatar_path))}" alt="" loading="lazy">` : esc((m.pseudo || '?').charAt(0).toUpperCase())}</span>`;

const commSeg = (mode) => `<div class="seg" role="tablist" aria-label="Affichage">
  <a href="#/communaute/liste" role="tab" aria-selected="${mode === 'list'}" class="${mode === 'list' ? 'on' : ''}">${I.list}<span>Liste</span></a>
  <a href="#/communaute" role="tab" aria-selected="${mode === 'map'}" class="${mode === 'map' ? 'on' : ''}">${I.map}<span>Carte</span></a></div>`;
const memberKm = (m) => { const c = cityObj(); return Math.round(distanceKm(c.lat, c.lon, +m.latitude, +m.longitude)); };
const interestChips = (list, max = 8) => (list || []).slice(0, max).map((t) => `<span class="chip static">${esc(typeName(t))}</span>`).join('');
let memberQ = '';

// Mini-jeux. public: false = en phase de test, visible par les administrateurs uniquement.
// « Bouche bée » reste réservé aux administrateurs (non publiable sur les stores).
const GAMES = {
  memory: { title: 'MemoryKink', desc: 'Retrouve les paires · défi de la semaine', public: true, mount: mountMemory },
  bouche: { title: 'Bouche bée', desc: 'Version osée, gardée de côté', public: false, adminOnly: true, mount: mountGame }
};
const GAME_LOGO = `<svg class="game-logo-svg" viewBox="0 0 40 40" aria-hidden="true"><g transform="rotate(-14 14 21)"><rect x="5.5" y="9.5" width="16" height="22" rx="3.5" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="13.5" cy="20.5" r="2.2" fill="currentColor"/></g><g transform="rotate(11 25 20)"><rect x="17" y="8" width="16.5" height="23" rx="3.5" fill="var(--red)"/><path d="M22.3 13.6v12M22.3 19.8l5.6-6.2M24.4 17.6l4.2 8" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></g></svg>`;
const gameLogo = (sz = '') => `<span class="game-logo ${sz}">${GAME_LOGO}</span>`;
const playable = () => (loggedIn() ? Object.keys(GAMES).filter((k) => isAdmin() || (GAMES[k].public && !GAMES[k].adminOnly)) : []);
let gameCleanup = null;
let gameKey = null;
const gameLink = () => {
  const list = playable(); if (!list.length) return '';
  const g = GAMES.memory;
  return `<a class="map-summary game-link" href="#/jeu${list.length > 1 ? '' : '/memory'}">${gameLogo('sm')}<span>Mini-jeu : <span data-no-i18n>${g.title}</span>${g.public ? '' : ' · test (visible par toi seul)'}</span><span class="accent">Jouer</span></a>`;
};
function viewGame(key) {
  const list = playable();
  const top = (t, noI18n) => `<div class="sub-top"><button class="icon-btn" data-act="back" aria-label="Retour">${I.back}</button><h1 class="page-title small"${noI18n ? ' data-no-i18n' : ''}>${t}</h1></div>`;
  if (!key || !list.includes(key)) {
    return `<section class="screen">${top('Mini-jeux')}<div class="game-hub">${list.map((k) => `<a class="card game-hub-card" href="#/jeu/${k}">${gameLogo()}<span class="gh-txt"><b${k === 'memory' ? ' data-no-i18n' : ''}>${GAMES[k].title}</b><span class="muted tiny">${GAMES[k].desc}${GAMES[k].public ? '' : ' · test'}</span></span><span class="accent">Jouer</span></a>`).join('')}</div></section>`;
  }
  return `<section class="screen game-screen">${top(GAMES[key].title, key === 'memory')}<div id="gameRoot" class="game-root"></div></section>`;
}
function initGame(key) {
  gameKey = key;
  if (key === 'memory') gamePromoDone();
  gameCleanup = GAMES[key].mount($('#gameRoot'), { loadBoard: () => sb.rpc('game_board', { p_game: key }), submit: (score) => sb.rpc('game_submit', { p_game: key, p_score: score }) });
}
// Communauté, vue carte : messagerie et mini-jeu sur une seule ligne pour laisser toute la place à la carte
function commActions() {
  if (!convs || Date.now() - convsAt > 30000) loadConvs().then(() => { if ((location.hash || '').startsWith('#/communaute')) render(); });
  const unread = (convs || []).filter((c) => Number(c.unread) > 0 && !c.blocked && c.status !== 'declined').reduce((k, c) => k + Number(c.unread), 0);
  const games = playable();
  return `<div class="comm-actions">
    <a class="map-summary comm-act${unread ? ' hot' : ''}" href="#/messages">${I.chat}<span>${unread ? `${unread} message${unread > 1 ? 's' : ''}` : 'Messagerie'}</span></a>
    ${games.length ? `<a class="map-summary comm-act" href="#/jeu${games.length > 1 ? '' : '/memory'}">${gameLogo('xs')}<span data-no-i18n>${GAMES.memory.title}</span></a>` : ''}
  </div>`;
}
function viewCommunity(mode) {
  const top = `<div class="explore-top"><h1 class="page-title">Communauté</h1><div class="top-actions">${commSeg(mode)}</div></div>`;
  if (!membersError && (!members || Date.now() - membersAt > 120000)) {
    members = null;
    loadMembers().then(() => { if ((location.hash || '').startsWith('#/communaute')) render(); });
    return `<section class="screen">${top}<div class="loading"><div class="spinner" aria-hidden="true"></div><p class="muted">Chargement des membres…</p></div></section>`;
  }
  const n = (members || []).length;
  const me = state.invisible ? 'Tu es masqué' : 'Tu es visible';
  if (mode === 'list' && !membersError) {
    return `<section class="screen">${top}
      <label class="search"><span>${I.search}</span><input id="mQ" type="search" placeholder="Pseudo, ville, centre d’intérêt…" value="${esc(memberQ)}" aria-label="Rechercher un membre"></label>
      ${homeMsgCard('comm')}
      ${gameLink()}
      <div id="memberList" class="member-list big">${memberListHtml()}</div></section>`;
  }
  return `<section class="screen screen-map">
    ${top}
    ${membersError ? `<div class="card center-card"><p class="muted">${esc(membersError)}</p><button class="btn btn-red" data-act="members-retry">Réessayer</button></div>` : `
    ${commActions()}
    <div class="map-wrap"><div id="map" class="map"></div><div id="mapSheet" class="map-sheet" hidden></div></div>`}
  </section>`;
}

// « Qui y va ? » : participants visibles selon les réglages de chacun (filtré par la base)
const whoCache = new Map();
function whoCardHtml(e) {
  const list = whoCache.get(e.id);
  const n = Math.max(attendeesOf(e), list ? list.length : 0);
  let inner = '';
  if (!loggedIn()) inner = '<p class="muted tiny">Connecte-toi pour voir qui y va.</p>';
  else if (list === undefined) inner = n ? '<p class="muted tiny">Chargement…</p>' : '';
  else if (!list.length) inner = n ? '<p class="muted tiny">Les participants ont choisi de rester discrets.</p>' : '';
  else {
    const hidden = Math.max(0, n - list.length);
    inner = `<button class="who-faces" data-act="who-all" data-id="${e.id}" aria-label="Voir les participants">${list.slice(0, 7).map((m) => memberAv(m, 'who-av')).join('')}${list.length > 7 ? `<span class="who-more">+${list.length - 7}</span>` : ''}<span class="who-see">Voir</span></button>
      <p class="muted tiny">${list.map((m) => (profile && m.id === profile.id ? 'Toi' : esc(m.pseudo))).slice(0, 3).join(', ')}${list.length > 3 ? ` et ${list.length - 3} autre${list.length - 3 > 1 ? 's' : ''}` : ''}${hidden ? ` · ${hidden} discret${hidden > 1 ? 's' : ''}` : ''}</p>`;
  }
  return `<div class="card who" id="whoCard"><div><strong>Qui y va ?</strong> <span class="muted">${attendeesLabel(n)}</span></div>${inner}</div>`;
}
async function loadWho(id) {
  try {
    const rows = await sb.select('attendances', `event_id=eq.${id}&select=user_id,created_at,profile:profiles(id,pseudo,avatar_path,city,last_seen_at)&order=created_at.asc&limit=500`);
    const list = rows.map((r) => r.profile).filter(Boolean);
    list.sort((a, b) => (profile && b.id === profile.id) - (profile && a.id === profile.id));
    whoCache.set(id, list);
  } catch (e) { whoCache.set(id, []); }
  const card = $('#whoCard'); const ev = eventById(id);
  if (card && ev && location.hash === `#/soiree/${id}`) card.outerHTML = whoCardHtml(ev);
}
function whoSheet(id) {
  const list = whoCache.get(id) || []; const e = eventById(id);
  const el = sheet(`<div class="sheet-head"><h2>Qui y va ?</h2><button class="icon-btn small" data-sheet-close aria-label="Fermer">${I.close}</button></div>
    <p class="muted tiny">${e ? esc(e.title) : ''}</p>
    <div class="member-list">${list.map((m) => `<a class="member-row" href="#/membre/${m.id}">${memberAv(m)}<div class="mr-main"><strong>${esc(m.pseudo)}</strong>${profile && m.id === profile.id ? ' <span class="muted tiny">(toi)</span>' : ''}<div class="muted tiny">${esc(m.city || '')}</div></div>${I.chevron}</a>`).join('')}</div>`);
  el.addEventListener('click', (ev) => {
    const a = ev.target.closest('a.member-row'); if (!a) return;
    ev.preventDefault(); const href = a.getAttribute('href');
    closeOverlay(); setTimeout(() => navigate(href), 120);
  });
}

// Membres suivis
let following = new Set();
async function toggleMemberFollow(id) {
  const on = !following.has(id);
  if (on) following.add(id); else following.delete(id);
  render();
  try {
    if (on) await sb.insert('member_follows', { follower_id: profile.id, followed_id: id }, { ignoreDuplicates: true, onConflict: 'follower_id,followed_id' });
    else await sb.remove('member_follows', `follower_id=eq.${profile.id}&followed_id=eq.${id}`);
    toast(on ? 'Tu suis ce membre' : 'Tu ne suis plus ce membre');
  } catch (err) { if (on) following.delete(id); else following.add(id); render(); toast(err.message); }
}

// Sorties à venir d'un membre (visibles selon ses réglages)
const outingsCache = new Map();
const passportCache = new Map();
async function loadMemberPassport(id) {
  try { passportCache.set(id, await sb.rpc('passport', { p_user: id })); } catch (e) { passportCache.set(id, null); }
  if (location.hash === `#/membre/${id}`) render();
}
function memberBadges(id, mine) {
  if (!passportCache.has(id)) { loadMemberPassport(id); return ''; }
  const sp = passportCache.get(id);
  if (!Array.isArray(sp)) return '';
  const list = BADGES.map((b) => { const x = sp.find((y) => y.code === b.code) || {}; return { ...b, earned: !!x.earned_at }; }).filter((b) => b.code !== 'supporter' || b.earned || donateOn());
  const n = list.filter((b) => b.earned).length;
  return `<div class="card"><h2 class="card-title">Badges <span class="muted tiny">${n} / ${list.length}</span></h2>
    ${n ? `<div class="badges mini">${list.filter((b) => b.earned).map((b) => `<span class="badge earned" title="${esc(b.description)}">
      <svg viewBox="0 0 120 120" aria-hidden="true"><g class="b-studs">${studs()}</g><circle cx="60" cy="60" r="34" class="b-disc"/><g transform="translate(40 40) scale(1.6667)"><path d="${b.icon}" class="b-icon"/></g></svg>
      <span class="b-name">${esc(b.name)}</span></span>`).join('')}</div>`
      : `<p class="muted">${mine ? 'Valide ta présence en soirée pour gagner tes premiers badges.' : 'Pas encore de badge.'}</p>`}</div>`;
}
async function loadOutings(id) {
  try { outingsCache.set(id, (await sb.select('attendances', `user_id=eq.${id}&select=event_id`)).map((r) => r.event_id)); } catch (e) { outingsCache.set(id, []); }
  if (location.hash === `#/membre/${id}`) render();
}

// Invitations des organisateurs
const INVITE_KEY = 'ek.invite';
const pendingInvite = () => { try { return localStorage.getItem(INVITE_KEY) || ''; } catch (e) { return ''; } };
const setPendingInvite = (t) => { try { if (t) localStorage.setItem(INVITE_KEY, t); else localStorage.removeItem(INVITE_KEY); } catch (e) { /* stockage indisponible */ } };
const inviteCache = new Map();
const inviteUrl = (token) => `${location.origin}${location.pathname}#/invitation/${token}`;
function loadInvite(token) {
  if (inviteCache.has(token)) return inviteCache.get(token);
  inviteCache.set(token, undefined);
  sb.rpc('invite_info', { p_token: token }).catch(() => ({ status: 'unknown' }))
    .then((r) => { inviteCache.set(token, r || { status: 'unknown' }); render(); });
  return undefined;
}
function inviteBanner() {
  const t = pendingInvite();
  if (!t) return '';
  const i = loadInvite(t);
  if (!i || i.status !== 'valid') return '';
  return `<div class="card invite-banner">${orgLogo({ name: i.organizer.name, logo: i.organizer.logo_path }, 'lg')}<div><strong>Invitation : ${esc(i.organizer.name)}</strong>
    <p class="muted tiny">Crée ton compte (ou connecte-toi) pour gérer la page de ${esc(i.organizer.name)} et publier vos soirées.</p></div></div>`;
}
function viewInvitation(token) {
  const top = accountTopRaw('Invitation', '#/');
  if (!/^[0-9a-f]{32}$/.test(token || '')) return `<section class="screen">${top}${empty('Lien d’invitation invalide.')}</section>`;
  setPendingInvite('');
  const i = loadInvite(token);
  if (i === undefined) return `<section class="screen">${top}<div class="loading"><div class="spinner" aria-hidden="true"></div></div></section>`;
  if (i.status === 'unknown') return `<section class="screen">${top}${empty('Cette invitation n’existe pas ou a été supprimée.')}</section>`;
  const o = i.organizer;
  const msg = i.member ? `Tu gères déjà ${esc(o.name)}.` : i.status === 'used' ? 'Cette invitation a déjà été utilisée.' : i.status === 'expired' ? 'Cette invitation a expiré : demande un nouveau lien à la personne qui te l’a envoyé.' : '';
  return `<section class="screen">${top}
    <div class="card center-card invite-card">${orgLogo({ name: o.name, logo: o.logo_path }, 'xl')}
      <h2>${esc(o.name)} ${o.is_verified ? I.verified : ''}</h2>
      <p class="muted">${ORG_KIND[o.kind] || 'Organisateur'}${o.city ? ` · ${esc(o.city)}` : ''}</p>
      ${msg ? `<p>${msg}</p>${i.member ? `<a class="btn btn-red btn-block" href="#/orga/${o.id}">Ouvrir l’espace organisateur</a>` : ''}` : `
      <p>Tu es invité à rejoindre la gestion de <strong>${esc(o.name)}</strong> sur EuroKink.</p>
      <ul class="soon-list">${[o.is_verified || i.verify ? 'Publier vos soirées directement, sans validation' : 'Publier vos soirées (vérifiées par l’équipe avant mise en ligne)', 'Ajouter votre logo et votre présentation', 'Suivre vos statistiques : vues, «\u00a0J’y vais\u00a0», abonnés', 'Prévenir automatiquement vos abonnés à chaque nouvelle date'].map((x) => `<li>${I.check}<span>${x}</span></li>`).join('')}</ul>
      <button class="btn btn-red btn-block" data-act="invite-accept" data-token="${token}">Accepter l’invitation</button>
      <p class="tiny muted">Ton pseudo sera visible des autres gestionnaires de l’organisation.</p>`}
    </div></section>`;
}
async function acceptInvite(btn) {
  btn.disabled = true;
  try {
    const orgId = await sb.rpc('accept_organizer_invite', { p_token: btn.dataset.token });
    inviteCache.delete(btn.dataset.token); orgStatus = null; Object.keys(orgDash).forEach((k) => delete orgDash[k]);
    toast('Bienvenue dans ton espace organisateur !');
    await loadOrgStatus();
    navigate(`#/orga/${orgId}`);
    setTimeout(maybeOnboard, 1500);
  } catch (err) { toast(err.message); btn.disabled = false; }
}

// Équipe d'une organisation : gestionnaires et liens d'invitation
const orgTeam = {};
function loadTeam(id) {
  orgTeam[id] = orgTeam[id] || { loading: true };
  sb.rpc('org_invites', { p_org: id }).then((r) => { orgTeam[id] = r; }).catch((err) => { orgTeam[id] = { error: err.message }; })
    .then(() => { if ((location.hash || '').startsWith('#/orga')) render(); });
}
function teamBlock(o) {
  const t = orgTeam[o.id];
  if (!t) { loadTeam(o.id); return ''; }
  if (t.loading || t.error) return '';
  const open = t.invites.filter((i) => !i.used_at);
  return `<h2 class="group-title">Équipe</h2>
    <div class="card team">
      <div class="team-list">${t.managers.map((m) => { const me = profile && m.id === profile.id; return `<div class="team-row"><a class="member-row" href="#/membre/${m.id}">${memberAv(m)}<div class="mr-main"><strong>${esc(m.pseudo)}</strong>${me ? ' <span class="muted tiny">(toi)</span>' : ''}<div class="muted tiny">Gestionnaire</div></div></a>${isAdmin() || me ? `<button class="btn btn-ghost btn-sm" data-act="team-remove" data-org="${o.id}" data-id="${m.id}" data-pseudo="${esc(m.pseudo)}" data-me="${me ? '1' : ''}">${me ? 'Quitter' : 'Retirer'}</button>` : ''}</div>`; }).join('') || '<p class="muted tiny">Aucun gestionnaire pour le moment.</p>'}</div>
      ${open.map((i) => `<div class="invite-row"><span class="mini-av inv">${I.mail}</span><div class="mr-main"><strong>${esc(i.note || 'Invitation')}</strong><div class="muted tiny">En attente · expire le ${fDate.format(new Date(i.expires_at))}</div></div>
        <button class="icon-btn small" data-act="invite-share" data-token="${i.token}" data-org="${o.id}" aria-label="Partager le lien">${I.share}</button>
        <button class="icon-btn small" data-act="invite-revoke" data-id="${i.id}" data-org="${o.id}" aria-label="Supprimer l’invitation">${I.trash}</button></div>`).join('')}
      <button class="btn btn-ghost btn-block" data-act="invite-new" data-org="${o.id}">${I.plus}<span>Inviter un gestionnaire</span></button>
      <p class="tiny muted"><span>Chaque lien est personnel, utilisable une seule fois et valable 30 jours.</span>${isAdmin() && !o.is_verified ? ' <span>Envoyé par toi, il rend aussi l’organisation vérifiée.</span>' : ''}</p>
    </div>`;
}
function inviteMessage(orgName, token) {
  const url = inviteUrl(token);
  if (LANG === 'en') return `Hello! 👋\n\nWe’ve added ${orgName} to EuroKink, the free app that brings together fetish events across Europe.\n\nWith this personal link you can manage your organiser page: publish your events directly, add your logo and follow your statistics (views, attendees, followers). Your followers are notified of every new date.\n\n${url}\n(link valid for 30 days, single use)\n\nSee you soon,\nThe EuroKink Team`;
  if (LANG === 'de') return `Hallo! 👋\n\nWir haben ${orgName} zu EuroKink hinzugefügt, der kostenlosen App für Fetisch-Partys in ganz Europa.\n\nMit diesem persönlichen Link könnt ihr eure Veranstalterseite verwalten: Partys direkt veröffentlichen, euer Logo hinzufügen und eure Statistiken verfolgen (Aufrufe, Teilnehmer, Follower). Eure Follower werden bei jedem neuen Termin benachrichtigt.\n\n${url}\n(Link 30 Tage gültig, einmal nutzbar)\n\nBis bald,\nDas EuroKink-Team`;
  return `Bonjour ! 👋\n\nNous avons ajouté ${orgName} sur EuroKink, l’appli gratuite qui rassemble les soirées fetish en Europe.\n\nAvec ce lien personnel, tu peux gérer votre page organisateur : publier vos soirées directement, ajouter votre logo et suivre vos statistiques (vues, participants, abonnés). Vos abonnés sont prévenus à chaque nouvelle date.\n\n${inviteUrl(token)}\n(lien valable 30 jours, utilisable une seule fois)\n\nÀ bientôt,\nL’équipe EuroKink`;
}
function inviteNew(orgId) {
  const name = (orgDash[orgId] && orgDash[orgId].organizer.name) || '';
  const el = sheet(`<h2>Inviter un gestionnaire</h2>
    <p class="muted">Crée un lien personnel à envoyer à la personne qui gérera ${esc(name)} : par e-mail, Instagram, WhatsApp…</p>
    <label class="field">Pour qui ? (facultatif, visible de ton équipe uniquement)<input id="invNote" maxlength="100" placeholder="Ex. Président de l’asso, Instagram @…"></label>
    <div class="adm-actions"><button class="btn btn-red" data-inv-create>Créer le lien</button><button class="btn btn-ghost" data-sheet-close>Annuler</button></div>`);
  el.querySelector('[data-inv-create]').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await sb.rpc('create_organizer_invite', { p_org: orgId, p_note: el.querySelector('#invNote').value.trim() || null });
      closeOverlay();
      loadTeam(orgId);
      setTimeout(() => inviteShare(orgId, r.token), 150);
    } catch (err) { toast(err.message); ev.target.disabled = false; }
  });
}
function inviteShare(orgId, token) {
  const name = (orgDash[orgId] && orgDash[orgId].organizer.name) || 'votre organisation';
  const text = inviteMessage(name, token);
  const el = sheet(`<h2>Lien d’invitation</h2>
    <p class="muted">Envoie ce message à la personne invitée. Tu peux le modifier avant de le copier.</p>
    <label class="field">Message<textarea id="invMsg" rows="9">${esc(text)}</textarea></label>
    <div class="invite-link"><span>${esc(inviteUrl(token))}</span></div>
    <div class="adm-actions"><button class="btn btn-red" data-inv-copy>Copier le message</button>${navigator.share ? '<button class="btn btn-ghost" data-inv-send>Partager…</button>' : ''}</div>
    <button class="link center" data-inv-link>Copier seulement le lien</button>`);
  const copy = async (t, msg) => { try { await navigator.clipboard.writeText(t); toast(msg); } catch (e) { toast('Copie impossible : sélectionne le texte à la main'); } };
  el.querySelector('[data-inv-copy]').addEventListener('click', () => copy(el.querySelector('#invMsg').value, 'Message copié'));
  el.querySelector('[data-inv-link]').addEventListener('click', () => copy(inviteUrl(token), 'Lien copié'));
  const send = el.querySelector('[data-inv-send]');
  if (send) send.addEventListener('click', () => navigator.share({ text: el.querySelector('#invMsg').value }).catch(() => {}));
}
// Signalement de profil en cours : photo du membre et conversation avec l'auteur du signalement
async function reportContext(reportId) {
  const el = sheet(`<div class="sheet-head"><h2>Signalement</h2><button class="icon-btn small" data-sheet-close aria-label="Fermer">${I.close}</button></div><div id="rcBody"><div class="loading"><div class="spinner" aria-hidden="true"></div></div></div>`);
  const fill = async () => {
    let c;
    try { c = await sb.rpc('admin_report_context', { p_report: reportId }); } catch (err) { el.querySelector('#rcBody').innerHTML = `<p class="form-error">${esc(err.message)}</p>`; return; }
    const av = c.target.avatar_path ? sb.publicUrl('avatars', c.target.avatar_path) : '';
    el.querySelector('#rcBody').innerHTML = `<div class="mod-sec"><strong>${I.image} Photo de ${esc(c.target.pseudo)}</strong>
        ${av ? `<img class="rc-photo" src="${esc(av)}" alt=""><button class="btn btn-ghost btn-block danger-text" data-rc-photo>Retirer la photo</button>` : '<p class="muted tiny">Pas de photo.</p>'}</div>
      <div class="mod-sec"><strong>${I.chat} Conversation avec ${esc(c.reporter || '?')}</strong>
        <p class="muted tiny">Visible seulement pendant le traitement de ce signalement.</p>
        ${c.messages.length ? `<div class="rc-msgs">${c.messages.map((m) => `<div class="msg ${m.mine ? 'them' : 'me'}"><div class="bubble" data-no-i18n>${esc(nbsp(m.body))}</div><span class="msg-time">${esc(m.mine ? c.target.pseudo : c.reporter || '')} · ${fDate.format(new Date(m.at))} ${fTime.format(new Date(m.at))}</span></div>`).join('')}</div>` : '<p class="muted tiny">Aucune conversation entre eux.</p>'}</div>`;
    const b = el.querySelector('[data-rc-photo]');
    if (b) b.addEventListener('click', async () => {
      if (!confirm(t(`Retirer la photo de ${c.target.pseudo} ?`))) return;
      b.disabled = true;
      try { await sb.rpc('admin_report_remove_avatar', { p_report: reportId }); memberCache.delete(c.target.id); toast('Photo retirée'); fill(); } catch (err) { toast(err.message); b.disabled = false; }
    });
  };
  fill();
}

async function teamRemove(btn) {
  const me = !!btn.dataset.me, org = btn.dataset.org;
  const name = (orgDash[org] && orgDash[org].organizer.name) || 'cette organisation';
  if (!confirm(t(me ? `Quitter la gestion de ${name} ?` : `Retirer ${btn.dataset.pseudo} de la gestion de ${name} ?`))) return;
  btn.disabled = true;
  try {
    await sb.rpc('org_remove_member', { p_org: org, p_user: btn.dataset.id });
    toast(me ? 'Tu ne gères plus cette organisation' : 'Gestionnaire retiré');
    delete orgTeam[org]; memberCache.delete(btn.dataset.id); adminMembers = null;
    if (me) { orgStatus = null; Object.keys(orgDash).forEach((k) => delete orgDash[k]); await loadOrgStatus(); }
    render();
  } catch (err) { toast(err.message); btn.disabled = false; }
}

// Administration d'une organisation : nom, type, vérification, fusion, suppression
function orgAdminBlock(o) {
  if (!isAdmin()) return '';
  const others = myOrgs().filter((x) => x.id !== o.id);
  return `<h2 class="group-title">Administration</h2>
    <div class="card settings org-admin">
      <label class="field">Nom de l’organisation<input id="oaName" maxlength="80" value="${esc(o.name)}"></label>
      <label class="field">Type${selectField('oaKind', Object.entries(ORG_KIND), o.kind || 'other')}</label>
      <label class="checkline"><input type="checkbox" id="oaVerified" ${o.is_verified ? 'checked' : ''}><span>Organisateur vérifié (ses soirées sont publiées sans validation)</span></label>
      <button class="btn btn-red btn-block" data-act="org-admin-save" data-id="${o.id}">Enregistrer</button>
      <div class="mod-sec"><strong>${I.trash} Fusionner ou supprimer</strong>
        <p class="muted tiny">La fusion déplace soirées, abonnés, gestionnaires et sources vers l’organisation choisie, puis supprime celle-ci. Sans fusion, la suppression n’est possible que si l’organisation n’a aucune soirée.</p>
        <label class="field">Fusionner dans<select id="oaInto"><option value="">Ne pas fusionner : supprimer avec ses soirées</option>${others.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>
        <button class="btn btn-ghost btn-block danger-text" data-act="org-admin-delete" data-id="${o.id}" data-name="${esc(o.name)}">Fusionner / supprimer l’organisation</button></div>
    </div>`;
}
async function orgAdminSave(btn) {
  const id = btn.dataset.id;
  const name = $('#oaName').value.trim();
  if (name.length < 2) { toast('Nom : 2 caractères minimum'); return; }
  btn.disabled = true;
  try {
    await sb.update('organizers', `id=eq.${id}`, { name, kind: $('[name=oaKind]').value, is_verified: $('#oaVerified').checked });
    toast('Organisation mise à jour');
    orgStatus = null; delete orgDash[id]; delete orgPublic[id]; await loadOrgStatus(); refreshEvents(); render();
  } catch (err) { toast(err.message); btn.disabled = false; }
}
async function orgAdminDelete(btn) {
  const into = $('#oaInto').value, intoName = into ? $('#oaInto').selectedOptions[0].textContent : '';
  const msg = into ? `Fusionner « ${btn.dataset.name} » dans « ${intoName} » ? « ${btn.dataset.name} » sera supprimée.` : `Supprimer définitivement « ${btn.dataset.name} » et toutes ses soirées ?`;
  if (!confirm(t(msg))) return;
  btn.disabled = true;
  try {
    const r = await sb.rpc('admin_delete_organizer', { p_org: btn.dataset.id, p_into: into || null, p_with_events: !into });
    toast(into ? `Fusionnée : ${r.events} soirée(s) déplacée(s)` : 'Organisation supprimée');
    adminData = null;
    orgStatus = null; Object.keys(orgDash).forEach((k) => delete orgDash[k]); delete orgPublic[btn.dataset.id]; currentOrgId = into || null;
    await loadOrgStatus(); refreshEvents(); navigate(into ? `#/orga/${into}` : '#/orga');
  } catch (err) { toast(err.message); btn.disabled = false; }
}

// Liens internes à l'appli dans les messages (ex. invitation) : ouverts dans l'appli
const linkApp = (html) => html.replace(/https:\/\/eurokink\.eu\/#\/([\w\-/]+)/g, (u, path) => `<a class="msg-link" href="#/${path}">${u}</a>`);

// Inviter un membre à gérer une organisation (admin : toutes ; gestionnaire : les siennes)
async function orgInviteMember(userId, pseudo) {
  const el = sheet(`<div class="sheet-head"><h2>Inviter ${esc(pseudo)}</h2><button class="icon-btn small" data-sheet-close aria-label="Fermer">${I.close}</button></div>
    <p class="muted">Choisis l’organisation : ${esc(pseudo)} recevra un message privé de EuroKink avec un lien pour devenir gestionnaire.</p>
    <div id="oiBody"><div class="loading"><div class="spinner" aria-hidden="true"></div></div></div>`);
  let list;
  try { list = await sb.rpc('invitable_orgs', { p_user: userId }); } catch (err) { el.querySelector('#oiBody').innerHTML = `<p class="form-error">${esc(err.message)}</p>`; return; }
  let pick = null;
  const row = (o) => {
    const st = o.member ? 'Gère déjà cette organisation' : o.pending ? 'Invitation envoyée · touche pour la renvoyer' : `${o.managers ? `${o.managers} gestionnaire${o.managers > 1 ? 's' : ''}` : 'Aucun gestionnaire'}${o.city ? ` · ${esc(o.city)}` : ''}`;
    return `<button class="org-pick${o.member ? ' done' : ''}" data-oi="${o.id}" ${o.member ? 'disabled' : ''} data-name="${esc(o.name.toLowerCase())}">${orgLogo({ name: o.name, logo: o.logo_path })}<span class="op-name">${esc(o.name)}${o.is_verified ? ` <span class="accent">${I.check}</span>` : ''}<span class="muted tiny block">${st}</span></span><span class="op-check">${I.check}</span></button>`;
  };
  el.querySelector('#oiBody').innerHTML = list.length ? `${list.length > 8 ? '<input class="input" id="oiFind" type="search" placeholder="Rechercher une organisation…">' : ''}
    <div class="org-pick-list">${list.map(row).join('')}</div>
    <div class="adm-actions"><button class="btn btn-red" data-oi-send disabled>Envoyer l’invitation</button>${isAdmin() ? '<button class="btn btn-ghost" data-oi-add disabled>Ajouter directement</button>' : '<button class="btn btn-ghost" data-sheet-close>Annuler</button>'}</div>
    ${isAdmin() ? '<p class="tiny muted">« Ajouter directement » le rend gestionnaire tout de suite, sans lui demander son accord.</p>' : ''}`
    : '<p class="muted">Tu ne gères encore aucune organisation.</p>';
  const send = el.querySelector('[data-oi-send]');
  const find = el.querySelector('#oiFind');
  if (find) find.addEventListener('input', () => { const q = fold(find.value); el.querySelectorAll('[data-oi]').forEach((b) => { b.hidden = q && !fold(b.dataset.name).includes(q); }); });
  el.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-oi]');
    if (b && !b.disabled) {
      pick = pick === b.dataset.oi ? null : b.dataset.oi;
      el.querySelectorAll('[data-oi]').forEach((x) => x.classList.toggle('on', x.dataset.oi === pick));
      send.disabled = !pick; if (el.querySelector('[data-oi-add]')) el.querySelector('[data-oi-add]').disabled = !pick; return;
    }
    if (ev.target.closest('[data-oi-add]') && pick) {
      try {
        await sb.rpc('admin_add_org_member', { p_org: pick, p_user: userId });
        closeOverlay(); Object.keys(orgTeam).forEach((k) => delete orgTeam[k]); memberCache.delete(userId); adminMembers = null; orgStatus = null;
        toast(`${pseudo} gère maintenant ${list.find((o) => o.id === pick).name}`); render();
      } catch (err) { toast(err.message); }
      return;
    }
    if (ev.target.closest('[data-oi-send]') && pick) {
      send.disabled = true;
      try {
        const r = await sb.rpc('invite_member_to_org', { p_user: userId, p_org: pick });
        closeOverlay();
        Object.keys(orgTeam).forEach((k) => delete orgTeam[k]);
        toast(`Invitation envoyée à ${pseudo} pour ${r.organizer}`);
      } catch (err) { toast(err.message); send.disabled = false; }
    }
  });
}

async function inviteRevoke(btn) {
  if (!confirm(t('Supprimer cette invitation ? Le lien ne fonctionnera plus.'))) return;
  try { await sb.rpc('revoke_organizer_invite', { p_id: btn.dataset.id }); toast('Invitation supprimée'); loadTeam(btn.dataset.org); } catch (err) { toast(err.message); }
}

// Traduction automatique des textes écrits par les membres (descriptions, dress code, présentations).
// Le texte d'origine s'affiche d'abord, puis la traduction ; toucher le texte bascule vers l'original.
const UT_KEY = 'ek.ut.v1';
const utCache = (() => { try { return JSON.parse(localStorage.getItem(UT_KEY) || '{}'); } catch (e) { return {}; } })();
const utKey = (txt) => `${LANG}|${txt}`;
const ut = (txt) => `<span class="ut" data-ut="${esc(txt)}" data-no-i18n>${esc(utCache[utKey(txt)] ?? txt)}</span>`;
let utTimer = null; const utPending = new Set(); const utAsked = new Set();
function utScan() {
  if (!loggedIn()) return;
  document.querySelectorAll('[data-ut]').forEach((el) => {
    const src = el.dataset.ut; const k = utKey(src);
    if (utCache[k] != null) { if (!el.dataset.orig && el.textContent !== utCache[k]) el.textContent = utCache[k]; markUt(el, src); }
    else if (!utAsked.has(k)) utPending.add(src);
  });
  if (utPending.size && !utTimer) utTimer = setTimeout(utFlush, 150);
}
function markUt(el, src) {
  if (utCache[utKey(src)] === src || el.dataset.marked) return;
  el.dataset.marked = '1';
  el.classList.add('ut-done');
  el.title = { fr: 'Traduit automatiquement · toucher pour voir l’original', en: 'Automatically translated · tap to see the original', de: 'Automatisch übersetzt · tippen für das Original' }[LANG];
}
async function utFlush() {
  utTimer = null;
  const batch = [...utPending].slice(0, 30); batch.forEach((x) => { utPending.delete(x); utAsked.add(utKey(x)); });
  if (!batch.length) return;
  try {
    const r = await sb.invoke('translate', { target: LANG, texts: batch });
    Object.entries((r && r.translations) || {}).forEach(([src, tr]) => { utCache[utKey(src)] = tr; });
    const keys = Object.keys(utCache); if (keys.length > 400) keys.slice(0, keys.length - 400).forEach((k) => delete utCache[k]);
    try { localStorage.setItem(UT_KEY, JSON.stringify(utCache)); } catch (e) { /* stockage plein */ }
    utScan();
  } catch (e) { /* service indisponible : on garde l'original */ }
  if (utPending.size) utTimer = setTimeout(utFlush, 150);
}
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('.ut-done'); if (!el) return;
  const src = el.dataset.ut;
  if (el.dataset.orig) { delete el.dataset.orig; el.textContent = utCache[utKey(src)] ?? src; } else { el.dataset.orig = '1'; el.textContent = src; }
});
new MutationObserver(() => { if (document.querySelector('[data-ut]:not(.ut-done)')) utScan(); }).observe(document.body, { childList: true, subtree: true });

// ---------------------------------------------------------------------------
// Messagerie privée (texte uniquement ; le premier message est une demande à accepter)
// ---------------------------------------------------------------------------
let convs = null; let convsAt = 0; let unreadMsgs = 0; let msgTab = 'chats';
const threads = {};           // id de conversation -> { msgs: [], lastId }
let msgPoll = null; let msgPollN = 0;
const fShort = fmt({ day: 'numeric', month: 'short' });
const msgWhen = (iso) => { const d = new Date(iso); const today = new Date(); return d.toDateString() === today.toDateString() ? fTime.format(d) : fShort.format(d); };

async function loadConvs() {
  try { convs = await sb.rpc('my_conversations'); convsAt = Date.now(); } catch (e) { convs = convs || []; }
  unreadMsgs = (convs || []).filter((c) => c.status !== 'declined' && !c.blocked).reduce((n, c) => n + Number(c.unread || 0), 0);
  updateMsgBadges();
}
async function refreshUnread() {
  if (!loggedIn()) return;
  const before = unreadMsgs;
  try { unreadMsgs = await sb.rpc('unread_messages'); } catch (e) { return; }
  if (unreadMsgs > before) playNotifSound();
  updateMsgBadges();
  if (unreadMsgs !== before && ((location.hash || '#/') === '#/' || location.hash === '#/messages')) { convsAt = 0; loadConvs().then(render); }
}
function updateMsgBadges() {
  syncIconBadge();
  document.querySelectorAll('[data-msg-badge]').forEach((b) => { b.textContent = unreadMsgs > 9 ? '9+' : String(unreadMsgs); b.hidden = !unreadMsgs; });
}
const msgBadge = (cls = '') => `<span class="msg-badge ${cls}" data-msg-badge ${unreadMsgs ? '' : 'hidden'}>${unreadMsgs > 9 ? '9+' : unreadMsgs}</span>`;
setInterval(() => { if (document.visibilityState === 'visible') refreshUnread(); }, 30000);
// Liste des conversations ouverte : mise à jour toutes les 8 s (nouveaux messages, lu, en ligne)
let convsLiveBusy = false;
function refreshConvsLive() {
  if (convsLiveBusy || !loggedIn()) return;
  convsLiveBusy = true;
  const before = JSON.stringify(convs);
  loadConvs().then(() => { const h = location.hash || '#/'; if ((h === '#/messages' || h === '#/') && JSON.stringify(convs) !== before) render(); }).finally(() => { convsLiveBusy = false; });
}
setInterval(() => { if (document.visibilityState === 'visible' && location.hash === '#/messages') refreshConvsLive(); }, 8000);
// Notification reçue pendant que l'appli est ouverte : mise à jour immédiate
// Son EuroKink quand une notification arrive pendant que l'appli est ouverte.
// iOS n'autorise le son qu'après un premier toucher : on prépare l'audio au premier geste.
let notifCtx = null, notifBuf = null, notifLast = 0;
function unlockNotifSound() {
  if (notifCtx) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    notifCtx = new AC();
    fetch('./sounds/notif.mp3').then((r) => r.arrayBuffer()).then((a) => notifCtx.decodeAudioData(a)).then((b) => { notifBuf = b; }).catch(() => {});
    const src = notifCtx.createBufferSource(); src.buffer = notifCtx.createBuffer(1, 1, 22050); src.connect(notifCtx.destination); src.start(0);
  } catch (e) { notifCtx = null; }
}
['touchend', 'click', 'keydown'].forEach((ev) => document.addEventListener(ev, unlockNotifSound, { once: true, passive: true }));
function playNotifSound() {
  if (state.notifSound === false || document.visibilityState !== 'visible' || !notifCtx || !notifBuf) return;
  if (Date.now() - notifLast < 3000) return;
  notifLast = Date.now();
  try {
    if (notifCtx.state === 'suspended') notifCtx.resume();
    const src = notifCtx.createBufferSource(); const g = notifCtx.createGain(); g.gain.value = 0.7;
    src.buffer = notifBuf; src.connect(g); g.connect(notifCtx.destination); src.start(0);
  } catch (e) { /* son indisponible */ }
}
function onLivePush(tag) {
  playNotifSound();
  refreshUnread();
  const h = location.hash || '#/';
  if (tag && tag.startsWith('msg-')) {
    const id = tag.slice(4);
    if (h === `#/messages/${id}`) { loadThread(id); return; }
    if (h === '#/messages' || h === '#/') { convsAt = 0; refreshConvsLive(); }
  }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { refreshUnread(); if (isAdmin()) admSilentRefresh(); const h = location.hash || ''; const mt = h.match(/^#\/messages\/([0-9a-f-]{36})$/); if (mt) loadThread(mt[1]); else if (h.startsWith('#/messages')) { convsAt = 0; render(); } } });

// Nouveautés de l'appli : encart sur l'accueil après chaque mise à jour (jusqu'à ce qu'on le ferme)
const NEWS = [
  { v: '0.50', date: '2026-11-17',
    fr: ['Un petit son EuroKink quand une notification arrive pendant que l’appli est ouverte (réglable dans Paramètres › Notifications)'],
    en: ['A short EuroKink sound when a notification arrives while the app is open (change it in Settings › Notifications)'],
    de: ['Ein kurzer EuroKink-Ton, wenn eine Benachrichtigung kommt, während die App geöffnet ist (einstellbar unter Einstellungen › Benachrichtigungen)'] },
  { v: '0.49', date: '2026-11-16',
    fr: ['Pages des organisateurs : lien Instagram et présentation mise en valeur'],
    en: ['Organiser pages: Instagram link and a highlighted introduction'],
    de: ['Veranstalterseiten: Instagram-Link und hervorgehobene Vorstellung'] },
  { v: '0.48.1', date: '2026-11-16',
    fr: ['Organisateurs : une soirée annulée peut maintenant être supprimée'],
    en: ['Organisers: a cancelled event can now be deleted'],
    de: ['Veranstalter: Eine abgesagte Party kann jetzt gelöscht werden'] },
  { v: '0.48', date: '2026-11-16',
    fr: ['À l’inscription, choisis si tu viens faire la fête ou organiser des soirées', 'Organisateurs : ton organisation est déjà dans l’agenda ? Reprends sa page existante et ses soirées'],
    en: ['When signing up, choose whether you’re here to party or to organise events', 'Organisers: already in the calendar? Take over your existing page and events'],
    de: ['Bei der Anmeldung wählst du, ob du feiern oder Partys veranstalten willst', 'Veranstalter: Schon im Kalender? Übernimm deine bestehende Seite mit deinen Partys'] },
  { v: '0.47.3', date: '2026-11-16',
    fr: ['Quel que soit le type choisi dans les filtres, les soirées multi-fetish apparaissent aussi'],
    en: ['Whatever type you pick in the filters, multi-fetish events are shown too'],
    de: ['Egal welche Partyart du filterst: Multi-Fetish-Partys werden auch angezeigt'] },
  { v: '0.47.2', date: '2026-11-16',
    fr: ['Dans la messagerie, les comptes officiels sont signalés « Compte officiel »'],
    en: ['In messages, official accounts are marked “Official account”'],
    de: ['In den Nachrichten sind offizielle Konten als „Offizielles Konto“ gekennzeichnet'] },
  { v: '0.47', date: '2026-11-16',
    fr: ['Les comptes au nom d’une organisation sont signalés « Compte officiel » et mènent à sa page', 'Sur la page d’un organisateur, tu peux lui écrire directement'],
    en: ['Accounts named after an organisation are marked “Official account” and link to its page', 'On an organiser’s page, you can message them directly'],
    de: ['Konten im Namen einer Organisation sind als „Offizielles Konto“ gekennzeichnet und führen zu ihrer Seite', 'Auf der Seite eines Veranstalters kannst du ihm direkt schreiben'] },
  { v: '0.46', date: '2026-11-16',
    fr: ['Donne ton avis sur EuroKink : une note de 1 à 5 et quelques mots'],
    en: ['Give your feedback on EuroKink: a rating from 1 to 5 and a few words'],
    de: ['Sag uns deine Meinung zu EuroKink: eine Bewertung von 1 bis 5 und ein paar Worte'] },
  { v: '0.45.2', date: '2026-11-16',
    fr: ['Sur le profil d’un organisateur, touche son organisation pour voir sa page et ses soirées'],
    en: ['On an organiser’s profile, tap their organisation to see its page and events'],
    de: ['Tippe im Profil eines Veranstalters auf seine Organisation, um ihre Seite und Partys zu sehen'] },
  { v: '0.45', date: '2026-11-16',
    fr: ['Une pastille rouge sur l’icône de l’appli indique tes messages non lus'],
    en: ['A red badge on the app icon now shows your unread messages'],
    de: ['Ein roter Punkt auf dem App-Symbol zeigt jetzt deine ungelesenen Nachrichten'] },
  { v: '0.44', date: '2026-11-15',
    fr: ['Soirées : on peut indiquer seulement la date (ou plusieurs jours) quand les horaires ne sont pas connus', 'Entrée sur place : les champs de billetterie disparaissent du formulaire'],
    en: ['Events: you can now give just the date (or several days) when the times aren’t known', 'Pay at the door: ticketing fields disappear from the form'],
    de: ['Partys: Du kannst jetzt nur das Datum (oder mehrere Tage) angeben, wenn die Uhrzeiten nicht bekannt sind', 'Abendkasse: die Ticketfelder verschwinden aus dem Formular'] },
  { v: '0.43', date: '2026-11-15',
    fr: ['Tu peux maintenant soutenir EuroKink par un don, ponctuel ou mensuel, et recevoir le badge « Soutien »'],
    en: ['You can now support EuroKink with a one-off or monthly donation and get the “Supporter” badge'],
    de: ['Du kannst EuroKink jetzt mit einer einmaligen oder monatlichen Spende unterstützen und das Abzeichen „Unterstützer“ erhalten'] },
  { v: '0.42.2', date: '2026-11-15',
    fr: ['Tu peux changer ton pseudo dans « Modifier ma fiche »'],
    en: ['You can change your username in “Edit my profile”'],
    de: ['Du kannst deinen Benutzernamen unter „Mein Profil bearbeiten“ ändern'] },
  { v: '0.42', date: '2026-11-15',
    fr: ['Gestionnaires : chacun peut quitter une organisation depuis l’équipe'],
    en: ['Managers: anyone can leave an organisation from the team section'],
    de: ['Verwalter: jeder kann eine Organisation im Team-Bereich verlassen'] },
  { v: '0.41', date: '2026-11-15',
    fr: ['Gestionnaires d’organisation : invite un membre depuis son profil, il reçoit un message avec le lien'],
    en: ['Organisation managers: invite a member from their profile, they get a message with the link'],
    de: ['Organisations-Verwalter: lade ein Mitglied über sein Profil ein, es erhält eine Nachricht mit dem Link'] },
  { v: '0.40', date: '2026-11-15',
    fr: ['Une soirée peut maintenant avoir autant de types que nécessaire', 'Events : nouveau filtre « Organisateurs » avec leurs logos', 'La recherche trouve « eventstorm » comme « Event Storm »', 'Le prix du vestiaire est affiché quand il est payant', 'Billetterie pas encore ouverte : active une alerte pour être prévenu'],
    en: ['An event can now have as many types as needed', 'Events: new “Organisers” filter with their logos', 'Search finds “eventstorm” as “Event Storm”', 'The cloakroom price is shown when it is paid', 'Ticketing not open yet: set an alert to be notified'],
    de: ['Eine Party kann jetzt beliebig viele Arten haben', 'Events: neuer Filter „Veranstalter“ mit Logos', 'Die Suche findet „eventstorm“ auch als „Event Storm“', 'Der Garderobenpreis wird angezeigt, wenn sie kostenpflichtig ist', 'Ticketverkauf noch nicht offen: Alarm aktivieren und benachrichtigt werden'] },
  { v: '0.38', date: '2026-11-15',
    fr: ['Communauté : la carte est maintenant aussi grande que celle des soirées', 'L’onglet Explorer s’appelle désormais Events'],
    en: ['Community: the map is now as big as the events map', 'The Explore tab is now called Events'],
    de: ['Community: Die Karte ist jetzt so groß wie die Party-Karte', 'Der Tab Entdecken heißt jetzt Events'] },
  { v: '0.37', date: '2026-11-15',
    fr: ['Messagerie plus visible dans Communauté : discute en illimité avec les membres d’EuroKink !', 'Les badges obtenus s’affichent sur la fiche de chaque membre', 'Le badge Pionnier est réservé aux 100 premiers membres'],
    en: ['Messages are easier to find in Community: chat without limits with EuroKink members!', 'Earned badges now show on every member’s profile', 'The Pioneer badge is reserved for the first 100 members'],
    de: ['Nachrichten sind unter Community besser sichtbar: Chatte unbegrenzt mit den Mitgliedern von EuroKink!', 'Erhaltene Abzeichen erscheinen jetzt im Profil jedes Mitglieds', 'Das Pionier-Abzeichen gibt es nur für die ersten 100 Mitglieder'] },
  { v: '0.35', date: '2026-11-13',
    fr: ['Nouveau mini-jeu : MemoryKink, dans Communauté. Retrouve les paires le plus vite possible !', 'Défi de la semaine : le meilleur score gagne le badge 🏆 Champion de la semaine, remis en jeu chaque lundi', 'Cartes : le nom des pays s’affiche quand tu dézoomes', 'Fiche soirée : le prix est affiché à côté du titre'],
    en: ['New mini game: MemoryKink, in Community. Find the pairs as fast as you can!', 'Weekly challenge: the best score wins the 🏆 Champion of the week badge, up for grabs every Monday', 'Maps: country names appear when you zoom out', 'Event page: the price is shown next to the title'],
    de: ['Neues Minispiel: MemoryKink, unter Community. Finde die Paare so schnell wie möglich!', 'Wochen-Challenge: Die beste Punktzahl gewinnt das Abzeichen 🏆 Champion der Woche, jeden Montag neu vergeben', 'Karten: Ländernamen erscheinen beim Herauszoomen', 'Party-Seite: Der Preis steht neben dem Titel'] },
  { v: '0.28', date: '2026-11-12',
    fr: ['Nouvelle alerte : sois prévenu quand une soirée est publiée près de chez toi (Paramètres › Notifications)', 'Accueil : les soirées les plus proches de toi quand rien n’est prévu ce week-end', 'CGU, confidentialité et charte disponibles en anglais et en allemand'],
    en: ['New alert: get notified when an event is published near you (Settings › Notifications)', 'Home: the events closest to you when nothing is on this weekend', 'Terms, privacy and guidelines now available in English and German'],
    de: ['Neuer Hinweis: Lass dich benachrichtigen, wenn eine Party in deiner Nähe veröffentlicht wird (Einstellungen › Benachrichtigungen)', 'Startseite: die Partys, die dir am nächsten sind, wenn dieses Wochenende nichts los ist', 'Nutzungsbedingungen, Datenschutz und Richtlinien jetzt auf Englisch und Deutsch'] },
  { v: '0.26', date: '2026-11-12',
    fr: ['Point vert : vois qui est en ligne, et « Vu à… » dans les messages', 'Accusés de distribution et de lecture : ✓ envoyé, ✓✓ distribué, ✓✓ bleu lu', 'Tu peux te rendre discret : Paramètres › Afficher quand je suis en ligne'],
    en: ['Green dot: see who’s online, and “Seen at…” in messages', 'Delivery and read receipts: ✓ sent, ✓✓ delivered, blue ✓✓ read', 'Stay discreet if you like: Settings › Show when I’m online'],
    de: ['Grüner Punkt: Sieh, wer online ist, und „Gesehen um…“ in Nachrichten', 'Zustell- und Lesebestätigungen: ✓ gesendet, ✓✓ zugestellt, blaue ✓✓ gelesen', 'Bleib diskret, wenn du willst: Einstellungen › Anzeigen, wenn ich online bin'] },
  { v: '0.25', date: '2026-11-12',
    fr: ['Messagerie privée : écris aux membres depuis leur fiche, le premier message est une demande à accepter', 'L’appli parle français, anglais et allemand (Paramètres › Langue), et traduit les descriptions des soirées', 'Toute l’Europe sur la carte, avec les prix dans la monnaie de chaque pays'],
    en: ['Private messages: write to members from their profile, your first message is a request they can accept', 'The app speaks French, English and German (Settings › Language) and translates event descriptions', 'All of Europe on the map, with prices in each country’s currency'],
    de: ['Private Nachrichten: Schreib Mitgliedern über ihr Profil, die erste Nachricht ist eine Anfrage zum Annehmen', 'Die App spricht Französisch, Englisch und Deutsch (Einstellungen › Sprache) und übersetzt Partybeschreibungen', 'Ganz Europa auf der Karte, mit Preisen in der Währung jedes Landes'] },
  { v: '0.17', date: '2026-11-12',
    fr: ['Carte et liste des membres dans la Communauté', 'Fiches membres avec présentation et centres d’intérêt', '« Qui y va ? » sur chaque soirée'],
    en: ['Member map and list in the Community', 'Member profiles with an introduction and interests', '“Who’s going?” on every event'],
    de: ['Mitgliederkarte und -liste in der Community', 'Mitgliederprofile mit Vorstellung und Interessen', '„Wer geht hin?“ bei jeder Party'] }
];
const NEWS_KEY = 'ek.newsSeen';
const newsSeen = () => { try { return localStorage.getItem(NEWS_KEY) || ''; } catch (e) { return NEWS[0].v; } };
const newsItems = (n) => n[LANG] || n.fr;
// Message temporaire de lancement : l'agenda se remplit petit à petit
const EARLY_KEY = 'ek.earlyHide';
// Ville jamais choisie (anciennes inscriptions) : on invite le membre à la renseigner
function cityCard() {
  if (!profile || profile.latitude != null) return '';
  const t = {
    fr: ['Indique ta ville', 'Elle sert à te montrer les soirées proches et à t’alerter quand une nouvelle est annoncée près de chez toi.', 'Choisir ma ville'],
    en: ['Add your city', 'It’s used to show you nearby events and to alert you when a new one is announced near you.', 'Choose my city'],
    de: ['Gib deine Stadt an', 'Damit zeigen wir dir Partys in der Nähe und benachrichtigen dich, wenn eine neue in deiner Nähe angekündigt wird.', 'Meine Stadt wählen']
  }[LANG];
  return `<div class="card early-card" data-no-i18n><div class="early-top"><span class="msg-card-ic">${I.pin}</span><strong>${t[0]}</strong></div>
    <p class="muted tiny">${t[1]}</p><a class="btn btn-red btn-block" href="#/parametres">${t[2]}</a></div>`;
}
// --- Installation sur l'écran d'accueil (iPhone, Android, navigateurs intégrés) ---
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (ev) => { ev.preventDefault(); deferredInstall = ev; });
window.addEventListener('appinstalled', () => { deferredInstall = null; try { localStorage.setItem('ek.installHide', '1'); } catch (e) { /* */ } });
const isMobile = () => isIos() || /android/i.test(navigator.userAgent);
const inAppBrowser = () => /Instagram|FBAN|FBAV|FB_IAB|FBIOS|Snapchat|TikTok|musical_ly|LinkedInApp|Twitter|Line\//i.test(navigator.userAgent);
const canInstall = () => isMobile() && !isStandalone();
const IT = {
  fr: { title: 'Installe EuroKink sur ton téléphone', sub: 'Une icône sur l’écran d’accueil, en plein écran, avec les notifications.', btn: 'Comment faire ?', install: 'Installer EuroKink', close: 'Fermer', copy: 'Copier le lien', copied: 'Lien copié : colle-le dans Safari', copiedA: 'Lien copié : colle-le dans Chrome',
    inapp: ['Tu es dans le navigateur d’une autre appli (Instagram, Facebook…) : l’installation n’y est pas possible.', 'Touche le bouton ••• ou ⋮ en haut à droite, puis « Ouvrir dans le navigateur » (Safari sur iPhone, Chrome sur Android).', 'Ou copie le lien ci-dessous et colle-le dans ton navigateur, puis suis les étapes.'],
    ios: ['Ouvre eurokink.eu dans <b>Safari</b> (ou Chrome).', 'Touche le bouton <b>Partager</b> {share}. Sur iOS 26, il se trouve dans le menu <b>•••</b> en bas à droite.', 'Fais défiler et touche <b>« Sur l’écran d’accueil »</b>.', 'Laisse <b>« Ouvrir comme app web »</b> activé, puis touche <b>Ajouter</b>.', 'Ouvre EuroKink depuis la nouvelle icône, puis reconnecte-toi si besoin.'],
    and: ['Ouvre eurokink.eu dans <b>Chrome</b> (ou Samsung Internet).', 'Touche le menu <b>⋮</b> en haut à droite (≡ en bas sur Samsung Internet).', 'Touche <b>« Installer l’application »</b> ou <b>« Ajouter à l’écran d’accueil »</b>.', 'Confirme avec <b>Installer</b>, puis ouvre EuroKink depuis la nouvelle icône.'] },
  en: { title: 'Install EuroKink on your phone', sub: 'An icon on your home screen, full screen, with notifications.', btn: 'How?', install: 'Install EuroKink', close: 'Close', copy: 'Copy the link', copied: 'Link copied: paste it in Safari', copiedA: 'Link copied: paste it in Chrome',
    inapp: ['You are in another app’s browser (Instagram, Facebook…): installing isn’t possible there.', 'Tap the ••• or ⋮ button at the top right, then “Open in browser” (Safari on iPhone, Chrome on Android).', 'Or copy the link below, paste it in your browser and follow the steps.'],
    ios: ['Open eurokink.eu in <b>Safari</b> (or Chrome).', 'Tap the <b>Share</b> button {share}. On iOS 26 it is in the <b>•••</b> menu at the bottom right.', 'Scroll down and tap <b>“Add to Home Screen”</b>.', 'Keep <b>“Open as Web App”</b> on, then tap <b>Add</b>.', 'Open EuroKink from the new icon and sign in again if needed.'],
    and: ['Open eurokink.eu in <b>Chrome</b> (or Samsung Internet).', 'Tap the <b>⋮</b> menu at the top right (≡ at the bottom in Samsung Internet).', 'Tap <b>“Install app”</b> or <b>“Add to Home screen”</b>.', 'Confirm with <b>Install</b>, then open EuroKink from the new icon.'] },
  de: { title: 'Installiere EuroKink auf deinem Handy', sub: 'Ein Symbol auf dem Startbildschirm, Vollbild, mit Benachrichtigungen.', btn: 'Wie geht das?', install: 'EuroKink installieren', close: 'Schließen', copy: 'Link kopieren', copied: 'Link kopiert: füge ihn in Safari ein', copiedA: 'Link kopiert: füge ihn in Chrome ein',
    inapp: ['Du bist im Browser einer anderen App (Instagram, Facebook…): Dort ist keine Installation möglich.', 'Tippe oben rechts auf ••• oder ⋮ und dann auf „Im Browser öffnen“ (Safari auf dem iPhone, Chrome auf Android).', 'Oder kopiere den Link unten, füge ihn in deinen Browser ein und folge den Schritten.'],
    ios: ['Öffne eurokink.eu in <b>Safari</b> (oder Chrome).', 'Tippe auf <b>Teilen</b> {share}. Unter iOS 26 findest du es im Menü <b>•••</b> unten rechts.', 'Scrolle nach unten und tippe auf <b>„Zum Home-Bildschirm“</b>.', 'Lass <b>„Als Web-App öffnen“</b> aktiviert und tippe auf <b>Hinzufügen</b>.', 'Öffne EuroKink über das neue Symbol und melde dich ggf. erneut an.'],
    and: ['Öffne eurokink.eu in <b>Chrome</b> (oder Samsung Internet).', 'Tippe oben rechts auf das Menü <b>⋮</b> (≡ unten bei Samsung Internet).', 'Tippe auf <b>„App installieren“</b> oder <b>„Zum Startbildschirm hinzufügen“</b>.', 'Bestätige mit <b>Installieren</b> und öffne EuroKink über das neue Symbol.'] }
};
function installCard(small) {
  if (!canInstall()) return '';
  const t = IT[LANG] || IT.fr;
  if (small) return `<button class="btn btn-ghost btn-block" data-act="install-help" data-no-i18n>${I.download}<span>${t.title}</span></button>`;
  try { if (localStorage.getItem('ek.installHide')) return ''; } catch (e) { /* */ }
  return `<div class="card early-card" data-no-i18n><div class="early-top"><span class="msg-card-ic">${I.download}</span><strong>${t.title}</strong>
    <button class="icon-btn small" data-act="install-close" aria-label="${t.close}">${I.close}</button></div>
    <p class="muted tiny">${t.sub}</p><button class="btn btn-red btn-block" data-act="install-help">${deferredInstall ? t.install : t.btn}</button></div>`;
}
async function installHelp() {
  const t = IT[LANG] || IT.fr;
  if (deferredInstall && !inAppBrowser()) {
    deferredInstall.prompt();
    try { await deferredInstall.userChoice; } catch (e) { /* */ }
    deferredInstall = null; render(); return;
  }
  const steps = inAppBrowser() ? t.inapp : isIos() ? t.ios : t.and;
  const el = sheet(`<div data-no-i18n><h2>${I.download} ${t.title}</h2>
    <ol class="install-steps">${steps.map((s) => `<li>${s.replace('{share}', `<span class="ios-share">${I.share}</span>`)}</li>`).join('')}</ol>
    ${inAppBrowser() || !/safari/i.test(navigator.userAgent) || /crios|fxios|edgios/i.test(navigator.userAgent) ? `<button class="btn btn-ghost btn-block" data-copy-link>${t.copy}</button>` : ''}
    <button class="btn btn-red btn-block" data-sheet-close>${t.close}</button></div>`);
  const cp = el.querySelector('[data-copy-link]');
  if (cp) cp.addEventListener('click', () => {
    const url = 'https://eurokink.eu/';
    const done = () => toast(isIos() ? t.copied : t.copiedA);
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, () => prompt('', url)); else prompt('', url);
  });
}

function earlyCard() {
  try { if (localStorage.getItem(EARLY_KEY)) return ''; } catch (e) { /* stockage indisponible */ }
  const t = {
    fr: ['EuroKink fait ses premiers pas', 'L’appli vient d’ouvrir : les soirées arrivent petit à petit, partout en Europe. Une soirée manque ? Propose-la, on la publie après vérification.', 'Proposer une soirée'],
    en: ['EuroKink is just getting started', 'The app has just opened: events are being added little by little, all over Europe. Missing one? Suggest it and we’ll publish it once checked.', 'Suggest an event'],
    de: ['EuroKink steht noch am Anfang', 'Die App ist gerade gestartet: Nach und nach kommen Partys aus ganz Europa dazu. Fehlt eine? Schlag sie vor, wir veröffentlichen sie nach Prüfung.', 'Party vorschlagen']
  }[LANG];
  return `<div class="card early-card" data-no-i18n><div class="early-top"><span class="msg-card-ic">${I.flag}</span><strong>${t[0]}</strong>
    <button class="icon-btn small" data-act="early-close" aria-label="${{ fr: 'Fermer', en: 'Close', de: 'Schließen' }[LANG]}">${I.close}</button></div>
    <p class="muted tiny">${t[1]}</p><a class="btn btn-red btn-block" href="#/proposer">${I.plus}<span>${t[2]}</span></a></div>`;
}
// Annonce du mini-jeu sur l'accueil (jusqu'à ce qu'on la ferme ou qu'on joue)
const GAME_PROMO_KEY = 'ek.gamePromo.memory';
const gamePromoSeen = () => { try { return localStorage.getItem(GAME_PROMO_KEY) === '1'; } catch (e) { return true; } };
const gamePromoDone = () => { try { localStorage.setItem(GAME_PROMO_KEY, '1'); } catch (e) { /* stockage indisponible */ } };
function gamePromoCard() {
  if (!loggedIn() || gamePromoSeen()) return '';
  const t = {
    fr: ['Nouveau : le mini-jeu MemoryKink', 'Retrouve les paires le plus vite possible. Chaque semaine, le meilleur score gagne le badge 🏆 Champion de la semaine sur son profil. Le titre est remis en jeu tous les lundis !', 'Jouer'],
    en: ['New: the MemoryKink mini game', 'Find the pairs as fast as you can. Every week, the best score wins the 🏆 Champion of the week badge on their profile. The title is up for grabs again every Monday!', 'Play'],
    de: ['Neu: das Minispiel MemoryKink', 'Finde die Paare so schnell wie möglich. Jede Woche gewinnt die beste Punktzahl das Abzeichen 🏆 Champion der Woche im Profil. Jeden Montag wird der Titel neu vergeben!', 'Spielen']
  }[LANG];
  return `<div class="card early-card game-promo" data-no-i18n><div class="early-top">${gameLogo()}<strong>${t[0]}</strong>
    <button class="icon-btn small" data-act="game-promo-close" aria-label="${{ fr: 'Fermer', en: 'Close', de: 'Schließen' }[LANG]}">${I.close}</button></div>
    <p class="muted tiny">${t[1]}</p><a class="btn btn-red btn-block" href="#/jeu/memory">${t[2]}</a></div>`;
}
function newsCard() {
  const n = NEWS[0];
  if (!loggedIn() || newsSeen() === n.v) return '';
  const title = { fr: 'Nouveau dans EuroKink', en: 'New in EuroKink', de: 'Neu bei EuroKink' }[LANG];
  return `<div class="card news-card" data-no-i18n><span class="msg-card-ic">${I.star}</span>
    <button class="news-main" data-act="news-open"><strong>${title}</strong><span class="muted tiny">${esc(newsItems(n)[0])}</span></button>
    <button class="icon-btn small" data-act="news-close" aria-label="${{ fr: 'Fermer', en: 'Close', de: 'Schließen' }[LANG]}">${I.close}</button></div>`;
}
function newsSheet() {
  const head = { fr: 'Nouveautés', en: 'What’s new', de: 'Neuigkeiten' }[LANG];
  const df = fmt({ day: 'numeric', month: 'long', year: 'numeric' });
  const el = sheet(`<div class="sheet-head"><h2>${head}</h2><button class="icon-btn small" data-sheet-close aria-label="Fermer">${I.close}</button></div>
    <div data-no-i18n>${NEWS.map((n) => `<div class="news-block"><div class="muted tiny">Version ${esc(n.v)} · ${df.format(new Date(n.date))}</div>
      <ul class="soon-list">${newsItems(n).map((x) => `<li>${I.check}<span>${esc(x)}</span></li>`).join('')}</ul></div>`).join('')}</div>`,
  () => { try { localStorage.setItem(NEWS_KEY, NEWS[0].v); } catch (e) { /* stockage indisponible */ } render(); });
  return el;
}

// Encart « Messages » de l'accueil : bien visible quand il y a du nouveau
function homeMsgCard(where = 'home') {
  if (!loggedIn()) return '';
  if (!convs || Date.now() - convsAt > 30000) loadConvs().then(() => { const h = location.hash || '#/'; if (h === '#/' || h.startsWith('#/communaute')) render(); });
  const fresh = (convs || []).filter((c) => Number(c.unread) > 0 && !c.blocked && c.status !== 'declined');
  if (!fresh.length) {
    if (where === 'comm') {
      return `<a class="card msg-card msg-card-comm" href="#/messages"><span class="msg-card-ic">${I.chat}</span>
        <div class="mr-main"><strong>Messagerie</strong><div class="muted tiny wrap">Discute en illimité avec les membres d’EuroKink !</div></div>${I.chevron}</a>`;
    }
    return `<a class="card msg-card" href="#/messages"><span class="msg-card-ic">${I.chat}</span>
      <div class="mr-main"><strong>Messages</strong><div class="muted tiny">Discute en illimité avec les membres d’EuroKink !</div></div>${I.chevron}</a>`;
  }
  const n = fresh.reduce((k, c) => k + Number(c.unread), 0);
  const c0 = fresh[0];
  const req = fresh.filter((c) => c.status === 'request' && !c.mine).length;
  const href = fresh.length === 1 ? `#/messages/${c0.id}` : '#/messages';
  return `<a class="card msg-card hot" href="${href}">
    <span class="av-stack">${fresh.slice(0, 3).map((c) => memberAv(c.other)).join('')}</span>
    <div class="mr-main"><strong>${n} nouveau${n > 1 ? 'x' : ''} message${n > 1 ? 's' : ''}</strong>
      <div class="tiny">${req ? `${req} demande${req > 1 ? 's' : ''} de message · ` : ''}<span data-no-i18n>${esc(c0.other.pseudo)}</span> : <span data-no-i18n>${esc((c0.last_preview || '').slice(0, 60))}</span></div></div>${I.chevron}</a>`;
}

function viewMessages() {
  const top = `<div class="sub-top"><a class="icon-btn" href="#/communaute" aria-label="Retour">${I.back}</a><h1 class="page-title small">Messages</h1></div>`;
  if (!convs || Date.now() - convsAt > 15000) {
    loadConvs().then(() => { if (location.hash === '#/messages') render(); });
    if (!convs) return `<section class="screen">${top}<div class="loading"><div class="spinner" aria-hidden="true"></div></div></section>`;
  }
  const requests = convs.filter((c) => c.status === 'request' && !c.mine && !c.blocked);
  const chats = convs.filter((c) => !requests.includes(c));
  const list = msgTab === 'requests' ? requests : chats;
  const row = (c) => `<a class="conv-row card" href="#/messages/${c.id}">${memberAv(c.other)}
    <div class="mr-main"><div class="conv-top"><strong>${esc(c.other.pseudo)}${teamBadge(c.other.team)}${c.other.official ? officialBadge() : c.other.org && !c.other.team ? orgBadge(['']) : ''}</strong><span class="muted tiny">${c.last_message_at ? msgWhen(c.last_message_at) : ''}</span></div>
      <div class="conv-prev ${c.unread ? 'unread' : ''}">${c.last_from_me ? '<span class="muted">Toi : </span>' : ''}<span data-no-i18n>${esc(c.last_preview || '')}</span></div>
      ${c.status === 'request' && c.mine && !isAdmin() ? '<div class="muted tiny">En attente d’acceptation</div>' : ''}${c.blocked ? '<div class="muted tiny">Bloqué</div>' : ''}</div>
    ${c.unread ? `<span class="count-pill">${c.unread}</span>` : ''}</a>`;
  return `<section class="screen">${top}
    <div class="seg seg-btn"><button class="${msgTab === 'chats' ? 'on' : ''}" data-act="msg-tab" data-tab="chats">Discussions</button><button class="${msgTab === 'requests' ? 'on' : ''}" data-act="msg-tab" data-tab="requests">Demandes${requests.length ? ` <span class="count-pill">${requests.length}</span>` : ''}</button></div>
    <div class="conv-list">${list.map(row).join('') || empty(msgTab === 'requests' ? 'Aucune demande de message.' : 'Aucune discussion pour le moment. Écris à un membre depuis sa fiche.')}</div>
    <p class="tiny muted center">Messages texte uniquement. Le premier message à un membre est une demande : il choisit de l’accepter ou non.</p>
  </section>`;
}

// Fil d'une conversation. param = id de conversation, ou « u-<id membre> » pour écrire à quelqu'un
function viewThread(param) {
  // Retour toujours vers la liste : l'historique peut être faussé (ouverture depuis une notification, redirection u-<id>)
  const back = `<a class="icon-btn" href="#/messages" aria-label="Retour">${I.back}</a>`;
  if (!convs) { loadConvs().then(() => { if ((location.hash || '').startsWith('#/messages/')) render(); }); return `<section class="screen">${accountTopRaw('Messages', '#/messages')}<div class="loading"><div class="spinner" aria-hidden="true"></div></div></section>`; }
  let c = null; let other = null;
  if (param.startsWith('u-')) {
    const uid = param.slice(2);
    c = convs.find((x) => x.other.id === uid) || null;
    if (c) { setTimeout(() => location.replace(`#/messages/${c.id}`), 0); return ''; }
    other = memberCache.get(uid) || (members || []).find((m) => m.id === uid);
    if (other === undefined) { viewMember(uid); return `<section class="screen">${accountTopRaw('Messages', '#/messages')}<div class="loading"><div class="spinner" aria-hidden="true"></div></div></section>`; }
    if (!other) return `<section class="screen">${accountTopRaw('Messages', '#/messages')}${empty('Ce profil est introuvable ou masqué.')}</section>`;
  } else {
    c = convs.find((x) => x.id === param);
    if (!c) { convsAt = 0; loadConvs().then(() => { if (convs.find((x) => x.id === param)) render(); }); return `<section class="screen">${accountTopRaw('Messages', '#/messages')}<div class="loading"><div class="spinner" aria-hidden="true"></div></div></section>`; }
    other = c.other;
  }
  const th = c ? (threads[c.id] = threads[c.id] || { msgs: [], lastId: 0, loaded: false }) : { msgs: [], loaded: true };
  if (c && !th.loaded) loadThread(c.id);
  const incomingRequest = c && c.status === 'request' && !c.mine;
  // Un admin n'est pas soumis aux demandes de message
  const pending = c && c.status === 'request' && c.mine && !isAdmin();
  const declined = c && c.status === 'declined' && !isAdmin();
  let lastDay = '';
  const bubbles = th.msgs.map((m) => {
    const day = fDayLong.format(new Date(m.created_at));
    const sep = day !== lastDay ? `<div class="msg-day">${esc(cap(day))}</div>` : ''; lastDay = day;
    const mine = m.sender_id === profile.id;
    let tick = '';
    if (mine && c) {
      const at = Date.parse(m.created_at);
      const st = c.other_read_at && Date.parse(c.other_read_at) >= at ? 'read' : c.other_delivered_at && Date.parse(c.other_delivered_at) >= at ? 'delivered' : 'sent';
      tick = ` <span class="tick ${st}" title="${{ sent: 'Envoyé', delivered: 'Distribué', read: 'Lu' }[st]}">${st === 'sent' ? '✓' : '✓✓'}</span>`;
    }
    return `${sep}<div class="msg ${mine ? 'me' : 'them'}"><div class="bubble" data-no-i18n>${linkApp(esc(nbsp(m.body)))}</div><span class="msg-time">${fTime.format(new Date(m.created_at))}${tick}</span></div>`;
  }).join('');
  const sys = other.id === SYSTEM_ID;
  const composer = sys ? `<p class="sys-note muted tiny center" data-no-i18n>${{ fr: 'Message automatique : pour nous contacter, écris à', en: 'Automatic message: to contact us, write to', de: 'Automatische Nachricht: Schreib uns an' }[LANG]} <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>`
    : declined || (c && c.blocked) ? '' : incomingRequest ? `<div class="msg-request card">
      <p><strong>${esc(other.pseudo)}</strong> souhaite discuter avec toi.</p>
      <div class="adm-actions"><button class="btn btn-red" data-act="msg-accept" data-id="${c.id}">Accepter</button><button class="btn btn-ghost" data-act="msg-decline" data-id="${c.id}">Refuser</button></div>
      <button class="link center" data-act="msg-block" data-user="${other.id}">Bloquer ce membre</button></div>`
    : `<form id="msgForm" class="msg-compose" data-to="${other.id}"><textarea name="body" rows="1" maxlength="2000" placeholder="Écris ton message…" aria-label="Message"></textarea><button class="icon-btn send" type="submit" aria-label="Envoyer">${I.send}</button></form>`;
  return `<section class="screen thread">
    <div class="thread-top">${back}<a class="thread-who" ${sys ? '' : `href="#/membre/${other.id}"`}>${memberAv(other)}<span class="tw-txt"><strong>${esc(other.pseudo)}</strong>${teamBadge(other.team)}${other.official || other.official_org ? officialBadge() : other.org && !other.team ? orgBadge(['']) : ''}${lastSeenLabel(other) ? `<span class="seen ${isOnline(other) ? 'on' : ''}">${lastSeenLabel(other)}</span>` : ''}</span></a>
      ${sys ? '' : `<button class="icon-btn" data-act="msg-menu" data-user="${other.id}" data-conv="${c ? c.id : ''}" aria-label="Options">${I.dots}</button>`}</div>
    <div class="msg-list" id="msgList">${bubbles || `<p class="muted center tiny">${c ? '' : 'Ton premier message sera envoyé comme une demande.'}</p>`}
      ${pending ? '<p class="muted center tiny">En attente d’acceptation : tu peux envoyer jusqu’à 3 messages.</p>' : ''}
      ${declined ? '<p class="muted center tiny">Ce membre n’a pas accepté ta demande.</p>' : ''}${c && c.blocked ? '<p class="muted center tiny">Tu as bloqué ce membre.</p>' : ''}</div>
    ${composer}
  </section>`;
}
// Redessine l'écran en gardant le texte en cours, le curseur et le clavier ouvert
function rerenderKeepDraft() {
  const ta = $('#msgForm textarea'); const v = ta ? ta.value : ''; const foc = !!ta && document.activeElement === ta;
  const a = ta ? ta.selectionStart : 0, b = ta ? ta.selectionEnd : 0;
  render();
  const nt = $('#msgForm textarea');
  if (nt && v) nt.value = v;
  if (nt && foc) { nt.focus({ preventScroll: true }); try { nt.setSelectionRange(a, b); } catch (e) { /* rien */ } }
  scrollThread();
}
// Un seul chargement à la fois par fil (évite les messages en double) ; une demande pendant un chargement en relance un après
function loadThread(id) {
  const th = threads[id] = threads[id] || { msgs: [], lastId: 0, loaded: false };
  if (th.busy) { th.again = true; return th.busy; }
  th.busy = loadThreadOnce(id, th).then(() => { th.busy = null; if (th.again) { th.again = false; return loadThread(id); } return undefined; });
  return th.busy;
}
async function loadThreadOnce(id, th) {
  try {
    const got = await sb.select('messages', `conversation_id=eq.${id}&id=gt.${th.lastId}&select=id,sender_id,body,created_at&order=id.asc&limit=500`);
    const first = !th.loaded; th.loaded = true;
    const rows = got.filter((m) => m.id > th.lastId);
    if (rows.length) {
      th.msgs.push(...rows); th.lastId = rows[rows.length - 1].id;
      if (rows.some((m) => m.sender_id !== profile.id)) sb.rpc('mark_conversation_read', { p_conv: id }).then(() => { const c = convs && convs.find((x) => x.id === id); if (c) c.unread = 0; refreshUnread(); }).catch(() => {});
    }
    if ((first || rows.length) && location.hash === `#/messages/${id}`) rerenderKeepDraft();
  } catch (e) { th.loaded = true; }
}
document.addEventListener('error', (ev) => {
  const t = ev.target;
  if (!(t instanceof HTMLImageElement) || !t.dataset.err) return;
  if (t.dataset.err === 'hero' && t.parentNode) t.parentNode.classList.remove('has-img');
  if (t.dataset.err === 'broken') { const p = t.closest('.img-preview'); if (p) p.classList.add('broken'); return; }
  t.remove();
}, true);
function scrollThread() { const l = $('#msgList'); if (l) l.scrollTop = l.scrollHeight; }
// Fil de discussion en plein écran, ajusté à la zone visible : le clavier iOS réduit la zone, l'en-tête reste en haut
let vvFull = 0;
window.addEventListener('orientationchange', () => { vvFull = 0; setTimeout(vvSync, 400); });
function vvSync() {
  const v = window.visualViewport; if (!v) return;
  const st = document.documentElement.style;
  st.setProperty('--vv-h', `${Math.round(v.height)}px`); st.setProperty('--vv-top', `${Math.round(v.offsetTop)}px`);
  // Hauteur max observée = écran sans clavier (sur iOS, innerHeight rétrécit aussi avec le clavier)
  vvFull = Math.max(vvFull, v.height, document.activeElement && document.activeElement.matches('input,textarea') ? 0 : window.innerHeight);
  const kb = v.height < vvFull - 120;
  if (kb !== document.body.classList.contains('kb')) { document.body.classList.toggle('kb', kb); if (kb) setTimeout(scrollThread, 50); }
}
if (window.visualViewport) { visualViewport.addEventListener('resize', vvSync); visualViewport.addEventListener('scroll', vvSync); }
vvSync();
function startMsgPoll(id) {
  clearInterval(msgPoll);
  msgPoll = setInterval(() => {
    if (location.hash !== `#/messages/${id}`) { clearInterval(msgPoll); return; }
    if (document.visibilityState === 'visible') {
      loadThread(id);
      msgPollN = (msgPollN + 1) % 3;
      if (!msgPollN) {   // toutes les 12 s : lu / distribué / en ligne
        const before = JSON.stringify(convs && convs.find((x) => x.id === id));
        loadConvs().then(() => { if (location.hash === `#/messages/${id}` && JSON.stringify(convs.find((x) => x.id === id)) !== before) rerenderKeepDraft(); });
      }
    }
  }, 4000);
}
async function sendMessage(form) {
  const ta = form.querySelector('textarea'); const body = ta.value.trim();
  if (!body) return;
  const btn = form.querySelector('button'); btn.disabled = true;
  try {
    const id = await sb.rpc('send_message', { p_to: form.dataset.to, p_body: body });
    ta.value = '';
    convsAt = 0; await loadConvs();
    if (location.hash !== `#/messages/${id}`) location.replace(`#/messages/${id}`);
    await loadThread(id);
    render(); scrollThread();
  } catch (err) { toast(err.message); }
  btn.disabled = false;
}
function msgMenu(userId, convId) {
  const c = convs && convs.find((x) => x.id === convId);
  const el = sheet(`<h2>Options</h2>
    <div class="practical flat">
      <a class="line-btn" href="#/membre/${userId}" data-go>${I.user}<span>Voir le profil</span>${I.chevron}</a>
      <button class="line-btn" data-m="block">${I.lock}<span>${c && c.blocked ? 'Débloquer ce membre' : 'Bloquer ce membre'}</span>${I.chevron}</button>
      <button class="line-btn" data-m="report">${I.flag}<span>Signaler ce membre</span>${I.chevron}</button>
      ${convId ? `<button class="line-btn danger" data-m="hide">${I.trash}<span>Supprimer la conversation</span>${I.chevron}</button>` : ''}
    </div><button class="btn btn-ghost btn-block" data-sheet-close>Fermer</button>`);
  el.addEventListener('click', async (ev) => {
    const go = ev.target.closest('[data-go]'); if (go) { ev.preventDefault(); closeOverlay(); setTimeout(() => navigate(go.getAttribute('href')), 120); return; }
    const b = ev.target.closest('[data-m]'); if (!b) return;
    const what = b.dataset.m;
    if (what === 'report') { closeOverlay(); setTimeout(() => reportMember(userId), 150); return; }
    try {
      if (what === 'block') { const on = !(c && c.blocked); await sb.rpc('block_member', { p_user: userId, p_block: on }); toast(on ? 'Membre bloqué' : 'Membre débloqué'); }
      if (what === 'hide') { if (!confirm(t('Supprimer cette conversation de ta liste ?'))) return; await sb.rpc('hide_conversation', { p_conv: convId }); toast('Conversation supprimée'); }
      closeOverlay(); convsAt = 0; await loadConvs(); setTimeout(() => navigate('#/messages'), 120);
    } catch (err) { toast(err.message); }
  });
}

// Fiche d'un membre
const memberCache = new Map();
const fMonth = fmt({ month: 'long', year: 'numeric' });
function viewMember(id) {
  const back = `<div class="sub-top"><button class="icon-btn" data-act="back" aria-label="Retour">${I.back}</button><h1 class="page-title small">Membre</h1></div>`;
  if (!isUuid(id)) return `<section class="screen">${back}${empty('Profil introuvable.')}</section>`;
  const mine = profile && id === profile.id;
  const m = mine ? profile : memberCache.get(id);
  if (m === undefined) {
    sb.select('profiles', `id=eq.${id}&select=id,pseudo,avatar_path,city,postal_code,latitude,longitude,bio,interests,member_number,created_at,last_seen_at,role,is_invisible,suspended_until,suspension_reason,org_names,official_org`)
      .then((r) => { memberCache.set(id, r[0] || null); }).catch(() => memberCache.set(id, null))
      .then(() => { if (location.hash === `#/membre/${id}`) render(); });
    return `<section class="screen">${back}<div class="loading"><div class="spinner" aria-hidden="true"></div></div></section>`;
  }
  if (!m) return `<section class="screen">${back}${empty('Ce profil est introuvable ou masqué.')}</section>`;
  const av = m.avatar_path ? sb.publicUrl('avatars', m.avatar_path) : '';
  const offOrg = m.official_org ? ((memberOrgsCache.get(m.id) || []).find((o) => o.id === m.official_org) || null) : null;
  const susp = isAdmin() && m.suspended_until && new Date(m.suspended_until) > new Date();
  return `<section class="screen">${back}
    ${susp ? `<div class="card mod-banner">${I.lock}<div><strong>Profil suspendu ${new Date(m.suspended_until).getFullYear() > 2100 ? 'jusqu’à nouvel ordre' : `jusqu’au ${fDate.format(new Date(m.suspended_until))}`}</strong>${m.suspension_reason ? `<div class="muted tiny">Motif : ${esc(m.suspension_reason)}</div>` : ''}</div></div>` : ''}
    ${isAdmin() && m.is_invisible ? '<p class="tiny muted center">Profil invisible : seuls les admins voient cette fiche.</p>' : ''}
    <div class="member-head">
      ${offOrg && offOrg.logo_path ? `<div class="member-av official-av">${orgLogo({ name: offOrg.name, logo: offOrg.logo_path })}</div>` : av ? `<button class="avatar member-av${!mine && isOnline(m) ? ' is-online' : ''}" data-act="img-view" data-src="${esc(av)}" aria-label="Agrandir la photo"><img src="${esc(av)}" alt=""></button>` : `<div class="avatar member-av${!mine && isOnline(m) ? ' is-online' : ''}">${esc(m.pseudo.charAt(0).toUpperCase())}</div>`}
      <div class="pseudo">${esc(m.pseudo)}</div>${teamBadge(m.role === 'admin')}${champBadge(m.id)}${m.official_org ? officialBadge() : orgBadge(m.org_names, true)}${Array.isArray(passportCache.get(m.id)) && passportCache.get(m.id).some((b) => b.code === 'pioneer' && b.earned_at) ? '<span class="pill-red">PIONNIER</span>' : ''}${Array.isArray(passportCache.get(m.id)) && passportCache.get(m.id).some((b) => b.code === 'supporter' && b.earned_at) ? `<span class="pill-red">${I.heart}SOUTIEN</span>` : ''}
      ${!mine && lastSeenLabel(m) ? `<div class="seen ${isOnline(m) ? 'on' : ''}">${lastSeenLabel(m)}</div>` : ''}
      <div class="muted">${esc(cityLabel({ name: m.city, postal: m.postal_code }))}${!mine && m.latitude != null ? ` · à ${memberKm(m)} km` : ''}</div>
      <div class="pills"><span class="pill-grey">Membre n° ${String(m.member_number || 0).padStart(4, '0')}</span>${m.created_at ? `<span class="pill-grey">Depuis ${fMonth.format(new Date(m.created_at))}</span>` : ''}</div>
    </div>
    <div class="card"><h2 class="card-title">Présentation</h2>${m.bio ? `<p class="bio">${ut(m.bio)}</p>` : `<p class="muted">${mine ? 'Tu n’as pas encore écrit de présentation.' : 'Pas encore de présentation.'}</p>`}</div>
    ${m.official_org && offOrg ? `<a class="line-btn rounded" href="#/organisateur/${offOrg.id}">${I.calendar}<span>Voir la page et les soirées${offOrg.upcoming ? ` (${offOrg.upcoming})` : ''}</span>${I.chevron}</a>` : ''}
    ${m.org_names && m.org_names.length ? memberOrgsCard(m.id, m.official_org) : ''}
    ${memberBadges(m.id, mine)}
    <div class="card"><h2 class="card-title">Centres d’intérêt</h2>${(m.interests || []).length ? `<div class="chips wrap">${interestChips(m.interests)}</div>` : `<p class="muted">${mine ? 'Choisis les types de soirée qui te plaisent.' : 'Non renseignés.'}</p>`}</div>
    ${(() => {
      if (!outingsCache.has(m.id)) { loadOutings(m.id); return ''; }
      const evs = outingsCache.get(m.id).map(eventById).filter((x) => x && new Date(x.endsAt) > new Date()).sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
      return `<h2 class="section-title">${mine ? 'Mes prochaines sorties' : 'Ses prochaines sorties'}</h2>${evs.length ? `<div class="list">${evs.map(eventRow).join('')}</div>` : `<p class="muted">${mine ? 'Touche « J’y vais » sur une soirée pour l’afficher ici.' : 'Aucune sortie visible pour le moment.'}</p>`}`;
    })()}
    ${mine && isAdmin() ? `<button class="btn btn-ghost btn-block mod-btn" data-act="moderate-member" data-id="${m.id}">${I.shield || I.lock}<span>Administration</span></button>` : ''}
    ${mine ? `<a class="btn btn-red btn-block" href="#/ma-fiche">Modifier ma fiche</a>
      <p class="tiny muted center">${state.invisible ? 'Ton profil est invisible : personne d’autre ne voit cette fiche.' : 'Cette fiche est visible des membres connectés.'}</p>`
      : `<a class="btn btn-red btn-block" href="#/messages/u-${m.id}">${I.chat}<span>Écrire un message</span></a>
        <button class="btn btn-ghost btn-block" data-act="follow-member" data-id="${m.id}">${following.has(m.id) ? `${I.check}<span>Suivi</span>` : `${I.plus}<span>Suivre</span>`}</button>
        <p class="tiny muted center">${following.has(m.id) ? 'Si tu réserves tes sorties « aux membres que je suis », il pourra les voir.' : 'Les membres que tu suis peuvent voir tes sorties si tu les leur réserves (Paramètres).'}</p>
        ${(isAdmin() || isOrganizer()) && m.id !== SYSTEM_ID && m.id !== OWNER_ID ? `<button class="btn btn-ghost btn-block" data-act="org-invite-member" data-id="${m.id}" data-pseudo="${esc(m.pseudo)}">${I.users}<span>Inviter à rejoindre une organisation</span></button>` : ''}
        ${isAdmin() && (m.id !== OWNER_ID || isOwner()) ? `<button class="btn btn-ghost btn-block mod-btn" data-act="moderate-member" data-id="${m.id}">${I.shield || I.lock}<span>Administration</span></button>`
          : `<button class="btn btn-ghost btn-block" data-act="report-member" data-id="${m.id}">${I.flag}<span>Signaler ce profil</span></button>`}`}
  </section>`;
}

function viewEditMember() {
  if (!loggedIn()) return viewProfile();
  const sel = new Set(profile.interests || []);
  return `<section class="screen"><div class="sub-top"><a class="icon-btn" href="#/membre/${profile.id}" aria-label="Retour">${I.back}</a><h1 class="page-title small">Ma fiche membre</h1></div>
    <form id="memberForm" class="card settings">
      <label class="field">Pseudo<input name="pseudo" required minlength="3" maxlength="30" value="${esc(profile.pseudo)}" autocomplete="off"><span class="hint">3 à 30 caractères, visible par la communauté.</span></label>
      <label class="field">Présentation<textarea name="bio" maxlength="500" rows="5" placeholder="Quelques mots sur toi, tes soirées préférées, ce que tu recherches comme sorties…">${esc(profile.bio || '')}</textarea><span class="hint"><span id="bioCount">${(profile.bio || '').length}</span> / 500 · Pas de contenu explicite ni de coordonnées personnelles.</span></label>
      <div class="field"><span>Centres d’intérêt <span class="muted tiny">(8 maximum)</span></span>
        <div class="chips wrap" id="intChips">${EVENT_TYPES.map((t) => `<button type="button" class="chip ${sel.has(t.slug) ? 'on' : ''}" data-act="interest" data-type="${t.slug}" aria-pressed="${sel.has(t.slug)}">${esc(t.name)}</button>`).join('')}</div></div>
      <p class="form-error" id="formError" role="alert" hidden></p>
      <button class="btn btn-red btn-block" type="submit">Enregistrer</button>
    </form></section>`;
}

async function saveMemberForm(form) {
  const btn = form.querySelector('button[type=submit]');
  const bio = String(new FormData(form).get('bio') || '').trim().slice(0, 500) || null;
  const interests = [...form.querySelectorAll('[data-act=interest].on')].map((b) => b.dataset.type).slice(0, 8);
  const pseudo = String(new FormData(form).get('pseudo') || '').trim().replace(/\s+/g, ' ');
  if (pseudo.length < 3 || pseudo.length > 30) return formError(form, 'Ton pseudo doit faire entre 3 et 30 caractères.');
  const patch = { bio, interests };
  btn.disabled = true;
  try {
    if (pseudo !== profile.pseudo) {
      if (pseudo.toLowerCase() !== String(profile.pseudo).toLowerCase() && !(await sb.rpc('pseudo_available', { p_pseudo: pseudo }))) throw new Error('Ce pseudo est déjà pris ou réservé, choisis-en un autre.');
      patch.pseudo = pseudo;
    }
    const rows = await updateMyProfile(patch);
    profile = (rows && rows[0]) || { ...profile, ...patch };
    memberCache.delete(profile.id);
    membersAt = 0;
    toast('Fiche enregistrée');
    navigate(`#/membre/${profile.id}`);
  } catch (err) { formError(form, err.message); btn.disabled = false; }
}

// Modération (admins) : avertissement, suspension, suppression définitive
function admAccountHtml(a, mine) {
  const prov = (a.providers || []).map((x) => (x === 'google' ? 'Google' : x === 'email' ? 'e-mail' : x)).join(', ');
  return `<div class="mod-sec"><strong>${I.user} Compte</strong>
      <p class="tiny"><span class="muted">E-mail :</span> <span data-no-i18n>${esc(a.email || '?')}</span> ${a.email ? `<button class="link" data-adm="copy-email">Copier</button>` : ''}</p>
      <p class="tiny muted">${a.email_confirmed ? 'Adresse e-mail confirmée' : 'Adresse e-mail pas encore confirmée'} · <span>Connexion par ${prov || 'e-mail'}</span>${a.last_sign_in_at ? ` · <span>dernière connexion le ${fDate.format(new Date(a.last_sign_in_at))}</span>` : ''}</p>
      ${a.email_confirmed ? '' : `<div class="adm-actions"><button class="btn btn-red" data-adm="confirm">Confirmer l’adresse</button><button class="btn btn-ghost" data-adm="resend">Renvoyer l’e-mail</button></div>`}
</div>
    <div class="mod-sec"><strong>${I.shield || I.lock} Rôle : ${a.id === OWNER_ID ? 'fondateur' : a.role === 'admin' ? 'administrateur' : 'membre'}</strong>
      <p class="muted tiny">${a.id === OWNER_ID ? 'Compte protégé : personne d’autre que toi ne peut agir dessus.' : isOwner() ? 'Un administrateur a accès à l’espace admin et peut tout faire dans l’appli, sauf agir sur ton compte et nommer d’autres admins.' : 'Seul le fondateur peut nommer ou retirer un administrateur.'}</p>
      ${a.id === OWNER_ID || !isOwner() ? '' : `<button class="btn btn-ghost btn-block${a.role === 'admin' ? ' danger-text' : ''}" data-adm="role" data-on="${a.role === 'admin' ? '' : '1'}">${a.role === 'admin' ? 'Retirer le rôle d’administrateur' : 'Rendre administrateur'}</button>`}</div>
    <div class="mod-sec"><strong>${I.users} Organisations gérées</strong>
      ${a.orgs.length ? a.orgs.map((o) => `<div class="adm-org-row">${orgLogo({ name: o.name, logo: o.logo_path }, 'sm')}<a href="#/orga/${o.id}" class="aor-name">${esc(o.name)}</a><button class="btn btn-ghost btn-sm" data-adm="org-remove" data-org="${o.id}" data-name="${esc(o.name)}">Retirer</button></div>`).join('') : '<p class="muted tiny">Aucune.</p>'}
      <button class="btn btn-ghost btn-block" data-adm="org-add">${I.plus}<span>Ajouter à une organisation</span></button></div>`;
}

function moderateMember(id) {
  const m = memberCache.get(id) || (profile && profile.id === id ? profile : null);
  if (!m) return;
  const mine = profile && id === profile.id;
  const susp = m.suspended_until && new Date(m.suspended_until) > new Date();
  let acc = null;
  if (id === OWNER_ID && !isOwner()) {
    sheet(`<h2>Administration · ${esc(m.pseudo)}</h2><p class="muted">Compte du fondateur d’EuroKink : il est protégé, personne d’autre que lui ne peut agir dessus.</p><button class="btn btn-ghost btn-block" data-sheet-close>Fermer</button>`);
    return;
  }
  const el = sheet(`<h2>Administration · ${esc(m.pseudo)}</h2>
    <div id="admAcc"><div class="loading"><div class="spinner" aria-hidden="true"></div></div></div>
    ${mine ? '<button class="btn btn-ghost btn-block" data-sheet-close>Fermer</button>' : `<div class="mod-sec"><strong>${I.bell} Envoyer un avertissement</strong>
      <p class="muted tiny">Le membre le reçoit en notification et doit le lire à sa prochaine ouverture de l’appli.</p>
      <label class="field">Message<textarea id="modWarn" rows="3" maxlength="1000" placeholder="Ex. : merci de respecter la charte, les propos à caractère sexuel ne sont pas autorisés dans les messages."></textarea></label>
      <button class="btn btn-ghost btn-block" data-mod="warn">Envoyer l’avertissement</button></div>
    <div class="mod-sec"><strong>${I.lock} ${susp ? 'Suspension en cours' : 'Suspendre le profil'}</strong>
      ${susp ? `<p class="muted tiny">Suspendu ${new Date(m.suspended_until).getFullYear() > 2100 ? 'jusqu’à nouvel ordre' : `jusqu’au ${fDate.format(new Date(m.suspended_until))}`}${m.suspension_reason ? ` · ${esc(m.suspension_reason)}` : ''}.</p>
        <button class="btn btn-ghost btn-block" data-mod="unsuspend">Lever la suspension</button>`
      : `<p class="muted tiny">Le membre est déconnecté, ne peut plus se connecter et son profil disparaît pour les autres pendant la durée choisie.</p>
        <label class="field">Durée<select id="modDays"><option value="1">1 jour</option><option value="7" selected>7 jours</option><option value="30">30 jours</option><option value="">Jusqu’à nouvel ordre</option></select></label>
        <label class="field">Motif (visible des admins)<input id="modReason" maxlength="200" placeholder="Ex. : harcèlement signalé"></label>
        <button class="btn btn-ghost btn-block danger-text" data-mod="suspend">Suspendre</button>`}</div>
    <div class="mod-sec"><strong>${I.trash} Supprimer définitivement</strong>
      <p class="muted tiny">Le compte, le profil, les messages et l’historique du membre sont effacés. Action irréversible.</p>
      <button class="btn btn-red btn-block" data-mod="delete">Supprimer le compte de ${esc(m.pseudo)}</button></div>
    <button class="btn btn-ghost btn-block" data-sheet-close>Fermer</button>`}`);
  const loadAcc = () => sb.rpc('admin_member_info', { p_user: id })
    .then((a) => { acc = a; const box = el.querySelector('#admAcc'); if (box) box.innerHTML = a ? admAccountHtml(a, mine) : ''; })
    .catch((err) => { const box = el.querySelector('#admAcc'); if (box) box.innerHTML = `<p class="form-error">${esc(err.message)}</p>`; });
  loadAcc();
  const changed = () => { memberCache.delete(id); adminMembers = null; orgStatus = null; Object.keys(orgTeam).forEach((k) => delete orgTeam[k]); };
  el.addEventListener('click', async (ev) => {
    const a = ev.target.closest('[data-adm]');
    if (a && acc) {
      const what = a.dataset.adm;
      try {
        if (what === 'copy-email') { await navigator.clipboard.writeText(acc.email).catch(() => {}); toast('Adresse copiée'); return; }
        a.disabled = true;
        if (what === 'confirm') { await sb.rpc('admin_confirm_email', { p_user: id }); toast('Adresse confirmée : le membre peut se connecter'); }
        else if (what === 'resend') { await sb.resendSignup(acc.email); toast('E-mail de validation renvoyé'); }
        else if (what === 'role') {
          const on = !!a.dataset.on;
          if (!confirm(t(on ? `Rendre ${acc.pseudo} administrateur ? Il pourra tout faire dans l’appli.` : `Retirer le rôle d’administrateur à ${acc.pseudo} ?`))) { a.disabled = false; return; }
          await sb.rpc('admin_set_role', { p_user: id, p_admin: on }); changed(); toast(on ? 'Rôle administrateur donné' : 'Rôle administrateur retiré');
          if (mine) { closeOverlay(); await loadProfile(); navigate('#/profil'); return; }
        } else if (what === 'org-remove') {
          if (!confirm(t(`Retirer ${acc.pseudo} de la gestion de ${a.dataset.name} ?`))) { a.disabled = false; return; }
          await sb.rpc('org_remove_member', { p_org: a.dataset.org, p_user: id }); changed(); toast('Retiré de l’organisation');
        } else if (what === 'org-add') { closeOverlay(); setTimeout(() => orgInviteMember(id, acc.pseudo), 150); return; }
        await loadAcc();
      } catch (err) { toast(err.message); a.disabled = false; }
      return;
    }
    const b = ev.target.closest('[data-mod]'); if (!b) return;
    const what = b.dataset.mod;
    try {
      if (what === 'warn') {
        const msg = el.querySelector('#modWarn').value.trim();
        if (msg.length < 3) { toast('Écris le message de l’avertissement.'); return; }
        b.disabled = true; await sb.rpc('admin_warn', { p_user: id, p_message: msg }); toast('Avertissement envoyé');
      } else if (what === 'suspend' || what === 'unsuspend') {
        const days = what === 'unsuspend' ? 0 : (el.querySelector('#modDays').value ? Number(el.querySelector('#modDays').value) : null);
        if (what === 'suspend' && !confirm(`Suspendre ${m.pseudo} ?`)) return;
        b.disabled = true;
        const until = await sb.rpc('admin_suspend', { p_user: id, p_days: days, p_reason: what === 'suspend' ? el.querySelector('#modReason').value.trim() : null });
        m.suspended_until = until; m.suspension_reason = what === 'suspend' ? el.querySelector('#modReason').value.trim() : null;
        toast(what === 'suspend' ? 'Profil suspendu' : 'Suspension levée');
      } else if (what === 'delete') {
        const typed = prompt(`Pour confirmer, tape le pseudo du membre : ${m.pseudo}`);
        if (typed === null) return;
        if (typed.trim().toLowerCase() !== String(m.pseudo).toLowerCase()) { toast('Pseudo incorrect : rien n’a été supprimé.'); return; }
        b.disabled = true; await sb.rpc('admin_delete_member', { p_user: id });
        memberCache.delete(id); adminMembers = null; toast('Compte supprimé définitivement');
        closeOverlay(); setTimeout(() => navigate('#/admin'), 120); return;
      }
      adminMembers = null; closeOverlay(); render();
    } catch (err) { b.disabled = false; toast(err.message); }
  });
}

// --- Dons (liens de paiement Stripe, réglés par l'admin) ---
const DONATE_KEY = 'ek.donateCard';
let donateLinks = null; // { once, monthly }
function loadDonateLinks() {
  if (donateLinks) return donateLinks;
  donateLinks = { loading: true };
  sb.select('app_settings', 'key=in.(donate_once_url,donate_monthly_url)&select=key,value')
    .then((rows) => { const g = (k) => { const r = rows.find((x) => x.key === k); return r && typeof r.value === 'string' && /^https:\/\//.test(r.value) ? r.value : null; }; donateLinks = { once: g('donate_once_url'), monthly: g('donate_monthly_url') }; })
    .catch(() => { donateLinks = { once: null, monthly: null }; })
    .then(() => render());
  return donateLinks;
}
const donateOn = () => { const l = loadDonateLinks(); return !l.loading && !!(l.once || l.monthly); };
const isSupporter = () => passport().some((b) => b.code === 'supporter' && b.earned);
const donateUrl = (base) => {
  const u = new URL(base);
  if (loggedIn()) u.searchParams.set('client_reference_id', profile.id);
  u.searchParams.set('locale', LANG);
  return u.toString();
};
function donateLine() {
  if (!donateOn()) return '';
  return `<button class="line-btn donate-line" data-act="donate">${I.heart}<span>Soutenir EuroKink<span class="muted tiny block">${isSupporter() ? 'Merci pour ton soutien !' : 'Gratuite et sans pub grâce à vos dons'}</span></span>${I.chevron}</button>`;
}
function donateCard() {
  if (!loggedIn() || !donateOn() || isSupporter()) return '';
  try { const t = Number(localStorage.getItem(DONATE_KEY) || 0); if (t && Date.now() - t < 30 * 864e5) return ''; } catch (e) { /* stockage indisponible */ }
  return `<div class="card early-card donate-card"><div class="early-top"><span class="msg-card-ic">${I.heart}</span><strong>Soutiens EuroKink</strong>
    <button class="icon-btn small" data-act="donate-close" aria-label="Fermer">${I.close}</button></div>
    <p class="muted tiny">EuroKink est gratuite, sans pub, et le restera. Un petit don aide à payer l’hébergement et à faire grandir l’appli. Les donateurs reçoivent le badge « Soutien ».</p>
    <button class="btn btn-red btn-block" data-act="donate">${I.heart}<span>Faire un don</span></button></div>`;
}
function donateSheet() {
  const l = loadDonateLinks();
  sheet(`<div class="sheet-head"><h2>Soutenir EuroKink</h2><button class="icon-btn small" data-sheet-close aria-label="Fermer">${I.close}</button></div>
    <p class="muted">EuroKink est gratuite et sans pub. Tes dons servent à payer l’hébergement, le nom de domaine et les outils de l’appli. Merci ! 🖤</p>
    <div class="donate-opts">
      ${l.once ? `<a class="donate-opt" href="${esc(donateUrl(l.once))}" target="_blank" rel="noopener">${I.heart}<span><strong>Un don ponctuel</strong><span class="muted tiny block">Le montant de ton choix, une seule fois</span></span>${I.chevron}</a>` : ''}
      ${l.monthly ? `<a class="donate-opt" href="${esc(donateUrl(l.monthly))}" target="_blank" rel="noopener">${I.calendar}<span><strong>Un don mensuel</strong><span class="muted tiny block">Chaque mois, résiliable à tout moment</span></span>${I.chevron}</a>` : ''}
    </div>
    <p class="tiny muted">Paiement sécurisé par Stripe : EuroKink ne voit jamais tes coordonnées bancaires. Un don ne donne accès à aucune fonction en plus, juste notre gratitude et le badge « Soutien »${loggedIn() ? '' : ' (connecte-toi d’abord pour le recevoir)'}.</p>`);
}
function viewThanks() {
  if (loggedIn()) { [4000, 15000].forEach((ms) => setTimeout(() => { passportCache.delete(profile.id); loadPassport().then(() => { if ((location.hash || '').startsWith('#/merci') || location.hash === '#/profil') render(); }).catch(() => {}); }, ms)); }
  return `<section class="screen">${accountTopRaw('Merci !', '#/profil')}
    <div class="card center-card"><div class="thanks-heart">${I.heart}</div><h2>Merci pour ton soutien !</h2>
      <p class="muted">Ton don aide à garder EuroKink gratuite et sans pub pour toute la communauté. Ton badge « Soutien » arrive sur ton profil dans quelques instants, avec un petit message de l’équipe.</p>
      <a class="btn btn-red btn-block" href="#/profil">Voir mon profil</a></div></section>`;
}
// Admin : liens de don et suivi
let adminDon = null;
function donateAdmin() {
  if (!adminDon) { adminDon = { loading: true }; sb.rpc('admin_donations', {}).then((r) => { adminDon = r || { error: true }; }).catch((err) => { adminDon = { error: err.message }; }).then(() => { if ((location.hash || '').startsWith('#/admin')) render(); }); }
  const l = loadDonateLinks();
  const d = adminDon;
  // Montants des dons : toujours un nombre (priceLabel afficherait « Gratuit » pour 0)
  const money = (n, cur = 'EUR') => new Intl.NumberFormat(LOCALE, { style: 'currency', currency: cur, maximumFractionDigits: Number(n) % 1 ? 2 : 0 }).format(Number(n || 0));
  const eur = (n) => money(n);
  return `<h2 class="group-title">Dons</h2>
    ${d && !d.loading && !d.error ? `<div class="stats four">${[[eur(d.month), 'ce mois-ci'], [eur(d.total), 'au total'], [d.donors, 'donateurs'], [d.monthly_active, 'dons mensuels']].map(([n, x]) => `<div class="stat"><strong>${n}</strong><span>${x}</span></div>`).join('')}</div>
      ${d.recent.length ? `<div class="card st-list"><strong>Derniers dons</strong>${d.recent.map((r) => `<div class="st-row"><span>${esc(r.pseudo || 'Anonyme')}</span><span class="muted tiny">${r.kind === 'monthly' ? 'mensuel' : 'ponctuel'} · ${fDate.format(new Date(r.at))}</span><strong>${money(r.amount, String(r.currency).toUpperCase())}</strong></div>`).join('')}</div>` : ''}` : ''}
    <div class="card settings">
      <label class="field">Lien Stripe « don ponctuel »<input id="donOnce" type="url" inputmode="url" placeholder="https://buy.stripe.com/…" value="${esc((l && l.once) || '')}"></label>
      <label class="field">Lien Stripe « don mensuel »<input id="donMonthly" type="url" inputmode="url" placeholder="https://buy.stripe.com/…" value="${esc((l && l.monthly) || '')}"></label>
      <button class="btn btn-red btn-block" data-act="donate-save">Enregistrer les liens</button>
      <p class="tiny muted">Tant qu’aucun lien n’est enregistré, le bouton de don n’apparaît nulle part. Adresse du webhook à donner à Stripe : <span class="break" data-no-i18n>${esc(sb.SUPABASE_URL)}/functions/v1/stripe-webhook</span></p>
    </div>`;
}
async function donateSave(btn) {
  const once = $('#donOnce').value.trim(), monthly = $('#donMonthly').value.trim();
  const ok = (u) => !u || /^https:\/\/(buy|donate)\.stripe\.com\/\S+$/.test(u);
  if (!ok(once) || !ok(monthly)) { toast('Colle un lien Stripe qui commence par https://buy.stripe.com/'); return; }
  btn.disabled = true;
  try {
    await sb.update('app_settings', 'key=eq.donate_once_url', { value: once || null });
    await sb.update('app_settings', 'key=eq.donate_monthly_url', { value: monthly || null });
    donateLinks = null; toast('Liens de don enregistrés'); render();
  } catch (err) { toast(err.message); btn.disabled = false; }
}

// Organisations gérées par un membre : liens vers leur page
const memberOrgsCache = new Map();
function memberOrgsCard(id, official) {
  const c = memberOrgsCache.get(id);
  if (c === undefined) {
    memberOrgsCache.set(id, null);
    sb.rpc('member_orgs', { p_user: id }).then((r) => memberOrgsCache.set(id, r || [])).catch(() => memberOrgsCache.set(id, []))
      .then(() => { if ((location.hash || '') === `#/membre/${id}`) render(); });
    return '';
  }
  if (!c || !c.length) return '';
  const others = official ? c.filter((o) => o.id !== official) : c;
  if (!others.length) return '';
  return `<div class="card member-orgs"><strong class="mo-title">${others.length > 1 ? 'Ses organisations' : 'Son organisation'}</strong>
    ${others.map((o) => `<a class="mo-row" href="#/organisateur/${o.id}">${orgLogo({ name: o.name, logo: o.logo_path })}<span class="mo-name">${esc(o.name)}${o.is_verified ? ` <span class="accent">${I.check}</span>` : ''}<span class="muted tiny block">${o.upcoming ? `${o.upcoming} soirée${o.upcoming > 1 ? 's' : ''} à venir` : 'Voir la page'}</span></span>${I.chevron}</a>`).join('')}</div>`;
}

// --- Avis des membres (« Donne ton avis ! ») ---
const REVIEW_KEY = 'ek.reviewCard';
let reviewState = null; // { review, member_since }
function loadMyReview() {
  if (!loggedIn()) return;
  sb.rpc('my_review', {}).then((r) => { reviewState = r || { review: null }; if ((location.hash || '#/') === '#/' || location.hash === '#/accueil') render(); }).catch(() => {});
}
const starsTxt = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
function reviewCard() {
  if (!loggedIn() || !reviewState || reviewState.review) return '';
  const since = reviewState.member_since ? new Date(reviewState.member_since) : null;
  if (!since || Date.now() - since < 3 * 864e5) return '';
  try { const t = Number(localStorage.getItem(REVIEW_KEY) || 0); if (t && Date.now() - t < 30 * 864e5) return ''; } catch (e) { /* stockage indisponible */ }
  return `<div class="card early-card review-card"><div class="early-top"><span class="msg-card-ic">${I.star}</span><strong>Donne ton avis !</strong>
    <button class="icon-btn small" data-act="review-close" aria-label="Fermer">${I.close}</button></div>
    <p class="muted tiny">Que penses-tu d’EuroKink ? Une note et quelques mots nous aident à améliorer l’appli.</p>
    <button class="btn btn-red btn-block" data-act="review">${I.star}<span>Noter EuroKink</span></button></div>`;
}
function askReviewAfterCheckin() {
  if (!reviewState || reviewState.review) return;
  try { const t = Number(localStorage.getItem('ek.reviewAsk') || 0); if (t && Date.now() - t < 30 * 864e5) return; localStorage.setItem('ek.reviewAsk', String(Date.now())); } catch (e) { return; }
  setTimeout(reviewSheet, 1800);
}
function reviewSheet() {
  const r = (reviewState && reviewState.review) || {};
  let rating = r.rating || 0;
  const el = sheet(`<div class="sheet-head"><h2>Donne ton avis !</h2><button class="icon-btn small" data-sheet-close aria-label="Fermer">${I.close}</button></div>
    <p class="muted">Ta note pour EuroKink :</p>
    <div class="rv-stars" role="radiogroup" aria-label="Note">${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="rv-star${n <= rating ? ' on' : ''}" data-n="${n}" aria-label="${n} / 5">${I.star}</button>`).join('')}</div>
    <label class="field">Ton avis en quelques mots<textarea id="rvText" maxlength="150" rows="3" placeholder="Ce que tu aimes, ce qui manque…">${esc(r.comment || '')}</textarea><span class="hint"><span id="rvCount">${(r.comment || '').length}</span> / 150</span></label>
    <label class="checkline"><input type="checkbox" id="rvAnon" ${r.rating && !r.sign_pseudo ? 'checked' : ''}><span>Rester anonyme (ton avis sera signé « Un membre d’EuroKink » au lieu de ton pseudo)</span></label>
    <p class="tiny muted">Ton avis pourra être partagé sur les réseaux d’EuroKink.</p>
    <p class="form-error" id="rvErr" role="alert" hidden></p>
    <button class="btn btn-red btn-block" id="rvSend">${r.rating ? 'Modifier mon avis' : 'Envoyer mon avis'}</button>`);
  const paint = () => el.querySelectorAll('.rv-star').forEach((b) => b.classList.toggle('on', Number(b.dataset.n) <= rating));
  el.querySelectorAll('.rv-star').forEach((b) => b.addEventListener('click', () => { rating = Number(b.dataset.n); paint(); }));
  const txt = el.querySelector('#rvText');
  txt.addEventListener('input', () => { el.querySelector('#rvCount').textContent = txt.value.length; });
  el.querySelector('#rvSend').addEventListener('click', async (ev) => {
    const err = el.querySelector('#rvErr');
    if (!rating) { err.textContent = t('Choisis une note de 1 à 5 étoiles.'); err.hidden = false; return; }
    ev.target.disabled = true;
    const anon = el.querySelector('#rvAnon').checked;
    try {
      await sb.rpc('submit_review', { p_rating: rating, p_comment: txt.value.trim(), p_share: true, p_sign: !anon });
      reviewState = { ...(reviewState || {}), review: { rating, comment: txt.value.trim(), can_share: true, sign_pseudo: !anon } };
      closeOverlay(); toast('Merci pour ton avis ! 🖤'); render();
    } catch (e2) { err.textContent = e2.message; err.hidden = false; ev.target.disabled = false; }
  });
}
// Admin : avis reçus
let adminReviews = null;
function reviewsAdmin() {
  if (!adminReviews) { adminReviews = { loading: true }; sb.rpc('admin_reviews', {}).then((r) => { adminReviews = r || { error: true }; }).catch(() => { adminReviews = { error: true }; }).then(() => { if ((location.hash || '').startsWith('#/admin')) render(); }); }
  const d = adminReviews;
  if (d.loading || d.error) return '';
  const max = Math.max(1, ...[1, 2, 3, 4, 5].map((n) => d.dist[n] || 0));
  return `<h2 class="group-title">Avis des membres</h2>
    <div class="stats four">${[[d.average != null ? String(d.average).replace('.', ',') : '–', 'note moyenne'], [d.count, 'avis'], [d.shareable, 'partageables']].map(([n, l]) => `<div class="stat"><strong>${n}</strong><span>${l}</span></div>`).join('')}</div>
    ${d.count ? `<div class="card st-list"><strong>Répartition</strong>${[5, 4, 3, 2, 1].map((n) => `<div class="st-row"><span class="rv-mini">${starsTxt(n)}</span><div class="st-track"><i style="width:${Math.round(((d.dist[n] || 0) / max) * 100)}%"></i></div><b>${d.dist[n] || 0}</b></div>`).join('')}</div>
    <div class="card rv-list">${d.list.map((x) => `<div class="rv-item"><div class="rv-head"><span class="rv-mini">${starsTxt(x.rating)}</span><a href="#/membre/${x.id}" class="tiny">${esc(x.pseudo)}</a><span class="muted tiny">${fDate.format(new Date(x.at))}</span></div>
      ${x.comment ? `<p class="rv-text" data-no-i18n>« ${esc(x.comment)} »</p>` : '<p class="muted tiny">Pas de commentaire.</p>'}
      ${x.can_share && x.comment ? `<div class="rv-foot"><span class="tag tag-green">Partage OK · ${x.sign_pseudo ? esc(x.pseudo) : 'anonyme'}</span><button class="link" data-act="review-copy" data-text="${esc(`« ${x.comment} »\n${starsTxt(x.rating)}\n— ${x.sign_pseudo ? x.pseudo : 'Un membre d’EuroKink'}`)}">Copier pour Instagram</button></div>` : `<span class="muted tiny">${x.can_share ? '' : 'Ne pas publier'}</span>`}</div>`).join('')}</div>` : '<p class="muted tiny">Aucun avis pour le moment.</p>'}`;
}
async function reviewCopy(btn) {
  try { await navigator.clipboard.writeText(btn.dataset.text); toast('Avis copié'); } catch (e) { toast('Copie impossible'); }
}

// --- Pastille sur l'icône de l'appli (nombre de messages non lus) ---
// Messages non lus + éléments à traiter dans l'espace admin (pour les admins)
const syncIconBadge = () => setIconBadge(unreadMsgs + (isAdmin() ? adminCount() : 0));
function setIconBadge(n) {
  try {
    if (n > 0 && navigator.setAppBadge) navigator.setAppBadge(n).catch(() => {});
    else if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
    // Le service worker repart de ce nombre quand une notification arrive
    if (window.caches) caches.open('ek-meta').then((c) => c.put('/badge', new Response(String(n || 0)))).catch(() => {});
  } catch (e) { /* non pris en charge */ }
}

// Avertissements reçus : affichés à l'ouverture tant qu'ils ne sont pas lus
async function checkWarnings() {
  let list = [];
  try { list = await sb.rpc('my_warnings', {}); } catch (e) { return; }
  if (!list || !list.length) return;
  const t = { fr: ['Avertissement de l’équipe EuroKink', 'Merci d’en tenir compte. En cas de récidive, ton profil pourra être suspendu. Une question : ', 'J’ai compris'],
    en: ['Warning from the EuroKink team', 'Please take it into account. If it happens again, your profile may be suspended. Any question: ', 'I understand'],
    de: ['Verwarnung vom EuroKink-Team', 'Bitte beachte sie. Im Wiederholungsfall kann dein Profil gesperrt werden. Fragen: ', 'Verstanden'] }[LANG];
  const el = sheet(`<div data-no-i18n><h2>${I.bell} ${t[0]}</h2>
    ${list.map((w) => `<div class="card mod-warn"><p data-no-i18n>${esc(w.message)}</p><p class="tiny muted">${fDate.format(new Date(w.created_at))}</p></div>`).join('')}
    <p class="muted tiny">${t[1]}<a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
    <button class="btn btn-red btn-block" data-ack>${t[2]}</button></div>`, () => { list.forEach((w) => sb.rpc('ack_warning', { p_id: w.id }).catch(() => {})); });
  el.querySelector('[data-ack]').addEventListener('click', () => closeOverlay());
}

function reportMember(id) {
  const el = sheet(`<h2>Signaler ce profil</h2>
    <p class="muted">Ton signalement est anonyme pour le membre concerné et sera examiné par l’équipe EuroKink. Pour le traiter, l’équipe pourra voir sa photo et lire ta conversation avec lui.</p>
    <div class="chips wrap" id="repReasons">${['Photo inappropriée', 'Propos choquants', 'Sollicitation sexuelle', 'Faux profil', 'Mineur', 'Autre'].map((r) => `<button type="button" class="chip" data-r="${r}">${r}</button>`).join('')}</div>
    <label class="field">Précisions (facultatif)<textarea id="repDetails" maxlength="1000" rows="3"></textarea></label>
    <div class="adm-actions"><button class="btn btn-red" data-rep-send disabled>Envoyer</button><button class="btn btn-ghost" data-sheet-close>Annuler</button></div>`);
  let reason = '';
  el.querySelector('#repReasons').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-r]'); if (!b) return;
    el.querySelectorAll('[data-r]').forEach((x) => x.classList.toggle('on', x === b)); reason = b.dataset.r;
    el.querySelector('[data-rep-send]').disabled = false;
  });
  el.querySelector('[data-rep-send]').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    const details = el.querySelector('#repDetails').value.trim();
    try {
      await sb.insert('reports', { reporter_id: profile.id, target_type: 'profile', target_id: id, reason, details: details || null });
      closeOverlay(); toast('Merci ! Ton signalement a été transmis.');
    } catch (err) { toast(err.message); ev.target.disabled = false; }
  });
}

function initMembersMap() {
  const groups = new Map();
  (members || []).forEach((m) => {
    const key = `${m.city}|${m.postal_code || ''}|${(+m.latitude).toFixed(3)}|${(+m.longitude).toFixed(3)}`;
    const g = groups.get(key) || { id: key, name: m.city, members: [], lat: +m.latitude, lon: +m.longitude };
    g.members.push(m); groups.set(key, g);
  });
  const markers = [...groups.values()].map((g) => {
    const face = g.members.find((m) => m.avatar_path) || g.members[0];
    return { id: g.id, name: g.name, lat: g.lat, lon: g.lon, count: g.members.length,
      label: `${g.name} : ${g.members.length} membre${g.members.length > 1 ? 's' : ''}`, svg: memberAv(face, 'mm mm-member') };
  });
  const sheet = $('#mapSheet');
  const open = (keys) => {
    const list = keys.flatMap((k) => groups.get(k).members);
    const names = [...new Set(keys.map((k) => groups.get(k).name))];
    sheet.innerHTML = `<div class="sheet-head"><div><strong>${esc(names.join(', '))}</strong> <span class="muted">· ${list.length} membre${list.length > 1 ? 's' : ''}</span></div>
      <button class="icon-btn small" data-close-sheet aria-label="Fermer">${I.close}</button></div>
      <div class="member-list">${list.map((m) => `<a class="member-row" href="#/membre/${m.id}">${memberAv(m)}<div class="mr-main"><strong>${esc(m.pseudo)}</strong>${profile && m.id === profile.id ? ' <span class="muted tiny">(toi)</span>' : ''}<div class="muted tiny">${esc(cityLabel({ name: m.city, postal: m.postal_code }))}</div></div>${I.chevron}</a>`).join('')}</div>`;
    sheet.hidden = false;
    openOverlay(() => { sheet.hidden = true; });
  };
  sheet.addEventListener('click', (ev) => { if (ev.target.closest('[data-close-sheet]')) closeOverlay(); });
  const c = cityObj();
  mapCleanup = mountMap($('#map'), { markers, home: { lat: c.lat, lon: c.lon }, onSelect: open, unit: 'membres',
    markerSvg: `<span class="mm mm-logo mm-group">${I.users}</span>` });
}

// Passeport : progression calculée à partir des présences validées
function passport() {
  if (loggedIn() && serverPassport) {
    return BADGES.map((b) => {
      const sp = serverPassport.find((x) => x.code === b.code) || { progress: 0 };
      return { ...b, progress: Math.min(b.goal, sp.progress || 0), earned: !!sp.earned_at };
    });
  }
  const evs = state.checkins.map((c) => eventById(c.id)).filter(Boolean);
  const perOrg = {};
  evs.forEach((e) => { perOrg[e.organizer.id] = (perOrg[e.organizer.id] || 0) + 1; });
  const progress = {
    first_steps: evs.length,
    tour_de_france: new Set(evs.filter((e) => e.country === 'FR').map((e) => e.venue.city)).size,
    globetrotter: new Set(evs.map((e) => e.country)).size,
    loyal: Math.max(0, ...Object.values(perOrg)),
    explorer: new Set(evs.flatMap((e) => e.types)).size,
    pioneer: 0
  };
  return BADGES.map((b) => ({ ...b, progress: Math.min(b.goal, progress[b.code] || 0), earned: (progress[b.code] || 0) >= b.goal }));
}
let selectedBadge = 'first_steps';

function viewProfile() {
  const pass = passport().filter((b) => b.code !== 'supporter' || b.earned || donateOn());
  const places = loggedIn() ? checkinInfo : state.checkins.map((c) => eventById(c.id)).filter(Boolean).map((e) => ({ city: e.venue.city, country: e.country }));
  const stats = [[places.length, 'soirées'], [new Set(places.map((x) => x.city)).size, 'villes'], [new Set(places.map((x) => x.country)).size, 'pays']];
  const sel = pass.find((b) => b.code === selectedBadge) || pass[0];
  const name = loggedIn() ? profile.pseudo : 'Invité';
  const pills = loggedIn() ? [teamBadge(profile.role === 'admin'), champBadge(profile.id), orgBadge(profile.org_names),
    pass.find((b) => b.code === 'pioneer' && b.earned) ? '<span class="pill-red">PIONNIER</span>' : '',
    pass.find((b) => b.code === 'supporter' && b.earned) ? `<span class="pill-red">${I.heart}SOUTIEN</span>` : '',
    `<span class="pill-grey">Membre n° ${String(profile.member_number).padStart(4, '0')}</span>`].join('') : '';
  const account = loggedIn() ? '' : `<div class="card account-cta"><h2>Crée ton compte EuroKink</h2>
      <p class="muted">Retrouve tes favoris, rappels et sorties sur tous tes appareils, et fais valider tes badges.</p>
      <div class="cta-row"><a class="btn btn-red" href="#/compte/inscription">Créer un compte</a><a class="btn btn-ghost" href="#/compte/connexion">Me connecter</a></div></div>`;
  return `<section class="screen"><div class="profile-top"><h1 class="page-title">Profil</h1><a class="icon-btn" href="#/parametres" aria-label="Paramètres">${I.gear}</a></div>
    ${account}<div class="profile-head">
      ${loggedIn() ? `<button class="avatar avatar-btn" data-act="avatar" aria-label="Changer ma photo de profil">${profile.avatar_path
        ? `<img src="${esc(sb.publicUrl('avatars', profile.avatar_path))}" alt="">` : esc(name.charAt(0).toUpperCase())}<span class="avatar-cam">${I.image}</span></button>`
        : `<div class="avatar">${esc(name.charAt(0).toUpperCase())}</div>`}
      <div><div class="pseudo">${esc(name)}</div><div class="muted">${esc(state.city)}</div>
      <div class="pills">${pills}</div></div></div>
    <div class="stats">${stats.map(([n, l]) => `<div class="stat"><strong>${n}</strong><span>${l}</span></div>`).join('')}</div>
    <div class="section-head"><h2>Mon passeport</h2><span class="muted">${pass.filter((b) => b.earned).length} / ${pass.length} badges</span></div>
    <div class="badges">${pass.map((b) => `<button class="badge ${b.earned ? 'earned' : ''} ${b.code === sel.code ? 'sel' : ''}" data-badge="${b.code}" aria-pressed="${b.code === sel.code}">
        <svg viewBox="0 0 120 120" aria-hidden="true"><g class="b-studs">${studs()}</g><circle cx="60" cy="60" r="34" class="b-disc"/><g transform="translate(40 40) scale(1.6667)"><path d="${b.icon}" class="b-icon"/></g></svg>
        <span class="b-name">${esc(b.name)}</span><span class="b-bar"><span style="width:${Math.round((100 * b.progress) / b.goal)}%"></span></span></button>`).join('')}</div>
    <div class="card badge-detail"><strong>${esc(sel.name)}</strong> <span class="accent">${sel.earned ? '· obtenu' : `· ${sel.progress} / ${sel.goal}`}</span><p class="muted">${esc(sel.description)}</p></div>
    ${loggedIn() ? `<div class="practical flat">
      ${donateLine()}
      <a class="line-btn" href="#/membre/${profile.id}">${I.user}<span>Ma fiche membre<span class="muted tiny block">${profile.bio || (profile.interests || []).length ? 'Présentation et centres d’intérêt' : 'Ajoute une présentation et tes centres d’intérêt'}</span></span>${I.chevron}</a>
      ${isOrganizer() ? `<a class="line-btn" href="#/orga">${I.sliders}<span>Espace organisateur</span>${I.chevron}</a>`
        : orgStatus && orgStatus.request && orgStatus.request.status === 'pending' ? `<a class="line-btn" href="#/devenir-organisateur">${I.sliders}<span>Devenir organisateur<span class="muted tiny block">Demande en cours d’examen</span></span>${I.chevron}</a>`
        : `<a class="line-btn" href="#/devenir-organisateur">${I.sliders}<span>Devenir organisateur<span class="muted tiny block">Publie tes soirées et suis tes statistiques</span></span>${I.chevron}</a>`}
      ${isAdmin() ? `<a class="line-btn" href="#/proposer" data-act="admin-new">${I.calendar}<span>Ajouter une soirée<span class="muted tiny block">Pour un organisateur existant ou nouveau</span></span>${I.chevron}</a>`
        : `<a class="line-btn" href="#/proposer" data-act="new-signal">${I.flag}<span>Signaler une soirée manquante</span>${I.chevron}</a>
      <a class="line-btn" href="#/mes-propositions">${I.doc}<span>Mes signalements</span>${I.chevron}</a>`}
      ${isAdmin() ? `<a class="line-btn" href="#/admin">${I.lock}<span>Espace admin</span>${adminCount() ? `<span class="count-pill">${adminCount()}</span>` : ''}${I.chevron}</a>` : ''}
    </div>` : ''}
    <a class="line-btn rounded" href="#/parametres">${I.gear}<span>Paramètres, confidentialité et informations</span>${I.chevron}</a>
  </section>`;
}

function viewSettings() {
  const opt = (pairs, cur) => pairs.map(([v, l]) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${l}</option>`).join('');
  const sw = (name, on, label, help) => `<label class="toggle-line"><span>${label}${help ? `<span class="muted tiny block">${help}</span>` : ''}</span><input type="checkbox" class="switch" name="${name}" ${on ? 'checked' : ''}></label>`;
  const info = (slug, label) => `<a class="line-btn" href="#/infos/${slug}">${I.doc}<span>${label}</span>${I.chevron}</a>`;
  const group = (icon, title) => `<h2 class="group-title with-ic">${icon}<span>${title}</span></h2>`;
  const sub = (title) => `<div class="set-sub">${title}</div>`;
  if (!loggedIn()) {
    return `<section class="screen"><div class="sub-top"><a class="icon-btn" href="#/" aria-label="Retour">${I.back}</a><h1 class="page-title">Paramètres</h1></div>
      <a class="line-btn rounded" href="#/compte/connexion">${I.user}<span>Me connecter ou créer un compte</span>${I.chevron}</a></section>`;
  }
  return `<section class="screen"><div class="sub-top"><a class="icon-btn" href="#/profil" aria-label="Retour au profil">${I.back}</a><h1 class="page-title">Paramètres</h1></div>
    <form id="settingsForm" class="settings-groups">
      ${group(I.user, 'Mon profil')}
      <div class="card settings">
        ${cityField('Ma ville', 'Pour les soirées proches de chez toi et la carte des membres. Seule la ville est utilisée, jamais ton adresse.')}
        <label class="field">Rayon de recherche par défaut<select name="defaultRadius">${opt([[25, '25 km'], [50, '50 km'], [100, '100 km'], [200, '200 km'], [0, 'Partout']], state.defaultRadius)}</select></label>
        <a class="line-btn inset" href="#/membre/${profile.id}">${I.user}<span>Ma fiche membre<span class="muted tiny block">Pseudo, présentation et centres d’intérêt</span></span>${I.chevron}</a>
      </div>

      ${group(I.bell, 'Notifications')}
      <div class="card settings">
        ${sub('Sur ce téléphone')}
        ${pushBlock()}
        ${sub('Me prévenir pour')}
        ${sw('messagesOn', state.messagesOn !== false, 'Messages', 'Nouveaux messages et demandes de message')}
        ${sw('remindersOn', state.remindersOn, 'Rappels de soirée')}
        <label class="field">Moment du rappel<select name="reminderTiming">${opt(Object.entries(REMINDER_TIMINGS).map(([k, v]) => [k, cap(v)]), state.reminderTiming)}</select></label>
        ${sw('ticketAlertsOn', state.ticketAlertsOn, 'Alertes billetterie', 'Ouverture des ventes et places libérées')}
        ${sw('followsOn', state.followsOn !== false, 'Organisateurs suivis', 'Quand ils annoncent une nouvelle soirée')}
        ${sw('nearbyOn', state.nearbyOn !== false, 'Soirées près de chez moi', 'Quand une nouvelle soirée est publiée autour de ta ville')}
        <label class="field">Distance de l’alerte<select name="nearbyKm">${opt([[25, '25 km'], [50, '50 km'], [100, '100 km'], [200, '200 km'], [500, '500 km']], state.nearbyKm || 100)}</select></label>
        ${isAdmin() ? sw('adminNotifs', state.adminNotifs !== false, 'Espace admin', 'Soirées, demandes et signalements à traiter') : ''}
        ${sw('xmas', state.xmas !== false, 'Décorations saisonnières', 'Décors de Noël, Nouvel An, Pâques, fête de la musique, été et Halloween, aux dates de chaque fête')}
        ${sw('notifSound', state.notifSound !== false, 'Son dans l’appli', 'Un petit son EuroKink quand une notification arrive pendant que l’appli est ouverte')}
        ${sub('Discrétion')}
        ${sw('neutralNotifs', state.neutralNotifs, 'Notifications discrètes', 'Titre « EuroKink » et texte neutre, sans le nom de la soirée')}
        ${sw('calAsk', state.calAsk !== 'never', 'Proposer l’ajout au calendrier', 'Après « J’y vais », une question te propose d’ajouter la soirée à ton calendrier')}
      </div>

      ${group(I.lock, 'Confidentialité')}
      <div class="card settings">
        <label class="field">Qui peut voir mes sorties<select name="visibility">${opt([['everyone', 'Tout le monde'], ['followed', 'Les membres que je suis'], ['nobody', 'Personne']], state.visibility)}</select></label>
        <p class="tiny muted">Tes sorties (« J’y vais ») apparaissent dans « Qui y va ? » sur chaque soirée et sur ta fiche membre. « Les membres que je suis » : seuls ceux que tu suis les voient.</p>
        ${sw('showOnline', profile.show_online !== false, 'Afficher quand je suis en ligne', 'Point vert et « Vu à… ». Si tu le désactives, tu ne vois plus non plus celui des autres.')}
        ${sw('invisible', state.invisible, 'Profil invisible', 'Tu n’apparais plus sur la carte des membres ni dans la communauté')}
      </div>

      ${group(I.globe, 'Langue')}
      <div class="card settings">
        <label class="field" data-no-i18n>Langue · Language · Sprache<select id="langSel">${LANGS.map(([v, l]) => `<option value="${v}" ${v === LANG ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
    </form>

    ${group(I.mail, 'Mon compte')}
    <div class="practical">
      <div class="line-btn static">${I.mail}<span>${esc(sb.currentUser()?.email || '')}<span class="muted tiny block">Adresse de connexion</span></span></div>
      <button class="line-btn" data-act="export">${I.download}<span>Exporter mes données</span>${I.chevron}</button>
      <button class="line-btn" data-act="logout">${I.user}<span>Me déconnecter</span>${I.chevron}</button>
    </div>

    ${group(I.doc, 'Aide et informations')}
    <div class="practical">
      ${donateLine()}
      ${CONTACT_EMAIL ? `<a class="line-btn" href="mailto:${CONTACT_EMAIL}">${I.mail}<span>Nous contacter<span class="muted tiny block">${esc(CONTACT_EMAIL)}</span></span>${I.chevron}</a>` : ''}
      ${info('charte', 'Charte de la communauté')}
      ${info('cgu', 'Conditions générales d’utilisation')}
      ${info('confidentialite', 'Confidentialité')}
      ${info('mentions', 'Mentions légales')}
    </div>

    <div class="danger-zone">
      <button class="line-btn rounded" data-act="reset">${I.trash}<span>Effacer mes données sur cet appareil<span class="muted tiny block">Ton compte et tes données en ligne sont conservés</span></span>${I.chevron}</button>
      <button class="line-btn rounded danger" data-act="delete-account">${I.trash}<span>Supprimer mon compte</span>${I.chevron}</button>
    </div>
    <div class="about-foot tiny muted center"><p>${BRAND} · version ${VERSION}</p><p>© ${COPYRIGHT_YEAR} ${BRAND} · Tous droits réservés</p></div>
  </section>`;
}

function viewInfo(slug) {
  const page = PAGES[slug];
  if (!page) return `<section class="screen">${empty('Page introuvable.')}</section>`;
  return `<section class="screen"><div class="sub-top"><a class="icon-btn" href="${loggedIn() ? '#/parametres' : '#/'}" aria-label="Retour">${I.back}</a><h1 class="page-title small">${esc(page.title)}</h1></div>
    <article class="legal card" data-no-i18n>${page.html()}<p class="tiny muted">${LEGAL_UPDATED}</p></article></section>`;
}

function viewLoading() {
  if (eventsError) {
    return `<section class="screen"><div class="card center-card"><h2>Impossible de charger les soirées</h2>
      <p class="muted">${esc(eventsError)}</p><button class="btn btn-red" data-act="retry">Réessayer</button></div></section>`;
  }
  return `<section class="screen"><div class="loading"><div class="spinner" aria-hidden="true"></div><p class="muted">Chargement des soirées…</p></div></section>`;
}

// Suisse : recherche de swisstopo (gratuite, sans clé). kind 'city' = communes et NPA, 'address' = adresses et communes.
const stripTags = (h) => String(h || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
async function swissSearch(q, kind) {
  try {
    const origins = kind === 'city' ? 'zipcode,gg25' : 'address,gg25,zipcode';
    const r = await fetch(`https://api3.geo.admin.ch/rest/services/api/SearchServer?searchText=${encodeURIComponent(q)}&type=locations&origins=${origins}&limit=5&sr=4326`);
    if (!r.ok) return [];
    return ((await r.json()).results || []).map((x) => x.attrs || {}).filter((a) => a.lat && a.lon).map((a) => {
      const t = stripTags(a.label);
      let m;
      if (a.origin === 'zipcode' && (m = t.match(/^(\d{4}) - (.+)$/))) return { name: m[2], postal: m[1], address: '', lat: a.lat, lon: a.lon };
      if (a.origin === 'address' && (m = t.match(/^(.*) (\d{4}) (.+)$/))) return { name: m[3], postal: m[2], address: m[1], lat: a.lat, lon: a.lon };
      if ((m = t.match(/^(.+?) \(([A-Z]{2})\)$/))) return { name: m[1], postal: '', address: '', lat: a.lat, lon: a.lon, canton: m[2] };
      return { name: t, postal: '', address: '', lat: a.lat, lon: a.lon };
    });
  } catch (e) { return []; }
}

// Belgique et Allemagne : Photon (OpenStreetMap, gratuit, sans clé), limité à ces deux pays
// Pays ouverts : lus dans la base (table countries) ; la France et la Suisse ont leur propre service de recherche
// Nom de pays dans la langue de l'appli
const regionName = (code, fallback) => { if (LANG === 'fr') return fallback; try { return new Intl.DisplayNames([LOCALE], { type: 'region' }).of(code) || fallback; } catch (e) { return fallback; } };
const PHOTON_COUNTRIES = { BE: 'Belgique', DE: 'Allemagne' };
const COUNTRY_CURRENCY = { CH: 'CHF' };
const COUNTRY_NAMES = { FR: 'France', BE: 'Belgique', CH: 'Suisse', DE: 'Allemagne' };
const EUR_RATE = { EUR: 1, CHF: 1.07 };
sb.select('countries', 'select=code,name_fr,currency,eur_rate,timezone&enabled=eq.true').then((rows) => {
  (rows || []).forEach((c) => {
    const code = String(c.code).trim();
    if (c.timezone) COUNTRY_TZ[code] = c.timezone;
    COUNTRY_NAMES[code] = regionName(code, c.name_fr);
    if (code !== 'FR' && code !== 'CH') PHOTON_COUNTRIES[code] = COUNTRY_NAMES[code];
    if (c.currency && c.currency !== 'EUR') COUNTRY_CURRENCY[code] = c.currency;
    if (c.currency) EUR_RATE[c.currency] = Number(c.eur_rate) || 1;
  });
  if (rows && rows.length) {
    setEnabledCountries(rows.map((c) => String(c.code).trim()));
    if (/^#\/(carte|communaute)/.test(location.hash)) render();
  }
}).catch(() => {});
const inEuros = (e) => e.price * (EUR_RATE[e.currency] || 1);
async function photonSearch(q, kind) {
  try {
    const tag = kind === 'city' ? '&osm_tag=place:city&osm_tag=place:town&osm_tag=place:village&osm_tag=place:municipality' : '';
    const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=15&lang=fr${tag}`);
    if (!r.ok) return [];
    return ((await r.json()).features || []).filter((f) => f.geometry && f.geometry.coordinates && PHOTON_COUNTRIES[(f.properties || {}).countrycode]).map((f) => {
      const p = f.properties; const [lon, lat] = f.geometry.coordinates;
      const street = p.street ? `${p.street}${p.housenumber ? ` ${p.housenumber}` : ''}` : (p.osm_key === 'place' ? '' : p.name || '');
      const postal = p.osm_key === 'place' && !/^\d{4,5}$/.test(q.trim()) ? '' : (p.postcode || '').split(/[;,]/)[0];
      return { name: p.osm_key === 'place' ? p.name : (p.city || p.name), postal, address: street, lat, lon,
        country: p.countrycode, region: p.state || '' };
    });
  } catch (e) { return []; }
}

// Ville du membre : code postal ou commune, choisie dans les propositions du géocodeur public (IGN)
const cityLabel = (c) => (c.postal ? `${c.name} (${c.postal})` : c.name);
const cityKey = () => `${state.city}|${state.postal || ''}|${state.cityLat}|${state.country || 'FR'}`;
function cityField(label, hint, fresh) {
  // À l'inscription, pas de ville par défaut : le membre doit choisir la sienne dans la liste
  const blank = fresh && (state.cityLat == null || state.cityLat === '');
  const cur = blank ? '' : cityLabel({ name: state.city, postal: state.postal });
  return `<div class="field city-field"><span>${label}</span>
    <input class="city-input" data-city-input value="${esc(cur)}" data-picked="${esc(cur)}" placeholder="Code postal ou nom de ta ville" autocomplete="off" enterkeyhint="search" aria-label="${esc(label)}">
    <input type="hidden" name="city" value="${blank ? '' : esc(state.city)}"><input type="hidden" name="postal_code" value="${blank ? '' : esc(state.postal || '')}">
    <input type="hidden" name="city_lat" value="${blank ? '' : state.cityLat ?? ''}"><input type="hidden" name="city_lon" value="${blank ? '' : state.cityLon ?? ''}"><input type="hidden" name="city_country" value="${state.country || 'FR'}">
    <div class="addr-list city-list"></div>
    <span class="hint">${hint}</span></div>`;
}
const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));
const readCity = (f) => ({ name: f.elements.city.value, postal: f.elements.postal_code.value || '', lat: num(f.elements.city_lat.value), lon: num(f.elements.city_lon.value), country: f.elements.city_country.value || 'FR' });
function setCity(c) {
  state.city = c.name; state.postal = c.postal || ''; state.country = c.country || 'FR';
  const known = CITIES.find((x) => x.name === c.name);
  state.cityLat = c.lat ?? (known ? known.lat : null); state.cityLon = c.lon ?? (known ? known.lon : null);
}
const cityPicked = (form) => { const i = form.querySelector('[data-city-input]'); return !i || (i.value.trim() !== '' && i.value.trim() === i.dataset.picked && form.elements.city_lat.value !== ''); };

let cityTimer, citySeq = 0, cityResults = [];
async function citySearch(q) {
  let feats = [], failed = false;
  const wantFr = !/^\d{4}$/.test(q); const wantCh = !/^\d{5}$/.test(q);
  const ch = wantCh ? swissSearch(q, 'city') : Promise.resolve([]);
  const eu = photonSearch(q, 'city');
  try {
    if (wantFr) {
      const pc = /^\d{5}$/.test(q) ? `&postcode=${q}` : '';
      const r = await fetch(`https://data.geopf.fr/geocodage/search?q=${encodeURIComponent(q)}&type=municipality&limit=6&autocomplete=1${pc}`);
      if (!r.ok) throw new Error(String(r.status));
      feats = (await r.json()).features || [];
    }
  } catch (e) { failed = true; }
  const chList = await ch; const euList = await eu;
  const seen = new Set();
  let list = feats.filter((f) => f.geometry && f.geometry.coordinates).map((f) => {
    const p = f.properties || {};
    const [lon, lat] = f.geometry.coordinates;
    return { name: p.city || p.name, postal: p.postcode || '', lat, lon, country: 'FR', dept: String(p.context || '').split(',')[1]?.trim() || '' };
  }).slice(0, 5).concat(chList.slice(0, 3).map((c) => ({ ...c, country: 'CH', dept: `Suisse${c.canton ? ` · ${c.canton}` : ''}` })),
    euList.slice(0, 3).map((c) => ({ ...c, dept: `${PHOTON_COUNTRIES[c.country]}${c.region ? ` · ${c.region}` : ''}` })))
    .filter((c) => { const k = cityLabel(c); if (seen.has(k)) return false; seen.add(k); return true; });
  if (chList.length || euList.length) failed = false;
  if (!list.length) {
    const ql = q.toLowerCase();
    list = CITIES.filter((c) => c.name.toLowerCase().startsWith(ql) || ql.includes(c.name.toLowerCase())).slice(0, 4)
      .map((c) => ({ name: c.name, postal: '', lat: c.lat, lon: c.lon, country: c.country || 'FR', dept: c.country && c.country !== 'FR' ? (COUNTRY_NAMES[c.country] || c.country) : '' }));
  }
  return { list, failed };
}
function cityGeocode(input) {
  clearTimeout(cityTimer);
  const box = input.parentNode.querySelector('.city-list');
  const q = input.value.trim();
  if (q.length < 2 || q === input.dataset.picked) { box.innerHTML = ''; cityResults = []; return; }
  cityTimer = setTimeout(async () => {
    const seq = ++citySeq;
    const { list, failed } = await citySearch(q);
    if (seq !== citySeq || !box.isConnected) return;
    cityResults = list;
    box.innerHTML = cityResults.length
      ? cityResults.map((c, i) => `<button type="button" class="addr-opt" data-act="city-pick" data-i="${i}"><strong>${esc(cityLabel(c))}</strong>${c.dept ? `<span class="muted tiny block">${esc(c.dept)}</span>` : ''}</button>`).join('')
      : `<p class="hint">${failed ? 'Recherche indisponible pour le moment : tape le nom d’une grande ville.' : 'Aucune ville trouvée : vérifie l’orthographe ou le code postal.'}</p>`;
  }, 300);
}
function pickCity(btn) {
  const c = cityResults[Number(btn.dataset.i)];
  if (c) applyCity(btn.closest('.city-field'), c);
}
// Ville tapée sans choisir de suggestion : on prend la meilleure correspondance
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
async function resolveTypedCity(wrap) {
  const inp = wrap && wrap.querySelector('[data-city-input]');
  if (!inp) return true;
  const q = inp.value.trim();
  if (q && q === inp.dataset.picked && wrap.querySelector('[name=city_lat]').value !== '') return true;
  if (q.length < 2) return false;
  const { list } = await citySearch(q);
  if (inp.value.trim() !== q) return true; // une suggestion a été choisie entre-temps
  if (!list.length) return false;
  const nq = norm(q.replace(/\(.*\)/, ''));
  const best = list.find((c) => c.postal && q.includes(c.postal)) || list.find((c) => norm(c.name) === nq) || list[0];
  applyCity(wrap, best);
  return true;
}
function applyCity(wrap, c) {
  const inp = wrap.querySelector('[data-city-input]');
  const set = (n, v) => { wrap.querySelector(`[name=${n}]`).value = v ?? ''; };
  set('postal_code', c.postal); set('city_lat', c.lat); set('city_lon', c.lon); set('city_country', c.country || 'FR'); set('city', c.name);
  inp.value = inp.dataset.picked = cityLabel(c);
  wrap.querySelector('.city-list').innerHTML = '';
  cityResults = []; citySeq++;
  wrap.querySelector('[name=city]').dispatchEvent(new Event('change', { bubbles: true }));
}
const pwField = (name, label, auto) => `<label class="field">${label}<span class="pw"><input name="${name}" type="password"${auto === 'new-password' ? ' minlength="10"' : ''} required autocomplete="${auto}"><button type="button" class="pw-toggle" data-act="pw" aria-label="Afficher le mot de passe">Afficher</button></span></label>`;
const accountTop = (title, back = '#/profil') => (!loggedIn() && back === '#/profil' ? accountTopRaw(title, '#/') : accountTopRaw(title, back));
const accountTopRaw = (title, back) => `<div class="sub-top"><a class="icon-btn" href="${back}" aria-label="Retour">${I.back}</a><h1 class="page-title small">${title}</h1></div>`;
let lastSignupEmail = '';
// Bouton « Continuer avec Google » : affiché seulement si le fournisseur est activé dans Supabase
let googleOn = null;
const GOOGLE_G = '<svg class="g-logo" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
function oauthBlock() {
  // Google est activé dans Supabase : bouton affiché d'office (on ne le masque que si le serveur répond qu'il est désactivé)
  if (googleOn === null) {
    googleOn = true;
    sb.oauthProviders().then((p) => { if (p && p.google === false) { googleOn = false; if (location.hash.startsWith('#/compte')) render(); } });
  }
  if (!googleOn) return '';
  return `<button class="btn btn-ghost btn-block btn-google" type="button" data-act="oauth-google">${GOOGLE_G}<span>Continuer avec Google</span></button>
    <div class="or-sep"><span>ou</span></div>`;
}

function viewAccount(mode) {
  if (loggedIn() && ['connexion', 'inscription'].includes(mode)) return viewProfile();
  switch (mode) {
    case 'inscription':
      return `<section class="screen">${accountTop('Créer mon compte')}
        ${installCard(true)}
        <form id="signupForm" class="card settings" novalidate data-t0="${Date.now()}">
          <fieldset class="role-pick"><legend>Tu viens sur EuroKink pour…</legend>
            <label class="role-opt"><input type="radio" name="role" value="member" checked><span><strong>Sortir et faire des rencontres</strong><small>Trouver des soirées, suivre des organisateurs, échanger avec la communauté</small></span></label>
            <label class="role-opt"><input type="radio" name="role" value="org"><span><strong>Organiser des soirées</strong><small>Association, bar, club ou collectif : publie tes soirées sur EuroKink</small></span></label>
          </fieldset>
          <p class="role-note" id="roleNote" hidden>${I.check}<span>Crée d’abord ton compte : la page de ton organisation se crée juste après, en une minute. Tu peux prendre ton pseudo perso ou le nom exact de ton organisation (il sera alors affiché « Compte officiel »).</span></p>
          ${oauthBlock()}
          <label class="hp" aria-hidden="true">Site web<input name="ek_hp" tabindex="-1" autocomplete="off"></label>
          <label class="field">Pseudo<input name="pseudo" required minlength="3" maxlength="30" autocomplete="off" placeholder="Ex. BlackRider"><span class="hint" id="pseudoHint">3 à 30 caractères, visible par la communauté.</span></label>
          <label class="field">Adresse e-mail<input name="email" type="email" required autocomplete="email" inputmode="email"><span class="hint">Jamais affichée, sert uniquement à te connecter.</span></label>
          ${pwField('password', 'Mot de passe (10 caractères minimum)', 'new-password')}
          ${cityField('Ma ville', 'Tape le nom de ta ville ou ton code postal. Seule la ville est utilisée, jamais ton adresse.', true)}
          <label class="checkline"><input type="checkbox" name="adult" required><span>J’ai 18 ans ou plus.</span></label>
          <label class="checkline"><input type="checkbox" name="sensitive" required><span>J’accepte qu’EuroKink traite mes données, y compris celles pouvant révéler mon orientation sexuelle, pour me proposer des soirées et gérer mon compte (<a href="#/infos/confidentialite">Confidentialité</a>).</span></label>
          <label class="checkline"><input type="checkbox" name="terms" required><span>J’accepte les <a href="#/infos/cgu">CGU</a> et la <a href="#/infos/charte">charte de la communauté</a>.</span></label>
          <p class="form-error" id="formError" role="alert" hidden></p>
          <button class="btn btn-red btn-block" type="submit" id="signupBtn">Créer mon compte</button>
          <p class="tiny muted center">Déjà un compte ? <a class="accent" href="#/compte/connexion">Me connecter</a></p>
        </form></section>`;
    case 'verifier':
      return `<section class="screen">${accountTop('Vérifie tes e-mails')}
        <div class="card center-card">${I.mail}<h2>Plus qu’une étape !</h2>
          <p>Nous avons envoyé un lien de confirmation à <strong>${esc(lastSignupEmail || 'ton adresse')}</strong>. Clique dessus pour activer ton compte, puis reviens ici te connecter.</p>
          <p class="muted tiny">L’e-mail s’intitule « Confirm your EuroKink account » et peut mettre quelques minutes à arriver. Regarde aussi dans les <strong>indésirables / courrier indésirable</strong>, surtout avec Hotmail, Outlook ou Live.</p>
          <a class="btn btn-red" href="#/compte/connexion">Me connecter</a>
          ${lastSignupEmail ? '<button class="btn btn-ghost" data-act="resend-confirm">Renvoyer l’e-mail de confirmation</button>' : ''}
          <p class="muted tiny">Toujours rien ? Écris-nous à <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> depuis l’adresse utilisée pour t’inscrire.</p></div></section>`;
    case 'confirme':
      return `<section class="screen">${accountTop('Compte confirmé', '#/')}
        <div class="card center-card">${I.check}<h2>Ton adresse est confirmée</h2>
          <p>Bienvenue sur EuroKink ! Si tu utilises l’appli installée sur ton écran d’accueil, ouvre-la et connecte-toi avec ton e-mail et ton mot de passe.</p>
          <a class="btn btn-red" href="#/profil">Voir mon profil</a></div></section>`;
    case 'oubli':
      return `<section class="screen">${accountTop('Mot de passe oublié', '#/compte/connexion')}
        <form id="forgotForm" class="card settings">
          <p class="muted">Indique ton adresse e-mail : tu recevras un lien pour choisir un nouveau mot de passe.</p>
          <label class="field">Adresse e-mail<input name="email" type="email" required autocomplete="email" inputmode="email"></label>
          <p class="form-error" id="formError" role="alert" hidden></p>
          <button class="btn btn-red btn-block" type="submit">Recevoir le lien</button></form></section>`;
    case 'nouveau-mdp':
      return `<section class="screen">${accountTop('Nouveau mot de passe', '#/')}
        <form id="newPasswordForm" class="card settings">
          ${pwField('password', 'Nouveau mot de passe (10 caractères minimum)', 'new-password')}
          <p class="form-error" id="formError" role="alert" hidden></p>
          <button class="btn btn-red btn-block" type="submit">Enregistrer</button></form></section>`;
    case 'profil':
      return `<section class="screen">${accountTop('Finaliser mon profil')}
        <form id="completeForm" class="card settings">
          <p class="muted">Choisis ton pseudo et ta ville pour terminer la création de ton compte.</p>
          <label class="field">Pseudo<input name="pseudo" required minlength="3" maxlength="30" autocomplete="off"></label>
          ${cityField('Ma ville', 'Tape le nom de ta ville ou ton code postal. Seule la ville est utilisée, jamais ton adresse.', true)}
          <label class="checkline"><input type="checkbox" name="adult" required><span>J’ai 18 ans ou plus.</span></label>
          <label class="checkline"><input type="checkbox" name="sensitive" required><span>J’accepte qu’EuroKink traite mes données, y compris celles pouvant révéler mon orientation sexuelle (<a href="#/infos/confidentialite">Confidentialité</a>).</span></label>
          <label class="checkline"><input type="checkbox" name="terms" required><span>J’accepte les <a href="#/infos/cgu">CGU</a> et la <a href="#/infos/charte">charte de la communauté</a>.</span></label>
          <p class="form-error" id="formError" role="alert" hidden></p>
          <button class="btn btn-red btn-block" type="submit">Terminer</button></form></section>`;
    default:
      return `<section class="screen">${accountTop('Connexion')}
        ${installCard(true)}
        <form id="loginForm" class="card settings">
          ${oauthBlock()}
          <label class="field">Adresse e-mail<input name="email" type="email" required autocomplete="email" inputmode="email"></label>
          ${pwField('password', 'Mot de passe', 'current-password')}
          <p class="form-error" id="formError" role="alert" hidden></p>
          <button class="btn btn-red btn-block" type="submit">Me connecter</button>
          <a class="link center" href="#/compte/oubli">Mot de passe oublié ?</a>
          <p class="tiny muted center">Pas encore de compte ? <a class="accent" href="#/compte/inscription">Créer un compte</a></p>
        </form></section>`;
  }
}

// ---------------------------------------------------------------------------
// Proposer une soirée, mes propositions, espace admin
// ---------------------------------------------------------------------------
const DRAFT_KEY = 'ek.draft.v1';
let draft = (() => { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null') || {}; } catch (e) { return {}; } })();
const saveDraft = () => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch (e) { /* stockage plein */ } };
let addrResults = [];
let mySubs = null;          // mes propositions (null = à charger)
let adminData = null;       // { pending, reports } (null = à charger)
let adminTab = 'pending';
let adminStats = null;
let adminMembers = null;    // liste complète des inscrits (null = à charger)
let admMemberQ = '';      // statistiques (null = à charger)
let loadingSubs = false, loadingAdmin = false, submitting = false;
const isAdmin = () => loggedIn() && profile.role === 'admin';
const dv = (k) => esc(draft[k] ?? '');
const selectField = (name, pairs, cur) => `<select name="${name}">${pairs.map(([v, l]) => `<option value="${v}" ${String(v) === String(cur ?? '') ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
const adminCount = () => (adminData ? adminData.pending.length + adminData.reports.length + (adminData.requests || []).length : 0);
const loadingScreen = (title, back) => `<section class="screen">${accountTopRaw(title, back)}<div class="loading"><div class="spinner" aria-hidden="true"></div></div></section>`;
const ADDR_FIELDS = ['address', 'postal_code', 'city', 'latitude', 'longitude', 'addrLabel', 'country'];

function viewSubmit() {
  const types = draft.types || [];
  const chosen = draft.latitude != null;
  const orgMode = !!(draft.id || draft.organizer_id);
  if (orgMode && orgStatus === null) { loadOrgStatus(); return loadingScreen('Soirée', '#/orga'); }
  const org = myOrgs().find((o) => o.id === draft.organizer_id);
  if (orgMode && !org && !isAdmin()) { draft = {}; saveDraft(); return viewSubmit(); }
  const title = draft.id ? 'Modifier la soirée' : orgMode ? 'Nouvelle soirée' : 'Signaler une soirée';
  const intro = orgMode
    ? (isAdmin() ? (draft.id ? 'Mode admin : tu peux corriger toutes les informations.' : 'Mode admin : ta soirée est publiée tout de suite.')
      : org && org.is_verified ? 'Organisateur vérifié : ta soirée est publiée tout de suite.' : 'Ta soirée est vérifiée par l’équipe EuroKink avant d’être publiée.')
    : 'Une soirée manque dans l’appli ? Indique-la : l’équipe EuroKink la vérifie avant de la publier. Tu l’organises ? <a class="accent" href="#/devenir-organisateur">Deviens organisateur</a>.';
  const canUpload = isAdmin() || !!org;
  const newOrg = draft.organizer_id === '__new';
  const orgChoices = [...(isAdmin() ? [['__new', '+ Nouvel organisateur (pas encore dans l’appli)']] : []), ...myOrgs().map((o) => [o.id, esc(o.name)])];
  const orgSection = orgMode
    ? `<h2 class="group-title">L’organisateur</h2><div class="card settings">${orgChoices.length > 1 && !draft.id && !draft.lockOrg
        ? `<label class="field">Organisation${selectField('organizer_id', orgChoices, draft.organizer_id)}</label>`
        : `<div class="line-btn static">${I.users}<span>${esc(org ? org.name : 'Ton organisation')}</span></div>`}
      ${newOrg ? `<p class="hint">L’organisateur sera créé avec la soirée. Tu pourras ensuite ajouter son logo dans Espace organisateur.</p><label class="field">Nom de l’organisateur *<input name="organizer_name" maxlength="80" value="${dv('organizer_name')}" autocomplete="off"></label>
        <label class="field">C’est…${selectField('organizer_kind', Object.entries(ORG_KIND).map(([k, v]) => [k, k === 'other' ? 'Autre' : v]), draft.organizer_kind || 'association')}</label>
        <label class="field">Site internet<input name="organizer_website" type="url" inputmode="url" value="${dv('organizer_website')}" placeholder="https://" autocomplete="off"></label>` : ''}</div>`
    : null;
  return `<section class="screen">${accountTopRaw(title, draft.returnTo || (orgMode ? '#/orga' : '#/profil'))}
    <p class="muted">${intro} Les champs marqués * sont obligatoires.</p>
    <form id="submitForm" class="settings-groups" novalidate>
      <h2 class="group-title">La soirée</h2>
      <div class="card settings">
        <label class="field">Nom de la soirée *<input name="title" maxlength="120" value="${dv('title')}" placeholder="Ex. Black Rubber Night" autocomplete="off"></label>
        <div class="field">Types * <span class="hint">Choisis tous les types qui correspondent</span>
          <div class="chips wrap">${EVENT_TYPES.map((t) => `<button type="button" class="chip ${types.includes(t.slug) ? 'on' : ''}" data-act="ptype" data-slug="${t.slug}" aria-pressed="${types.includes(t.slug)}">${esc(t.name)}</button>`).join('')}</div></div>
        <label class="checkline"><input type="checkbox" name="all_day" ${draft.all_day ? 'checked' : ''}><span>Horaires non communiqués : je n’indique que la ou les dates</span></label>
        ${draft.all_day ? `<label class="field">Date *<input name="day_start" type="date" value="${dv('day_start')}"></label>
        <label class="field">Jusqu’au<input name="day_end" type="date" value="${dv('day_end')}"><span class="hint">Seulement si la soirée dure plusieurs jours (festival, week-end…).</span></label>`
        : `<label class="field">Début *<input name="starts_at" type="datetime-local" value="${dv('starts_at')}"></label>
        <label class="field">Fin *<input name="ends_at" type="datetime-local" value="${dv('ends_at')}"></label>`}
        <label class="field">Fréquence${selectField('frequency', Object.entries(FREQ), draft.frequency || 'once')}</label>
        <label class="field">Description<textarea name="description" rows="5" maxlength="4000" placeholder="Ambiance, programme, infos utiles…">${dv('description')}</textarea></label>
      </div>
      <h2 class="group-title">Visuel</h2>
      <div class="card settings">
        ${draft.image_path ? `<div class="img-preview"><div class="crop-frame" id="cropFrame"><img id="cropImg" src="${esc(imgSrc(draft.image_path))}" style="object-position:${draft.image_x ?? 50}% ${draft.image_y ?? 50}%" alt="" draggable="false" referrerpolicy="no-referrer" data-err="broken"></div>
          <span class="hint crop-hint">Fais glisser la photo pour choisir la partie visible en haut de la fiche.</span><p class="form-error img-error">Ce lien ne mène pas à une image : il faut l’adresse de l’image elle-même (souvent terminée par .jpg ou .png), pas celle de la page. Le plus simple : enregistre l’image sur ton téléphone puis « Choisir une photo ».</p><button type="button" class="link" data-act="img-clear">Retirer l’image</button></div>` : ''}
        ${canUpload ? `<label class="btn btn-ghost btn-block file-btn">${I.image}<span>${draft.image_path ? 'Changer de photo' : 'Choisir une photo'}</span><input type="file" id="imgFile" accept="image/jpeg,image/png,image/webp"></label>` : ''}
        ${draft.image_path && !/^https:/i.test(draft.image_path) ? '' : `<label class="field">${canUpload ? 'Ou colle le lien d’une image' : 'Lien vers une image (affiche, photo)'}<input name="image_path" type="url" inputmode="url" value="${dv('image_path')}" placeholder="https://…" autocomplete="off"></label>`}
        <span class="hint">L’affiche ou une photo de la soirée, de préférence au format paysage.</span>
      </div>
      <h2 class="group-title">Le lieu</h2>
      <div class="card settings">
        <label class="field">Nom du lieu *<input name="venue_name" maxlength="120" value="${dv('venue_name')}" placeholder="Ex. Le Dépôt" autocomplete="off"></label>
        <label class="checkline"><input type="checkbox" name="secret" ${draft.secret ? 'checked' : ''}><span>L’adresse n’est donnée qu’aux inscrits : seule la ville apparaîtra sur la carte</span></label>
        ${chosen ? `<div class="addr-chosen">${I.pin}<span>${esc(draft.addrLabel)}</span><button type="button" class="link" data-act="addr-clear">Modifier</button></div>`
          : `<label class="field">${draft.secret ? 'Ville *' : 'Adresse *'}<input id="addrInput" name="addr_q" autocomplete="off" value="${dv('addr_q')}" placeholder="${draft.secret ? 'Ex. Nantes' : 'Ex. 12 rue de la Paix, Nantes'}"><span class="hint">Tape au moins 3 lettres puis choisis dans la liste.</span></label><div id="addrList" class="addr-list"></div>`}
      </div>
      ${orgSection || `<h2 class="group-title">L’organisateur</h2>
      <div class="card settings">
        <label class="field">Nom de l’organisateur *<input name="organizer_name" maxlength="80" value="${dv('organizer_name')}" placeholder="Ex. Rubber Ouest" autocomplete="off"></label>
        <label class="field">C’est…${selectField('organizer_kind', Object.entries(ORG_KIND).map(([k, v]) => [k, k === 'other' ? 'Autre' : v]), draft.organizer_kind || 'association')}</label>
        <label class="field">Site internet<input name="organizer_website" type="url" inputmode="url" value="${dv('organizer_website')}" placeholder="https://" autocomplete="off"></label>
      </div>`}
      <h2 class="group-title">Entrée et dress code</h2>
      <div class="card settings">
        <label class="field">Devise<select name="currency">${[...new Set(['EUR', 'CHF', ...Object.values(COUNTRY_CURRENCY), draft.currency || 'EUR'])].map((v) => [v, { EUR: 'Euro (€)', CHF: 'Franc suisse (CHF)', GBP: 'Livre sterling (£)' }[v] || v]).map(([v, l]) => `<option value="${v}" ${(draft.currency || 'EUR') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="field">Tarif *${selectField('price_kind', Object.entries({ fixed: 'Prix unique', from: 'Plusieurs prix (à partir de…)', free: 'Gratuit', unknown: 'Prix non communiqué' }), draft.price_kind || 'fixed')}</label>
        ${['free', 'unknown'].includes(draft.price_kind) ? '' : `<label class="field">${draft.price_kind === 'from' ? 'Prix le plus bas' : 'Prix d’entrée'} (${priceLabel(1, draft.currency || 'EUR').replace(/^1 /, '')}) *<input name="price" inputmode="decimal" value="${dv('price')}" placeholder="Ex. 15"></label>
        ${draft.booking === 'door_only' || !draft.booking ? '' : `<label class="field">Prix en prévente (${priceLabel(1, draft.currency || 'EUR').replace(/^1 /, '')})<input name="presale_price" inputmode="decimal" value="${dv('presale_price')}"></label>`}`}
        <label class="field">Réservation${selectField('booking', Object.entries({ door_only: 'Sur place, sans réservation', recommended: 'Conseillée', required: 'Obligatoire' }), draft.booking || 'door_only')}</label>
        ${draft.booking === 'door_only' || !draft.booking ? '<p class="tiny muted">Entrée sur place : pas de billetterie à renseigner.</p>' : `<label class="field">Lien de la billetterie<input name="ticket_url" type="url" inputmode="url" value="${dv('ticket_url')}" placeholder="https://" autocomplete="off"></label>
        <label class="field">Ouverture de la billetterie<input name="sales_open_at" type="datetime-local" value="${dv('sales_open_at')}"><span class="hint">Si les places ne sont pas encore en vente : les membres seront alertés.</span></label>
        <label class="checkline"><input type="checkbox" name="tickets_soon" ${draft.tickets_soon ? 'checked' : ''}><span>Billetterie pas encore ouverte, date inconnue (décoche quand elle ouvre : les membres seront alertés)</span></label>
        <label class="field">Fin de la billetterie<input name="sales_close_at" type="datetime-local" value="${dv('sales_close_at')}"><span class="hint">Après cette date, la fiche affichera « Billetterie fermée ».</span></label>`}
        <label class="field">Dress code${selectField('dress_code', Object.entries(DRESS), draft.dress_code || 'recommended')}</label>
        <label class="field">Précisions sur le dress code<input name="dress_code_details" maxlength="200" value="${dv('dress_code_details')}" placeholder="Ex. Cuir ou rubber, pas de jean" autocomplete="off"></label>
        <label class="field">Vestiaire${selectField('cloak', [['', 'Je ne sais pas'], ['no', 'Non'], ['free', 'Oui, gratuit'], ['paid', 'Oui, payant']], draft.cloak || '')}</label>
        ${draft.cloak === 'paid' ? `<label class="field">Prix du vestiaire (${priceLabel(1, draft.currency || 'EUR').replace(/^1 /, '')})<input name="cloakroom_price" inputmode="decimal" value="${dv('cloakroom_price')}" placeholder="Ex. 3"></label>` : ''}
      </div>
      <div class="card settings">
        <label class="checkline"><input type="checkbox" name="certify" ${draft.certify ? 'checked' : ''}><span>Je certifie que cette soirée existe, qu’elle est réservée aux adultes et qu’elle respecte la <a href="#/infos/charte">charte</a>.</span></label>
        <p class="form-error" id="formError" role="alert" hidden></p>
        <button class="btn btn-red btn-block" type="submit">${submitLabel()}</button>
      </div>
    </form></section>`;
}

let geoTimer, geoSeq = 0;
function geocode(q) {
  clearTimeout(geoTimer);
  const list = $('#addrList');
  if (!list) return;
  if (q.trim().length < 3) { list.innerHTML = ''; addrResults = []; return; }
  geoTimer = setTimeout(async () => {
    const seq = ++geoSeq;
    let feats = [], failed = false;
    const ch = swissSearch(q, draft.secret ? 'city' : 'address');
    const eu = photonSearch(q, draft.secret ? 'city' : 'address');
    try {
      const r = await fetch(`https://data.geopf.fr/geocodage/search?q=${encodeURIComponent(q)}&limit=5&autocomplete=1${draft.secret ? '&type=municipality' : ''}`);
      if (!r.ok) throw new Error(String(r.status));
      feats = (await r.json()).features || [];
    } catch (e) { failed = true; }
    const chList = await ch; const euList = await eu;
    const box = $('#addrList');
    if (seq !== geoSeq || !box) return;
    addrResults = feats.filter((f) => f.geometry && f.geometry.coordinates && (f.properties || {}).score !== 0).map((f) => {
      const p = f.properties || {};
      const [lon, lat] = f.geometry.coordinates;
      const town = p.type === 'municipality';
      return { label: p.label || p.name, address: town ? '' : (p.name || ''), postal_code: p.postcode || '', city: p.city || p.name || '', lat, lon, country: 'FR' };
    }).slice(0, 4).concat(chList.slice(0, 3).map((c) => ({ label: `${[c.address, c.postal, c.name].filter(Boolean).join(' ')} · Suisse`,
      address: draft.secret ? '' : c.address, postal_code: c.postal, city: c.name, lat: c.lat, lon: c.lon, country: 'CH' })),
    euList.slice(0, 3).map((c) => ({ label: `${[c.address, c.postal, c.name].filter(Boolean).join(' ')} · ${PHOTON_COUNTRIES[c.country]}`,
      address: draft.secret ? '' : c.address, postal_code: c.postal, city: c.name, lat: c.lat, lon: c.lon, country: c.country })));
    if (chList.length || euList.length) failed = false;
    if (!addrResults.length) {
      // Secours : centre d'une grande ville connue
      const ql = q.trim().toLowerCase();
      addrResults = CITIES.filter((c) => ql.includes(c.name.toLowerCase()) || c.name.toLowerCase().startsWith(ql))
        .slice(0, 3).map((c) => ({ label: `${c.name} (centre-ville)`, address: '', postal_code: '', city: c.name, lat: c.lat, lon: c.lon, country: c.country || 'FR' }));
    }
    box.innerHTML = addrResults.length
      ? addrResults.map((a, i) => `<button type="button" class="addr-opt" data-act="addr-pick" data-i="${i}">${esc(a.label)}</button>`).join('')
      : `<p class="hint">${failed ? 'Recherche d’adresse indisponible : tape le nom d’une grande ville.' : 'Aucune adresse trouvée : vérifie l’orthographe.'}</p>`;
  }, 350);
}

const submitLabel = () => (draft.id ? 'Enregistrer les modifications' : draft.organizer_id ? 'Publier ma soirée' : 'Envoyer');
const numOrNull = (v) => { const s = String(v ?? '').trim().replace(',', '.'); return s === '' ? null : Number(s); };
const isoOrNull = (v) => (v ? new Date(v).toISOString() : null);

async function submitEvent(form) {
  if (submitting) return;
  const fail = (m) => { formError(form, m); const el = $('#formError'); if (el) el.scrollIntoView({ block: 'center' }); };
  const d = draft;
  const title = String(d.title || '').trim();
  if (title.length < 3) return fail('Indique le nom de la soirée (3 caractères minimum).');
  if (!(d.types || []).length) return fail('Choisis au moins un type de soirée.');
  let startIso, endIso;
  if (d.all_day) {
    if (!d.day_start) return fail('Indique la date de la soirée.');
    const s = new Date(`${d.day_start}T00:00`), e = new Date(`${d.day_end || d.day_start}T23:59`);
    if (e < s) return fail('La date de fin doit être après la date de début.');
    if (!d.id && e < new Date()) return fail('La soirée doit être à venir.');
    if (e - s > 7 * 864e5) return fail('Une soirée dure 7 jours au maximum.');
    startIso = s.toISOString(); endIso = e.toISOString();
  } else {
    if (!d.starts_at || !d.ends_at) return fail('Indique la date et l’heure de début et de fin.');
    if (!d.id && new Date(d.starts_at) < new Date()) return fail('La soirée doit être à venir.');
    if (new Date(d.ends_at) <= new Date(d.starts_at)) return fail('La fin doit être après le début.');
    startIso = isoOrNull(d.starts_at); endIso = isoOrNull(d.ends_at);
  }
  const doorOnly = (d.booking || 'door_only') === 'door_only';
  if (String(d.venue_name || '').trim().length < 2) return fail('Indique le nom du lieu.');
  if (d.latitude == null) return fail(d.secret ? 'Choisis la ville dans la liste proposée.' : 'Choisis l’adresse dans la liste proposée.');
  if (!d.id && !isUuid(d.organizer_id) && String(d.organizer_name || '').trim().length < 2) return fail('Indique le nom de l’organisateur.');
  if (d.image_path && !/^https:\/\/\S+$/i.test(d.image_path) && !/^[0-9a-f-]{36}\/[\w.-]+$/i.test(d.image_path)) return fail('Le lien de l’image doit commencer par https://');
  const priceKind = ['fixed', 'from', 'free', 'unknown'].includes(d.price_kind) ? d.price_kind : 'fixed';
  const paid = priceKind === 'fixed' || priceKind === 'from';
  const price = paid ? numOrNull(d.price) : 0, presale = paid ? numOrNull(d.presale_price) : null;
  if (paid && (price === null || Number.isNaN(price) || price <= 0)) return fail('Indique le prix d’entrée, ou choisis « Gratuit » ou « Prix non communiqué ».');
  if (presale !== null && (Number.isNaN(presale) || presale < 0)) return fail('Prix en prévente invalide.');
  for (const [k, label] of [['ticket_url', 'Le lien de la billetterie'], ['organizer_website', 'Le site de l’organisateur']]) {
    if (d[k] && !/^https?:\/\/\S+$/i.test(String(d[k]).trim())) return fail(`${label} doit commencer par https://`);
  }
  if (d.cloak === 'paid' && d.cloakroom_price && !(numOrNull(d.cloakroom_price) >= 0 && numOrNull(d.cloakroom_price) <= 100)) return fail('Prix du vestiaire invalide.');
  if (!doorOnly && d.sales_close_at && new Date(d.sales_close_at) > new Date(endIso)) return fail('La fin de la billetterie doit être avant la fin de la soirée.');
  if (!doorOnly && d.sales_close_at && d.sales_open_at && new Date(d.sales_close_at) <= new Date(d.sales_open_at)) return fail('La fin de la billetterie doit être après son ouverture.');
  if (!d.certify) return fail('Coche la case de confirmation en bas du formulaire.');
  const p = {
    id: d.id || null, organizer_id: d.id || !isUuid(d.organizer_id) ? null : d.organizer_id,
    title, types: d.types, starts_at: startIso, ends_at: endIso, all_day: !!d.all_day, frequency: d.frequency || 'once',
    description: d.description || '', venue_name: String(d.venue_name).trim(), address: d.secret ? '' : (d.address || ''),
    postal_code: d.postal_code || '', city: d.city, latitude: d.latitude, longitude: d.longitude, country: d.country || 'FR', currency: d.currency || 'EUR',
    organizer_name: String(d.organizer_name || '').trim(), organizer_kind: d.organizer_kind || 'association', organizer_website: (d.organizer_website || '').trim(),
    price, presale_price: doorOnly ? null : presale, price_kind: priceKind, booking: d.booking || 'door_only', ticket_url: doorOnly ? '' : (d.ticket_url || '').trim(), sales_open_at: doorOnly ? null : isoOrNull(d.sales_open_at),
    dress_code: d.dress_code || 'recommended', dress_code_details: d.dress_code_details || '',
    has_cloakroom: d.cloak ? d.cloak !== 'no' : null, cloakroom_paid: d.cloak === 'paid' ? true : d.cloak === 'free' ? false : null,
    cloakroom_price: d.cloak === 'paid' && d.cloakroom_price ? numOrNull(d.cloakroom_price) : null, tickets_soon: !doorOnly && !!d.tickets_soon && !d.sales_open_at
  };
  const btn = form.querySelector('button[type=submit]');
  submitting = true; btn.disabled = true; btn.textContent = 'Envoi…'; formError(form, '');
  try {
    const r = await sb.rpc('submit_event', { p });
    const imgKey = d.image_path ? `${d.image_path}|${d.image_x ?? 50}|${d.image_y ?? 50}` : '';
    if (r && r.id && imgKey !== ((d._img || '').startsWith('|') ? '' : d._img || '')) {
      try { await sb.rpc('set_event_image', { p_event: r.id, p_image: d.image_path || null, p_x: Math.round(d.image_x ?? 50), p_y: Math.round(d.image_y ?? 50) }); } catch (err) { toast(`Soirée enregistrée, mais image refusée : ${err.message}`); }
    }
    if (r && r.id && !doorOnly && (d.sales_close_at || '') !== (d._close || '')) {
      try { await sb.rpc('set_event_sales_close', { p_event: r.id, p_close: isoOrNull(d.sales_close_at) }); } catch (err) { toast(`Soirée enregistrée, mais fin de billetterie refusée : ${err.message}`); }
    }
    const orgMode = !!(d.id || d.organizer_id);
    draft = {}; saveDraft(); mySubs = null; adminData = null;
    Object.keys(orgDash).forEach((k) => delete orgDash[k]);
    const pub = r && r.status === 'published';
    toast(d.id ? (pub ? 'Modifications enregistrées' : 'Modifications enregistrées : elles seront vérifiées avant publication')
      : pub ? 'Soirée publiée !' : 'Merci ! La soirée sera vérifiée avant publication.');
    refreshEvents();
    navigate(d.returnTo || (orgMode ? '#/orga' : '#/mes-propositions'));
  } catch (err) {
    fail(err.message);
  } finally {
    submitting = false;
    if (document.body.contains(btn)) { btn.disabled = false; btn.textContent = submitLabel(); }
  }
}

const SUB_STATUS = { pending: ['pill-grey', 'En attente'], published: ['pill-red', 'Publiée'], rejected: ['pill-grey', 'Refusée'], cancelled: ['pill-grey', 'Annulée'] };

async function loadMySubs() {
  if (loadingSubs) return;
  loadingSubs = true;
  try { mySubs = await sb.rpc('my_submissions'); } catch (err) { mySubs = []; toast(err.message); }
  loadingSubs = false;
  if (location.hash.startsWith('#/mes-propositions')) render();
}

function viewMySubmissions() {
  if (mySubs === null) { loadMySubs(); return loadingScreen('Mes signalements', '#/profil'); }
  const cards = mySubs.map((s) => {
    const [cls, label] = SUB_STATUS[s.status] || ['pill-grey', s.status];
    return `<div class="card sub-card"><div class="sub-head"><strong>${esc(s.title)}</strong><span class="${cls}">${label}</span></div>
      <div class="muted tiny">${whenLine(s.starts_at, s.ends_at || s.starts_at, s.all_day)} · ${esc(s.city)}</div>
      ${s.status === 'pending' ? '<p class="tiny muted">L’équipe EuroKink la vérifie avant publication.</p>' : ''}
      ${s.status === 'rejected' && s.rejection_reason ? `<p class="tiny">Motif : ${esc(s.rejection_reason)}</p>` : ''}
      ${s.status === 'published' && eventById(s.id) ? `<a class="link" href="#/soiree/${s.id}">Voir la fiche</a>` : ''}</div>`;
  }).join('');
  return `<section class="screen">${accountTopRaw('Mes signalements', '#/profil')}
    <a class="btn btn-red btn-block" href="#/proposer" data-act="new-signal">Signaler une soirée manquante</a>
    ${cards || empty('Tu n’as encore signalé aucune soirée.')}</section>`;
}

async function loadAdmin() {
  if (loadingAdmin || !isAdmin()) return;
  loadingAdmin = true;
  try { adminData = await sb.rpc('admin_dashboard'); } catch (err) { adminData = { pending: [], reports: [] }; toast(err.message); }
  loadingAdmin = false;
  syncIconBadge();
  if (/^#\/(admin|profil)/.test(location.hash)) render();
}

function adminPendingCard(p) {
  const o = p.organizer, v = p.venue;
  const multi = new Date(p.ends_at).toDateString() !== new Date(p.starts_at).toDateString();
  const when = p.all_day ? `${whenLine(p.starts_at, p.ends_at, true)} · horaires non communiqués` : `${dayLabel(p.starts_at)} · ${timeLabel(p.starts_at)} – ${multi ? `${fDate.format(new Date(p.ends_at))} ` : ''}${timeLabel(p.ends_at)}`;
  const osm = `https://www.openstreetmap.org/?mlat=${v.latitude}&mlon=${v.longitude}#map=16/${v.latitude}/${v.longitude}`;
  const cloak = p.has_cloakroom == null ? 'Vestiaire ?' : p.has_cloakroom ? `Vestiaire ${p.cloakroom_paid ? `payant${p.cloakroom_price ? ` (${priceLabel(Number(p.cloakroom_price), p.currency || 'EUR')})` : ''}` : 'gratuit'}` : 'Sans vestiaire';
  return `<article class="card adm-card">
    <div class="sub-head"><strong>${esc(p.title)}</strong><span class="pill-grey">${p.source === 'import' ? 'Import' : p.by_manager ? 'Organisateur' : 'Signalée'}</span></div>
    <div class="muted tiny">par ${esc(p.submitter || 'le robot d’import')} · reçue le ${fDate.format(new Date(p.created_at))}</div>
    <div class="pills">${(p.types || []).map((t) => `<span class="pill-red">${esc(typeName(t).toUpperCase())}</span>`).join('')}</div>
    <div class="adm-facts">
      <div>${I.calendar}<span>${when}${p.frequency !== 'once' ? ` · ${FREQ[p.frequency]}` : ''}</span></div>
      <div>${I.pin}<span>${esc(v.name)}<span class="muted block">${esc([v.address, v.postal_code, v.city].filter(Boolean).join(' '))}</span></span><a class="link" href="${osm}" target="_blank" rel="noopener">Carte</a></div>
      <div>${I.users}<span>${esc(o.name)} · ${ORG_KIND[o.kind] || ''} ${o.is_verified ? I.verified : '<span class="muted">(non vérifié)</span>'}</span>${o.website ? `<a class="link" href="${esc(o.website)}" target="_blank" rel="noopener">Site</a>` : ''}</div>
      <div>${I.ticket}<span>${evPrice({ price: Number(p.price), priceKind: p.price_kind || (Number(p.price) === 0 ? 'unknown' : 'fixed'), currency: p.currency || 'EUR' }, true)}${p.presale_price != null ? ` (${priceLabel(Number(p.presale_price))} en prévente)` : ''} · Réservation ${BOOKING[p.booking].toLowerCase()}${p.sales_open_at ? ` · billets le ${fDate.format(new Date(p.sales_open_at))}` : ''}</span>${p.ticket_url ? `<a class="link" href="${esc(p.ticket_url)}" target="_blank" rel="noopener">Billets</a>` : ''}</div>
      <div>${I.check}<span>Dress code ${DRESS[p.dress_code].toLowerCase()}${p.dress_code_details ? ` : ${esc(p.dress_code_details)}` : ''} · ${cloak}</span></div>
    </div>
    ${p.description ? `<p class="adm-desc">${esc(p.description)}</p>` : ''}
    ${p.image_path ? `<img class="adm-img" src="${esc(imgSrc(p.image_path))}" alt="" referrerpolicy="no-referrer" data-err="remove">` : ''}
    <div class="adm-actions"><button class="btn btn-red" data-act="adm-publish" data-id="${p.id}">Publier</button><button class="btn btn-ghost" data-act="adm-edit" data-id="${p.id}">Modifier</button><button class="btn btn-ghost" data-act="adm-reject" data-id="${p.id}">Refuser</button></div>
    ${o.is_verified ? '' : `<button class="link" data-act="adm-trust" data-id="${p.id}" data-org="${o.id}">Publier et faire confiance à « ${esc(o.name)} »</button>`}
  </article>`;
}

function adminReportCard(r) {
  return `<article class="card adm-card">
    <div class="sub-head"><strong>${esc(r.reason)}</strong><span class="pill-grey">${r.target_type === 'event' ? 'Soirée' : r.target_type === 'profile' ? 'Profil' : 'Organisateur'}</span></div>
    <div class="muted tiny">par ${esc(r.reporter || 'membre supprimé')} · le ${fDate.format(new Date(r.created_at))}</div>
    ${r.details && r.details !== r.reason ? `<p class="adm-desc">${esc(r.details)}</p>` : ''}
    ${r.target_type === 'profile' ? `<div class="adm-facts"><div>${I.user}<span>Profil signalé</span><a class="link" href="#/membre/${r.target_id}">Voir</a></div></div>
      <button class="btn btn-ghost btn-block" data-act="adm-rep-ctx" data-id="${r.id}">Voir la photo et la conversation</button>` : ''}
    ${r.event_title ? `<div class="adm-facts"><div>${I.calendar}<span>${esc(r.event_title)}</span>${eventById(r.target_id) ? `<a class="link" href="#/soiree/${r.target_id}">Voir</a>` : ''}</div></div>` : ''}
    <div class="adm-actions"><button class="btn btn-red" data-act="adm-report" data-id="${r.id}">Traité</button><button class="btn btn-ghost" data-act="adm-report" data-id="${r.id}" data-dismiss="1">Ignorer</button></div>
  </article>`;
}

// --- Robot d'import (onglet admin) ---
let robotSources = null, robotForm = false, robotBusy = false, srcTypes = ['multi'];
const KIND_LABEL = { ical: 'Agenda iCal', jsonld: 'Page web (données structurées)', tribe: 'WordPress (The Events Calendar)' };
async function loadRobot() {
  try { robotSources = await sb.select('import_sources', 'select=*,organizer:organizers(name)&order=name.asc'); } catch (err) { robotSources = []; toast(err.message); }
  if (location.hash.startsWith('#/admin')) render();
}
function robotCard(s) {
  const when = s.last_read_at ? `${fDate.format(new Date(s.last_read_at))} à ${timeLabel(s.last_read_at)}` : 'jamais';
  const status = s.last_error ? `<p class="tiny form-error robot-err">${esc(s.last_error)}</p>`
    : s.last_read_at ? `<p class="tiny muted">${s.last_found ?? 0} soirée(s) à venir trouvée(s), ${s.last_added ?? 0} ajoutée(s) à la file</p>` : '';
  return `<article class="card adm-card${s.is_active ? '' : ' off'}">
    <div class="sub-head"><strong>${esc(s.name)}</strong><span class="pill-grey">${s.is_active ? 'Active' : 'En pause'}</span></div>
    <div class="adm-facts">
      <div>${I.doc}<span class="break">${esc(s.url)}</span><a class="link" href="${esc(s.url)}" target="_blank" rel="noopener">Ouvrir</a></div>
      <div>${I.users}<span>${esc(s.organizer ? s.organizer.name : 'Organisateur lu sur la page')} · ${KIND_LABEL[s.kind] || s.kind}</span></div>
      <div>${I.calendar}<span>Dernier passage : ${when} · types ${esc((s.default_types || []).map(typeName).join(', '))}</span></div>
    </div>
    ${status}
    <div class="org-actions"><button class="mini-btn" data-act="src-run" data-id="${s.id}">Lancer</button>
      <button class="mini-btn" data-act="src-toggle" data-id="${s.id}" data-on="${s.is_active ? '' : '1'}">${s.is_active ? 'Mettre en pause' : 'Réactiver'}</button>
      <button class="mini-btn danger" data-act="src-del" data-id="${s.id}">Supprimer</button></div>
  </article>`;
}
function viewRobot() {
  if (robotSources === null) { loadRobot(); return '<div class="loading"><div class="spinner" aria-hidden="true"></div></div>'; }
  const form = robotForm ? `<form id="sourceForm" class="card settings">
      <label class="field">Nom de la source *<input name="name" maxlength="80" placeholder="Ex. Ouest Fetish (agenda)" autocomplete="off"></label>
      <label class="field">Adresse (lien) *<input name="url" type="url" inputmode="url" placeholder="https://…" autocomplete="off"></label>
      <label class="field">Format${selectField('kind', Object.entries(KIND_LABEL), 'ical')}<span class="hint">Agenda iCal : lien qui finit souvent par .ics ou ?ical=1. Page web : page d’événement ou de billetterie (Shotgun, Billetweb…).</span></label>
      <label class="field">Organisateur${selectField('organizer_id', [['', 'Lu sur la page (ou nom de la source)'], ...myOrgs().map((o) => [o.id, esc(o.name)])], '')}</label>
      <div class="field">Types par défaut<div class="chips wrap">${EVENT_TYPES.map((t) => `<button type="button" class="chip ${srcTypes.includes(t.slug) ? 'on' : ''}" data-act="src-type" data-slug="${t.slug}">${esc(t.name)}</button>`).join('')}</div></div>
      <p class="form-error" id="formError" role="alert" hidden></p>
      <div class="adm-actions"><button class="btn btn-red" type="submit">Ajouter</button><button class="btn btn-ghost" type="button" data-act="src-form">Annuler</button></div>
    </form>` : '<button class="btn btn-ghost btn-block" data-act="src-form">+ Ajouter une source</button>';
  return `<div class="card robot-head"><p class="tiny muted">Le robot lit ces sources chaque matin vers 6 h et envoie les nouvelles soirées dans l’onglet « Soirées » pour que tu les valides. Il ne publie jamais rien seul.</p>
      <button class="btn btn-red btn-block" data-act="src-run" ${robotBusy ? 'disabled' : ''}>${robotBusy ? 'Le robot travaille…' : 'Lancer le robot maintenant'}</button></div>
    ${form}
    ${robotSources.map(robotCard).join('') || empty('Aucune source pour le moment.')}`;
}
async function robotAct(act) {
  const id = act.dataset.id;
  switch (act.dataset.act) {
    case 'src-form': robotForm = !robotForm; srcTypes = ['multi']; render(); break;
    case 'src-type': {
      const t = act.dataset.slug;
      srcTypes = srcTypes.includes(t) ? srcTypes.filter((x) => x !== t) : [...srcTypes, t];
      if (!srcTypes.length) srcTypes = ['multi'];
      act.classList.toggle('on', srcTypes.includes(t));
      break;
    }
    case 'src-run': {
      if (robotBusy) return;
      robotBusy = true; render();
      try {
        const r = await sb.invoke('import-events', id ? { source_id: id } : {});
        const added = (r.report || []).reduce((n, x) => n + (x.added || 0), 0);
        toast(added ? `${added} nouvelle(s) soirée(s) à valider` : 'Aucune nouvelle soirée');
      } catch (err) { toast(err.message); }
      robotBusy = false; robotSources = null; adminData = null; render();
      break;
    }
    case 'src-toggle':
      try { await sb.update('import_sources', `id=eq.${id}`, { is_active: !!act.dataset.on }); robotSources = null; render(); } catch (err) { toast(err.message); }
      break;
    case 'src-del':
      if (!confirm('Supprimer cette source ? Les soirées déjà importées restent.')) return;
      try { await sb.remove('import_sources', `id=eq.${id}`); robotSources = null; render(); } catch (err) { toast(err.message); }
      break;
    default: break;
  }
}
async function saveSource(form) {
  const f = new FormData(form);
  const row = { name: String(f.get('name') || '').trim(), url: String(f.get('url') || '').trim(), kind: f.get('kind'),
    organizer_id: f.get('organizer_id') || null, default_types: srcTypes };
  if (row.name.length < 2) return formError(form, 'Donne un nom à la source.');
  if (!/^https:\/\/\S+$/i.test(row.url)) return formError(form, 'Le lien doit commencer par https://');
  try { await sb.insert('import_sources', row); robotForm = false; robotSources = null; toast('Source ajoutée : appuie sur « Lancer » pour l’essayer'); render(); }
  catch (err) { formError(form, /duplicate|unique/i.test(err.message) ? 'Cette adresse est déjà dans la liste.' : err.message); }
}

// --- Notifications sur le téléphone (Web Push) ---
let pushState = 'unknown';   // unsupported | ios-install | denied | off | on | busy
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
async function checkPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    pushState = isIos() && !isStandalone() ? 'ios-install' : 'unsupported';
  } else if (Notification.permission === 'denied') pushState = 'denied';
  else {
    try {
      const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error('sw')), 4000))]);
      const sub = await reg.pushManager.getSubscription();
      pushState = sub ? 'on' : 'off';
      if (sub && loggedIn()) saveSubscription(sub).catch(() => {});
    } catch (err) { pushState = 'off'; }
  }
  if (location.hash.startsWith('#/parametres')) render();
}
function saveSubscription(sub) {
  const j = sub.toJSON();
  return sb.insert('push_subscriptions', { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_agent: navigator.userAgent.slice(0, 300) },
    { onConflict: 'endpoint' });
}
function pushBlock() {
  if (!loggedIn()) return '';
  const msg = {
    unknown: '', busy: '<p class="tiny muted">Un instant…</p>',
    'ios-install': '<p class="tiny push-hint">Sur iPhone, les notifications ne marchent que dans l’appli installée : dans Safari, touche Partager puis « Sur l’écran d’accueil », et ouvre EuroKink depuis son icône (iOS 16.4 ou plus récent).</p>',
    unsupported: '<p class="tiny muted">Ce navigateur ne permet pas les notifications.</p>',
    denied: '<p class="tiny push-hint">Les notifications sont bloquées pour EuroKink dans les réglages du téléphone. Autorise-les puis reviens ici.</p>',
    off: '<button type="button" class="btn btn-red btn-block" data-act="push-on">Activer les notifications sur ce téléphone</button>',
    on: `<div class="push-on">${I.check}<span>Notifications activées sur ce téléphone</span></div>
      <div class="adm-actions"><button type="button" class="btn btn-ghost" data-act="push-test">Envoyer un test</button><button type="button" class="btn btn-ghost" data-act="push-off">Désactiver</button></div>`
  };
  return msg[pushState] || '';
}
function urlB64ToBytes(s) { const p = '='.repeat((4 - (s.length % 4)) % 4); const b = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, (c) => c.charCodeAt(0)); }
async function pushAct(act) {
  const kind = act.dataset.act;
  try {
    // Sur iPhone, la demande d'autorisation doit partir directement du toucher : avant toute attente
    const permAsk = kind === 'push-on' ? Notification.requestPermission() : null;
    const reg = await navigator.serviceWorker.ready;
    if (kind === 'push-on') {
      pushState = 'busy'; render();
      const perm = await permAsk;
      if (perm !== 'granted') { pushState = perm === 'denied' ? 'denied' : 'off'; render(); return; }
      const key = await sb.rpc('push_public_key');
      if (!key) throw new Error('Service de notifications indisponible, réessaie dans quelques minutes');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToBytes(key) });
      await saveSubscription(sub);
      pushState = 'on'; toast('Notifications activées'); render();
    } else if (kind === 'push-off') {
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await sb.remove('push_subscriptions', `endpoint=eq.${encodeURIComponent(sub.endpoint)}`).catch(() => {}); await sub.unsubscribe(); }
      pushState = 'off'; toast('Notifications désactivées sur ce téléphone'); render();
    } else if (kind === 'push-test') {
      act.disabled = true;
      await sb.rpc('push_test');
      await sb.invoke('send-push', {});
      toast('Notification de test envoyée');
      act.disabled = false;
    }
  } catch (err) { toast(err.message || 'Impossible d’activer les notifications'); checkPush(); }
}

function viewAdmin() {
  if (!isAdmin()) return `<section class="screen">${accountTopRaw('Espace admin', '#/profil')}${empty('Réservé à l’administrateur.')}</section>`;
  if (adminData === null) { loadAdmin(); return loadingScreen('Espace admin', '#/profil'); }
  const { pending, reports } = adminData;
  const requests = adminData.requests || [];
  const tab = (k, label, n) => `<button class="${adminTab === k ? 'on' : ''}" data-act="adm-tab" data-tab="${k}" aria-pressed="${adminTab === k}">${label}${n ? ` <span class="count-pill">${n}</span>` : ''}</button>`;
  const body = adminTab === 'pending'
    ? (pending.map(adminPendingCard).join('') || empty('Aucune soirée à valider. Tout est à jour !'))
    : adminTab === 'requests' ? (requests.map(adminRequestCard).join('') || empty('Aucune demande d’organisateur.'))
    : adminTab === 'robot' ? viewRobot()
    : adminTab === 'stats' ? viewStats() + reviewsAdmin() + donateAdmin()
    : adminTab === 'members' ? viewAdmMembers()
    : (reports.map(adminReportCard).join('') || empty('Aucun signalement en cours.'));
  return `<section class="screen">${accountTopRaw('Espace admin', '#/profil')}
    <div class="seg seg-btn adm-seg">${tab('stats', 'Stats', 0)}${tab('members', 'Membres', 0)}${tab('pending', 'Soirées', pending.length)}${tab('requests', 'Organisateurs', requests.length)}${tab('reports', 'Signalements', reports.length)}${tab('robot', 'Robot', 0)}</div>
    ${body}</section>`;
}

// Rafraîchit l'espace admin en arrière-plan (sans écran de chargement)
let admRefreshing = false;
function admSilentRefresh() {
  if (!isAdmin() || admRefreshing) return;
  admRefreshing = true;
  Promise.all([
    sb.rpc('admin_dashboard').then((r) => { if (r) adminData = r; }),
    adminStats && !adminStats.loading ? sb.rpc('admin_stats').then((r) => { if (r) adminStats = r; }) : null,
    adminMembers && !adminMembers.loading ? sb.rpc('admin_members').then((r) => { adminMembers = r || []; }) : null
  ]).catch(() => {}).then(() => {
    admRefreshing = false;
    syncIconBadge();
    const a = document.activeElement;
    if ((location.hash || '').startsWith('#/admin') && !(a && /INPUT|TEXTAREA/.test(a.tagName))) render();
  });
}
function loadStats() {
  adminStats = { loading: true };
  sb.rpc('admin_stats').then((r) => { adminStats = r || { error: 'Statistiques indisponibles' }; }).catch((err) => { adminStats = { error: err.message }; })
    .then(() => { if ((location.hash || '').startsWith('#/admin')) render(); });
}
function loadAdmMembers() {
  adminMembers = { loading: true };
  sb.rpc('admin_members').then((r) => { adminMembers = r || []; }).catch((err) => { adminMembers = { error: err.message }; })
    .then(() => { if ((location.hash || '').startsWith('#/admin')) render(); });
}
function admMemberRows() {
  const q = admMemberQ.trim().toLowerCase();
  const list = adminMembers.filter((m) => !q || [m.pseudo, m.city, m.manages].some((x) => String(x || '').toLowerCase().includes(q)));
  if (!list.length) return empty('Aucun membre ne correspond.');
  const df = fmt({ day: 'numeric', month: 'short', year: 'numeric' });
  const seen = (m) => {
    if (!m.last_seen_at) return 'pas encore revenu';
    const mins = Math.round((Date.now() - new Date(m.last_seen_at)) / 60000);
    return mins < 3 ? 'en ligne' : mins < 60 ? `vu il y a ${mins} min` : mins < 1440 ? `vu il y a ${Math.round(mins / 60)} h` : `vu le ${fShort.format(new Date(m.last_seen_at))}`;
  };
  return list.map((m) => {
    const av = memberAv({ pseudo: m.pseudo, avatar_path: m.avatar, last_seen_at: m.last_seen_at });
    const tags = [m.role === 'admin' ? '<span class="tag tag-red">ADMIN</span>' : '', m.invisible ? '<span class="tag tag-dark">INVISIBLE</span>' : '', m.manages ? `<span class="tag tag-dark">ORGA</span>` : '', m.suspended_until ? '<span class="tag tag-red">SUSPENDU</span>' : '', m.warnings ? `<span class="tag tag-dark">${m.warnings} AVERT.</span>` : ''].join('');
    const inner = `${av}<div class="mr-main"><strong>${esc(m.pseudo)}</strong> <span class="muted tiny">n° ${m.number}</span> ${tags}
      <div class="muted tiny">${esc(m.city || 'Ville non renseignée')}${m.country ? ` · ${esc(COUNTRY_NAMES[String(m.country).trim()] || String(m.country).trim())}` : ''} · appli en ${(m.lang || 'fr').toUpperCase()}</div>
      <div class="muted tiny">Inscrit le ${df.format(new Date(m.created_at))} · ${seen(m)}${m.push ? ' · notifs ✓' : ''}${m.going ? ` · ${m.going} sortie${m.going > 1 ? 's' : ''}` : ''}</div>
      ${m.manages ? `<div class="muted tiny">Gère : ${esc(m.manages)}</div>` : ''}</div>`;
    return `<a class="member-row card" href="#/membre/${m.id}">${inner}${I.chevron}</a>`;
  }).join('');
}
function viewAdmMembers() {
  const s = adminMembers;
  if (!s) { loadAdmMembers(); return '<div class="loading"><div class="spinner" aria-hidden="true"></div></div>'; }
  if (s.loading) return '<div class="loading"><div class="spinner" aria-hidden="true"></div></div>';
  if (s.error) return empty(esc(s.error));
  const inv = s.filter((m) => m.invisible).length;
  return `<label class="search"><span>${I.search}</span><input id="admMQ" type="search" placeholder="Pseudo, ville, organisation…" value="${esc(admMemberQ)}" aria-label="Rechercher un inscrit" autocomplete="off"></label>
    <p class="muted tiny">${s.length} inscrit${s.length > 1 ? 's' : ''} dont ${inv} invisible${inv > 1 ? 's' : ''} · du plus récent au plus ancien</p>
    <div id="admMList" class="list">${admMemberRows()}</div>
    <p class="tiny muted center">Les profils invisibles et suspendus restent cachés des autres membres. Touche un profil pour le modérer.</p>`;
}
function viewStats() {
  const s = adminStats;
  if (!s) { loadStats(); return '<div class="loading"><div class="spinner" aria-hidden="true"></div></div>'; }
  if (s.loading) return '<div class="loading"><div class="spinner" aria-hidden="true"></div></div>';
  if (s.error) return empty(esc(s.error));
  const m = s.members, ev = s.events, g = s.engagement;
  const tiles = (list) => `<div class="stats four">${list.map(([n, l]) => `<div class="stat"><strong>${Number(n || 0).toLocaleString(LOCALE)}</strong><span>${l.replace(/ (j|h)$/, '\u00a0$1')}</span></div>`).join('')}</div>`;
  const max = Math.max(1, ...s.signups.map((x) => x.n));
  const dshort = fmt({ day: 'numeric', month: 'short' });
  const chart = `<div class="card st-chart"><div class="st-bars">${s.signups.map((x) => `<div class="st-bar" title="${dshort.format(new Date(x.d))} : ${x.n}"><span style="height:${Math.max(x.n ? 6 : 2, Math.round((x.n / max) * 100))}%" class="${x.n ? '' : 'zero'}"></span></div>`).join('')}</div>
    <div class="st-axis"><span>${dshort.format(new Date(s.signups[0].d))}</span><span>max ${max} / jour</span><span>${dshort.format(new Date(s.signups[s.signups.length - 1].d))}</span></div></div>`;
  const total = (list) => list.reduce((n, x) => n + x.n, 0) || 1;
  const bars = (title, list, label) => list.length ? `<div class="card st-list"><strong>${title}</strong>${list.map((x) => `<div class="st-row"><span>${esc(label(x.k))}</span><div class="st-track"><i style="width:${Math.round((x.n / total(list)) * 100)}%"></i></div><b>${x.n}</b></div>`).join('')}</div>` : '';
  const country = (k) => COUNTRY_NAMES[String(k).trim()] || k;
  const langs = { fr: 'Français', en: 'English', de: 'Deutsch' };
  const top = s.top_events.length ? `<div class="card st-list"><strong>Soirées à venir les plus suivies</strong>${s.top_events.map((e) => `<a class="st-top" href="#/soiree/${e.id}"><span>${esc(e.title)}</span><small class="muted">${e.views} vues · ${e.going} j’y vais · ${e.favs} favoris</small></a>`).join('')}</div>` : '';
  return `<h2 class="group-title">Membres</h2>
    ${tiles([[m.total, 'inscrits'], [m.new_1d, 'nouveaux 24 h'], [m.new_7d, 'nouveaux 7 j'], [m.new_30d, 'nouveaux 30 j']])}
    ${tiles([[m.active_1d, 'actifs 24 h'], [m.active_7d, 'actifs 7 j'], [m.active_30d, 'actifs 30 j'], [s.push_users, 'notifs activées']])}
    <h2 class="group-title">Inscriptions sur 30 jours</h2>${chart}
    <h2 class="group-title">Soirées</h2>
    ${tiles([[ev.upcoming, 'à venir'], [ev.new_7d, 'ajoutées 7 j'], [ev.pending, 'à valider'], [ev.past, 'passées']])}
    ${tiles([[s.organizers.total, 'organisations'], [s.organizers.with_team, 'avec gérant'], [g.views_7d, 'vues 7 j'], [g.org_follows, 'abonnés orgas']])}
    <h2 class="group-title">Activité</h2>
    ${tiles([[g.going, 'j’y vais'], [g.favorites, 'favoris'], [g.reminders, 'rappels'], [g.checkins, 'présences']])}
    ${tiles([[g.messages_7d, 'messages 7 j'], [g.conversations, 'discussions'], [g.member_follows, 'abonnements'], [m.nearby_on, 'alertes proximité']])}
    ${top}
    <h2 class="group-title">Répartition</h2>
    ${bars('Pays des membres', s.countries, country)}${bars('Langue de l’appli', s.langs, (k) => langs[k] || k)}${bars('Villes', s.cities, (k) => k)}${bars('Soirées à venir par pays', s.event_countries, country)}
    <p class="tiny muted center">Chiffres globaux calculés dans la base EuroKink, sans outil de suivi externe. Profils visibles : ${m.total - m.invisible} · avec photo : ${m.with_avatar} · avec ville : ${m.with_city}.</p>
    <button class="btn btn-ghost btn-block" data-act="adm-stats-refresh">Actualiser</button>`;
}

async function adminRun(btn, fn, msg) {
  const card = btn.closest('.adm-card');
  card && card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try { await fn(); toast(msg); adminData = null; mySubs = null; render(); refreshEvents(); } catch (err) {
    toast(err.message);
    card && card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
  }
}

function adminAct(act) {
  const id = act.dataset.id;
  switch (act.dataset.act) {
    case 'adm-tab': adminTab = act.dataset.tab; render(); break;
    case 'adm-stats-refresh': adminStats = null; adminMembers = null; render(); break;
    case 'adm-publish': adminRun(act, () => sb.rpc('moderate_event', { p_event: id, p_publish: true }), 'Soirée publiée'); break;
    case 'adm-trust':
      adminRun(act, async () => {
        await sb.update('organizers', `id=eq.${act.dataset.org}`, { is_verified: true });
        await sb.rpc('moderate_event', { p_event: id, p_publish: true });
      }, 'Soirée publiée, organisateur vérifié');
      break;
    case 'adm-reject': {
      const reason = prompt('Motif du refus (visible par la personne qui l’a proposée) :', 'Informations incomplètes ou invérifiables');
      if (reason === null) return;
      adminRun(act, () => sb.rpc('moderate_event', { p_event: id, p_publish: false, p_reason: reason.trim().slice(0, 300) || null }), 'Soirée refusée');
      break;
    }
    case 'adm-req-ok': case 'adm-req-trust':
      adminRun(act, () => sb.rpc('handle_organizer_request', { p_request: id, p_approve: true, p_trust: act.dataset.act === 'adm-req-trust' }), 'Demande acceptée : le membre a son espace organisateur');
      break;
    case 'adm-req-no': {
      const reason = prompt('Motif du refus (visible par le membre) :', 'Impossible de vérifier que tu représentes cette organisation');
      if (reason === null) return;
      adminRun(act, () => sb.rpc('handle_organizer_request', { p_request: id, p_approve: false, p_reason: reason.trim().slice(0, 300) }), 'Demande refusée');
      break;
    }
    case 'adm-report': adminRun(act, () => sb.rpc('handle_report', { p_report: id, p_dismiss: !!act.dataset.dismiss }), act.dataset.dismiss ? 'Signalement ignoré' : 'Signalement traité'); break;
    default: break;
  }
}

async function adminWithdraw(e) {
  if (!e || !isAdmin()) return;
  const reason = prompt(`Retirer « ${e.title} » de l’appli ? Indique le motif :`, 'Soirée annulée ou informations erronées');
  if (reason === null) return;
  try {
    await sb.rpc('moderate_event', { p_event: e.id, p_publish: false, p_reason: reason.trim().slice(0, 300) || null });
    toast('Soirée retirée'); adminData = null;
    await refreshEvents();
    navigate('#/');
  } catch (err) { toast(err.message); }
}

// ---------------------------------------------------------------------------
// Organisateurs : demande, espace organisateur, page publique
// ---------------------------------------------------------------------------
let orgStatus = null;        // { organizations, request } (null = à charger)
const orgDash = {};          // tableau de bord par organisation
const orgPublic = {};        // pages publiques déjà chargées
let orgEditing = false;
let orgCreating = false;
let loadingOrg = false;
const viewed = new Set();
const myOrgs = () => (orgStatus && orgStatus.organizations) || [];
const isOrganizer = () => myOrgs().length > 0;
const toLocalInput = (iso) => { if (!iso) return ''; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const numStr = (n) => (n == null ? '' : String(n).replace('.', ','));

async function loadOrgStatus() {
  if (loadingOrg || !loggedIn()) return;
  loadingOrg = true;
  try { orgStatus = await sb.rpc('my_organizer_status'); } catch (err) { orgStatus = { organizations: [], request: null }; }
  loadingOrg = false;
  if (/^#\/(profil|orga|devenir-organisateur|proposer)/.test(location.hash)) render();
}

function eventToDraft(ev, orgId, copy) {
  const v = ev.venue;
  return {
    image_path: ev.image_path || '', image_x: ev.image_x ?? 50, image_y: ev.image_y ?? 50,
    _img: copy ? '' : `${ev.image_path || ''}|${ev.image_x ?? 50}|${ev.image_y ?? 50}`,
    id: copy ? undefined : ev.id, organizer_id: orgId, title: ev.title, types: [...(ev.types || [])],
    starts_at: copy ? '' : toLocalInput(ev.starts_at), ends_at: copy ? '' : toLocalInput(ev.ends_at), all_day: !!ev.all_day,
    day_start: copy ? '' : toLocalDay(ev.starts_at), day_end: copy || !ev.all_day || toLocalDay(ev.ends_at) === toLocalDay(ev.starts_at) ? '' : toLocalDay(ev.ends_at),
    frequency: ev.frequency, description: ev.description || '', venue_name: v.name, secret: !v.address,
    address: v.address || '', postal_code: v.postal_code || '', city: v.city, latitude: v.latitude, longitude: v.longitude,
    addrLabel: [v.address, v.postal_code, v.city].filter(Boolean).join(' '),
    country: v.country || 'FR', currency: ev.currency || 'EUR',
    price_kind: ev.price_kind || (Number(ev.price) === 0 ? 'unknown' : 'fixed'),
    price: numStr(ev.price), presale_price: numStr(ev.presale_price), booking: ev.booking, ticket_url: ev.ticket_url || '',
    sales_open_at: copy ? '' : toLocalInput(ev.sales_open_at), sales_close_at: copy ? '' : toLocalInput(ev.sales_close_at),
    _close: copy ? '' : toLocalInput(ev.sales_close_at), dress_code: ev.dress_code, dress_code_details: ev.dress_code_details || '',
    cloak: ev.has_cloakroom == null ? '' : !ev.has_cloakroom ? 'no' : ev.cloakroom_paid ? 'paid' : 'free',
    cloakroom_price: numStr(ev.cloakroom_price), tickets_soon: copy ? false : !!ev.tickets_soon
  };
}

// Inscrit comme organisateur, mais sans organisation ni demande en cours
const orgTodo = () => loggedIn() && wantsOrg() && !isOrganizer() && !(orgStatus && orgStatus.request && orgStatus.request.status === 'pending');

let orgClaim = null, orgSearchTimer = 0;
function orgNameBox() {
  if (orgClaim) {
    return `<div class="claim-box"><div class="claim-head">${orgLogo(orgClaim, 'sm')}<div><span class="muted tiny">Tu demandes à gérer la page existante</span><strong data-no-i18n>${esc(orgClaim.name)}</strong></div>
      <button type="button" class="link" data-act="org-unclaim">Changer</button></div>
      <p class="tiny muted">Ses soirées déjà dans l’agenda passeront sous ta gestion, une fois ta demande validée.${orgClaim.managers ? ' Cette page a déjà un gestionnaire : il peut aussi t’inviter directement.' : ''}</p>
      <input type="hidden" name="name" value="${esc(orgClaim.name)}"><input type="hidden" name="organizer_id" value="${orgClaim.id}"></div>`;
  }
  return `<label class="field">Nom de l’organisation *<input name="name" maxlength="80" required placeholder="Ex. Rubber Ouest" autocomplete="off" id="orgNameInput"></label>
    <div id="orgSuggest"></div>`;
}
async function orgSuggest(q) {
  const box = $('#orgSuggest');
  if (!box) return;
  if (fold(q).length < 2) { box.innerHTML = ''; return; }
  let list = [];
  try { list = ((await sb.rpc('search_organizers', { p_q: q })) || []).map((o) => ({ ...o, logo: o.logo_path })); } catch (e) { list = []; }
  if (!$('#orgSuggest') || ($('#orgNameInput') && $('#orgNameInput').value !== q)) return;
  box.innerHTML = list && list.length ? `<div class="org-suggest"><p class="tiny"><strong>Déjà sur EuroKink ?</strong> Touche ta page pour la reprendre :</p>
    ${list.map((o) => `<button type="button" class="org-sug" data-act="org-claim" data-id="${o.id}">${orgLogo(o, 'xs')}<span data-no-i18n>${esc(o.name)}${o.country ? ` <span class="muted tiny">${esc(o.country)}</span>` : ''}</span>${I.chevron}</button>`).join('')}
    <p class="tiny muted">Pas dans la liste ? Continue : une nouvelle page sera créée.</p></div>` : '';
  box._list = list || [];
}

function viewBecomeOrganizer() {
  if (orgStatus === null) { loadOrgStatus(); return loadingScreen('Devenir organisateur', '#/profil'); }
  if (isOrganizer()) return viewOrga();
  const req = orgStatus.request;
  if (req && req.status === 'pending') {
    return `<section class="screen">${accountTopRaw('Devenir organisateur', '#/profil')}
      <div class="card center-card"><h2>Demande en cours d’examen</h2><p class="muted">Ta demande pour « ${esc(req.name)} » a bien été reçue le ${fDate.format(new Date(req.created_at))}. L’équipe EuroKink la vérifie et te répond rapidement.</p></div></section>`;
  }
  return `<section class="screen">${accountTopRaw('Devenir organisateur', '#/profil')}
    <div class="card perks"><strong>Ton espace organisateur, c’est :</strong>
      <ul><li>Publier et modifier tes soirées en quelques minutes</li><li>Des statistiques : vues, favoris, « J’y vais », alertes billetterie</li>
      <li>Ta page publique, que les membres peuvent suivre</li><li>Une fois vérifié, tes soirées sont publiées sans attente</li></ul>
      <p class="tiny muted">C’est gratuit. Sur l’appli, seul le nom de ton organisation apparaît, jamais ton pseudo.</p>
      <p class="tiny muted">Ton organisation est peut-être déjà dans l’agenda : tape son nom, et tu pourras reprendre sa page existante avec ses soirées.</p>
      <p class="tiny muted">Ton organisation aura sa propre page : tu peux garder ton compte personnel pour la gérer. Si tu préfères un compte au nom de l’organisation (partagé avec ton équipe, par exemple), donne-lui exactement le même nom : il sera affiché comme son « compte officiel ».</p></div>
    ${req && req.status === 'rejected' ? `<div class="card"><strong>Ta demande précédente a été refusée</strong>${req.rejection_reason ? `<p class="tiny muted">Motif : ${esc(req.rejection_reason)}</p>` : ''}</div>` : ''}
    <form id="orgRequestForm" class="card settings" novalidate>
      <div id="orgNameBox">${orgNameBox()}</div>
      <label class="field">C’est…${selectField('kind', Object.entries(ORG_KIND).map(([k, v]) => [k, k === 'other' ? 'Autre' : v]), 'association')}</label>
      <label class="field">Ville<input name="city" maxlength="80" autocomplete="off"></label>
      <label class="field">Site ou page officielle *<input name="website" type="url" inputmode="url" placeholder="https://" autocomplete="off"><span class="hint">Permet de vérifier que tu représentes bien l’organisation.</span></label>
      <label class="field">E-mail de contact *<input name="contact_email" type="email" inputmode="email" autocomplete="email"><span class="hint">Vu uniquement par l’équipe EuroKink.</span></label>
      <label class="field">Message pour l’équipe<textarea name="message" rows="3" maxlength="1000" placeholder="Ton rôle dans l’organisation, tes soirées…"></textarea></label>
      <p class="form-error" id="formError" role="alert" hidden></p>
      <button class="btn btn-red btn-block" type="submit">Envoyer ma demande</button>
    </form></section>`;
}

async function openEditor(id, { copy = false, returnTo = '#/orga' } = {}) {
  try {
    const ev = await sb.rpc('event_for_edit', { p_event: id });
    draft = eventToDraft(ev, ev.organizer_id, copy);
    draft.returnTo = returnTo;
    saveDraft();
    if (copy) toast('Copie prête : indique les nouvelles dates');
    navigate('#/proposer');
  } catch (err) { toast(err.message); }
}

function shrinkImage(file, max = 1600, type = 'image/jpeg') {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('Image illisible'))), type, 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Image illisible : essaie un JPEG ou un PNG')); };
    img.src = url;
  });
}

let uploading = false;
async function handleImageFile(input) {
  const file = input.files && input.files[0];
  if (!file || uploading) return;
  if (!/^image\//.test(file.type)) { toast('Choisis une image'); return; }
  uploading = true; toast('Envoi de l’image…');
  try {
    const blob = await shrinkImage(file);
    const folder = isUuid(draft.organizer_id) ? draft.organizer_id : profile.id;
    const path = `${folder}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.jpg`;
    await sb.uploadImage('event-images', path, blob);
    draft.image_path = path; draft.image_x = 50; draft.image_y = 50; saveDraft(); render(); toast('Image ajoutée');
  } catch (err) { toast(err.message); }
  uploading = false;
}

// Fenêtres par-dessus l'écran (photo en grand, panneau de la carte) : le geste retour
// ou le bouton retour d'Android les ferme au lieu de quitter la page
let overlayClose = null;
function openOverlay(close) {
  if (overlayClose) { overlayClose = close; return; }
  overlayClose = close;
  history.pushState({ ekOverlay: true }, '');
}
function closeOverlay() { if (overlayClose) history.back(); }
window.addEventListener('popstate', () => {
  if (!overlayClose) return;
  const f = overlayClose; overlayClose = null; f();
});

function openViewer(src) {
  if (!src) return;
  const v = document.createElement('div');
  v.className = 'viewer';
  v.innerHTML = `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer"><button class="icon-btn viewer-close" aria-label="Fermer">${I.close}</button>`;
  const onKey = (ev) => { if (ev.key === 'Escape') closeOverlay(); };
  v.addEventListener('click', closeOverlay);
  document.addEventListener('keydown', onKey);
  document.body.appendChild(v);
  openOverlay(() => { v.remove(); document.removeEventListener('keydown', onKey); });
}

// Cadrage : on fait glisser l'image dans le cadre (même proportions que le bandeau de la fiche)
let crop = null;
document.addEventListener('pointerdown', (ev) => {
  const frame = ev.target.closest && ev.target.closest('#cropFrame');
  const img = frame && frame.querySelector('img');
  if (!img || !img.naturalWidth) return;
  ev.preventDefault();
  const fw = frame.clientWidth, fh = frame.clientHeight;
  const k = Math.max(fw / img.naturalWidth, fh / img.naturalHeight);
  crop = { img, id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, x0: draft.image_x ?? 50, y0: draft.image_y ?? 50,
    ox: img.naturalWidth * k - fw, oy: img.naturalHeight * k - fh };
  frame.setPointerCapture(ev.pointerId);
  frame.classList.add('dragging');
});
document.addEventListener('pointermove', (ev) => {
  if (!crop || ev.pointerId !== crop.id) return;
  const clamp = (n) => Math.max(0, Math.min(100, n));
  if (crop.ox > 1) draft.image_x = clamp(crop.x0 - ((ev.clientX - crop.sx) / crop.ox) * 100);
  if (crop.oy > 1) draft.image_y = clamp(crop.y0 - ((ev.clientY - crop.sy) / crop.oy) * 100);
  crop.img.style.objectPosition = `${draft.image_x}% ${draft.image_y}%`;
});
const endCrop = (ev) => {
  if (!crop || ev.pointerId !== crop.id) return;
  const f = crop.img.parentNode; if (f) f.classList.remove('dragging');
  draft.image_x = Math.round(draft.image_x ?? 50); draft.image_y = Math.round(draft.image_y ?? 50);
  crop = null; saveDraft();
};
document.addEventListener('pointerup', endCrop);
document.addEventListener('pointercancel', endCrop);

async function setOrgLogo(value) {
  await sb.update('organizers', `id=eq.${currentOrgId}`, { logo_path: value });
  delete orgDash[currentOrgId]; delete orgPublic[currentOrgId];
  render(); refreshEvents();
}

async function handleLogoFile(input) {
  const file = input.files && input.files[0];
  if (!file || uploading || !isUuid(currentOrgId)) return;
  if (!/^image\//.test(file.type)) { toast('Choisis une image'); return; }
  uploading = true;
  try {
    const blob = await cropCircle(file, { size: 512, type: 'image/png', title: 'Cadrer le logo' });
    input.value = '';
    if (!blob) { uploading = false; return; }
    toast('Envoi du logo…');
    const path = `${currentOrgId}/logo-${Date.now().toString(36)}.png`;
    await sb.uploadImage('event-images', path, blob);
    await setOrgLogo(path);
    toast('Logo ajouté');
  } catch (err) { toast(err.message); }
  uploading = false;
}

async function submitOrgRequest(form) {
  const f = new FormData(form);
  const btn = form.querySelector('button[type=submit]');
  const p = Object.fromEntries(['name', 'kind', 'city', 'website', 'contact_email', 'message', 'organizer_id'].map((k) => [k, String(f.get(k) || '').trim()]));
  if (!p.organizer_id) delete p.organizer_id;
  if (p.name.length < 2) return formError(form, 'Indique le nom de ton organisation.');
  if (!/^https?:\/\/\S+$/i.test(p.website)) return formError(form, 'Indique le site ou la page officielle (lien commençant par https://).');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.contact_email)) return formError(form, 'Adresse e-mail de contact invalide.');
  btn.disabled = true; btn.textContent = 'Envoi…';
  try {
    await sb.rpc('request_organizer', { p });
    orgStatus = null; adminData = null; orgClaim = null;
    toast('Demande envoyée ! Tu seras prévenu dès qu’elle sera validée.');
    render();
  } catch (err) { formError(form, err.message); btn.disabled = false; btn.textContent = 'Envoyer ma demande'; }
}

async function loadOrgDash(id) {
  try {
    const [d, rows] = await Promise.all([sb.rpc('org_dashboard', { p_org: id }), sb.select('organizers', `select=logo_path&id=eq.${id}`).catch(() => [])]);
    orgDash[id] = d ? d : { error: 'Organisation introuvable' };
    if (d) d.organizer.logo = rows && rows[0] ? rows[0].logo_path : null;
  } catch (err) { orgDash[id] = { error: err.message }; }
  if (location.hash.startsWith('#/orga')) render();
}

const statLine = (s, past) => [[I.eye, s.views, 'vues'], [I.heart, s.favorites, 'favoris'], [I.check, s.attending, 'j’y vais'],
  [I.bell, s.reminders, 'rappels'], [I.ticket, s.alerts, 'alertes'], ...(past ? [[I.locate, s.checkins, 'présents']] : [])]
  .map(([ic, n, l]) => `<span class="stat-chip" title="${l}">${ic}<b>${n}</b> ${l}</span>`).join('');

function orgEventCard(ev, past) {
  const st = ev.status === 'published' ? (ev.is_sold_out ? ['pill-red', 'Complet'] : ['pill-red', 'Publiée']) : SUB_STATUS[ev.status] || ['pill-grey', ev.status];
  const live = !past && ev.status !== 'cancelled';
  return `<article class="card sub-card">
    <div class="sub-head"><strong>${esc(ev.title)}</strong><span class="${st[0]}">${st[1]}</span></div>
    <div class="muted tiny">${whenLine(ev.starts_at, ev.ends_at, ev.all_day)} · ${esc(ev.venue.city)}</div>
    ${ev.status === 'pending' ? '<p class="tiny muted">En cours de vérification par l’équipe EuroKink.</p>' : ''}
    ${ev.status === 'rejected' ? `<p class="tiny">Refusée${ev.rejection_reason ? ` : ${esc(ev.rejection_reason)}` : ''}. Corrige-la pour la renvoyer en vérification.</p>` : ''}
    <div class="stat-row">${statLine(ev.stats, past)}</div>
    <div class="org-actions">
      ${live ? `<button class="mini-btn" data-act="org-edit" data-id="${ev.id}">Modifier</button>` : ''}
      <button class="mini-btn" data-act="org-copy" data-id="${ev.id}">Dupliquer</button>
      ${live && ev.status === 'published' ? `<button class="mini-btn" data-act="org-soldout" data-id="${ev.id}" data-on="${ev.is_sold_out ? '' : '1'}">${ev.is_sold_out ? 'Remettre en vente' : 'Complet'}</button>` : ''}
      ${live ? `<button class="mini-btn danger" data-act="org-cancel" data-id="${ev.id}">Annuler</button>` : ''}
      ${ev.status === 'published' && eventById(ev.id) ? `<a class="mini-btn" href="#/soiree/${ev.id}">Voir</a>` : ''}
      ${isAdmin() || ['cancelled', 'rejected', 'pending'].includes(ev.status) ? `<button class="mini-btn danger" data-act="org-delete" data-id="${ev.id}" data-title="${esc(ev.title)}">Supprimer</button>` : ''}
    </div></article>`;
}

let currentOrgId = null;
function viewOrgCreate() {
  const countries = Object.entries(COUNTRY_NAMES).sort((x, y) => x[1].localeCompare(y[1], LOCALE));
  return `<section class="screen"><div class="sub-top"><button class="icon-btn" data-act="org-create-cancel" aria-label="Retour">${I.back}</button><h1 class="page-title small">Nouvelle organisation</h1></div>
    <form id="orgCreateForm" class="card settings">
      <label class="field">Nom *<input name="name" required minlength="2" maxlength="80" autocomplete="off" placeholder="Ex. Rubber Ouest"></label>
      <label class="field">Type<select name="kind">${Object.entries(ORG_KIND).map(([k, l]) => `<option value="${k}"${k === 'association' ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="field">Ville<input name="city" maxlength="80" autocomplete="off"></label>
      <label class="field">Pays<select name="country">${countries.map(([c, n]) => `<option value="${c}"${c === 'FR' ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <label class="field">Site internet<input name="website" type="url" inputmode="url" placeholder="https://"></label>
      <p class="form-error" id="formError" role="alert" hidden></p>
      <button class="btn btn-red btn-block" type="submit">Créer l’organisation</button>
      <p class="tiny muted">Tu pourras ensuite lui ajouter des soirées, compléter sa page et inviter ses gérants depuis l’espace organisateur.</p>
    </form></section>`;
}

async function createOrganizer(form) {
  const f = new FormData(form);
  const p = { name: String(f.get('name') || '').trim(), kind: f.get('kind'), city: String(f.get('city') || '').trim(), country: f.get('country'), website: String(f.get('website') || '').trim() };
  if (p.name.length < 2) return formError(form, 'Indique le nom de l’organisation.');
  if (p.website && !/^https?:\/\/\S+$/i.test(p.website)) return formError(form, 'Le site doit commencer par https://');
  const btn = form.querySelector('[type=submit]'); btn.disabled = true;
  try {
    const id = await sb.rpc('admin_create_organizer', { p });
    orgCreating = false; orgStatus = null; currentOrgId = id;
    toast('Organisation créée'); navigate(`#/orga/${id}`); render();
  } catch (err) { btn.disabled = false; formError(form, err.message); }
}

function viewOrga(param) {
  if (orgStatus === null) { loadOrgStatus(); return loadingScreen('Espace organisateur', '#/profil'); }
  if (orgCreating && isAdmin()) return viewOrgCreate();
  const orgs = myOrgs();
  if (!orgs.length) return viewBecomeOrganizer();
  const id = orgs.some((o) => o.id === param) ? param : (orgs.some((o) => o.id === currentOrgId) ? currentOrgId : orgs[0].id);
  currentOrgId = id;
  const d = orgDash[id];
  if (!d) { loadOrgDash(id); return loadingScreen('Espace organisateur', '#/profil'); }
  if (d.error) return `<section class="screen">${accountTopRaw('Espace organisateur', '#/profil')}${empty(esc(d.error))}</section>`;
  const o = d.organizer;
  const now = new Date();
  const upcoming = d.events.filter((e) => new Date(e.ends_at) >= now).sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
  const past = d.events.filter((e) => new Date(e.ends_at) < now);
  const sum = (k) => upcoming.reduce((n, e) => n + Number(e.stats[k] || 0), 0);
  const switcher = orgs.length > 3 ? `<label class="field">Organisation${`<select id="orgSwitch">${orgs.map((x) => `<option value="${x.id}" ${x.id === id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`}</label>`
    : orgs.length > 1 ? `<div class="chips wrap">${orgs.map((x) => `<a class="chip ${x.id === id ? 'on' : ''}" href="#/orga/${x.id}">${esc(x.name)}</a>`).join('')}</div>` : '';
  const edit = orgEditing ? `<form id="orgPageForm" class="card settings">
      <div class="field">Logo<div class="logo-edit">${orgLogo(o, 'lg')}<div class="logo-actions">
        <label class="btn btn-ghost file-btn">${I.image}<span>${o.logo ? 'Changer' : 'Choisir une image'}</span><input type="file" id="logoFile" accept="image/png,image/jpeg,image/webp"></label>
        ${o.logo ? '<button type="button" class="link" data-act="logo-clear">Retirer le logo</button>' : ''}</div></div>
        <span class="hint">Carré de préférence, il s’affiche en rond sur la carte, ta page et tes soirées.</span></div>
      <label class="field">Ou lien vers le logo<input name="logo_path" type="url" inputmode="url" value="${o.logo && /^https:/i.test(o.logo) ? esc(o.logo) : ''}" placeholder="https://…"></label>
      <label class="field">Présentation<textarea name="description" rows="5" maxlength="2000" placeholder="Qui vous êtes, l’esprit de vos soirées…">${esc(o.description || '')}</textarea></label>
      <label class="field">Site internet<input name="website" type="url" inputmode="url" value="${esc(o.website || '')}" placeholder="https://"></label>
      <label class="field">Instagram<input name="instagram" maxlength="120" autocomplete="off" autocapitalize="none" value="${o.instagram ? `@${esc(o.instagram)}` : ''}" placeholder="@ton_organisation"><span class="hint">Ton nom de compte ou le lien vers ton profil.</span></label>
      <label class="field">Ville<input name="city" maxlength="80" value="${esc(o.city || '')}"></label>
      <label class="field">Pays<select name="country"><option value="">Non précisé</option>${Object.entries(COUNTRY_NAMES).sort((a, b) => a[1].localeCompare(b[1], LOCALE)).map(([c, n]) => `<option value="${c}"${c === o.country ? ' selected' : ''}>${esc(n)}</option>`).join('')}${o.country && !COUNTRY_NAMES[o.country] ? `<option value="${esc(o.country)}" selected>${esc(o.country)}</option>` : ''}</select></label>
      <p class="form-error" id="formError" role="alert" hidden></p>
      <div class="adm-actions"><button class="btn btn-red" type="submit">Enregistrer</button><button class="btn btn-ghost" type="button" data-act="org-page-cancel">Annuler</button></div>
      ${isAdmin() ? '' : '<p class="tiny muted">Pour changer le nom de l’organisation, écris-nous.</p>'}</form>` : '';
  const top = isAdmin() ? `<div class="sub-top"><a class="icon-btn" href="#/profil" aria-label="Retour">${I.back}</a><h1 class="page-title small">Espace organisateur</h1><button class="icon-btn top-plus" data-act="org-create" aria-label="Ajouter une organisation">${I.plus}</button></div>` : accountTopRaw('Espace organisateur', '#/profil');
  return `<section class="screen">${top}
    ${switcher}
    <div class="card org-head"><div class="org-head-top">${orgLogo(o, 'lg')}<div><div class="org-name">${esc(o.name)} ${o.is_verified ? I.verified : ''}</div>
      <div class="muted tiny">${ORG_KIND[o.kind] || ''}${o.city ? ` · ${esc(o.city)}` : ''}${o.country ? ` · ${esc(COUNTRY_NAMES[o.country] || o.country)}` : ''} · ${o.is_verified ? 'Organisateur vérifié : publication directe' : 'Tes soirées sont vérifiées avant publication'}</div></div></div>
      <div class="org-links"><a class="link" href="#/organisateur/${o.id}">Voir ma page</a>${orgEditing ? '' : '<button class="link" data-act="org-page-edit">Modifier ma page</button>'}</div></div>
    ${edit}
    <div class="stats four">${[[o.followers, 'abonnés'], [upcoming.length, 'à venir'], [sum('views'), 'vues'], [sum('attending'), 'j’y vais']].map(([n, l]) => `<div class="stat"><strong>${n}</strong><span>${l}</span></div>`).join('')}</div>
    <button class="btn btn-red btn-block" data-act="org-new" data-id="${o.id}">Nouvelle soirée</button>
    <h2 class="group-title">À venir</h2>
    ${upcoming.map((e) => orgEventCard(e, false)).join('') || empty('Aucune soirée à venir. Ajoute ta prochaine soirée !')}
    ${past.length ? `<h2 class="group-title">Passées</h2>${past.map((e) => orgEventCard(e, true)).join('')}` : ''}
    <p class="tiny muted center">Vues : membres différents ayant ouvert la fiche. Les chiffres sont anonymes.</p>
    ${teamBlock(o)}
    ${orgAdminBlock(o)}
  </section>`;
}

async function orgAct(act) {
  const d = orgDash[currentOrgId];
  const ev = d && d.events && d.events.find((x) => x.id === act.dataset.id);
  switch (act.dataset.act) {
    case 'org-new': draft = { organizer_id: act.dataset.id, lockOrg: true, returnTo: '#/orga' }; saveDraft(); navigate('#/proposer'); break;
    case 'org-edit': openEditor(act.dataset.id, { returnTo: '#/orga' }); break;
    case 'org-copy': openEditor(act.dataset.id, { copy: true, returnTo: '#/orga' }); break;
    case 'org-page-edit': orgEditing = true; render(); break;
    case 'org-page-cancel': orgEditing = false; render(); break;
    case 'org-delete': {
      if (!confirm(t(`Supprimer définitivement « ${act.dataset.title} » ? Cette action est irréversible.`))) return;
      act.disabled = true;
      try {
        await sb.rpc('delete_event', { p_event: act.dataset.id });
        toast('Soirée supprimée');
        delete orgDash[currentOrgId]; adminData = null; render(); refreshEvents();
      } catch (err) { toast(err.message); act.disabled = false; }
      break;
    }
    case 'org-soldout': case 'org-cancel': {
      const action = act.dataset.act === 'org-cancel' ? 'cancel' : act.dataset.on ? 'soldout' : 'available';
      if (action === 'cancel' && !confirm(`Annuler « ${ev ? ev.title : 'cette soirée'} » ? Elle sera retirée de l’appli.`)) return;
      act.disabled = true;
      try {
        await sb.rpc('org_event_action', { p_event: act.dataset.id, p_action: action });
        toast(action === 'cancel' ? 'Soirée annulée' : action === 'soldout' ? 'Soirée marquée complète' : 'Soirée remise en vente');
        delete orgDash[currentOrgId]; render(); refreshEvents();
      } catch (err) { toast(err.message); act.disabled = false; }
      break;
    }
    default: break;
  }
}

async function saveOrgPage(form) {
  const f = new FormData(form);
  const patch = { description: String(f.get('description') || '').trim() || null, website: String(f.get('website') || '').trim() || null, city: String(f.get('city') || '').trim() || null, country: String(f.get('country') || '') || null };
  const logoLink = String(f.get('logo_path') || '').trim();
  if (logoLink) {
    if (/(fbcdn\.net|cdninstagram\.com|scontent[\w.-]*\.(?:xx\.)?fbcdn)/i.test(logoLink)) return formError(form, 'Les liens d’images Instagram ou Facebook expirent au bout de quelques jours : enregistre l’image sur ton téléphone et utilise « Choisir une image ».');
    if (!/^https:\/\/[^\s"'<>]+$/i.test(logoLink) || logoLink.length > 500) return formError(form, 'Ce lien d’image est trop long ou invalide : enregistre l’image et utilise « Choisir une image ».');
    patch.logo_path = logoLink;
  }
  if (patch.website && !/^https?:\/\/\S+$/i.test(patch.website)) return formError(form, 'Le site doit commencer par https://');
  // Instagram : « @compte », « compte » ou lien vers le profil
  const ig = String(f.get('instagram') || '').trim().replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/^@/, '').replace(/[/?#].*$/, '');
  if (ig && !/^[A-Za-z0-9._]{1,30}$/.test(ig)) return formError(form, 'Compte Instagram invalide : indique par exemple @ton_organisation');
  patch.instagram = ig || null;
  try {
    await sb.update('organizers', `id=eq.${currentOrgId}`, patch);
    orgEditing = false; delete orgDash[currentOrgId]; delete orgPublic[currentOrgId];
    toast('Page mise à jour'); render(); refreshEvents();
  } catch (err) { formError(form, err.message); }
}

async function loadOrgPublic(id) {
  try {
    const [o, rows] = await Promise.all([sb.rpc('organizer_public', { p_org: id }), sb.select('organizers', `select=logo_path&id=eq.${id}`).catch(() => [])]);
    orgPublic[id] = o ? { ...o, logo: rows && rows[0] ? rows[0].logo_path : null } : { missing: true };
  } catch (err) { orgPublic[id] = { missing: true }; }
  if (location.hash.startsWith('#/organisateur/')) render();
}

function viewOrganizerPage(id) {
  const o = orgPublic[id];
  if (!o) { loadOrgPublic(id); return loadingScreen('Organisateur', '#/'); }
  if (o.missing) return `<section class="screen">${accountTopRaw('Organisateur', '#/')}${empty('Organisateur introuvable.')}</section>`;
  const list = EVENTS.filter((e) => e.organizer.id === id);
  return `<section class="screen"><div class="sub-top"><button class="icon-btn" data-act="back" aria-label="Retour">${I.back}</button><h1 class="page-title small">Organisateur</h1></div>
    <div class="card org-public">
      ${orgLogo(o, 'xl')}
      <div class="org-name">${esc(o.name)} ${o.is_verified ? I.verified : ''}</div>
      <div class="muted tiny">${ORG_KIND[o.kind] || ''}${o.city ? ` · ${esc(o.city)}` : ''}${o.country ? ` · ${esc(COUNTRY_NAMES[o.country] || o.country)}` : ''} · ${o.followers} abonné${o.followers > 1 ? 's' : ''}</div>
      <button class="btn ${o.following ? 'btn-ghost' : 'btn-red'}" data-act="follow" data-id="${o.id}" data-on="${o.following ? '' : '1'}">${o.following ? 'Abonné ✓' : 'Suivre'}</button>
      ${o.website || o.instagram ? `<div class="org-socials">${o.website ? `<a class="social-btn" href="${esc(o.website)}" target="_blank" rel="noopener">${I.globe}<span>Site web</span></a>` : ''}${o.instagram ? `<a class="social-btn" href="https://www.instagram.com/${esc(o.instagram)}/" target="_blank" rel="noopener">${I.insta}<span data-no-i18n>@${esc(o.instagram)}</span></a>` : ''}</div>` : ''}
      ${o.official_user && loggedIn() && o.official_user !== profile.id ? `<a class="btn btn-ghost" href="#/messages/u-${o.official_user}">${I.chat}<span>Écrire à l’organisateur</span></a>` : ''}
    </div>
    ${o.description ? `<h2 class="group-title">Présentation</h2><div class="card org-about"><p>${ut(o.description)}</p></div>` : ''}
    ${o.manager ? `<a class="line-btn rounded" href="#/orga/${o.id}">${I.gear}<span>Gérer dans mon espace organisateur</span>${I.chevron}</a>` : ''}
    <h2 class="group-title">Prochaines soirées</h2>
    <div class="list">${list.map(eventRow).join('') || empty('Aucune soirée annoncée pour le moment.')}</div>
  </section>`;
}

async function toggleFollow(act) {
  const id = act.dataset.id, on = !!act.dataset.on;
  const o = orgPublic[id];
  act.disabled = true;
  try {
    if (on) await sb.insert('organizer_follows', { user_id: profile.id, organizer_id: id }, { ignoreDuplicates: true, onConflict: 'user_id,organizer_id' });
    else await sb.remove('organizer_follows', `user_id=eq.${profile.id}&organizer_id=eq.${id}`);
    if (o) { o.following = on; o.followers = Math.max(0, o.followers + (on ? 1 : -1)); }
    toast(on ? 'Tu suis cet organisateur' : 'Tu ne suis plus cet organisateur');
    render();
  } catch (err) { toast(err.message); act.disabled = false; }
}

function adminRequestCard(q) {
  const ex = q.existing;
  return `<article class="card adm-card">
    <div class="sub-head"><strong>${esc(q.name)}</strong><span class="pill-grey">${ORG_KIND[q.kind] || ''}</span></div>
    <div class="muted tiny">demandé par ${esc(q.requester || 'membre supprimé')} · le ${fDate.format(new Date(q.created_at))}</div>
    <div class="adm-facts">
      ${q.city ? `<div>${I.pin}<span>${esc(q.city)}</span></div>` : ''}
      <div>${I.doc}<span>${esc(q.website)}</span><a class="link" href="${esc(q.website)}" target="_blank" rel="noopener">Ouvrir</a></div>
      <div>${I.mail}<span>${esc(q.contact_email)}</span><a class="link" href="mailto:${esc(q.contact_email)}">Écrire</a></div>
      ${ex ? `<div>${I.users}<span>Existe déjà : ${esc(ex.name)}${ex.is_verified ? ' (vérifié)' : ''} · ${ex.managers} gestionnaire${ex.managers > 1 ? 's' : ''}. Accepter ajoute ce membre comme gestionnaire.</span></div>` : ''}
    </div>
    ${q.message ? `<p class="adm-desc">${esc(q.message)}</p>` : ''}
    <div class="adm-actions"><button class="btn btn-red" data-act="adm-req-ok" data-id="${q.id}">Accepter</button><button class="btn btn-ghost" data-act="adm-req-no" data-id="${q.id}">Refuser</button></div>
    <button class="link" data-act="adm-req-trust" data-id="${q.id}">Accepter et vérifier l’organisateur</button>
  </article>`;
}

const segmented = (mode) => `<div class="seg" role="tablist" aria-label="Affichage">
  <a href="#/explorer" role="tab" aria-selected="${mode === 'list'}" class="${mode === 'list' ? 'on' : ''}">${I.list}<span>Liste</span></a>
  <a href="#/carte" role="tab" aria-selected="${mode === 'map'}" class="${mode === 'map' ? 'on' : ''}">${I.map}<span>Carte</span></a></div>`;

function viewMap() {
  const n = filtered({ ignoreRadius: true }).length;
  const active = filters.types.length + filters.orgs.length + (filters.budget < 100 ? 1 : 0) + (filters.period !== 'all' ? 1 : 0) + (filters.noBooking ? 1 : 0) + (filters.cloakroom ? 1 : 0) + (filters.q ? 1 : 0);
  return `<section class="screen screen-map">
    <div class="explore-top"><h1 class="page-title">Events</h1>${segmented('map')}</div>
    <a class="map-summary" href="#/explorer">${I.sliders}<span>${n} soirée${n > 1 ? 's' : ''} sur la carte${active ? ` · ${active} filtre${active > 1 ? 's' : ''} actif${active > 1 ? 's' : ''}` : ''}</span><span class="accent">Filtres</span></a>
    <div class="map-wrap"><div id="map" class="map"></div>
      <div id="mapSheet" class="map-sheet" hidden></div></div>
  </section>`;
}

let mapCleanup = null;
function initMap() {
  const groups = new Map();
  filtered({ ignoreRadius: true }).forEach((e) => {
    const g = groups.get(e.venue.city) || { id: e.venue.city, events: [], lat: 0, lon: 0 };
    g.events.push(e); g.lat += e.venue.lat; g.lon += e.venue.lon;
    groups.set(e.venue.city, g);
  });
  const markers = [...groups.values()].map((g) => ({
    svg: (() => { const orgs = new Set(g.events.map((x) => x.organizer.id)); const o = g.events[0].organizer;
      return orgs.size === 1 && o.logo ? `<span class="mm mm-logo"><img src="${esc(imgSrc(o.logo))}" alt="" referrerpolicy="no-referrer"></span>` : null; })(),
    id: g.id, lat: g.lat / g.events.length, lon: g.lon / g.events.length, count: g.events.length,
    label: `${g.id} : ${g.events.length} soirée${g.events.length > 1 ? 's' : ''}`
  }));
  const c = cityObj();
  const sheet = $('#mapSheet');
  const open = (cities) => {
    const evs = cities.flatMap((city) => groups.get(city).events).sort((x, y) => new Date(x.startsAt) - new Date(y.startsAt));
    sheet.innerHTML = `<div class="sheet-head"><div><strong>${esc(cities.join(', '))}</strong> <span class="muted">· ${evs.length} soirée${evs.length > 1 ? 's' : ''}</span></div>
      <button class="icon-btn small" data-close-sheet aria-label="Fermer">${I.close}</button></div>
      <div class="list">${evs.map(eventRow).join('')}</div>`;
    sheet.hidden = false;
    openOverlay(() => { sheet.hidden = true; });
  };
  sheet.addEventListener('click', (ev) => { if (ev.target.closest('[data-close-sheet]')) closeOverlay(); });
  mapCleanup = mountMap($('#map'), { markers, home: { lat: c.lat, lon: c.lon }, onSelect: open, markerSvg: MAP_MARKER });
}

// ---------------------------------------------------------------------------
// Routeur
// ---------------------------------------------------------------------------
const NAV = [['#/', 'Accueil', I.home], ['#/explorer', 'Events', I.compass], ['#/favoris', 'Mes soirées', I.heart], ['#/communaute', 'Communauté', I.users], ['#/profil', 'Profil', I.user]];

function render() {
  const view = $('#view');
  const nav = $('#nav');
  const hash = location.hash || '#/';
  const [, route, param] = hash.split('/');
  // Partie en cours : on ne redessine pas l'écran (une mise à jour en arrière-plan ne doit pas couper le jeu)
  if (route === 'jeu' && gameCleanup && gameKey === param && $('#gameRoot')) return;
  updateSnow();
  if (gameCleanup) { gameCleanup(); gameCleanup = null; gameKey = null; }
  if (!loggedIn() && route !== 'compte' && route !== 'infos') {
    if (route === 'soiree' && isUuid(param)) sessionStorage.setItem('ek.after', hash);
    if (route === 'invitation' && /^[0-9a-f]{32}$/.test(param || '')) setPendingInvite(param);
    if (mapCleanup) { mapCleanup(); mapCleanup = null; }
    view.innerHTML = sb.getSession() && !userChecked ? viewLoading() : viewWelcome();
    nav.hidden = true;
    return;
  }
  if (pendingInvite() && route !== 'invitation' && route !== 'compte' && route !== 'infos') { location.replace(`#/invitation/${pendingInvite()}`); return; }
  let html;
  let active = '#/';
  const needsEvents = ['', undefined, 'explorer', 'carte', 'soiree', 'favoris', 'organisateur'].includes(route);
  if (route === 'soiree' && param && eventsReady && loggedIn() && !viewed.has(param) && isUuid(param)) {
    viewed.add(param); sb.rpc('log_view', { p_event: param }).catch(() => {});
  }
  if (needsEvents && !eventsReady) {
    if (mapCleanup) { mapCleanup(); mapCleanup = null; }
    $('#view').innerHTML = viewLoading();
    nav.hidden = false;
    nav.innerHTML = NAV.map(([href, label, icon]) => `<a href="${href}">${icon}<span>${label}</span></a>`).join('');
    return;
  }
  switch (route) {
    case 'compte': html = viewAccount(param); active = '#/profil'; break;
    case 'explorer': html = viewExplorer(); active = '#/explorer'; break;
    case 'carte': html = viewMap(); active = '#/explorer'; break;
    case 'soiree': html = viewEvent(decodeURIComponent(param || '')); active = null; break;
    case 'favoris': html = viewFavorites(); active = '#/favoris'; break;
    case 'communaute': html = viewCommunity(param === 'liste' ? 'list' : 'map'); active = '#/communaute'; break;
    case 'membre': html = viewMember(param); active = '#/communaute'; break;
    case 'jeu': if (playable().length) { html = viewGame(param); active = playable().includes(param) ? null : '#/communaute'; } else { html = viewCommunity('map'); active = '#/communaute'; } break;
    case 'messages': html = param ? viewThread(param) : viewMessages(); active = param ? null : '#/communaute'; break;
    case 'invitation': html = viewInvitation(param); active = null; break;
    case 'merci': html = viewThanks(); active = '#/profil'; break;
    case 'ma-fiche': html = viewEditMember(); active = '#/profil'; break;
    case 'profil': html = viewProfile(); active = '#/profil'; break;
    case 'parametres': html = viewSettings(); active = '#/profil'; break;
    case 'infos': html = viewInfo(param); active = '#/profil'; break;
    case 'proposer': html = viewSubmit(); active = '#/profil'; break;
    case 'mes-propositions': html = viewMySubmissions(); active = '#/profil'; break;
    case 'admin': html = viewAdmin(); active = '#/profil'; break;
    case 'devenir-organisateur': html = viewBecomeOrganizer(); active = '#/profil'; break;
    case 'orga': html = viewOrga(param); active = '#/profil'; break;
    case 'organisateur': html = viewOrganizerPage(decodeURIComponent(param || '')); active = null; break;
    default: html = viewHome();
  }
  if (mapCleanup) { mapCleanup(); mapCleanup = null; }
  view.innerHTML = html;
  nav.hidden = active === null || !loggedIn();
  nav.innerHTML = NAV.map(([href, label, icon]) => `<a href="${href}" class="${href === active ? 'active' : ''}" ${href === active ? 'aria-current="page"' : ''}>${icon}<span>${label}</span>${href === '#/communaute' ? msgBadge('nav-badge') : ''}</a>`).join('');
  if (route === 'explorer') renderResults();
  if (route === 'carte') initMap();
  document.body.classList.toggle('in-thread', route === 'messages' && !!param);
  if (route === 'messages' && param) vvSync();
  if (route === 'messages' && param && !param.startsWith('u-')) { startMsgPoll(param); setTimeout(scrollThread, 30); }
  if (route === 'soiree' && isUuid(param) && loggedIn()) loadWho(param);
  if ((route === 'communaute' && param !== 'liste' || route === 'jeu') && $('#map')) initMembersMap();
  if (route === 'jeu' && $('#gameRoot')) initGame(param);
}

function navigate(hash) {
  if (location.hash === hash) render(); else location.hash = hash;
}

// Bloque le zoom par pincement et double toucher (Safari iOS ignore l'interdiction du viewport)
['gesturestart', 'gesturechange', 'gestureend'].forEach((t) => document.addEventListener(t, (ev) => ev.preventDefault(), { passive: false }));
document.addEventListener('touchmove', (ev) => { if (ev.touches.length > 1 && !ev.target.closest('#map, .crop-stage')) ev.preventDefault(); }, { passive: false });
let lastTouchEnd = 0;
document.addEventListener('touchend', (ev) => {
  const now = Date.now();
  if (now - lastTouchEnd < 300 && !ev.target.closest('#map, input, select, textarea, button, a, label')) ev.preventDefault();
  lastTouchEnd = now;
}, { passive: false });

let navDepth = 0;   // nombre de navigations dans l'appli (pour le bouton Retour)
window.addEventListener('hashchange', () => {
  // Lien reçu par e-mail ouvert alors que l'appli est déjà affichée : on relance pour le traiter
  if (/access_token=|error_description=/.test(location.hash)) { location.reload(); return; }
  if (overlayClose) { const f = overlayClose; overlayClose = null; f(); }
  navDepth += 1; render(); window.scrollTo(0, 0);
  if ((location.hash || '').startsWith('#/admin') && !(lastHash || '').startsWith('#/admin')) admSilentRefresh();
  lastHash = location.hash;
});
let lastHash = location.hash;

// ---------------------------------------------------------------------------
// Interactions (délégation d'événements)
// ---------------------------------------------------------------------------
document.addEventListener('submit', (ev) => {
  const form = ev.target;
  if (form.id === 'gateForm') {
    ev.preventDefault();
    const data = new FormData(form);
    state.adult = true;
    state.city = data.get('city');
    save();
    navigate('#/');
  } else if (form.id === 'homeSearch') {
    ev.preventDefault();
    filters.q = String(new FormData(form).get('q') || '');
    filters.period = 'all';
    navigate('#/explorer');
  } else if (form.id === 'settingsForm') {
    ev.preventDefault();
  } else if (form.id === 'orgRequestForm') {
    ev.preventDefault();
    submitOrgRequest(form);
  } else if (form.id === 'sourceForm') {
    ev.preventDefault();
    saveSource(form);
  } else if (form.id === 'orgCreateForm') {
    ev.preventDefault();
    createOrganizer(form);
  } else if (form.id === 'orgPageForm') {
    ev.preventDefault();
    saveOrgPage(form);
  } else if (form.id === 'msgForm') {
    ev.preventDefault();
    sendMessage(form);
  } else if (form.id === 'memberForm') {
    ev.preventDefault();
    saveMemberForm(form);
  } else if (form.id === 'submitForm') {
    ev.preventDefault();
    submitEvent(form);
  } else if (['signupForm', 'loginForm', 'forgotForm', 'newPasswordForm', 'completeForm'].includes(form.id)) {
    ev.preventDefault();
    submitAccountForm(form);
  }
});

document.addEventListener('click', (ev) => {
  const quick = ev.target.closest('[data-quick]');
  if (quick) {
    const k = quick.dataset.quick;
    Object.assign(filters, freshFilters());
    if (k === 'weekend') filters.period = 'weekend';
    else if (k === 'free') filters.budget = 0;
    else if (k.startsWith('type:')) { filters.types = [k.slice(5)]; filters.radius = 0; }
    navigate('#/explorer');
    return;
  }
  const typeChip = ev.target.closest('#fTypes [data-type]');
  if (typeChip) {
    const t = typeChip.dataset.type;
    filters.types = filters.types.includes(t) ? filters.types.filter((x) => x !== t) : [...filters.types, t];
    $('#fTypes').innerHTML = typeChips();
    renderResults();
    return;
  }
  const badge = ev.target.closest('[data-badge]');
  if (badge) { selectedBadge = badge.dataset.badge; render(); return; }
  if (ev.target.closest('#fReset')) {
    Object.assign(filters, freshFilters());
    render();
    return;
  }
  const act = ev.target.closest('[data-act]');
  if (!act) return;
  const id = decodeURIComponent((location.hash.split('/')[2]) || '');
  const e = eventById(id);
  switch (act.dataset.act) {
    case 'back':
      if (navDepth > 0) history.back(); else navigate(/^#\/(membre|jeu)/.test(location.hash || '') ? '#/communaute' : '#/');
      break;
    case 'share': shareEvent(e); break;
    case 'fav': toggleAction('favorites', id, 'Ajoutée à tes favoris', 'Retirée de tes favoris'); break;
    case 'reminder': toggleAction('reminders', id, `Rappel programmé ${reminderLabel()}`, 'Rappel supprimé'); break;
    case 'alert': toggleAction('alerts', id, 'Alerte activée : tu seras prévenu à l’ouverture des places', 'Alerte désactivée'); break;
    case 'attend': if (toggleAction('attending', id, 'Bonne soirée ! Elle est dans « Mes soirées »', 'Participation retirée') && state.calAsk !== 'never') setTimeout(() => askCalendar(e), 350); break;
    case 'logout': logout(); break;
    case 'delete-account': deleteAccount(); break;
    case 'retry': eventsError = ''; render(); refreshEvents(); break;
    case 'pw': { const input = act.parentElement.querySelector('input'); const show = input.type === 'password'; input.type = show ? 'text' : 'password'; act.textContent = show ? 'Masquer' : 'Afficher'; break; }
    case 'checkin': checkIn(e); break;
    case 'ics': downloadIcs(e); break;
    case 'export': exportData(); break;
    case 'report': reportEvent(e); break;
    case 'adm-withdraw': adminWithdraw(e); break;
    case 'adm-tab': case 'adm-stats-refresh': case 'adm-publish': case 'adm-trust': case 'adm-reject': case 'adm-report':
    case 'adm-req-ok': case 'adm-req-no': case 'adm-req-trust': adminAct(act); break;
    case 'org-create': orgCreating = true; render(); window.scrollTo(0, 0); break;
    case 'org-create-cancel': orgCreating = false; render(); break;
    case 'org-new': case 'org-edit': case 'org-copy': case 'org-page-edit': case 'org-page-cancel': case 'org-soldout': case 'org-cancel': case 'org-delete': orgAct(act); break;
    case 'follow': toggleFollow(act); break;
    case 'push-on': case 'push-off': case 'push-test': pushAct(act); break;
    case 'src-form': case 'src-type': case 'src-run': case 'src-toggle': case 'src-del': robotAct(act); break;
    case 'new-signal': if (draft.id || draft.organizer_id) { draft = {}; saveDraft(); } break;
    case 'admin-new': if (draft.id || draft.lockOrg || !draft.organizer_id) { draft = { organizer_id: '__new' }; saveDraft(); } break;
    case 'adm-edit': openEditor(act.dataset.id, { returnTo: '#/admin' }); break;
    case 'ev-edit': openEditor(act.dataset.id, { returnTo: `#/soiree/${act.dataset.id}` }); break;
    case 'img-clear': draft.image_path = ''; saveDraft(); render(); break;
    case 'img-view': openViewer(act.dataset.src); break;
    case 'avatar': avatarMenu(); break;
    case 'logo-clear': setOrgLogo(null).then(() => toast('Logo retiré')).catch((err) => toast(err.message)); break;
    case 'ptype': {
      const t = act.dataset.slug;
      const list = draft.types || [];
      draft.types = list.includes(t) ? list.filter((x) => x !== t) : [...list, t];
      saveDraft();
      act.classList.toggle('on'); act.setAttribute('aria-pressed', draft.types.includes(t));
      break;
    }
    case 'addr-pick': {
      const a = addrResults[Number(act.dataset.i)];
      if (!a) break;
      Object.assign(draft, { address: a.address, postal_code: a.postal_code, city: a.city, latitude: a.lat, longitude: a.lon, addrLabel: a.label, country: a.country || 'FR' });
      if (COUNTRY_CURRENCY[a.country] && !draft.currency) draft.currency = COUNTRY_CURRENCY[a.country];
      saveDraft(); render();
      break;
    }
    case 'city-pick': pickCity(act); break;
    case 'interest': {
      const on = !act.classList.contains('on');
      if (on && act.parentNode.querySelectorAll('.on').length >= 8) { toast('8 centres d’intérêt maximum'); break; }
      act.classList.toggle('on', on); act.setAttribute('aria-pressed', on); break;
    }
    case 'report-member': reportMember(act.dataset.id); break;
    case 'moderate-member': moderateMember(act.dataset.id); break;
    case 'org-invite-member': orgInviteMember(act.dataset.id, act.dataset.pseudo); break;
    case 'team-remove': teamRemove(act); break;
    case 'adm-rep-ctx': reportContext(act.dataset.id); break;
    case 'org-admin-save': orgAdminSave(act); break;
    case 'org-admin-delete': orgAdminDelete(act); break;
    case 'follow-member': toggleMemberFollow(act.dataset.id); break;
    case 'invite-accept': acceptInvite(act); break;
    case 'invite-new': inviteNew(act.dataset.org); break;
    case 'invite-share': inviteShare(act.dataset.org, act.dataset.token); break;
    case 'invite-revoke': inviteRevoke(act); break;
    case 'who-all': whoSheet(act.dataset.id); break;
    case 'news-open': newsSheet(); break;
    case 'oauth-google': sb.startOAuth('google'); break;
    case 'orgs-open': orgsSheet(); break;
    case 'org-claim': {
      const o = (($('#orgSuggest') || {})._list || []).find((x) => x.id === act.dataset.id);
      if (o) { orgClaim = o; $('#orgNameBox').innerHTML = orgNameBox(); }
      break;
    }
    case 'org-unclaim': orgClaim = null; $('#orgNameBox').innerHTML = orgNameBox(); break;
    case 'types-toggle': typesOpen = !typesOpen; $('#fTypes').innerHTML = typeChips(); break;
    case 'resend-confirm':
      act.disabled = true;
      sb.resendSignup(lastSignupEmail).then(() => { toast('E-mail renvoyé. Pense à regarder dans les indésirables.'); act.textContent = t('E-mail renvoyé ✓'); })
        .catch((err) => { act.disabled = false; toast(/second|rate|60/i.test(err.message) ? 'Patiente une minute avant de redemander un e-mail.' : err.message); });
      break;
    case 'install-help': installHelp(); break;
    case 'install-close': try { localStorage.setItem('ek.installHide', '1'); } catch (e) { /* */ } render(); break;
    case 'game-promo-close': gamePromoDone(); render(); break;
    case 'donate': donateSheet(); break;
    case 'review': reviewSheet(); break;
    case 'review-close': try { localStorage.setItem(REVIEW_KEY, String(Date.now())); } catch (e) { /* stockage indisponible */ } render(); break;
    case 'review-copy': reviewCopy(act); break;
    case 'donate-close': try { localStorage.setItem(DONATE_KEY, String(Date.now())); } catch (e) { /* stockage indisponible */ } render(); break;
    case 'donate-save': donateSave(act); break;
    case 'early-close': try { localStorage.setItem(EARLY_KEY, '1'); } catch (e) { /* stockage indisponible */ } render(); break;
    case 'news-close': try { localStorage.setItem(NEWS_KEY, NEWS[0].v); } catch (e) { /* stockage indisponible */ } render(); break;
    case 'msg-tab': msgTab = act.dataset.tab; render(); break;
    case 'msg-menu': msgMenu(act.dataset.user, act.dataset.conv); break;
    case 'msg-accept': case 'msg-decline':
      sb.rpc('respond_request', { p_conv: act.dataset.id, p_accept: act.dataset.act === 'msg-accept' })
        .then(async () => { toast(act.dataset.act === 'msg-accept' ? 'Demande acceptée' : 'Demande refusée'); convsAt = 0; await loadConvs(); navigate(act.dataset.act === 'msg-accept' ? `#/messages/${act.dataset.id}` : '#/messages'); render(); })
        .catch((err) => toast(err.message));
      break;
    case 'msg-block':
      if (!confirm(t('Bloquer ce membre ? Il ne pourra plus t’écrire.'))) break;
      sb.rpc('block_member', { p_user: act.dataset.user, p_block: true }).then(async () => { toast('Membre bloqué'); convsAt = 0; await loadConvs(); navigate('#/messages'); }).catch((err) => toast(err.message));
      break;
    case 'members-retry': membersError = ''; members = null; render(); break;
    case 'addr-clear': ADDR_FIELDS.forEach((k) => delete draft[k]); saveDraft(); render(); break;
    case 'reset':
      if (confirm(t(loggedIn() ? 'Effacer les réglages de cet appareil et te déconnecter ? Ton compte et tes données en ligne sont conservés.' : 'Effacer tes favoris, rappels, sorties et réglages sur cet appareil ?'))) {
        sb.forgetSession();
        profile = null; serverPassport = null; checkinInfo = [];
        clearEvents();
        localStorage.removeItem(STORE_KEY);
        state = load();
        navigate('#/');
      }
      break;
    default: break;
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && ev.target.closest && ev.target.closest('#msgForm')) { ev.preventDefault(); sendMessage(ev.target.closest('#msgForm')); return; }
});
document.addEventListener('input', (ev) => {
  if (ev.target.closest && ev.target.closest('#msgForm') && ev.target.tagName === 'TEXTAREA') { ev.target.style.height = 'auto'; ev.target.style.height = `${Math.min(140, ev.target.scrollHeight)}px`; }
});
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' || !ev.target.matches || !ev.target.matches('[data-city-input]')) return;
  ev.preventDefault();
  const first = ev.target.parentNode.querySelector('[data-act=city-pick]');
  if (first) first.click();
});

document.addEventListener('input', (ev) => {
  const t = ev.target;
  if (t.id === 'fBudget') { filters.budget = Number(t.value); $('#budgetLabel').textContent = budgetLabel(); renderResults(); }
  if (t.id === 'fQ') { filters.q = t.value; renderResults(); }
  if (t.id === 'orgNameInput') { clearTimeout(orgSearchTimer); const q = t.value; orgSearchTimer = setTimeout(() => orgSuggest(q), 300); }
  if (t.id === 'admMQ') { admMemberQ = t.value; const box = $('#admMList'); if (box) box.innerHTML = admMemberRows(); }
  if (t.id === 'mQ') { memberQ = t.value; const box = $('#memberList'); if (box) box.innerHTML = memberListHtml(); }
  if (t.name === 'bio' && t.form && t.form.id === 'memberForm') { const c = $('#bioCount'); if (c) c.textContent = t.value.length; }
  if (t.matches && t.matches('[data-city-input]')) { cityGeocode(t); return; }
  if (t.form && t.form.id === 'submitForm' && t.name && t.name !== 'secret') {
    draft[t.name] = t.type === 'checkbox' ? t.checked : t.value; saveDraft();
    if (t.id === 'addrInput') geocode(t.value);
    if (t.name === 'all_day') {
      // On garde les dates déjà saisies quand on bascule d'un mode à l'autre
      if (t.checked) { if (draft.starts_at && !draft.day_start) draft.day_start = draft.starts_at.slice(0, 10); if (draft.ends_at && !draft.day_end && draft.ends_at.slice(0, 10) !== draft.starts_at.slice(0, 10)) draft.day_end = draft.ends_at.slice(0, 10); }
      else if (draft.day_start && !draft.starts_at) draft.starts_at = `${draft.day_start}T20:00`;
      saveDraft(); render();
    }
    if (t.name === 'price_kind' || t.name === 'cloak' || t.name === 'booking') render();
  }
});

document.addEventListener('change', (ev) => {
  if (ev.target.matches && ev.target.matches('[data-city-input]')) { const w = ev.target.closest('.city-field'); setTimeout(() => resolveTypedCity(w), 250); return; }
  const t = ev.target;
  if (t.id === 'langSel') { setLang(t.value); location.reload(); return; }
  if (t.name === 'role' && t.form && t.form.id === 'signupForm') {
    const org = t.value === 'org';
    $('#roleNote').hidden = !org;
    $('#signupBtn').textContent = org ? 'Créer mon compte organisateur' : 'Créer mon compte';
    return;
  }
  if (t.id === 'fCity') { filters.around = t.value; renderResults(); }
  if (t.id === 'fRadius') { filters.radius = Number(t.value); renderResults(); }
  if (t.id === 'fPeriod') { filters.period = t.value; renderResults(); }
  if (t.id === 'fNoBooking') { filters.noBooking = t.checked; renderResults(); }
  if (t.id === 'fCloak') { filters.cloakroom = t.checked; renderResults(); }
  if (t.id === 'imgFile') { handleImageFile(t); return; }
  if (t.id === 'logoFile') { handleLogoFile(t); return; }
  if (t.id === 'orgSwitch') { navigate(`#/orga/${t.value}`); return; }
  if (t.form && t.form.id === 'submitForm' && t.name === 'image_path') { draft.image_path = t.value.trim(); draft.image_x = 50; draft.image_y = 50; saveDraft(); render(); return; }
  if (t.form && t.form.id === 'submitForm' && t.name === 'currency') { draft.currency = t.value; saveDraft(); render(); return; }
  if (t.form && t.form.id === 'submitForm' && t.name === 'organizer_id') { draft.organizer_id = t.value; saveDraft(); render(); return; }
  if (t.form && t.form.id === 'submitForm' && t.name) {
    if (t.name === 'secret') { draft.secret = t.checked; ADDR_FIELDS.forEach((k) => delete draft[k]); saveDraft(); render(); return; }
    draft[t.name] = t.type === 'checkbox' ? t.checked : t.value; saveDraft();
    return;
  }
  if (t.form && t.form.id === 'settingsForm') {
    const f = t.form;
    const before = { pseudo: profile && profile.pseudo, city: cityKey(), visibility: state.visibility, invisible: state.invisible };
    setCity(readCity(f));
    state.defaultRadius = Number(f.defaultRadius.value);
    filters.radius = state.defaultRadius;
    state.visibility = f.visibility.value;
    state.invisible = f.invisible.checked;
    state.remindersOn = f.remindersOn.checked;
    state.reminderTiming = f.reminderTiming.value;
    state.ticketAlertsOn = f.ticketAlertsOn.checked;
    state.neutralNotifs = f.neutralNotifs.checked;
    if (f.xmas) { state.xmas = f.xmas.checked; updateSnow(); }
    if (f.notifSound) { const was = state.notifSound !== false; state.notifSound = f.notifSound.checked; if (state.notifSound && !was) { notifLast = 0; playNotifSound(); } }
    if (f.followsOn) state.followsOn = f.followsOn.checked;
    if (f.nearbyOn) state.nearbyOn = f.nearbyOn.checked;
    if (f.nearbyKm) state.nearbyKm = Number(f.nearbyKm.value);
    if (f.messagesOn) state.messagesOn = f.messagesOn.checked;
    if (f.calAsk) state.calAsk = f.calAsk.checked ? 'ask' : 'never';
    if (f.adminNotifs) state.adminNotifs = f.adminNotifs.checked;
    if (f.testMode) state.testMode = f.testMode.checked;
    save();
    if (loggedIn()) {
      const patch = {};
      const pseudo = f.pseudo ? f.pseudo.value.trim().slice(0, 30) : profile.pseudo;
      if (pseudo !== before.pseudo) patch.pseudo = pseudo;
      if (cityKey() !== before.city) Object.assign(patch, { city: state.city, postal_code: state.postal || null, latitude: state.cityLat, longitude: state.cityLon, country: state.country || 'FR' });
      if (state.visibility !== before.visibility) patch.attendance_visibility = state.visibility;
      if (state.invisible !== before.invisible) patch.is_invisible = state.invisible;
      if (f.showOnline && f.showOnline.checked !== (profile.show_online !== false)) { patch.show_online = f.showOnline.checked; if (!f.showOnline.checked) patch.last_seen_at = null; }
      const np = { notif_messages: state.messagesOn !== false, notif_reminders: state.remindersOn, notif_tickets: state.ticketAlertsOn, notif_follows: state.followsOn !== false,
        notif_neutral: state.neutralNotifs, notif_admin: state.adminNotifs !== false, notif_nearby: state.nearbyOn !== false, nearby_km: state.nearbyKm || 100 };
      Object.entries(np).forEach(([k, v]) => { if (profile[k] !== undefined && profile[k] !== v) patch[k] = v; });
      if (Object.keys(patch).length) {
        updateMyProfile(patch)
          .then((rows) => { if (rows && rows[0]) { profile = rows[0]; state.pseudo = profile.pseudo; save(); } membersAt = 0; toast('Réglages enregistrés'); })
          .catch((err) => { toast(err.message); if (f.pseudo) f.pseudo.value = profile.pseudo; });
        return;
      }
    }
    toast('Réglages enregistrés');
  }
});

// ---------------------------------------------------------------------------
// Fonctions de la fiche soirée
// ---------------------------------------------------------------------------
function validatePresence(e) {
  const before = passport().filter((b) => b.earned).map((b) => b.code);
  state.checkins = [...state.checkins.filter((c) => c.id !== e.id), { id: e.id, at: new Date().toISOString() }];
  if (!state.attending.includes(e.id)) state.attending.push(e.id);
  save();
  const fresh = passport().filter((b) => b.earned && !before.includes(b.code)).map((b) => b.name);
  toast(fresh.length ? `Présence validée ! Nouveau badge : ${fresh.join(', ')}` : 'Présence validée !');
  render();
}

function checkIn(e) {
  if (state.testMode && !loggedIn()) { validatePresence(e); return; }
  if (!('geolocation' in navigator)) { toast('La localisation n’est pas disponible sur cet appareil.'); return; }
  toast('Vérification de ta position…');
  navigator.geolocation.getCurrentPosition((pos) => {
    // La position sert uniquement à ce calcul : elle n'est ni enregistrée ni envoyée.
    const acc = Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null;
    if (loggedIn()) { serverCheckIn(e, pos.coords.latitude, pos.coords.longitude, acc); return; }
    const d = distanceKm(pos.coords.latitude, pos.coords.longitude, e.venue.lat, e.venue.lon) * 1000;
    if (d <= CHECKIN_RADIUS_M + Math.min(Math.max(acc || 0, 0), CHECKIN_MAX_ACCURACY_M)) validatePresence(e);
    else toast(tooFar(d, acc));
  }, () => toast('Position refusée ou introuvable. Autorise la localisation pour EuroKink dans les réglages.'),
  { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
}

async function shareEvent(e) {
  const url = `${location.origin}${location.pathname}#/soiree/${e.id}`;
  const discreet = state.neutralNotifs;
  const text = discreet ? `Une sortie à voir sur EuroKink · ${dayLabel(e.startsAt, evTz(e))}` : `${e.title} · ${dayLabel(e.startsAt, evTz(e))} · ${e.venue.city}`;
  try {
    if (navigator.share) await navigator.share({ title: discreet ? 'EuroKink' : e.title, text, url });
    else { await navigator.clipboard.writeText(`${text}\n${url}`); toast('Lien copié'); }
  } catch (err) { /* partage annulé */ }
}

function exportData() {
  const data = { application: 'EuroKink', version: VERSION, exportedAt: new Date().toISOString(), ...state,
    compte: loggedIn() ? { email: sb.currentUser()?.email, profil: profile, presences: checkinInfo, passeport: serverPassport } : null };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'eurokink-mes-donnees.json';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast('Tes données ont été exportées');
}

function sheet(html, onClose) {
  const el = document.createElement('div');
  el.className = 'sheet-wrap';
  el.innerHTML = `<div class="sheet-card" role="dialog" aria-modal="true">${html}</div>`;
  el.addEventListener('click', (ev) => { if (ev.target === el || ev.target.closest('[data-sheet-close]')) closeOverlay(); });
  document.body.appendChild(el);
  openOverlay(() => { if (onClose) onClose(el); el.remove(); });
  return el;
}
function askCalendar(e) {
  if (!e) return;
  const el = sheet(`<h2>Ajouter au calendrier ?</h2>
    <p class="muted">${state.neutralNotifs ? 'Souhaites-tu ajouter cette soirée à ton calendrier personnel ? Elle y apparaîtra sous le titre discret « Sortie ».' : `Souhaites-tu ajouter « ${esc(e.title)} » à ton calendrier personnel ?`}</p>
    <label class="checkline"><input type="checkbox" id="calNever"><span>Ne plus me demander</span></label>
    <div class="adm-actions"><button class="btn btn-red" data-cal-yes>Ajouter</button><button class="btn btn-ghost" data-sheet-close>Non merci</button></div>`,
  (node) => { if (node.querySelector('#calNever').checked) { state.calAsk = 'never'; save(); toast('Tu peux le réactiver dans Paramètres'); } });
  el.querySelector('[data-cal-yes]').addEventListener('click', () => { downloadIcs(e); closeOverlay(); });
}

// Écran de bienvenue (une seule fois par compte et par téléphone)
const ONBOARD = [
  [I.map, 'Toutes les soirées au même endroit', 'Cuir, rubber, sportswear, pup… Explore par ville, date, type et budget, en liste ou sur la carte, partout en Europe.'],
  [I.bell, 'Ne rate plus rien', 'Mets une soirée en favori, active un rappel ou une alerte billetterie, et suis tes organisateurs préférés pour être prévenu de leurs nouvelles dates.'],
  [I.check, 'Ton passeport fetish', 'Indique « J’y vais », valide ta présence sur place et collectionne les badges. Tu choisis qui voit tes sorties : tout le monde, tes contacts ou personne.']
];
// Proposition d'activer les notifications dès la première connexion (puis au plus 2 rappels, espacés de 3 jours)
async function maybeAskPush() {
  if (!loggedIn() || overlayClose || pendingInvite() || (location.hash || '').startsWith('#/invitation')) return;
  if (pushState === 'unknown') await checkPush();
  if (overlayClose || !['off', 'ios-install'].includes(pushState)) return;
  if (pushState === 'off' && Notification.permission !== 'default') return;
  const key = `ek.pushAsk.${profile.id}`;
  let seen = { n: 0, at: 0 };
  try { seen = JSON.parse(localStorage.getItem(key) || '{"n":0,"at":0}'); } catch (err) { return; }
  if (seen.n >= 3 || Date.now() - seen.at < 3 * 86400000) return;
  try { localStorage.setItem(key, JSON.stringify({ n: seen.n + 1, at: Date.now() })); } catch (err) { return; }
  const what = ['Rappels avant tes soirées', 'Ouverture des billetteries et places libérées', 'Nouvelles dates de tes organisateurs suivis'];
  const el = sheet(`<div class="onb-icon">${I.bell}</div><h2>Active les notifications</h2>
    <p class="muted">${pushState === 'ios-install' ? 'Sur iPhone, elles ne marchent que dans l’appli installée : dans Safari, touche Partager puis « Sur l’écran d’accueil », et ouvre EuroKink depuis son icône.' : 'Pour ne rien rater de tes sorties :'}</p>
    <ul class="soon-list">${what.map((x) => `<li>${I.check}<span>${x}</span></li>`).join('')}</ul>
    <p class="tiny muted">Discrètes par défaut : titre « EuroKink » et texte neutre. Tout se règle dans Paramètres.</p>
    ${pushState === 'off' ? '<button class="btn btn-red btn-block" data-ask-yes>Activer</button>' : ''}
    <button class="${pushState === 'off' ? 'link onb-skip' : 'btn btn-red btn-block'}" data-sheet-close>${pushState === 'off' ? 'Plus tard' : 'Compris'}</button>`);
  el.classList.add('onboard');
  const yes = el.querySelector('[data-ask-yes]');
  if (yes) yes.addEventListener('click', () => { pushAct({ dataset: { act: 'push-on' } }); closeOverlay(); });
}

function maybeOnboard() {
  if (!loggedIn() || overlayClose || pendingInvite() || (location.hash || '').startsWith('#/invitation')) return;
  const key = `ek.onboarded.${profile.id}`;
  try { if (localStorage.getItem(key)) { maybeAskPush(); return; } } catch (err) { return; }
  let i = 0;
  const done = () => { try { localStorage.setItem(key, '1'); localStorage.setItem(NEWS_KEY, NEWS[0].v); } catch (err) { /* stockage indisponible */ } setTimeout(maybeAskPush, 450); render(); };
  const el = sheet('', done);
  el.classList.add('onboard');
  const draw = () => {
    const [icon, title, text] = ONBOARD[i];
    const last = i === ONBOARD.length - 1;
    el.querySelector('.sheet-card').innerHTML = `
      <div class="onb-icon">${icon}</div><h2>${title}</h2><p class="muted">${text}</p>
      <div class="onb-dots">${ONBOARD.map((_, k) => `<span class="${k === i ? 'on' : ''}"></span>`).join('')}</div>
      <button class="btn btn-red btn-block" data-onb-next>${last ? 'C’est parti !' : 'Suivant'}</button>
      ${last ? '' : '<button class="link onb-skip" data-sheet-close>Passer</button>'}`;
  };
  el.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-onb-next]')) { if (i < ONBOARD.length - 1) { i += 1; draw(); } else closeOverlay(); }
  });
  draw();
}

// Cadrage en rond, comme Instagram : on déplace au doigt, on zoome (pincement ou curseur), on valide.
// Renvoie une image carrée (affichée en rond) ; null si annulé.
function cropCircle(file, { size = 512, type = 'image/jpeg', title = 'Cadrer la photo', fill = '#141414' } = {}) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Image illisible : essaie un JPEG ou un PNG')); };
    img.onload = () => {
      let result = null;
      const el = sheet(`<h2>${title}</h2>
        <div class="crop-stage" id="cropStage"></div>
        <div class="crop-zoom"><span>−</span><input type="range" id="cropZoom" min="0" max="1000" value="0" aria-label="Zoom"><span>+</span></div>
        <p class="tiny muted">Déplace l’image avec le doigt, pince ou utilise le curseur pour zoomer.</p>
        <div class="adm-actions"><button class="btn btn-ghost" data-sheet-close>Annuler</button><button class="btn btn-red" data-crop-ok>Valider</button></div>`,
      () => { URL.revokeObjectURL(url); resolve(result); });
      el.classList.add('cropper');
      const stage = el.querySelector('#cropStage'), zoom = el.querySelector('#cropZoom');
      img.draggable = false; stage.appendChild(img);
      const D = stage.clientWidth, nw = img.naturalWidth, nh = img.naturalHeight;
      const cover = Math.max(D / nw, D / nh);
      const minS = Math.min(cover, D / Math.hypot(nw, nh)); // assez petit pour voir tout le logo dans le rond
      const maxS = cover * 4;
      let sc = cover, tx = (D - nw * sc) / 2, ty = (D - nh * sc) / 2;
      const toSlider = () => { zoom.value = Math.round(((Math.log(sc) - Math.log(minS)) / (Math.log(maxS) - Math.log(minS))) * 1000); };
      const clamp = () => {
        const w = nw * sc, h = nh * sc;
        tx = w >= D ? Math.min(0, Math.max(D - w, tx)) : Math.max(0, Math.min(D - w, tx));
        ty = h >= D ? Math.min(0, Math.max(D - h, ty)) : Math.max(0, Math.min(D - h, ty));
      };
      const draw = () => { clamp(); img.style.transform = `translate(${tx}px, ${ty}px) scale(${sc})`; img.style.width = `${nw}px`; img.style.height = `${nh}px`; };
      const zoomAt = (ns, cx, cy) => { ns = Math.max(minS, Math.min(maxS, ns)); tx = cx - ((cx - tx) * ns) / sc; ty = cy - ((cy - ty) * ns) / sc; sc = ns; draw(); };
      zoom.addEventListener('input', () => zoomAt(minS * Math.exp((zoom.value / 1000) * (Math.log(maxS) - Math.log(minS))), D / 2, D / 2));
      const pts = new Map(); let last = null;
      const rel = (ev) => { const r = stage.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
      const pinch = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
      stage.addEventListener('pointerdown', (ev) => { stage.setPointerCapture(ev.pointerId); pts.set(ev.pointerId, rel(ev)); last = pts.size === 2 ? pinch() : rel(ev); });
      stage.addEventListener('pointermove', (ev) => {
        if (!pts.has(ev.pointerId)) return;
        pts.set(ev.pointerId, rel(ev));
        if (pts.size === 2) { const p = pinch(); if (last && last.d) { zoomAt(sc * (p.d / last.d), p.x, p.y); tx += p.x - last.x; ty += p.y - last.y; draw(); toSlider(); } last = p; }
        else { const p = rel(ev); tx += p.x - last.x; ty += p.y - last.y; last = p; draw(); }
      });
      const up = (ev) => { pts.delete(ev.pointerId); last = pts.size ? [...pts.values()][0] : null; };
      stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
      stage.addEventListener('wheel', (ev) => { ev.preventDefault(); const p = rel(ev); zoomAt(sc * (ev.deltaY < 0 ? 1.1 : 0.9), p.x, p.y); toSlider(); }, { passive: false });
      el.querySelector('[data-crop-ok]').addEventListener('click', () => {
        const c = document.createElement('canvas'); c.width = size; c.height = size;
        const ctx = c.getContext('2d'); const k = size / D;
        if (type === 'image/jpeg') { ctx.fillStyle = fill; ctx.fillRect(0, 0, size, size); }
        ctx.drawImage(img, tx * k, ty * k, nw * sc * k, nh * sc * k);
        c.toBlob((b) => { result = b; closeOverlay(); }, type, 0.88);
      });
      draw(); toSlider();
    };
    img.src = url;
  });
}
// Mon profil complet (réglages compris) n'est lisible que par moi : lecture via une fonction dédiée
const myProfile = () => sb.rpc('my_profile', {});
const loadProfile = async () => { const p = await myProfile().catch(() => null); if (p) profile = p; };
const updateMyProfile = async (patch) => { await sb.update('profiles', `id=eq.${profile.id}&select=id`, patch); const p = await myProfile(); return p ? [p] : []; };
async function setAvatar(path) {
  const old = profile.avatar_path;
  const rows = await updateMyProfile({ avatar_path: path });
  if (rows && rows[0]) profile = rows[0]; else profile.avatar_path = path;
  if (old && old !== path) sb.deleteObject('avatars', old).catch(() => {});
  membersAt = 0;
  render();
}
function avatarMenu() {
  const el = sheet(`<h2>Photo de profil</h2>
    <p class="muted tiny">Une photo qui respecte la charte : pas de nudité, et pas le visage de quelqu’un d’autre sans son accord.</p>
    <label class="btn btn-red btn-block file-btn">${I.image}<span>Choisir une photo</span><input type="file" id="avatarFile" accept="image/jpeg,image/png,image/webp,image/heic"></label>
    ${profile.avatar_path ? '<button class="btn btn-ghost btn-block" data-avatar-del>Retirer ma photo</button>' : ''}
    <button class="link onb-skip" data-sheet-close>Annuler</button>`);
  el.querySelector('#avatarFile').addEventListener('change', async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    closeOverlay();
    try {
      await new Promise((r) => setTimeout(r, 250));
      const blob = await cropCircle(file, { size: 480, type: 'image/jpeg', title: 'Cadrer ta photo' });
      if (!blob) return;
      toast('Envoi de la photo…');
      const path = `${profile.id}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      await sb.uploadImage('avatars', path, blob);
      await setAvatar(path);
      toast('Photo de profil mise à jour');
    } catch (err) { toast(err.message); }
  });
  const del = el.querySelector('[data-avatar-del]');
  if (del) del.addEventListener('click', async () => { closeOverlay(); try { await setAvatar(null); toast('Photo retirée'); } catch (err) { toast(err.message); } });
}

function downloadIcs(e) {
  const stamp = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const clean = (s) => String(s).replace(/[,;\\]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
  const title = state.neutralNotifs ? 'Sortie' : e.title;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//EuroKink//FR', 'BEGIN:VEVENT',
    `UID:${e.id}@eurokink`, `DTSTAMP:${stamp(new Date().toISOString())}`, `DTSTART:${stamp(e.startsAt)}`, `DTEND:${stamp(e.endsAt)}`,
    `SUMMARY:${clean(title)}`, `LOCATION:${clean(`${e.venue.name}, ${e.venue.city}`)}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const blob = new Blob([ics], { type: 'text/calendar' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${e.id}.ics`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast(state.neutralNotifs ? 'Ajouté au calendrier sous le titre discret « Sortie »' : 'Fichier calendrier téléchargé');
}

// ---------------------------------------------------------------------------
// Données Supabase : soirées, compte, synchronisation
// ---------------------------------------------------------------------------
const ORG_KIND = { association: 'Association', group: 'Groupe', club: 'Club', bar: 'Bar', other: 'Organisateur' };
const EVENT_SELECT = ['id', 'image_path', 'image_x', 'image_y', 'title', 'description', 'starts_at', 'ends_at', 'all_day', 'dress_code', 'dress_code_details', 'price', 'price_kind', 'presale_price',
  'currency', 'booking', 'ticket_url', 'sales_open_at', 'sales_close_at', 'is_sold_out', 'has_cloakroom', 'cloakroom_paid', 'cloakroom_price', 'tickets_soon', 'frequency', 'languages',
  'organizer:organizers(id,name,kind,is_verified,logo_path)', 'venue:venues(name,city,country,latitude,longitude)',
  'types:event_event_types(type:event_types(slug))'].join(',');

function mapEvent(r, counts) {
  return {
    id: r.id, title: r.title, description: r.description || '', image: r.image_path || null, imageX: r.image_x ?? 50, imageY: r.image_y ?? 50,
    startsAt: r.starts_at, endsAt: r.ends_at, allDay: !!r.all_day,
    organizer: { id: r.organizer.id, name: r.organizer.name, kind: ORG_KIND[r.organizer.kind] || 'Organisateur', verified: r.organizer.is_verified, logo: r.organizer.logo_path || null },
    venue: { name: r.venue.name, city: r.venue.city, lat: r.venue.latitude, lon: r.venue.longitude },
    country: r.venue.country,
    types: (r.types || []).map((t) => t.type && t.type.slug).filter(Boolean),
    dressCode: r.dress_code, dressCodeDetails: r.dress_code_details,
    currency: r.currency || 'EUR', price: Number(r.price), priceKind: r.price_kind || (Number(r.price) === 0 ? 'unknown' : 'fixed'), presalePrice: r.presale_price == null ? null : Number(r.presale_price),
    booking: r.booking, ticketUrl: r.ticket_url, salesOpenAt: r.sales_open_at, salesCloseAt: r.sales_close_at, soldOut: r.is_sold_out,
    hasCloakroom: r.has_cloakroom, cloakroomPaid: r.cloakroom_paid, cloakroomPrice: r.cloakroom_price == null ? null : Number(r.cloakroom_price), ticketsSoon: !!r.tickets_soon, frequency: r.frequency,
    languages: r.languages || [], attendees: counts.get(r.id) || 0
  };
}

function setEvents(list) {
  EVENTS = list;
  const top = [...list].sort((a, b) => b.attendees - a.attendees || new Date(a.startsAt) - new Date(b.startsAt))[0];
  EVENTS.forEach((e) => { e.featured = e === top; });
  eventsReady = true;
}

async function loadEvents() {
  const now = encodeURIComponent(new Date().toISOString());
  const [rows, counts] = await Promise.all([
    sb.select('events', `select=${EVENT_SELECT}&status=eq.published&ends_at=gte.${now}&order=starts_at.asc`),
    sb.rpc('event_attendee_counts').catch(() => [])
  ]);
  const map = new Map((counts || []).map((c) => [c.event_id, Number(c.attendees)]));
  setEvents((rows || []).map((r) => mapEvent(r, map)));
  try { localStorage.setItem(EVENTS_CACHE, JSON.stringify({ at: Date.now(), events: EVENTS })); } catch (e) { /* stockage plein */ }
}

function clearEvents() {
  EVENTS = []; eventsReady = false; eventsError = '';
  try { localStorage.removeItem(EVENTS_CACHE); } catch (e) { /* rien */ }
}

async function refreshEvents() {
  if (!sb.getSession()) return;
  try { await loadEvents(); eventsError = ''; } catch (err) { if (!eventsReady) eventsError = err.message; }
  render();
}

function readEventsCache() {
  try {
    const c = JSON.parse(localStorage.getItem(EVENTS_CACHE) || 'null');
    if (c && Array.isArray(c.events)) setEvents(c.events.filter((e) => new Date(e.endsAt) > new Date()));
  } catch (e) { /* cache illisible */ }
}

const TABLE_OF = { favorites: 'favorites', reminders: 'reminders', alerts: 'ticket_alerts', attending: 'attendances' };

function reminderTime(e) {
  const s = new Date(e.startsAt);
  if (state.reminderTiming === 'h2') return new Date(s.getTime() - 2 * 3600000).toISOString();
  const d = new Date(s); d.setHours(0, 0, 0, 0);
  if (state.reminderTiming === 'day14') { d.setHours(14); return d.toISOString(); }
  d.setDate(d.getDate() - 1); d.setHours(18);
  return d.toISOString();
}

async function pushToggle(list, id, on) {
  const uid = profile.id;
  if (on) {
    const row = { user_id: uid, event_id: id };
    if (list === 'reminders') row.remind_at = reminderTime(eventById(id));
    await sb.insert(TABLE_OF[list], row, { ignoreDuplicates: true, onConflict: 'user_id,event_id' });
  } else {
    await sb.remove(TABLE_OF[list], `user_id=eq.${uid}&event_id=eq.${id}`);
  }
}

function toggleAction(list, id, onMsg, offMsg) {
  const on = toggleIn(list, id);
  const e = eventById(id);
  if (loggedIn() && list === 'attending' && e) e.attendees = Math.max(0, e.attendees + (on ? 1 : -1));
  toast(on ? onMsg : offMsg);
  render();
  if (!loggedIn()) return on;
  pushToggle(list, id, on).then(() => {
    if (list === 'attending') { outingsCache.delete(profile.id); if (location.hash === `#/soiree/${id}`) loadWho(id); }
  }).catch((err) => {
    toggleIn(list, id);
    if (list === 'attending' && e) e.attendees = Math.max(0, e.attendees + (on ? -1 : 1));
    render();
    toast(`Non enregistré : ${err.message}`);
  });
  return on;
}

// Charge le profil et les données du membre connecté
async function loadUser() {
  const s = sb.getSession();
  if (!s || !s.user) { profile = null; return; }
  const uid = s.user.id;
  const mine = await myProfile();
  let rows = mine ? [mine] : [];
  if (!rows.length) {
    const md = s.user.user_metadata || {};
    if (!md.pseudo) { profile = null; return 'incomplete'; }
    rows = await sb.insert('profiles', {
      id: uid, pseudo: md.pseudo, city: md.city || state.city,
      postal_code: md.postal_code || null, country: md.country || 'FR', latitude: md.latitude ?? state.cityLat ?? null, longitude: md.longitude ?? state.cityLon ?? null,
      adult_confirmed_at: md.adult_confirmed_at || new Date().toISOString(),
      sensitive_consent_at: md.sensitive_consent_at || new Date().toISOString()
    });
    const created = await myProfile();
    rows = created ? [created] : [];
  }
  profile = rows[0];
  state.adult = true;
  state.pseudo = profile.pseudo;
  if (profile.lang !== LANG) updateMyProfile({ lang: LANG }).then((r) => { if (r && r[0]) profile = r[0]; }).catch(() => {});
  if (profile.city) setCity({ name: profile.city, postal: profile.postal_code, lat: profile.latitude, lon: profile.longitude, country: profile.country });
  state.visibility = profile.attendance_visibility;
  state.invisible = profile.is_invisible;
  if (profile.notif_reminders !== undefined) {
    state.remindersOn = profile.notif_reminders; state.ticketAlertsOn = profile.notif_tickets;
    state.followsOn = profile.notif_follows; state.neutralNotifs = profile.notif_neutral; state.adminNotifs = profile.notif_admin;
    if (profile.notif_messages !== undefined) state.messagesOn = profile.notif_messages;
    if (profile.notif_nearby !== undefined) { state.nearbyOn = profile.notif_nearby; state.nearbyKm = profile.nearby_km; }
  }
  checkPush();

  // Ce que l'invité avait mis de côté sur ce téléphone rejoint son compte
  const pending = Object.keys(TABLE_OF).flatMap((list) => state[list].map((id) => [list, id]));
  await Promise.all(pending.map(([list, id]) => (eventById(id) ? pushToggle(list, id, true).catch(() => {}) : null)));

  const ids = (table) => sb.select(table, `user_id=eq.${uid}&select=event_id`).then((r) => r.map((x) => x.event_id));
  [state.favorites, state.reminders, state.alerts, state.attending] = await Promise.all(
    [ids('favorites'), ids('reminders'), ids('ticket_alerts'), ids('attendances')]);
  await loadPassport();
  presenceTick();
  loadMyReview();
  setTimeout(checkWarnings, 800);
  refreshUnread();
  following = new Set(await sb.select('member_follows', `follower_id=eq.${uid}&select=followed_id`).then((r) => r.map((x) => x.followed_id)).catch(() => []));
  save();
  if (profile.role === 'admin') loadAdmin();
  loadOrgStatus();
  return 'ok';
}

async function loadPassport() {
  const ck = await sb.select('checkins', `user_id=eq.${profile.id}&select=event_id,validated_at,event:events(venue:venues(city,country))`);
  checkinInfo = ck.map((c) => ({ id: c.event_id, city: c.event && c.event.venue && c.event.venue.city, country: c.event && c.event.venue && c.event.venue.country }));
  state.checkins = ck.map((c) => ({ id: c.event_id, at: c.validated_at }));
  serverPassport = await sb.rpc('passport', {});
}

const tooFar = (d, acc) => {
  const dist = d < 10000 ? `${Math.round(d)} m` : `${Math.round(d / 1000)} km`;
  return acc && acc >= 20
    ? `Tu es à ${dist} du lieu (précision de ton téléphone : ±${Math.round(acc)} m) : rapproche-toi pour valider.`
    : `Tu es à ${dist} du lieu : rapproche-toi pour valider.`;
};

async function serverCheckIn(e, lat, lon, acc) {
  try {
    const [r] = await sb.rpc('check_in', { p_event: e.id, p_lat: lat, p_lon: lon, p_acc: acc });
    if (r.result === 'validated') {
      await loadPassport();
      if (!state.attending.includes(e.id)) state.attending.push(e.id);
      save();
      const names = (r.new_badges || []).map((c) => (BADGES.find((b) => b.code === c) || {}).name).filter(Boolean);
      toast(names.length ? `Présence validée ! Nouveau badge : ${names.join(', ')}` : 'Présence validée !');
      render();
      askReviewAfterCheckin();
    } else if (r.result === 'too_far') toast(tooFar(r.distance_m, acc));
    else if (r.result === 'ended') toast('Cette soirée est terminée : la validation n’est plus possible.');
    else if (r.result === 'outside_time_window') toast('La validation ouvre une heure avant le début de la soirée.');
    else if (r.result === 'already_validated') { toast('Ta présence est déjà validée.'); await loadPassport(); render(); }
  } catch (err) { toast(err.message); }
}

async function reportEvent(e) {
  if (!loggedIn()) { toast('Connecte-toi pour signaler une soirée.'); return; }
  const reason = prompt(t('Que faut-il corriger sur cette soirée ? (date, prix, lieu, contenu inapproprié…)'));
  if (!reason || reason.trim().length < 3) return;
  try {
    await sb.insert('reports', { reporter_id: profile.id, target_type: 'event', target_id: e.id, reason: reason.trim().slice(0, 100), details: reason.trim().slice(0, 1000) });
    toast('Merci ! Ton signalement a été transmis.');
  } catch (err) { toast(err.message); }
}

async function logout() {
  await sb.signOut();
  profile = null; serverPassport = null; checkinInfo = [];
  mySubs = null; adminData = null; draft = {}; saveDraft(); orgStatus = null; currentOrgId = null;
  Object.keys(orgDash).forEach((k) => delete orgDash[k]); Object.keys(orgPublic).forEach((k) => delete orgPublic[k]);
  Object.assign(state, { pseudo: '', favorites: [], reminders: [], alerts: [], attending: [], checkins: [] });
  save();
  clearEvents();
  toast('Tu es déconnecté.');
  navigate('#/');
}

async function deleteAccount() {
  if (!confirm(t('Supprimer définitivement ton compte EuroKink ? Ton profil, tes favoris, tes sorties et tes badges seront effacés.'))) return;
  if (!confirm(t('Dernière confirmation : cette action est irréversible.'))) return;
  try {
    await sb.rpc('delete_my_account', {});
    sb.forgetSession();
    profile = null; serverPassport = null; checkinInfo = [];
    Object.assign(state, { pseudo: '', favorites: [], reminders: [], alerts: [], attending: [], checkins: [] });
    save();
    clearEvents();
    toast('Ton compte a été supprimé.');
    navigate('#/');
  } catch (err) { toast(err.message); }
}

function formError(form, msg) {
  const el = form.querySelector('#formError');
  if (el) { el.textContent = msg; el.hidden = !msg; }
}

// Après connexion : retour sur la soirée partagée qu'on voulait voir, puis bienvenue si première fois
// Inscrit en tant qu'organisateur : à la première connexion, on ouvre directement le formulaire
function wantsOrg() {
  const u = sb.currentUser();
  let local = false;
  try { local = localStorage.getItem('ek.wantOrg') === '1'; } catch (e) { /* stockage indisponible */ }
  return !!(local || (u && u.user_metadata && u.user_metadata.wants_org));
}
function afterLogin() {
  let h = pendingInvite() ? `#/invitation/${pendingInvite()}` : sessionStorage.getItem('ek.after');
  sessionStorage.removeItem('ek.after');
  const u = sb.currentUser();
  try {
    if (!h && u && wantsOrg() && !localStorage.getItem(`ek.wantOrgDone.${u.id}`)) {
      localStorage.setItem(`ek.wantOrgDone.${u.id}`, '1'); localStorage.removeItem('ek.wantOrg');
      return '#/devenir-organisateur';
    }
  } catch (e) { /* stockage indisponible */ }
  setTimeout(maybeOnboard, 400);
  return h || '#/';
}

// Mot de passe déjà paru dans une fuite de données ? (Have I Been Pwned, k-anonymat :
// seuls les 5 premiers caractères de l'empreinte SHA-1 quittent l'appareil). null si le service ne répond pas.
async function pwnedCount(password) {
  try {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password));
    const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(`https://api.pwnedpasswords.com/range/${hex.slice(0, 5)}`, { headers: { 'Add-Padding': 'true' }, signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const line = (await r.text()).split('\n').find((l) => l.startsWith(hex.slice(5) + ':'));
    return line ? Number(line.split(':')[1]) || 0 : 0;
  } catch (e) { return null; }
}
async function checkPassword(password) {
  if (password.length < 10) throw new Error('Le mot de passe doit faire au moins 10 caractères.');
  const n = await pwnedCount(password);
  if (n > 0) throw new Error(`Ce mot de passe figure dans des fuites de données connues (vu ${n.toLocaleString(LOCALE)} fois) : il pourrait être deviné facilement. Choisis-en un autre.`);
}

async function submitAccountForm(form) {
  const f = new FormData(form);
  const btn = form.querySelector('button[type=submit]');
  const label = btn.textContent;
  formError(form, '');
  const busy = (on) => { btn.disabled = on; btn.textContent = on ? 'Patiente…' : label; };
  try {
    busy(true);
    if (form.id === 'signupForm' || form.id === 'completeForm') {
      // Anti-robots : champ piège invisible et durée minimale de remplissage
      if (form.id === 'signupForm' && (f.get('ek_hp') || Date.now() - Number(form.dataset.t0 || 0) < 4000)) throw new Error('Petite vérification : patiente quelques secondes puis réessaie.');
      const pseudo = String(f.get('pseudo') || '').trim();
      if (pseudo.length < 3) throw new Error('Choisis un pseudo de 3 caractères minimum.');
      if (!cityPicked(form) && !(await resolveTypedCity(form.querySelector('.city-field')))) throw new Error('Ville introuvable : vérifie l’orthographe ou tape ton code postal.');
      const city = readCity(form);
      if (!f.get('adult') || !f.get('sensitive') || !f.get('terms')) throw new Error('Coche les cases de confirmation pour continuer.');
      const asOrg = form.id === 'signupForm' && f.get('role') === 'org';
      if (!(await sb.rpc('pseudo_available', { p_pseudo: pseudo, p_org: asOrg }))) {
        const isOrg = await sb.rpc('pseudo_is_org', { p_pseudo: pseudo }).catch(() => false);
        if (isOrg && !asOrg) throw new Error('Ce nom est celui d’une organisation présente sur EuroKink. Si c’est la tienne, choisis « Organiser des soirées » en haut du formulaire.');
        if (isOrg) throw new Error('Cette organisation a déjà un compte qui la gère : choisis ton pseudo perso, son gestionnaire pourra t’inviter.');
        throw new Error('Ce pseudo est déjà pris ou réservé, choisis-en un autre.');
      }
      const now = new Date().toISOString();
      const meta = { pseudo, city: city.name, postal_code: city.postal || null, latitude: city.lat, longitude: city.lon, country: city.country || 'FR', adult_confirmed_at: now, sensitive_consent_at: now, terms_accepted_at: now };
      if (form.id === 'completeForm') {
        await sb.insert('profiles', { id: sb.currentUser().id, pseudo, city: meta.city, postal_code: meta.postal_code, latitude: meta.latitude, longitude: meta.longitude, country: meta.country, adult_confirmed_at: now, sensitive_consent_at: now });
        await loadUser();
        await refreshEvents();
        navigate(afterLogin());
        return;
      }
      const email = String(f.get('email') || '').trim();
      const password = String(f.get('password') || '');
      if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Adresse e-mail invalide.');
      await checkPassword(password);
      setCity(city); state.adult = true; save();
      if (f.get('role') === 'org') { meta.wants_org = true; try { localStorage.setItem('ek.wantOrg', '1'); } catch (e) { /* stockage indisponible */ } }
      const res = await sb.signUp(email, password, meta);
      lastSignupEmail = email;
      if (res.confirmed) { await loadUser(); await refreshEvents(); toast(`Bienvenue ${pseudo} !`); navigate(afterLogin()); } else navigate('#/compte/verifier');
    } else if (form.id === 'loginForm') {
      try { await sb.signIn(String(f.get('email') || '').trim(), String(f.get('password') || '')); } catch (err) {
        if (!/pas encore confirmée/.test(err.message)) throw err;
        lastSignupEmail = String(f.get('email') || '').trim(); navigate('#/compte/verifier'); toast(err.message); return;
      }
      const status = await loadUser();
      if (status === 'incomplete') { navigate('#/compte/profil'); return; }
      await refreshEvents();
      toast(`Content de te revoir, ${profile.pseudo} !`);
      navigate(afterLogin());
    } else if (form.id === 'forgotForm') {
      await sb.sendPasswordReset(String(f.get('email') || '').trim());
      form.innerHTML = '<p>Si un compte existe avec cette adresse, tu vas recevoir un lien pour choisir un nouveau mot de passe. Pense à regarder dans les indésirables.</p>';
    } else if (form.id === 'newPasswordForm') {
      const password = String(f.get('password') || '');
      await checkPassword(password);
      await sb.updatePassword(password);
      toast('Mot de passe modifié.');
      navigate('#/profil');
    }
  } catch (err) {
    formError(form, err.message);
  } finally {
    if (btn.isConnected) busy(false);
  }
}

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------
startI18n();
(async () => {
  const redirect = await sb.handleAuthRedirect();
  if (sb.getSession()) readEventsCache();
  render();
  if (sb.getSession()) {
    try {
      const status = await loadUser();
      if (status === 'incomplete' && !redirect) navigate('#/compte/profil');
    } catch (err) {
      if (err.status === 401) { sb.forgetSession(); clearEvents(); }
      else if (err.network && state.pseudo) profile = profile || { id: sb.currentUser()?.id, pseudo: state.pseudo, city: state.city, member_number: 0 };
    }
    userChecked = true;
    render();
    await refreshEvents();
    if (loggedIn() && !location.hash.startsWith('#/compte')) setTimeout(maybeOnboard, 600);
  }
  userChecked = true;
  render();
  if (redirect) {
    if (redirect.error) toast(redirect.error);
    else if (redirect.type === 'recovery') navigate('#/compte/nouveau-mdp');
    else if (redirect.type === 'oauth') { if (profile) { toast(`Content de te revoir, ${profile.pseudo} !`); navigate(afterLogin()); } else navigate('#/compte/profil'); }
    else navigate(profile ? '#/compte/confirme' : '#/compte/profil');
  }
})();
if (sessionStorage.getItem('ek.updated')) {
  sessionStorage.removeItem('ek.updated');
  if (newsSeen() === NEWS[0].v) setTimeout(() => toast(`Nouvelle version installée (${VERSION})`), 400);
}
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  // Mise à jour automatique : on vérifie à chaque ouverture et à chaque retour dans l'appli,
  // puis on recharge une seule fois quand la nouvelle version a pris le relais.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    sessionStorage.setItem('ek.updated', '1');
    location.reload();
  });
  navigator.serviceWorker.addEventListener('message', (ev) => {
    if (!ev.data) return;
    if (ev.data.ekNavigate) navigate(ev.data.ekNavigate);
    if ('ekPush' in ev.data) { onLivePush(ev.data.ekPush); if ((location.hash || '').startsWith('#/admin')) admSilentRefresh(); }
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    }).catch(() => {});
  });
}
