/* Builds assets/photo-list.js (the list behind photos.html) from the photo slots on the pages themselves.
   Run from the repo root after a photo slot is added, removed or relabeled:  node tools/build-photo-list.js
   node tools/build-photo-list.js --check   only says whether the list is current (exit 1 when it is not). */
const fs = require('fs');
const OUT = 'assets/photo-list.js';
const PAGES = [
  ['HM', 'Home', 'index.html'], ['AB', 'About', 'about.html'], ['HS', 'Our history', 'history.html'], ['NW', 'News', 'news.html'],
  ['AD', 'Adventurers', 'ministries/adventurers.html'], ['ADA', 'Adventurer Awards', 'ministries/adventurers/awards.html'],
  ['PF', 'Pathfinders', 'ministries/pathfinders.html'], ['PFH', 'Pathfinder Honors', 'ministries/pathfinders/honors.html'],
  ['PBE', 'Pathfinder Bible Experience', 'ministries/pathfinders/bible-experience.html'],
  ['TLT', 'Teen Leadership Training', 'ministries/pathfinders/teen-leadership-training.html'],
  ['DC', 'Drum Corps', 'ministries/pathfinders/drum-corps.html'], ['DM', 'Drilling & Marching', 'ministries/pathfinders/drilling-marching.html'],
  ['MG', 'Master Guides', 'ministries/master-guides.html'], ['AY', 'AY Ministries', 'ministries/ay-ministries.html'],
  ['YA', 'Young Adults', 'ministries/ay/young-adults.html'], ['SOE', 'L.E.A.D Training School', 'ministries/ay/school-of-evangelism.html'],
  ['PCM', 'Public Campus Ministry', 'ministries/ay/public-campus-ministry.html'],
  ['EV', 'Events', 'events.html'], ['RS', 'Resources', 'resources.html']
];
/* slots whose own label does not say what to send */
const SAY = {
  'HM-01': 'Main photo at the top of the homepage',
  'MG-01': 'GNYC Master Guides, at the top of the page',
  'AY-21': 'Photo for the Young Adults card',
  'AD-18-1': 'Optional: portrait of the Adventurer parent quoted',
  'AD-18-2': 'Optional: portrait of the Adventurer club director quoted',
  'MG-20-1': 'Optional: portrait of the invested Master Guide quoted',
  'MG-20-2': 'Optional: portrait of the Master Guide candidate quoted',
  'PF-18-1': 'Optional: portrait of the Pathfinder parent quoted',
  'PF-18-2': 'Optional: portrait of the Pathfinder quoted',
  'HS-05': '2026 theme logo, I Am a Game Changer, with a transparent background',
  'HS-01-1': '2019 theme artwork'
};
const PLACEHOLDER = /^(club name|title to be provided|story title|name|club|story \d+)$/i;
const decode = s => s.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const attr = (tag, name) => { const m = new RegExp('\\s' + name + '="([^"]*)"').exec(tag); return m ? decode(m[1]) : ''; };
const FILLER = /^(a|an|and|at|by|for|from|in|of|on|or|the|to|with|its|i|s)$/;
const slug = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(w => !FILLER.test(w)).slice(0, 4).join('-');
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

/* A slot needs a photo when it is an empty photo box, or when its label asks for a real photo in place of the current image. */
function wanted(cls, spec) {
  if (/^done/i.test(spec)) return /replace with a photo/i.test(spec);
  if (/· done/i.test(spec)) return false;
  return cls.split(/\s+/).includes('ph') || /^(photo|story photo|portrait of the person quoted) ·/i.test(spec);
}
function describe(code, spec, h3) {
  const parts = spec.replace(/^Done · /, '').split(' · '), kind = parts[0], rest = parts.slice(1);
  const size = (spec.match(/\d{3,4}×\d{3,4}|\d{3,4}px\+/) || ['Any size'])[0];
  const n = code.split('-')[2];
  if (SAY[code]) return { what: SAY[code], size };
  let what = rest.slice(1).filter(p => !PLACEHOLDER.test(p)).join(', ').replace(/;? ?the current image is stock/, '').replace(/^hero, /, '');
  if (/^gallery/i.test(kind)) what = 'Gallery: ' + what;
  else if (/^highlight|^team/i.test(kind)) what = (/^team/i.test(kind) ? 'Winning team' : 'Highlight ' + n) + (what ? ': ' + what : '');
  else if (/^story/i.test(kind)) what = 'Story ' + n + (what ? ': ' + what : '');
  else if (/^archive/i.test(kind)) what = 'Photo ' + n + ' from the early years, with its year and a caption';
  else if (/^photo or icon/i.test(kind)) what = 'Role, photo or icon: ' + what;
  else if (h3) what = 'Download card: ' + h3;
  return { what: cap(what), size };
}

/* The Director's Desk is a self-contained page without slots: its sample or missing pictures are listed here by hand. */
const DESK = [
  ['DD-01-1', 'Latest posts, first post', 'posts'], ['DD-01-2', 'Latest posts, second post', 'posts'], ['DD-01-3', 'Latest posts, third post', 'posts'],
  ['DD-02-1', 'Watch: monthly message', 'watch'], ['DD-02-2', 'Watch: a day on the road', 'watch'],
  ['DD-02-3', 'Watch: questions from young people', 'watch'], ['DD-02-4', 'Watch: highlights from a visit', 'watch']
].map(([code, what, at]) => ({ what, size: '1200×675', slots: [{ code, file: code + '-' + slug(what.replace(/^Watch: /, '')), page: "The Director's Desk", url: 'directors-desk.html', at }] }));
/* internal review pages, not part of the site */
const INTERNAL = ['photos.html', 'brief.html', 'sitemap.html', 'design.html', 'comments.html', 'directors-desk.html'];
const pages = require('child_process').execSync("git ls-files '*.html'", { encoding: 'utf8' }).trim().split('\n');
for (const f of pages) if (!INTERNAL.includes(f) && !PAGES.some(p => p[2] === f)) throw new Error('page not in PAGES: ' + f);

const flyers = new Map(), groups = [], people = new Map(), seen = new Set();
for (const [key, name, url] of PAGES) {
  const html = fs.readFileSync(url, 'utf8'), photos = [];
  /* every photo box must be on the list: it has its own code, or it is the avatar inside a quote's portrait slot */
  let last = null;
  for (const [tag] of html.matchAll(/<[a-z][^>]*>/g)) {
    const code = attr(tag, 'data-slot');
    if (code) last = /^portrait of the person quoted/i.test(attr(tag, 'data-spec')) ? 'quote' : null;
    else if (attr(tag, 'class').split(/\s+/).includes('ph')) {
      if (last !== 'quote') throw new Error('photo box without a code in ' + url + ': ' + tag);
      last = null;
    }
  }
  for (const m of html.matchAll(/<[a-z][^>]*\sdata-slot="[^>]*>/g)) {
    const code = attr(m[0], 'data-slot'), spec = attr(m[0], 'data-spec');
    if (/^event flyer/i.test(spec)) {   /* one event, one code, one file, on every page that shows it */
      const what = spec.split(' · ')[2];
      if (!flyers.has(code)) flyers.set(code, { what, size: '1200×1200', slots: [{ code, file: code + '-' + slug(what), page: name, url }] });
      else { const s = flyers.get(code).slots[0]; if (!s.page.split(', ').includes(name)) s.page += ', ' + name; }
      continue;
    }
    if (seen.has(code) || !wanted(attr(m[0], 'class'), spec)) continue;
    seen.add(code);
    if (/^headshot/i.test(spec)) {
      const [, size, ...who] = spec.split(' · '), person = who[0].split(',')[0].trim();
      if (!people.has(person)) people.set(person, { what: person, size, slots: [] });
      people.get(person).slots.push({ code, file: code + '-' + slug(person), page: name, url });
      continue;
    }
    const h3 = /^HM-08/.test(code) ? decode((/<h3[^>]*>(.*?)<\/h3>/s.exec(html.slice(m.index)) || ['', ''])[1].replace(/<[^>]*>/g, '')).trim() : '';
    const d = describe(code, spec, h3);
    photos.push({ ...d, slots: [{ code, file: code + '-' + slug(d.what.replace(/^Optional: /, '').replace(/^(Gallery|Role, photo or icon|Download card|Highlight \d+(?=: \D)|Story \d+): /, '').replace(/^Highlight \d+: (?=\d{4}$)/, 'Highlight ').replace(/^Photo \d+ from the early years.*/, 'early years')), page: name, url }] });
  }
  if (photos.length) groups.push({ key, name, url, photos });
}
groups.push({ key: 'EV', name: 'Event flyers', photos: [...flyers.values()].sort((a, b) => a.slots[0].code.split('-')[2] - b.slots[0].code.split('-')[2]) });
groups.push({ key: 'DD', name: "The Director's Desk", photos: DESK });
const awards = JSON.parse(fs.readFileSync('data/adventurer-awards.json', 'utf8'));
groups.find(g => g.key === 'ADA').patches = (Array.isArray(awards) ? awards : Object.values(awards).find(Array.isArray)).filter(a => !a.img).map(a => a.name);
groups.push({ key: 'people', name: 'Headshots', photos: [...people.values()] });
/* the staff copy finds a photo by the code its file name starts with: same rule as LEAD in staff-worker/worker.js */
const LEAD = /^([A-Za-z]{2,3}-\d\d(?:-\d{1,2})?)(?=[\s._()-]|$)/;
for (const s of groups.flatMap(g => g.photos.flatMap(p => p.slots)))
  if ((LEAD.exec(s.file + '.jpg') || [])[1] !== s.code) throw new Error('file name does not carry its code: ' + s.file);
const js = '/* Generated by tools/build-photo-list.js from the photo slots on the pages. Do not edit by hand. */\nvar PHOTO_LIST = ' + JSON.stringify(groups, null, 1) + ';\n';
const total = groups.reduce((n, g) => n + g.photos.length, 0);
if (process.argv.includes('--check')) {
  const ok = fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === js;
  console.log(ok ? 'photo list is current: ' + total + ' photos' : 'photo list is out of date: run node tools/build-photo-list.js');
  process.exit(ok ? 0 : 1);
}
fs.writeFileSync(OUT, js);
console.log(total + ' photos: ' + groups.map(g => g.key + ' ' + g.photos.length).join(', '));
