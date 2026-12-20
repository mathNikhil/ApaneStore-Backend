// Works out where a visitor came from. Two inputs:
//  1. A tagged link (utm_source / utm_medium / utm_campaign): the tenant made it, so it wins.
//  2. The referrer address the browser reports (many in-app browsers send none, then it is "Direct").
// Nothing here stores or returns the full referrer address, only the site name.
const HOSTS = [
  ['instagram', /(^|\.)instagram\.com$/],
  ['facebook', /(^|\.)(facebook\.com|fb\.com|fb\.me|fb\.watch)$/],
  ['whatsapp', /(^|\.)(whatsapp\.com|wa\.me)$/],
  ['youtube', /(^|\.)(youtube\.com|youtu\.be)$/],
  ['google', /(^|\.)google\.[a-z.]+$/],
  ['bing', /(^|\.)bing\.com$/],
  ['x (twitter)', /(^|\.)(twitter\.com|t\.co|x\.com)$/],
  ['telegram', /(^|\.)(t\.me|telegram\.org)$/],
  ['linkedin', /(^|\.)linkedin\.com$/],
  ['pinterest', /(^|\.)pinterest\.[a-z.]+$/],
  ['snapchat', /(^|\.)snapchat\.com$/],
  ['sharechat', /(^|\.)sharechat\.com$/],
];
const ALIASES = { ig: 'instagram', insta: 'instagram', fb: 'facebook', wa: 'whatsapp', yt: 'youtube', twitter: 'x (twitter)', x: 'x (twitter)', tg: 'telegram' };

const clean = (v, n) => {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[^a-z0-9 _.\-+@]/g, '').slice(0, n);
  return s || null;
};

function hostOf(ref) {
  try { return new URL(String(ref)).hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { return null; }
}

// ownHosts: the store's own host names, so a click from one page of the store to another is not a "source"
function classifySource({ referrer, utm, ownHosts = [] }) {
  const u = utm || {};
  let source = clean(u.s, 40);
  const medium = clean(u.m, 40);
  const campaign = clean(u.c, 60);
  if (source) {
    source = ALIASES[source] || source;
    return { source, medium, campaign, tagged: true };
  }
  if (campaign || medium) return { source: 'other', medium, campaign, tagged: true };

  const host = hostOf(referrer);
  if (!host) return { source: 'direct', medium: null, campaign: null, tagged: false };
  if (ownHosts.some((h) => h && (host === h || host.endsWith('.' + h)))) {
    return { source: 'direct', medium: null, campaign: null, tagged: false };
  }
  for (const [name, re] of HOSTS) if (re.test(host)) return { source: name, medium: 'referral', campaign: null, tagged: false };
  return { source: host.slice(0, 60), medium: 'referral', campaign: null, tagged: false };
}

module.exports = { classifySource };
