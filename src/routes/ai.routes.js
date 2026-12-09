const express = require('express');
const router = express.Router();
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { authenticate } = require('../middleware/auth'); // SEC-027: require tenant auth

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// All tenants share one Gemini quota (the platform key). A per-tenant daily cap
// stops one account from using it up. In-memory: resets on restart, which is
// fine for a soft limit. Change with AI_DAILY_LIMIT in .env.
const DAILY_LIMIT = parseInt(process.env.AI_DAILY_LIMIT, 10) || 30;
const usage = new Map(); // `${tenantId}:${YYYY-MM-DD}` -> count
const dayKey = (id) => `${id}:${new Date().toISOString().slice(0, 10)}`;
function takeUse(id) {
    const k = dayKey(id);
    const n = usage.get(k) || 0;
    if (n >= DAILY_LIMIT) return false;
    usage.set(k, n + 1);
    if (usage.size > 5000) { // drop old days
        const today = new Date().toISOString().slice(0, 10);
        for (const key of usage.keys()) if (!key.endsWith(today)) usage.delete(key);
    }
    return true;
}
function refundUse(id) {
    const k = dayKey(id);
    const n = usage.get(k) || 0;
    if (n > 0) usage.set(k, n - 1);
}
const isQuotaError = (e) => {
    const m = String((e && (e.message || e.statusText)) || '') + ' ' + String((e && e.status) || '');
    return /429|quota|RESOURCE_EXHAUSTED|rate.?limit|too many requests/i.test(m);
};

// SEC-027: Unauthenticated endpoint burned Gemini quota freely.
// Require a valid tenant JWT so only logged-in Store Builder users can call it.
router.post('/generate', authenticate, async (req, res) => {
    let charged = false;
    try {
        const { type, businessType, businessName, productName, targetCustomer, tone, extraContext } = req.body;

        let prompt = '';

        switch (type) {
            case 'store_name':
                prompt = `Generate 5 creative catchy store names for a ${businessType} business${targetCustomer ? ` targeting ${targetCustomer}` : ''}${extraContext ? `. Context: ${extraContext}` : ''}.
Return ONLY a JSON array of 5 names. Example: ["Name1","Name2","Name3","Name4","Name5"]`;
                break;

            case 'tagline':
                prompt = `Generate 5 short catchy taglines for "${businessName}", a ${businessType} store${targetCustomer ? ` for ${targetCustomer}` : ''}.
Each under 10 words, memorable and inspiring.
Return ONLY a JSON array of 5 taglines. Example: ["Tagline1","Tagline2","Tagline3","Tagline4","Tagline5"]`;
                break;

            case 'product_description':
                prompt = `Write 3 compelling product descriptions for "${productName}" sold by a ${businessType} store.
${tone ? `Tone: ${tone}.` : ''} ${extraContext ? `Details: ${extraContext}.` : ''}
Each 2-3 sentences, highlight benefits, encourage purchase.
Return ONLY a JSON array of 3 descriptions. Example: ["Desc1","Desc2","Desc3"]`;
                break;

            case 'banner_tagline':
                prompt = `Generate 5 hero banner taglines for "${businessName}", a ${businessType} store.
Bold, attention-grabbing, under 8 words each.
${extraContext ? `Theme: ${extraContext}.` : ''}
Return ONLY a JSON array of 5 taglines. Example: ["Tag1","Tag2","Tag3","Tag4","Tag5"]`;
                break;

            case 'about_us':
                prompt = `Write a professional About Us section for "${businessName}", a ${businessType} store.
${targetCustomer ? `Target customers: ${targetCustomer}.` : ''}
${extraContext ? `Additional info: ${extraContext}.` : ''}
3-4 paragraphs, warm trustworthy tone.
Return ONLY a JSON object: {"about":"full about us text here"}`;
                break;

            case 'seo_title':
                prompt = `Write 5 SEO-optimized Google search titles for "${businessName}", a ${businessType} store.${targetCustomer ? ` Target customers: ${targetCustomer}.` : ''}
Rules: max 60 characters each, include store name, be specific and compelling.
Return ONLY a JSON array of 5 strings: ["title1","title2","title3","title4","title5"]`;
                break;

            case 'meta_description':
                prompt = `Write 3 SEO meta descriptions for "${businessName}", a ${businessType} store.${targetCustomer ? ` Target customers: ${targetCustomer}.` : ''}${extraContext ? ` Context: ${extraContext}.` : ''}
Rules: max 160 characters each, include a call to action, mention key products or services.
Return ONLY a JSON array of 3 strings: ["desc1","desc2","desc3"]`;
                break;

            case 'keywords':
                prompt = `Generate 15 SEO keywords for "${businessName}", a ${businessType} store.${targetCustomer ? ` Target customers: ${targetCustomer}.` : ''}
Include: product keywords, location keywords, long-tail keywords.
Return ONLY a JSON array of 15 comma-separated keyword strings: ["kw1","kw2",...]`;
                break;

            case 'shipping_info':
                prompt = `Write 3 shipping policy options for "${businessName}", a ${businessType} store.${targetCustomer ? ` Target customers: ${targetCustomer}.` : ''}
Include delivery timeframes, charges, free delivery threshold if applicable. Keep each under 100 words.
Return ONLY a JSON array of 3 strings: ["policy1","policy2","policy3"]`;
                break;

            case 'return_policy':
                prompt = `Write 3 return and exchange policy options for "${businessName}", a ${businessType} store.${targetCustomer ? ` Target customers: ${targetCustomer}.` : ''}
Include return window, conditions, process. Keep each under 150 words. Professional and customer-friendly tone.
Return ONLY a JSON array of 3 strings: ["policy1","policy2","policy3"]`;
                break;

            case 'privacy_policy':
                prompt = `Write a plain-language Privacy Policy for "${businessName}", a ${businessType} online store in India.${extraContext ? ` Facts: ${extraContext}.` : ''}
Cover: what customer details are collected (name, phone, address, email, order history), why (to process orders and deliveries), who it is shared with (delivery partners, payment providers), how long it is kept, how a customer can ask to see or delete their data, and how to contact the store. Do not invent company details. Under 350 words, short paragraphs.
Return ONLY a JSON object: {"about":"full policy text here"}`;
                break;

            case 'terms_conditions':
                prompt = `Write plain-language Terms & Conditions for "${businessName}", a ${businessType} online store in India.${extraContext ? ` Facts: ${extraContext}.` : ''}
Cover: use of the store, product information and prices, order acceptance, payment, delivery, returns pointer, limits of liability, governing law (India), contact. Do not invent company details. Under 400 words, short paragraphs.
Return ONLY a JSON object: {"about":"full terms text here"}`;
                break;

            case 'grievance_note':
                prompt = `Write a short note (60-90 words) for the Grievance Redressal page of "${businessName}", an Indian online store. Say that a customer can write to the grievance officer shown on the page, that the complaint is acknowledged within 48 hours and a resolution is given within one month. Do not invent a name, phone or email.
Return ONLY a JSON object: {"about":"note text here"}`;
                break;

            case 'faq_answer':
                prompt = `Write a clear, honest answer (40-80 words) to this customer question for "${businessName}", a ${businessType} online store: "${productName}".${extraContext ? ` Facts: ${extraContext}.` : ''}
Do not invent specific prices, timelines or policies; keep it general where facts are missing.
Return ONLY a JSON object: {"about":"answer text here"}`;
                break;

            case 'refund_policy':
                prompt = `Write a combined Returns, Exchange, Refund & Cancellation policy for "${businessName}", a ${businessType} store in India.${extraContext ? ` Facts: ${extraContext}.` : ''}
Use four short labelled parts: Returns, Exchange, Refunds (how and how long), Order cancellation. Keep it under 250 words, customer-friendly. Put simple placeholders like [7 days] where the store must choose a number.
Return ONLY a JSON object: {"about":"full policy text here"}`;
                break;

            default:
                return res.status(400).json({ success: false, error: 'Invalid type' });
        }

        if (!takeUse(req.tenantId)) {
            return res.status(429).json({ success: false, error: `You have used today's ${DAILY_LIMIT} AI suggestions. Please try again tomorrow, or write it yourself.` });
        }
        charged = true;

        // Try models in order until one works
        const models = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-pro-latest'];
        let result = null;
        let lastError = null;
        for (const modelName of models) {
            try {
                const model = genAI.getGenerativeModel({ model: modelName });
                result = await model.generateContent(prompt);
                break;
            } catch (e) {
                lastError = e;
                continue;
            }
        }
        if (!result) throw lastError;
        const responseText = result.response.text().trim();

        const cleanText = responseText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
        let parsed;
        try { parsed = JSON.parse(cleanText); }
        catch (_) {
            refundUse(req.tenantId);
            return res.status(502).json({ success: false, error: 'The AI gave an unreadable answer. Please press the button once more.' });
        }

        res.json({ success: true, data: parsed });
    } catch (error) {
        console.error('AI generation error:', error.message);
        if (charged) refundUse(req.tenantId); // a failed try should not cost the tenant one of their suggestions
        if (isQuotaError(error)) {
            return res.status(429).json({ success: false, error: 'The AI helper is very busy right now. Please try again in a few minutes, or write it yourself.' });
        }
        res.status(500).json({ success: false, error: 'AI generation failed. Please try again.' });
    }
});

module.exports = router;
