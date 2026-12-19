// Store profile pages (About, Contact, Returns, ...), each at /profile/<slug>.
// Keep ids, slugs and "has content" rules in step with the storefront
// (ApaneStore-Storefront/src/utils/profilePages.js).

const PROFILE_PAGES = [
    { id: 'about',     slug: 'about-us',        title: 'About Us' },
    { id: 'contact',   slug: 'contact-us',      title: 'Contact Us' },
    { id: 'returns',   slug: 'returns-refunds', title: 'Returns, Exchange, Refund & Cancellation' },
    { id: 'shipping',  slug: 'shipping',        title: 'Shipping Information' },
    { id: 'privacy',   slug: 'privacy-policy',  title: 'Privacy Policy' },
    { id: 'terms',     slug: 'terms',           title: 'Terms & Conditions' },
    { id: 'grievance', slug: 'grievance',       title: 'Grievance Officer' },
    { id: 'faq',       slug: 'faq',             title: 'FAQ' },
];

const PLACEHOLDER_ABOUT = 'We help small businesses create their own e-commerce stores easily.';
const has = (v) => typeof v === 'string' && v.trim().length > 0;
const aboutText = (p) => (has(p.aboutUs) && p.aboutUs.trim() !== PLACEHOLDER_ABOUT ? p.aboutUs.trim() : '');
const faqItems = (p) => ((p.pages && Array.isArray(p.pages.faq)) ? p.pages.faq : []).filter(f => f && has(f.q) && has(f.a));
const locs = (p) => (Array.isArray(p.storeLocations) ? p.storeLocations : []).filter(l => l && has(l.name));

function pageHasContent(id, profile) {
    const p = profile || {};
    const pages = p.pages || {};
    switch (id) {
        case 'about': return !!aboutText(p) || (Array.isArray(pages.aboutImages) && pages.aboutImages.length > 0);
        case 'contact': return has(p.officeNumber) || has(p.supportEmail) || has(p.storeAddress) || locs(p).length > 0;
        case 'returns': return has(p.returnPolicy);
        case 'shipping': return has(p.shippingInfo);
        case 'privacy': return has(pages.privacy);
        case 'terms': return has(pages.terms);
        case 'grievance': return !!(pages.grievance && has(pages.grievance.name) && has(pages.grievance.email));
        case 'faq': return faqItems(p).length > 0;
        default: return false;
    }
}

const availablePages = (profile) => PROFILE_PAGES.filter(pg => pageHasContent(pg.id, profile));
const pageBySlug = (slug) => PROFILE_PAGES.find(pg => pg.slug === slug) || null;

// Plain text of a page (unescaped), for descriptions and the crawler view.
function pageParts(page, profile) {
    const parts = pagePartsBase(page, profile);
    const imgs = pageImages(page.id, (profile || {}).pages);
    if (imgs.length) parts.images = imgs;
    return parts;
}

function pagePartsBase(page, profile) {
    const p = profile || {};
    const pages = p.pages || {};
    const addr = (a, c, s, z) => `${a || ''}${c ? ', ' + c : ''}${s ? ', ' + s : ''}${z ? ' - ' + z : ''}`;
    switch (page.id) {
        case 'about': return { paragraphs: [aboutText(p)].filter(Boolean) };
        case 'contact': {
            const lines = [];
            if (has(p.officeNumber)) lines.push(`Phone: ${p.officeNumber}`);
            if (has(p.supportEmail)) lines.push(`Email: ${p.supportEmail}`);
            if (has(p.supportTime)) lines.push(`Business hours: ${p.supportTime}`);
            if (has(p.storeAddress)) lines.push(`Main Store: ${addr(p.storeAddress, p.storeCity, p.storeState, p.storePincode)}`);
            locs(p).forEach(l => lines.push(`${l.name}: ${addr(l.address, l.city, l.state, l.pincode)}${has(l.phone) ? ', ' + l.phone : ''}`));
            return { lines };
        }
        case 'returns': return { paragraphs: String(p.returnPolicy).split(/\n{2,}/) };
        case 'shipping': return { paragraphs: String(p.shippingInfo).split(/\n{2,}/) };
        case 'privacy': return { paragraphs: String(pages.privacy).split(/\n{2,}/) };
        case 'terms': return { paragraphs: String(pages.terms).split(/\n{2,}/) };
        case 'grievance': {
            const g = pages.grievance || {};
            const lines = [`Name: ${g.name}`];
            if (has(g.designation)) lines.push(`Designation: ${g.designation}`);
            lines.push(`Email: ${g.email}`);
            if (has(g.phone)) lines.push(`Phone: ${g.phone}`);
            if (has(g.address)) lines.push(`Address: ${g.address}`);
            return { lines, paragraphs: [has(g.note) ? g.note.trim() : '', 'We acknowledge every complaint within 48 hours and aim to resolve it within one month.'].filter(Boolean) };
        }
        case 'faq': return { faq: faqItems(p) };
        default: return {};
    }
}

// Pictures on a page (https only, max 4). About keeps aboutImages; others use pages.pageImages[id].
function pageImages(id, pages) {
    const p = pages || {};
    const raw = id === 'about' ? p.aboutImages : (p.pageImages && p.pageImages[id]);
    return Array.isArray(raw) ? raw.filter(u => /^https:\/\//i.test(String(u))).slice(0, 4) : [];
}

const firstText = (parts) => {
    if (parts.paragraphs && parts.paragraphs.length) return parts.paragraphs.join(' ');
    if (parts.lines && parts.lines.length) return parts.lines.join('. ');
    if (parts.faq && parts.faq.length) return parts.faq.map(f => f.q).join(' ');
    return '';
};

module.exports = { pageImages, PROFILE_PAGES, availablePages, pageBySlug, pageHasContent, pageParts, firstText };
