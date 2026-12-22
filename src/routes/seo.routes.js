const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const ReviewController = require('../controllers/review.controller');
const platformMeta = require('../utils/platformMeta');
router.get('/meta', platformMeta.meta);
router.get('/platform-sitemap', platformMeta.sitemap);
const fs = require('fs');
const path = require('path');
const { buildProductPath, parseProductIdFromPath, slugify } = require('../utils/productSlug');
const profilePagesUtil = require('../utils/profilePages');

// Stores with fewer visible products than this are kept out of Google (noindex,
// no sitemap): an empty or test store under our domain only hurts everyone.
const MIN_PRODUCTS_TO_INDEX = 3;
// Extra stores to keep out of search, comma-separated subdomains in .env:
//   SEO_NOINDEX_SUBDOMAINS=sample-store,teststore,lt-small
const NOINDEX_SUBDOMAINS = new Set(String(process.env.SEO_NOINDEX_SUBDOMAINS || '')
    .split(',').map(x => x.trim().toLowerCase()).filter(Boolean));

const BOT_AGENTS = [
    // search + social previews (original list)
    'googlebot', 'bingbot', 'facebookexternalhit', 'twitterbot', 'whatsapp', 'telegrambot', 'linkedinbot', 'slackbot', 'discordbot', 'applebot',
    // other search engines
    'duckduckbot', 'yandexbot', 'baiduspider',
    // AI search / answer-engine crawlers and user-triggered fetchers
    'gptbot', 'oai-searchbot', 'chatgpt-user', 'claudebot', 'claude-searchbot', 'claude-user', 'claude-web',
    'perplexitybot', 'perplexity-user', 'amazonbot', 'meta-externalagent', 'cohere-ai', 'mistralai-user',
];

const isBot = (ua = '') => BOT_AGENTS.some(bot => ua.toLowerCase().includes(bot));

// Sanitize tenant input — prevent HTML injection
const sanitize = (str = '') => String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .trim()
    .substring(0, 500);

// ─── Structured data (JSON-LD) builders ─────────────────────────────────────
// Only claims what is actually on the page. No ratings/reviews (none exist),
// no availability (live stock is not available here — a hard-coded "InStock"
// on a sold-out product is a mismatch Google can penalise), no brand (the
// store name is not necessarily the product's brand).
const CURRENCY = 'INR';
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\//i.test(u.trim()) ? u.trim() : null);
const clean = (obj) => JSON.parse(JSON.stringify(obj)); // drops undefined
const ldScript = (obj) =>
    `\n    <script type="application/ld+json">${JSON.stringify(clean(obj)).replace(/</g, '\\u003c')}</script>`;

const visibleProducts = (config) => ((config && config.products && config.products.categories) || [])
    .flatMap(c => (c.products || []).filter(p => !p._archived && p.name));

// Categories that get their own URL: /category/<name-slug>. Needs a Latin-letter
// name (slug), at least one visible product; first one wins if two share a slug.
function indexableCategories(config) {
    const seen = new Set(); const out = [];
    for (const cat of ((config && config.products && config.products.categories) || [])) {
        const slug = slugify(cat.name || '');
        if (!slug || seen.has(slug)) continue;
        const prods = (cat.products || []).filter(p => !p._archived && p.name);
        if (!prods.length) continue;
        seen.add(slug); out.push({ cat, slug, prods });
    }
    return out;
}

function isThinStore(store, config) {
    if (NOINDEX_SUBDOMAINS.has(String(store.subdomain || '').toLowerCase())) return true;
    if (config && config.profile && config.profile.seoNoIndex === true) return true;
    return visibleProducts(config).length < MIN_PRODUCTS_TO_INDEX;
}

const lowPrice = (prods) => {
    const all = prods.flatMap(p => (p.variations || []).flatMap(v => (v.sizes || []).map(sz => parseFloat(sz.price)))).filter(n => Number.isFinite(n) && n >= 0);
    return all.length ? Math.min(...all) : null;
};

function buildBreadcrumbJsonLd(baseUrl, trail) {
    return {
        '@context': 'https://schema.org', '@type': 'BreadcrumbList',
        itemListElement: trail.map((t, i) => ({ '@type': 'ListItem', position: i + 1, name: t.name, item: t.url })),
    };
}

function buildCategoryJsonLd({ catEntry, storeName, baseUrl, pageUrl }) {
    return {
        '@context': 'https://schema.org',
        '@graph': [
            { '@type': 'CollectionPage', '@id': `${pageUrl}#page`, name: `${catEntry.cat.name} - ${storeName}`, url: pageUrl,
              isPartOf: { '@id': `${baseUrl}/#website` } },
            { '@type': 'ItemList', itemListElement: catEntry.prods.slice(0, 50).map((p, i) => ({
                '@type': 'ListItem', position: i + 1, url: `${baseUrl}${buildProductPath(p)}`, name: p.name })) },
        ],
    };
}

function buildStoreJsonLd({ storeName, baseUrl, logo, description, profile }) {
    const social = profile.socialLinks || {};
    const sameAs = ['facebook', 'instagram', 'twitter', 'youtube']
        .map(k => httpsUrl(social[k])).filter(Boolean);
    // Only what the store owner entered (and the storefront shows). No address -> plain Organization.
    const t = (v) => (typeof v === 'string' ? v.trim() : '') || undefined;
    const street = t(profile.storeAddress), city = t(profile.storeCity), region = t(profile.storeState), pin = t(profile.storePincode);
    const hasAddress = !!(street || city);
    return {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': hasAddress ? ['Organization', 'Store'] : 'Organization', '@id': `${baseUrl}/#organization`,
                name: storeName, url: `${baseUrl}/`,
                address: hasAddress ? { '@type': 'PostalAddress', streetAddress: street, addressLocality: city, addressRegion: region, postalCode: pin, addressCountry: 'IN' } : undefined,
                telephone: t(profile.officeNumber), email: t(profile.supportEmail),
                logo: httpsUrl(logo) || undefined,
                description: description || undefined,
                sameAs: sameAs.length ? sameAs : undefined,
            },
            {
                '@type': 'WebSite', '@id': `${baseUrl}/#website`,
                name: storeName, url: `${baseUrl}/`,
                publisher: { '@id': `${baseUrl}/#organization` },
            },
        ],
    };
}

function buildProductJsonLd({ product, storeName, baseUrl, pageUrl, reviews }) {
    const prices = (product.variations || [])
        .flatMap(v => (v.sizes || []).map(sz => parseFloat(sz.price)))
        .filter(n => Number.isFinite(n) && n >= 0);
    const low = prices.length ? Math.min(...prices) : null;
    const high = prices.length ? Math.max(...prices) : null;
    const fmt = (n) => String(Math.round(n * 100) / 100);
    const seller = { '@type': 'Organization', name: storeName, url: `${baseUrl}/` };

    let offers;
    if (low !== null && low === high) {
        offers = { '@type': 'Offer', url: pageUrl, priceCurrency: CURRENCY, price: fmt(low), seller };
    } else if (low !== null) {
        offers = { '@type': 'AggregateOffer', url: pageUrl, priceCurrency: CURRENCY,
                   lowPrice: fmt(low), highPrice: fmt(high), offerCount: prices.length, seller };
    }
    const images = productImageUrls(product, 5);
    return {
        '@context': 'https://schema.org',
        '@type': 'Product',
        '@id': `${pageUrl}#product`,
        name: product.name,
        description: product.description ? String(product.description).substring(0, 1000) : undefined,
        image: images.length ? images : undefined,
        sku: String(product.id),
        url: pageUrl,
        offers,
        // Customer star rating, only when real reviews exist. They are shown on the same page.
        aggregateRating: reviews && reviews.count > 0 ? {
            '@type': 'AggregateRating', ratingValue: String(reviews.average), reviewCount: reviews.count, bestRating: '5', worstRating: '1',
        } : undefined,
        review: reviews && reviews.reviews.length ? reviews.reviews.map(r => ({
            '@type': 'Review',
            author: { '@type': 'Person', name: r.name },
            datePublished: new Date(r.createdAt).toISOString().slice(0, 10),
            reviewRating: { '@type': 'Rating', ratingValue: String(r.rating), bestRating: '5', worstRating: '1' },
            reviewBody: r.comment ? String(r.comment).substring(0, 500) : undefined,
        })) : undefined,
    };
}


// ─── Plain-HTML body for crawlers ───────────────────────────────────────────
// Crawlers that do not run JavaScript (most AI crawlers) only see what is in
// the HTML. React replaces #root on mount (createRoot), so real visitors never
// see this block. Everything comes from the tenant's own published data and is
// escaped; it mirrors what the page shows, nothing extra.
const escHtml = (v = '') => String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const cut = (v, n) => escHtml(String(v || '').trim().substring(0, n));
const money = (n) => `₹${Math.round(n * 100) / 100}`;

function priceRange(product) {
    const prices = (product.variations || []).flatMap(v => (v.sizes || []).map(sz => parseFloat(sz.price))).filter(n => Number.isFinite(n) && n >= 0);
    if (!prices.length) return '';
    const lo = Math.min(...prices), hi = Math.max(...prices);
    return lo === hi ? money(lo) : `${money(lo)} – ${money(hi)}`;
}

function buildProfilePageBody({ storeName, baseUrl, profile, page }) {
    const parts = profilePagesUtil.pageParts(page, profile);
    const nav = `<p><a href="${escHtml(baseUrl)}/">${cut(storeName, 120)}</a></p>`;
    const imgs = (parts.images || []).map(u => `<img src="${escHtml(u)}" alt="${cut(storeName, 100)} - ${cut(page.title, 60)}" width="800" loading="lazy">`).join('');
    const lines = (parts.lines || []).length ? `<ul>${parts.lines.map(l => `<li>${cut(l, 400)}</li>`).join('')}</ul>` : '';
    const paras = (parts.paragraphs || []).filter(Boolean).map(t => `<p>${cut(t, 6000)}</p>`).join('');
    const faq = (parts.faq || []).map(f => `<h2>${cut(f.q, 300)}</h2><p>${cut(f.a, 2000)}</p>`).join('');
    const others = profilePagesUtil.availablePages(profile).filter(pg => pg.id !== page.id)
        .map(pg => `<li><a href="${escHtml(baseUrl)}/profile/${pg.slug}">${cut(pg.title, 80)}</a></li>`).join('');
    return `<main>${nav}<article><h1>${cut(page.title, 120)}</h1>${imgs}${lines}${paras}${faq}</article>${others ? `<nav><ul>${others}</ul></nav>` : ''}</main>`;
}

function buildBotBody({ storeName, profile, config, baseUrl, product, isHome, catEntry, reviews }) {
    const name = cut(storeName, 120);
    const nav = `<p><a href="${escHtml(baseUrl)}/">${name}</a></p>`;
    if (product) {
        const imgs = productImageUrls(product, 5)
            .map(u => `<img src="${escHtml(u)}" alt="${cut(product.name, 120)}" width="600" height="600" loading="lazy">`).join('');
        const price = priceRange(product);
        const variants = (product.variations || []).map(v => {
            const sizes = (v.sizes || []).map(sz => sz && sz.name ? `${cut(sz.name, 40)}${Number.isFinite(parseFloat(sz.price)) ? ' ' + money(parseFloat(sz.price)) : ''}` : '').filter(Boolean);
            return v && v.name ? `<li>${cut(v.name, 60)}${sizes.length ? ': ' + sizes.join(', ') : ''}</li>` : '';
        }).join('');
        return `<main>${nav}<article><h1>${cut(product.name, 160)}</h1>${price ? `<p>Price: ${price}</p>` : ''}` +
            `${product.description ? `<p>${cut(product.description, 3000)}</p>` : ''}` +
            `${variants ? `<h2>Options</h2><ul>${variants}</ul>` : ''}` +
            `${reviews && reviews.count > 0 ? `<h2>Customer reviews</h2><p>Rated ${reviews.average} out of 5 from ${reviews.count} review${reviews.count === 1 ? '' : 's'}.</p><ul>${reviews.reviews.map(r => `<li>${cut(r.name, 40)}, ${r.rating}/5${r.comment ? ': ' + cut(r.comment, 400) : ''}</li>`).join('')}</ul>` : ''}` +
            `${imgs}</article></main>`;
    }
    if (catEntry) {
        const items = catEntry.prods.slice(0, 150).map(p => {
            const pr = priceRange(p);
            return `<li><a href="${escHtml(baseUrl + buildProductPath(p))}">${cut(p.name, 160)}</a>${pr ? ' — ' + pr : ''}</li>`;
        }).join('');
        return `<main>${nav}<h1>${cut(catEntry.cat.name, 120)}</h1><ul>${items}</ul></main>`;
    }
    if (!isHome) return '';
    const about = profile.aboutUs ? `<p>${cut(profile.aboutUs, 1500)}</p>` : '';
    const contact = [profile.storeAddress, profile.storeCity, profile.storeState, profile.storePincode, profile.officeNumber, profile.supportEmail, profile.supportTime]
        .filter(x => typeof x === 'string' && x.trim()).map(x => cut(x, 200)).join(', ');
    let count = 0;
    const cats = (config.products?.categories || []).map(cat => {
        const items = (cat.products || []).filter(p => !p._archived && p.name && count < 150).map(p => {
            count++;
            const pr = priceRange(p);
            return `<li><a href="${escHtml(baseUrl + buildProductPath(p))}">${cut(p.name, 160)}</a>${pr ? ' — ' + pr : ''}</li>`;
        }).join('');
        if (!items) return '';
        const ce = indexableCategories(config).find(e => e.cat === cat);
        const title = cut(cat.name || 'Products', 100);
        return `<section><h2>${ce ? `<a href="${escHtml(baseUrl)}/category/${escHtml(ce.slug)}">${title}</a>` : title}</h2><ul>${items}</ul></section>`;
    }).join('');
    const pageLinks = profilePagesUtil.availablePages(profile)
        .map(pg => `<li><a href="${escHtml(baseUrl)}/profile/${pg.slug}">${cut(pg.title, 80)}</a></li>`).join('');
    return `<main><h1>${name}</h1>${about}${contact ? `<p>${contact}</p>` : ''}${cats}${pageLinks ? `<nav aria-label="Store pages"><ul>${pageLinks}</ul></nav>` : ''}<p>Built with <a href="https://aapnaestore.com/profile/aboutus">AapnaEstore</a></p></main>`;
}

// Serve meta-injected HTML for bots visiting storefront subdomains / custom domains
router.get('/meta', async (req, res) => {
    try {
        const ua = req.headers['user-agent'] || '';
        res.setHeader('Vary', 'User-Agent');
        if (!isBot(ua) && req.query.preview !== '1') {
            return res.status(200).json({ bot: false });
        }

        // Same rule as sitemap/robots: validated host, published + not deleted only.
        const host = cleanHost(req);
        const store = host ? await findPublishedStore(host) : null;
        if (!store) return res.status(404).send('Not found');

        const config = store.config || {};
        const profile = config.profile || {};
        const brand = config.brand || {};

        const storeNameRaw = store.store_name || profile.storeName || store.subdomain || host;
        const storeName = sanitize(storeNameRaw);
        const seoTitle = sanitize(profile.seoTitle || `${storeNameRaw} - Shop Online`);
        const aboutShort = (profile.aboutUs || '').substring(0, 160);
        const seoDescription = sanitize(profile.seoDescription || aboutShort || `Shop at ${storeNameRaw}`);
        const seoKeywords = sanitize(profile.seoKeywords || '');
        const logoUrl = httpsUrl(brand.logoUrl) || httpsUrl(profile.logoUrl);
        const ogImage = logoUrl || 'https://aapnaestore.com/og-default.png';
        // Tab icon: the store's own favicon, else its logo, else the AapnaEstore icon.
        const faviconHref = httpsUrl(brand.faviconUrl) || logoUrl || 'https://aapnaestore.com/favicon.png';
        const baseUrl = `https://${store.primary_host || host}`;

        // Which page is this? The Worker/nginx must pass the original path as
        // ?path=/product/<slug>-<id> (or an x-forwarded-uri header). If it is
        // missing we do NOT guess: a wrong canonical (e.g. every page -> home)
        // is worse than none.
        const reqPath = String(req.query.path || req.headers['x-forwarded-uri'] || '')
            .split('?')[0].split('#')[0];
        const pathKnown = reqPath !== '';
        const isHome = reqPath === '/';
        const isProductPath = reqPath.startsWith('/product/');
        const isCategoryPath = reqPath.startsWith('/category/');
        const isProfilePagePath = reqPath.startsWith('/profile/');
        let profilePageEntry = null;
        if (isProfilePagePath) {
            let pslug = reqPath.slice('/profile/'.length).replace(/\/+$/, '');
            try { pslug = decodeURIComponent(pslug); } catch (_) {}
            const pg = profilePagesUtil.pageBySlug(pslug);
            if (pg && profilePagesUtil.pageHasContent(pg.id, profile)) profilePageEntry = pg;
        }
        const thin = isThinStore(store, config);
        let catEntry = null;
        if (isCategoryPath) {
            let slug = reqPath.slice('/category/'.length).replace(/\/+$/, '');
            try { slug = decodeURIComponent(slug); } catch (_) {}
            catEntry = indexableCategories(config).find(e => e.slug === slug) || null;
        }

        let product = null, productCat = null, productReviews = null;
        if (isProductPath) {
            const productId = parseProductIdFromPath(reqPath);
            for (const cat of (config.products?.categories || [])) {
                product = (cat.products || []).find(p => String(p.id) === String(productId) && !p._archived && p.name);
                if (product) { productCat = cat; break; }
            }
        }

        let pageTitle = seoTitle, pageDesc = seoDescription, pageImage = ogImage, ogType = 'website';
        let canonical = '', robotsMeta = '', jsonLd = '', status = 200;

        if (product) {
            const pageUrl = `${baseUrl}${buildProductPath(product)}`;
            const firstImg = productImageUrls(product, 1)[0];
            const prices = (product.variations || []).flatMap(v => (v.sizes || []).map(sz => parseFloat(sz.price))).filter(Number.isFinite);
            const low = prices.length ? Math.min(...prices) : null;
            pageTitle = sanitize(`${product.name} - ${storeNameRaw}`);
            pageDesc = sanitize(product.description || `Buy ${product.name} from ${storeNameRaw}${low !== null ? ` starting at ₹${low}` : ''}.`).substring(0, 160);
            pageImage = sanitize(firstImg || ogImage);
            ogType = 'product';
            canonical = pageUrl; // current slug: old names, bare-ID links and ?utm= variants all consolidate here
            productReviews = store.id ? await ReviewController.snapshot(store.id, product.id) : null;
            jsonLd = ldScript(buildProductJsonLd({ product, storeName: storeNameRaw, baseUrl, pageUrl, reviews: productReviews }));
            const pce = productCat ? indexableCategories(config).find(e => e.cat === productCat) : null;
            jsonLd += ldScript(buildBreadcrumbJsonLd(baseUrl, [
                { name: storeNameRaw, url: `${baseUrl}/` },
                ...(pce ? [{ name: pce.cat.name, url: `${baseUrl}/category/${pce.slug}` }] : []),
                { name: product.name, url: pageUrl },
            ]));
        } else if (catEntry) {
            const pageUrl = `${baseUrl}/category/${catEntry.slug}`;
            const low = lowPrice(catEntry.prods);
            const city = (profile.storeCity || '').trim();
            const firstImg = catEntry.prods.map(p => productImageUrls(p, 1)[0]).find(Boolean);
            pageTitle = sanitize(`${catEntry.cat.name}${city ? ` in ${city}` : ''} - ${storeNameRaw}`);
            pageDesc = sanitize(`Shop ${catEntry.cat.name} from ${storeNameRaw}${city ? ` in ${city}` : ''}. ${catEntry.prods.length} product${catEntry.prods.length === 1 ? '' : 's'}${low !== null ? `, from ₹${low}` : ''}.`).substring(0, 160);
            pageImage = sanitize(firstImg || ogImage);
            canonical = pageUrl;
            jsonLd = ldScript(buildCategoryJsonLd({ catEntry, storeName: storeNameRaw, baseUrl, pageUrl }))
                + ldScript(buildBreadcrumbJsonLd(baseUrl, [{ name: storeNameRaw, url: `${baseUrl}/` }, { name: catEntry.cat.name, url: pageUrl }]));
        } else if (profilePageEntry) {
            const pageUrl = `${baseUrl}/profile/${profilePageEntry.slug}`;
            const parts = profilePagesUtil.pageParts(profilePageEntry, profile);
            pageTitle = sanitize(`${profilePageEntry.title} - ${storeNameRaw}`);
            pageDesc = sanitize(profilePagesUtil.firstText(parts)).substring(0, 160) || pageDesc;
            canonical = pageUrl;
            if (parts.images && parts.images[0]) pageImage = sanitize(parts.images[0]);
            jsonLd = ldScript(buildBreadcrumbJsonLd(baseUrl, [{ name: storeNameRaw, url: `${baseUrl}/` }, { name: profilePageEntry.title, url: pageUrl }]));
            if (parts.faq && parts.faq.length) {
                jsonLd += ldScript({
                    '@context': 'https://schema.org', '@type': 'FAQPage',
                    mainEntity: parts.faq.slice(0, 50).map(f => ({ '@type': 'Question', name: String(f.q).substring(0, 300), acceptedAnswer: { '@type': 'Answer', text: String(f.a).substring(0, 2000) } })),
                });
            }
        } else if (isProfilePagePath) {
            // /profile/<unknown or empty page>: gone, not a copy of the homepage.
            status = 404;
            robotsMeta = '<meta name="robots" content="noindex, nofollow">';
        } else if (isCategoryPath) {
            status = 404;
            robotsMeta = '<meta name="robots" content="noindex, nofollow">';
        } else if (isProductPath) {
            // /product/<unknown or deleted id>: tell crawlers it is gone instead of
            // serving it as a 200 copy of the homepage (soft-404).
            status = 404;
            robotsMeta = '<meta name="robots" content="noindex, nofollow">';
        } else if (isHome) {
            canonical = `${baseUrl}/`;
            jsonLd = ldScript(buildStoreJsonLd({
                storeName: storeNameRaw, baseUrl, logo: logoUrl,
                description: (profile.seoDescription || profile.aboutUs || '').substring(0, 300) || undefined, profile,
            }));
        } else if (pathKnown) {
            // Any other path (/cart, /orders, /profile, ...) is an app screen, not content.
            robotsMeta = '<meta name="robots" content="noindex, follow">';
        }
        if (thin && !robotsMeta) robotsMeta = '<meta name="robots" content="noindex, follow">';
        const pageOgUrl = canonical || `${baseUrl}/`;

        // Read storefront index.html and swap its static head tags for the real ones.
        // index.html ships hard-coded description/og/twitter tags; leaving them in
        // would put duplicates next to ours (crawlers pick the first one).
        const indexPath = path.join('/home/ubuntu/apps/ApaneStore-Storefront/dist/index.html');
        let html = fs.readFileSync(indexPath, 'utf8');
        html = html.replace(/<meta\s+(?:name|property)="(?:description|keywords|og:[^"]*|twitter:[^"]*|robots)"[^>]*>\s*/gi, '');
        html = html.replace(/<link\s+rel="canonical"[^>]*>\s*/gi, '');
        html = html.replace(/<link\s+rel="(?:shortcut icon|icon|apple-touch-icon)"[^>]*>\s*/gi, '');

        const metaTags = `
    <title>${pageTitle}</title>
    <link rel="icon" href="${escHtml(faviconHref)}">
    <link rel="apple-touch-icon" href="${escHtml(faviconHref)}">
    <meta name="description" content="${pageDesc}">
    ${seoKeywords ? `<meta name="keywords" content="${seoKeywords}">` : ''}
    ${robotsMeta}
    <meta property="og:title" content="${pageTitle}">
    <meta property="og:description" content="${pageDesc}">
    <meta property="og:image" content="${pageImage}">
    <meta property="og:url" content="${pageOgUrl}">
    <meta property="og:type" content="${ogType}">
    <meta property="og:site_name" content="${storeName}">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${pageTitle}">
    <meta name="twitter:description" content="${pageDesc}">
    <meta name="twitter:image" content="${pageImage}">
    ${canonical ? `<link rel="canonical" href="${canonical}">` : ''}${jsonLd}`;

        html = html.replace(/<title>[^<]*<\/title>/, () => metaTags);

        // Crawler-visible body (React replaces #root as soon as JS runs).
        if (status === 200 && (product || catEntry || isHome || profilePageEntry)) {
            const bodyHtml = profilePageEntry
                ? buildProfilePageBody({ storeName: storeNameRaw, baseUrl, profile, page: profilePageEntry })
                : buildBotBody({ storeName: storeNameRaw, profile, config, baseUrl, product, isHome, catEntry, reviews: productReviews });
            if (bodyHtml) html = html.replace('<div id="root"></div>', () => `<div id="root">${bodyHtml}</div>`);
        }

        res.status(status);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        // Output depends on who asks (bot vs human): tell caches, and don't let them keep it.
        res.setHeader('Vary', 'User-Agent');
        res.setHeader('Cache-Control', 'no-store');
        res.send(html);
    } catch (e) {
        console.error('SEO meta error:', e);
        res.status(500).send('Error');
    }
});

// ─── Shared helpers for robots.txt / sitemap.xml ────────────────────────────
const PLATFORM_DOMAIN = 'aapnaestore.com';
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const MAX_SITEMAP_URLS = 50000; // sitemap protocol limit per file

const xmlEsc = (v) => String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// Validated host from ?host= (Worker) or forwarded/host headers. null if junk.
function cleanHost(req) {
    const raw = String(req.query.host || req.headers['x-forwarded-host'] || req.headers['host'] || '')
        .split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
    return HOST_RE.test(raw) ? raw : null;
}

// Published, non-deleted stores only — same rule the storefront itself uses.
// Subdomain match is only allowed on our own domain, so bakewala.evil.com
// can't pull bakewala's sitemap.
// The store's main address: its verified custom domain (bare, no www) if it
// has one, otherwise its platform subdomain. Canonical, sitemap and robots all
// use it, so subdomain / www / custom domain never compete as duplicates.
const bareHost = (h) => String(h || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].trim();

async function findPublishedStore(host) {
    if (host.endsWith('.' + PLATFORM_DOMAIN)) {
        const sub = host.slice(0, -(PLATFORM_DOMAIN.length + 1));
        if (!sub || sub.includes('.')) return null;
        const r = await pool.query(
            `SELECT s.id, s.config, s.store_name, s.subdomain, s.updated_at,
                    (SELECT sdc.custom_domain FROM store_domain_config sdc
                      WHERE sdc.store_id = s.id AND sdc.dns_status = 'verified' LIMIT 1) AS custom_domain
             FROM stores s
             WHERE s.subdomain = $1 AND s.status = 'published' AND s.deleted_at IS NULL LIMIT 1`, [sub]);
        const row = r.rows[0] || null;
        if (row) row.primary_host = HOST_RE.test(bareHost(row.custom_domain)) ? bareHost(row.custom_domain) : host;
        return row;
    }
    const clean = host.replace(/^www\./, '');
    const r = await pool.query(
        `SELECT s.id, s.config, s.store_name, s.subdomain, s.updated_at, sdc.custom_domain
         FROM stores s JOIN store_domain_config sdc ON sdc.store_id = s.id
         WHERE sdc.custom_domain IN ($1, $2) AND sdc.dns_status = 'verified'
           AND s.status = 'published' AND s.deleted_at IS NULL LIMIT 1`,
        [clean, `www.${clean}`]);
    const row = r.rows[0] || null;
    if (row) row.primary_host = HOST_RE.test(bareHost(row.custom_domain)) ? bareHost(row.custom_domain) : clean;
    return row;
}

const isoDay = (d) => (d ? new Date(d) : new Date()).toISOString().split('T')[0];

// Absolute https image URLs only (data: / blob: / relative URLs are useless to Google)
function productImageUrls(prod, max = 3) {
    return (prod.images || [])
        .map(i => (typeof i === 'string' ? i : (i && (i.url || i.preview))))
        .filter(u => typeof u === 'string' && /^https:\/\//i.test(u))
        .slice(0, max);
}

// robots.txt per store
router.get('/robots', async (req, res) => {
    try {
        const host = cleanHost(req);
        const store = host ? await findPublishedStore(host) : null;
        if (!store) return res.status(404).send('Not found');

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        const thinStore = isThinStore(store, store.config || {});
        res.send(thinStore ? `User-agent: *\nAllow: /\n` : `User-agent: *\nAllow: /\n\nSitemap: https://${store.primary_host || host}/sitemap.xml\n`);
    } catch (e) {
        console.error('robots error:', e.message);
        res.status(500).send('Error');
    }
});

// sitemap.xml per store
router.get('/sitemap', async (req, res) => {
    try {
        const host = cleanHost(req);
        const store = host ? await findPublishedStore(host) : null;
        if (!store) return res.status(404).send('Not found');
        if (isThinStore(store, store.config || {})) return res.status(404).send('Not found');

        const baseUrl = `https://${store.primary_host || host}`;
        // Real change date from the store record, not "today" on every request.
        // Google stops trusting lastmod once it sees it lie, so don't fake it.
        const storeLastmod = isoDay(store.updated_at);

        const entries = [`  <url>\n    <loc>${xmlEsc(baseUrl + '/')}</loc>\n    <lastmod>${storeLastmod}</lastmod>\n  </url>`];
        const seen = new Set();

        for (const ce of indexableCategories(store.config || {})) {
            entries.push(`  <url>\n    <loc>${xmlEsc(baseUrl + '/category/' + ce.slug)}</loc>\n    <lastmod>${storeLastmod}</lastmod>\n  </url>`);
        }

        for (const pg of profilePagesUtil.availablePages((store.config || {}).profile || {})) {
            entries.push(`  <url>\n    <loc>${xmlEsc(baseUrl + '/profile/' + pg.slug)}</loc>\n    <lastmod>${storeLastmod}</lastmod>\n  </url>`);
        }

        for (const cat of (store.config?.products?.categories || [])) {
            for (const prod of (cat.products || [])) {
                if (prod._archived || prod.id === undefined || prod.id === null || !prod.name) continue;
                if (seen.has(String(prod.id))) continue;          // same product in 2 categories
                seen.add(String(prod.id));
                if (entries.length >= MAX_SITEMAP_URLS) break;

                const lastmod = isoDay(prod.updatedAt || prod.updated_at || store.updated_at);
                const images = productImageUrls(prod)
                    .map(u => `    <image:image><image:loc>${xmlEsc(u)}</image:loc></image:image>`).join('\n');
                entries.push(
                    `  <url>\n    <loc>${xmlEsc(baseUrl + buildProductPath(prod))}</loc>\n    <lastmod>${lastmod}</lastmod>` +
                    (images ? `\n${images}` : '') + `\n  </url>`
                );
            }
        }

        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${entries.join('\n')}\n</urlset>`);
    } catch (e) {
        console.error('sitemap error:', e.message);
        res.status(500).send('Error');
    }
});

// Main platform sitemap for aapnaestore.com
router.get('/platform-sitemap', async (req, res) => {
    try {
        const now = new Date().toISOString().split('T')[0];
        const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://aapnaestore.com</loc><lastmod>${now}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>
  <url><loc>https://aapnaestore.com/profile/about</loc><lastmod>${now}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>
  <url><loc>https://aapnaestore.com/profile/pricing</loc><lastmod>${now}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>
  <url><loc>https://aapnaestore.com/profile/privacy</loc><lastmod>${now}</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>
  <url><loc>https://aapnaestore.com/profile/terms</loc><lastmod>${now}</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>
</urlset>`;
        res.setHeader('Content-Type', 'application/xml');
        res.send(sitemap);
    } catch(e) {
        res.status(500).send('Error');
    }
});

module.exports = router;

// Public platform SEO settings endpoint (used by Cloudflare Worker)
router.get('/platform-settings', async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT value FROM platform_settings WHERE key='seo_settings' LIMIT 1"
        );
        if (result.rows.length) {
            res.json({ success: true, data: JSON.parse(result.rows[0].value) });
        } else {
            res.json({ success: true, data: {
                title: 'AapnaEstore - Create Your Online Store in Minutes',
                description: 'AapnaEstore helps Indian businesses launch their own online store.',
                ogDescription: 'Launch your own branded online store with WhatsApp ordering.',
                keywords: 'online store builder india, create estore',
                ogImage: 'https://aapnaestore.com/og-banner.png',
                siteName: 'AapnaEstore'
            }});
        }
    } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});
module.exports = router;
