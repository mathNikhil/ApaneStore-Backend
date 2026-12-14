// Central list of store types and what each one can do.
// Screens and routes ask for a capability ("can this store rent?"),
// never for a type name. Add a new store type here and nowhere else.
//
// Unknown or empty type behaves exactly like a product store, which is
// what every existing store has always done.

const TYPES = {
    product: { label: 'Product store', capabilities: { buy: true,  rent: false, booking: false } },
    service: { label: 'Service store', capabilities: { buy: false, rent: false, booking: true  } },
    rental:  { label: 'Rent and sell store', capabilities: { buy: true, rent: true, booking: false } },
};

const DEFAULT_TYPE = 'product';

// Platform switch. Rental stores cannot be created until this is "true"
// in the backend environment. Off by default.
function rentalEnabled() {
    return String(process.env.RENTAL_STORE_ENABLED || '').toLowerCase() === 'true';
}

function normalizeType(type) {
    return Object.prototype.hasOwnProperty.call(TYPES, type) ? type : DEFAULT_TYPE;
}

function isKnownType(type) {
    return Object.prototype.hasOwnProperty.call(TYPES, type);
}

function getCapabilities(type) {
    return { ...TYPES[normalizeType(type)].capabilities };
}

function can(type, capability) {
    return !!getCapabilities(type)[capability];
}

// Can a tenant move a store to this type right now?
// A store that is already of that type may always keep it.
function canSelectType(requestedType, currentType) {
    if (!isKnownType(requestedType)) return { ok: false, reason: 'Unknown store type' };
    if (requestedType === currentType) return { ok: true };
    if (requestedType === 'rental' && !rentalEnabled()) {
        return { ok: false, reason: 'Rent and sell stores are not available yet' };
    }
    return { ok: true };
}

module.exports = { TYPES, DEFAULT_TYPE, rentalEnabled, normalizeType, isKnownType, getCapabilities, can, canSelectType };
