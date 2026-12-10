const pool = require('../config/database');

// Server-side access rules for Store Admin sessions.
//
// Until now the admin panel only HID pages from staff in the browser. Any staff
// token could still call any admin API directly. These helpers make the server
// enforce the same rules the screens show.
//
// They run AFTER storeAdminAuth, which fills req.storeAdmin:
//   { role: 'owner' | 'staff', permissions: [{page, access}] | null, branch_id }
//
//  - owner: full access (unchanged).
//  - staff: needs a permission for the page; writes need 'edit', reads need 'view' or 'edit'.
//  - staff locked to one outlet (branch_id set): only routes marked outlet-safe,
//    because those are the ones that filter their data by outlet.

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Pages an outlet-locked staff login may be given. Every route behind these pages
// filters by outlet (orders list/detail/status/stats, reports).
const OUTLET_PAGES = ['orders', 'reports'];

const bestAccess = (permissions, pages) => {
    const list = Array.isArray(permissions) ? permissions : [];
    let best = null;
    for (const p of list) {
        if (p && pages.includes(p.page)) {
            if (p.access === 'edit') return 'edit';
            best = 'view';
        }
    }
    return best;
};

// requirePage({ read: [...pages], write: [...pages], outlet: 'none' | 'read' | 'scoped' })
//   outlet 'none'   – outlet-locked staff are refused (default)
//   outlet 'read'   – outlet-locked staff may read (data is not outlet specific, e.g. courier names)
//   outlet 'scoped' – outlet-locked staff may read and write (the controller filters by outlet)
const requirePage = ({ read, write, outlet = 'none' }) => (req, res, next) => {
    const sa = req.storeAdmin;
    if (!sa) return res.status(401).json({ success: false, error: 'Session is invalid. Please login again.' });
    if (sa.role !== 'staff') return next();

    const isRead = READ_METHODS.has(req.method);

    if (sa.branch_id) {
        const allowed = outlet === 'scoped' || (outlet === 'read' && isRead);
        if (!allowed) {
            return res.status(403).json({ success: false, error: 'This login is limited to one outlet and cannot use this part of the panel.' });
        }
    }

    const access = bestAccess(sa.permissions, isRead ? read : write);
    if (isRead ? access === null : access !== 'edit') {
        return res.status(403).json({
            success: false,
            error: isRead ? 'You do not have access to this page.' : 'You have view-only access to this page.',
        });
    }
    next();
};

const requireOwner = (req, res, next) => {
    if (req.storeAdmin && req.storeAdmin.role === 'owner') return next();
    return res.status(403).json({ success: false, error: 'Only the store owner can do this.' });
};

// router.param('orderId', orderInOutlet) — an outlet-locked login can only touch orders of its own outlet.
const orderInOutlet = async (req, res, next, orderId) => {
    const branch = req.storeAdmin && req.storeAdmin.branch_id;
    if (!branch) return next();
    try {
        const r = await pool.query(
            'SELECT 1 FROM orders WHERE id::text = $1 AND store_id::text = $2 AND branch_id = $3 LIMIT 1',
            [String(orderId), String(req.params.storeId), String(branch)]
        );
        if (!r.rows.length) return res.status(404).json({ success: false, error: 'Order not found' });
        next();
    } catch (e) {
        return res.status(404).json({ success: false, error: 'Order not found' });
    }
};

module.exports = { requirePage, requireOwner, orderInOutlet, bestAccess, OUTLET_PAGES };
