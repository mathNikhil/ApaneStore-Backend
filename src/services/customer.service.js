const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const logger = require('../config/logger');
require('dotenv').config();

class CustomerService {
    // Passwordless login, scoped to a single store. The same phone number can
    // be a separate customer at every store it shops at — each store owns its
    // own customer list, its own OTP flow, its own session.
    static async loginOrRegisterByPhone(storeId, phone, consentGiven = false) {
        try {
            const storeCheck = await pool.query('SELECT id FROM stores WHERE id = $1', [storeId]);
            if (storeCheck.rows.length === 0) {
                return { success: false, error: 'Store not found' };
            }

            const existing = await pool.query(
                `SELECT id, customer_id, store_id, phone, name, is_verified 
                 FROM customers WHERE store_id = $1 AND phone = $2`,
                [storeId, phone]
            );

            let customer;
            let isNewCustomer = false;

            if (existing.rows.length > 0) {
                customer = existing.rows[0];
                if (!customer.is_verified) {
                    await pool.query('UPDATE customers SET is_verified = true WHERE id = $1', [customer.id]);
                    customer.is_verified = true;
                }
                // Save consent if not already saved
                if (consentGiven && !customer.consent_given) {
                    await pool.query(
                        'UPDATE customers SET consent_given=TRUE, consent_date=NOW() WHERE id=$1',
                        [customer.id]
                    );
                }
            } else {
                const timestamp = Date.now().toString().slice(-6);
                const customerId = `CUS-${timestamp}-${Math.floor(Math.random() * 10000)}`;

                const inserted = await pool.query(
                    `INSERT INTO customers (customer_id, store_id, phone, is_verified, consent_given, consent_date)
                     VALUES ($1, $2, $3, true, $4, $5)
                     RETURNING id, customer_id, store_id, phone, name, is_verified, consent_given`,
                    [customerId, storeId, phone, !!consentGiven, consentGiven ? new Date() : null]
                );
                customer = inserted.rows[0];
                isNewCustomer = true;
                logger.info(`✅ New customer auto-registered via OTP: ${phone} @ store ${storeId}`);
            }

            const token = jwt.sign(
                { customerId: customer.id, storeId, phone: customer.phone, role: 'customer' },
                process.env.JWT_SECRET,
                { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
            );

            logger.info(`✅ Customer OTP login: ${customer.phone} @ store ${storeId}`);

            return { success: true, customer, token, isNewCustomer };
        } catch (error) {
            logger.error('❌ Customer OTP login/register error:', error);
            return { success: false, error: 'Login failed: ' + error.message };
        }
    }

    // A staff member takes an order for a customer standing at the counter or on the phone.
    // Finds (or creates) the customer for this store by phone and returns a short customer token
    // that records WHO placed the order and, for an outlet login, WHICH outlet. Both claims are
    // signed, so the order endpoint can trust them. The customer is not asked for an OTP.
    static async sessionForStaff(storeId, phone, name, staff) {
        const storeCheck = await pool.query('SELECT id FROM stores WHERE id = $1', [storeId]);
        if (!storeCheck.rows.length) return { success: false, error: 'Store not found' };

        const existing = await pool.query(
            'SELECT id, customer_id, store_id, phone, name FROM customers WHERE store_id = $1 AND phone = $2',
            [storeId, phone]
        );
        let customer;
        if (existing.rows.length) {
            customer = existing.rows[0];
            if (name && !customer.name) {
                await pool.query('UPDATE customers SET name = $1 WHERE id = $2', [name, customer.id]);
                customer.name = name;
            }
        } else {
            const customerId = `CUS-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 10000)}`;
            const inserted = await pool.query(
                `INSERT INTO customers (customer_id, store_id, phone, name, is_verified, consent_given)
                 VALUES ($1, $2, $3, $4, false, false)
                 RETURNING id, customer_id, store_id, phone, name`,
                [customerId, storeId, phone, name || null]
            );
            customer = inserted.rows[0];
        }

        const token = jwt.sign(
            {
                customerId: customer.id, storeId, phone: customer.phone, role: 'customer',
                placedByStaffId: staff.id, placedByStaffName: staff.name, outletId: staff.outletId || null, outletName: staff.outletName || null,
            },
            process.env.JWT_SECRET,
            { expiresIn: '8h' }
        );
        return { success: true, customer, token };
    }

    // Counter session: no customer details up front. One hidden "Counter" customer per staff
    // member (owner = id 0). Its phone starts with 00000, which no real mobile can, so it never
    // collides with a real customer and is easy to leave out of lists and messages. The real
    // customer details come from the cart form when the order is placed.
    static async sessionForCounter(storeId, staff) {
        const storeCheck = await pool.query('SELECT id FROM stores WHERE id = $1', [storeId]);
        if (!storeCheck.rows.length) return { success: false, error: 'Store not found' };

        const sid = Math.max(0, parseInt(staff.id, 10) || 0);
        const phone = '00000' + String(sid).padStart(5, '0');

        let customer;
        const existing = await pool.query(
            'SELECT id, customer_id, store_id, phone, name FROM customers WHERE store_id = $1 AND phone = $2',
            [storeId, phone]
        );
        if (existing.rows.length) {
            customer = existing.rows[0];
        } else {
            const customerId = `CUS-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 10000)}`;
            const inserted = await pool.query(
                `INSERT INTO customers (customer_id, store_id, phone, name, is_verified, consent_given)
                 VALUES ($1, $2, $3, 'Counter', false, false)
                 RETURNING id, customer_id, store_id, phone, name`,
                [customerId, storeId, phone]
            );
            customer = inserted.rows[0];
        }
        // A new counter session starts clean: no saved addresses from the last customer
        await CustomerService.clearCounterLeftovers(customer.id);

        const token = jwt.sign(
            {
                customerId: customer.id, storeId, phone: customer.phone, role: 'customer', counter: true,
                placedByStaffId: staff.id, placedByStaffName: staff.name, outletId: staff.outletId || null, outletName: staff.outletName || null,
            },
            process.env.JWT_SECRET,
            { expiresIn: '8h' }
        );
        return { success: true, customer, token };
    }

    static async clearCounterLeftovers(customerId) {
        try {
            await pool.query('DELETE FROM customer_addresses WHERE customer_id = $1', [customerId]);
            await pool.query('UPDATE customer_carts SET order_placed = TRUE WHERE customer_id = $1', [customerId]);
        } catch (e) {
            logger.warn('Counter cleanup skipped: ' + e.message);
        }
    }

    static verifyToken(token) {
        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            if (decoded.role !== 'customer') return null;
            return decoded;
        } catch (error) {
            return null;
        }
    }
}

module.exports = CustomerService;
