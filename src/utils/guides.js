// Public guides: ONE source of truth (src/utils/guide-*.json).
// The same blocks are (a) returned by the API for the React page and
// (b) rendered to HTML for crawlers in platformMeta.js, so users and bots see identical text.
const fs = require('fs');
const path = require('path');

const DIR = __dirname; // guide files live next to this file: guide-<slug>.json
const BASE = 'https://aapnaestore.com';

const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

let cache = null;
function load() {
    if (cache) return cache;
    cache = [];
    try {
        for (const f of fs.readdirSync(DIR)) {
            if (!/^guide-[a-z0-9-]+\.json$/.test(f)) continue;
            try {
                const g = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
                if (g && /^[a-z0-9-]+$/.test(g.slug || '') && Array.isArray(g.blocks)) cache.push(g);
            } catch (e) { console.error('guide parse error', f, e.message); }
        }
    } catch (e) { console.error('guides dir:', e.message); }
    return cache;
}

const list = () => load();
const get = (slug) => load().find(g => g.slug === slug) || null;

// Inline links: [label](/relative/path) or [label](https://aapnaestore.com/...). Nothing else is allowed.
const safeHref = (h) => /^\/[A-Za-z0-9\-_/#?=&.]*$/.test(h) || h.startsWith(BASE + '/') ? h : null;
function inline(text) {
    let out = '', last = 0, m;
    const re = /\[([^\]]+)\]\(([^)\s]+)\)/g;
    while ((m = re.exec(text)) !== null) {
        out += esc(text.slice(last, m.index));
        const href = safeHref(m[2]);
        out += href ? `<a href="${esc(href)}">${esc(m[1])}</a>` : esc(m[1]);
        last = re.lastIndex;
    }
    return out + esc(text.slice(last));
}

// Images live in the frontend repo at public/guide-img/<name>.png (served by nginx from the site root).
const safeImg = (s) => (typeof s === 'string' && /^\/guide-img\/[a-z0-9-]+\.(png|jpg|webp)$/.test(s)) ? s : null;

function blocksToHtml(blocks) {
    return blocks.map(b => {
        if (b.type === 'h2') return `<h2>${esc(b.text)}</h2>`;
        if (b.type === 'h3') return `<h3>${esc(b.text)}</h3>`;
        if (b.type === 'p') return `<p>${inline(b.text)}</p>`;
        if (b.type === 'ul') return `<ul>${(b.items || []).map(i => `<li>${inline(i)}</li>`).join('')}</ul>`;
        if (b.type === 'img') {
            const src = safeImg(b.src); if (!src) return '';
            const w = parseInt(b.w, 10) || 1500, h = parseInt(b.h, 10) || 900;
            return `<figure><img src="${esc(BASE + src)}" alt="${esc(b.alt || '')}" width="${w}" height="${h}" loading="lazy">${b.caption ? `<figcaption>${esc(b.caption)}</figcaption>` : ''}</figure>`;
        }
        if (b.type === 'cta') { const h = safeHref(b.href || '/'); return h ? `<p><a href="${esc(h)}">${esc(b.text)}</a></p>` : ''; }
        return '';
    }).join('');
}

module.exports = { list, get, blocksToHtml, BASE };
