// Turns whatever a tenant pastes from Microsoft Clarity into a plain project ID, or null.
// We NEVER store or run pasted code: only the ID (8-12 lowercase letters/digits) is kept, and the
// storefront builds Clarity's standard tag from it.
const ID_RE = /^[a-z0-9]{8,12}$/;

// Our own platform projects (storefront, builder, store admin, super admin). A tenant cannot point at these.
const PLATFORM_IDS = new Set(['y7qmgixs70', 'y7qco5ee1p', 'y7qsx16zx9', 'y7qm5a34tr']);

function extractClarityId(input) {
    if (typeof input !== 'string') return null;
    const text = input.trim().slice(0, 4000);
    if (!text) return null;
    let id = null;
    // 1) the "Install manually" snippet:  ..."clarity", "script", "abcd1234ef");
    let m = text.match(/["']clarity["']\s*,\s*["']script["']\s*,\s*["']([A-Za-z0-9]+)["']/);
    if (m) id = m[1];
    // 2) a Clarity address:  clarity.microsoft.com/projects/view/abcd1234ef/...
    if (!id) { m = text.match(/projects\/view\/([A-Za-z0-9]+)/); if (m) id = m[1]; }
    // 3) the tag address:  clarity.ms/tag/abcd1234ef
    if (!id) { m = text.match(/clarity\.ms\/tag\/([A-Za-z0-9]+)/); if (m) id = m[1]; }
    // 4) just the ID
    if (!id && /^[A-Za-z0-9]+$/.test(text)) id = text;
    if (!id) return null;
    id = id.toLowerCase();
    if (!ID_RE.test(id) || PLATFORM_IDS.has(id)) return null;
    return id;
}

module.exports = { extractClarityId, PLATFORM_IDS, ID_RE };
