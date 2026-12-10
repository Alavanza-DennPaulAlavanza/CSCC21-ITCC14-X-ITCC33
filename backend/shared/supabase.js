'use strict';

const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const { MongoClient } = require('mongodb');

const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB_NAME = process.env.MONGODB_DB_NAME || 'alavanzacommercialspace_db';
const JWT_SECRET = process.env.JWT_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'acs-mongodb-dev-secret-2026';

if (!MONGODB_URI) {
    throw new Error(
        'Missing MONGODB_URI environment variable. Set MONGODB_URI (and optionally MONGODB_DB_NAME) in the project-root .env file.'
    );
}

let clientPromise = null;
let indexesEnsured = false;

async function getDb() {
    if (!clientPromise) {
        const client = new MongoClient(MONGODB_URI, {
            maxPoolSize: 20,
            serverSelectionTimeoutMS: 8000
        });
        clientPromise = client.connect().catch(err => {
            clientPromise = null;
            throw err;
        });
    }
    const client = await clientPromise;
    const db = client.db(MONGODB_DB_NAME);
    if (!indexesEnsured) {
        indexesEnsured = true;
        ensureIndexes(db).catch(err => console.error('[MongoDB] Index creation warning:', err.message));
    }
    return db;
}

async function ensureIndexes(db) {
    await Promise.all([
        db.collection('profiles').createIndex({ id: 1 }, { unique: true }),
        db.collection('profiles').createIndex({ email: 1 }, { unique: true }),
        db.collection('auth_users').createIndex({ id: 1 }, { unique: true }),
        db.collection('auth_users').createIndex({ email: 1 }, { unique: true }),
        db.collection('inventory').createIndex({ id: 1 }, { unique: true }),
        db.collection('orders').createIndex({ id: 1 }, { unique: true }),
        db.collection('orders').createIndex({ user_id: 1 }),
        db.collection('payments').createIndex({ id: 1 }, { unique: true }),
        db.collection('payments').createIndex({ order_id: 1 }),
        db.collection('audit_logs').createIndex({ id: 1 }, { unique: true }),
        db.collection('audit_logs').createIndex({ created_at: -1 })
    ]);
}

// --- Password & JWT Helpers ---
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, key] = storedHash.split(':');
    const derived = crypto.scryptSync(password, salt, 64);
    const keyBuf = Buffer.from(key, 'hex');
    if (derived.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(derived, keyBuf);
}

function base64UrlEncode(input) {
    return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input) {
    return Buffer.from(input, 'base64url').toString('utf8');
}

function signToken(payload, expiresInSeconds = 86400 * 7) {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = base64UrlEncode(JSON.stringify({
        ...payload,
        iat: nowSec,
        exp: nowSec + expiresInSeconds,
        jti: crypto.randomUUID()
    }));
    const signature = crypto
        .createHmac('sha256', JWT_SECRET)
        .update(`${header}.${body}`)
        .digest('base64url');
    return {
        token: `${header}.${body}.${signature}`,
        expires_at: nowSec + expiresInSeconds
    };
}

function verifyToken(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, signature] = parts;
    const expected = crypto
        .createHmac('sha256', JWT_SECRET)
        .update(`${header}.${body}`)
        .digest('base64url');
    if (signature !== expected) return null;
    try {
        const decoded = JSON.parse(base64UrlDecode(body));
        if (decoded.exp && Math.floor(Date.now() / 1000) > decoded.exp) return null;
        return decoded;
    } catch {
        return null;
    }
}

// --- Supabase Query Filter & Projection Helpers ---
function normalizeFieldPath(col) {
    return String(col).replace(/->>/g, '.').replace(/->/g, '.');
}

function coerceFilterValue(val) {
    if (val === 'true') return true;
    if (val === 'false') return false;
    if (val === 'null') return null;
    return val;
}

function parseOrClause(orString) {
    const clauses = [];
    let current = '';
    let inParens = 0;
    let inQuotes = false;

    for (let i = 0; i < orString.length; i++) {
        const ch = orString[i];
        if (ch === '"') inQuotes = !inQuotes;
        if (!inQuotes) {
            if (ch === '(') inParens++;
            if (ch === ')') inParens--;
        }
        if (ch === ',' && inParens === 0 && !inQuotes) {
            clauses.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) clauses.push(current.trim());

    return clauses.map(clause => {
        const notNullMatch = /^(.+?)\.not\.is\.null$/i.exec(clause);
        if (notNullMatch) {
            return { [normalizeFieldPath(notNullMatch[1])]: { $ne: null } };
        }
        const isNullMatch = /^(.+?)\.is\.null$/i.exec(clause);
        if (isNullMatch) {
            return { [normalizeFieldPath(isNullMatch[1])]: null };
        }
        const inMatch = /^(.+?)\.in\.\((.+)\)$/i.exec(clause);
        if (inMatch) {
            const items = inMatch[2].split(',').map(s => s.trim().replace(/^"|"$/g, ''));
            return { [normalizeFieldPath(inMatch[1])]: { $in: items } };
        }
        const eqMatch = /^(.+?)\.eq\.(.+)$/i.exec(clause);
        if (eqMatch) {
            const rawVal = eqMatch[2].trim().replace(/^"|"$/g, '');
            return { [normalizeFieldPath(eqMatch[1])]: coerceFilterValue(rawVal) };
        }
        return {};
    });
}

function buildProjection(selectStr) {
    if (!selectStr || selectStr.trim() === '*') return { _id: 0 };
    const proj = { _id: 0 };
    for (const part of selectStr.split(',')) {
        const clean = part.trim().split('(')[0].trim();
        if (clean && clean !== '*') proj[clean] = 1;
    }
    return proj;
}

function stripMongoId(doc) {
    if (!doc || typeof doc !== 'object') return doc;
    const copy = { ...doc };
    delete copy._id;
    return copy;
}

function makeDbError(message, code = 'P0001', status = 400) {
    const err = new Error(message);
    err.code = code;
    err.status = status;
    return err;
}

// --- MongoDB Query Builder mimicking Supabase PostgREST ---
class MongoQueryBuilder {
    constructor(tableName) {
        this.tableName = tableName;
        this.operation = 'select';
        this.selectCols = '*';
        this.selectOpts = {};
        this.filters = [];
        this.sorts = [];
        this.limitNum = null;
        this.rangeFrom = null;
        this.rangeTo = null;
        this.expectSingle = false;
        this.expectMaybeSingle = false;
        this.payload = null;
        this.upsertOpts = null;
    }

    select(columns = '*', options = {}) {
        this.selectCols = columns;
        this.selectOpts = options || {};
        return this;
    }

    insert(rows) {
        this.operation = 'insert';
        this.payload = Array.isArray(rows) ? rows : [rows];
        return this;
    }

    update(values) {
        this.operation = 'update';
        this.payload = values;
        return this;
    }

    upsert(rows, options = {}) {
        this.operation = 'upsert';
        this.payload = Array.isArray(rows) ? rows : [rows];
        this.upsertOpts = options;
        return this;
    }

    delete() {
        this.operation = 'delete';
        return this;
    }

    eq(col, val) {
        const path = normalizeFieldPath(col);
        const coerced = path.includes('.') ? coerceFilterValue(val) : val;
        if (path.includes('.') && coerced === false) {
            this.filters.push({ $or: [{ [path]: false }, { [path]: { $exists: false } }, { [path]: null }] });
        } else {
            this.filters.push({ [path]: coerced });
        }
        return this;
    }

    neq(col, val) {
        this.filters.push({ [normalizeFieldPath(col)]: { $ne: val } });
        return this;
    }

    in(col, values) {
        this.filters.push({ [normalizeFieldPath(col)]: { $in: Array.isArray(values) ? values : [values] } });
        return this;
    }

    gte(col, val) {
        this.filters.push({ [normalizeFieldPath(col)]: { $gte: val } });
        return this;
    }

    lte(col, val) {
        this.filters.push({ [normalizeFieldPath(col)]: { $lte: val } });
        return this;
    }

    ilike(col, pattern) {
        const regex = new RegExp('^' + String(pattern).replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
        this.filters.push({ [normalizeFieldPath(col)]: regex });
        return this;
    }

    not(col, op, val) {
        const path = normalizeFieldPath(col);
        if (op === 'in') {
            const list = typeof val === 'string'
                ? val.replace(/^\(|\)$/g, '').split(',').map(s => s.trim().replace(/^"|"$/g, ''))
                : Array.isArray(val) ? val : [val];
            this.filters.push({ [path]: { $nin: list } });
        } else if (op === 'is' && val === null) {
            this.filters.push({ [path]: { $ne: null } });
        } else if (op === 'eq') {
            this.filters.push({ [path]: { $ne: val } });
        }
        return this;
    }

    or(orString) {
        const clauses = parseOrClause(orString);
        if (clauses.length) this.filters.push({ $or: clauses });
        return this;
    }

    order(col, { ascending = true } = {}) {
        this.sorts.push([normalizeFieldPath(col), ascending ? 1 : -1]);
        return this;
    }

    limit(n) {
        this.limitNum = Number(n);
        return this;
    }

    range(from, to) {
        this.rangeFrom = Number(from);
        this.rangeTo = Number(to);
        return this;
    }

    single() {
        this.expectSingle = true;
        return this;
    }

    maybeSingle() {
        this.expectMaybeSingle = true;
        return this;
    }

    buildMongoFilter() {
        if (this.filters.length === 0) return {};
        if (this.filters.length === 1) return this.filters[0];
        return { $and: this.filters };
    }

    then(resolve, reject) {
        this.execute().then(resolve, reject);
    }

    async execute() {
        try {
            const db = await getDb();
            const col = db.collection(this.tableName);
            const filter = this.buildMongoFilter();
            const projection = buildProjection(this.selectCols);
            const nowIso = new Date().toISOString();

            if (this.operation === 'select') {
                const totalCount = this.selectOpts?.count === 'exact'
                    ? await col.countDocuments(filter)
                    : null;

                if (this.selectOpts?.head === true) {
                    return { data: null, error: null, count: totalCount, status: 200 };
                }

                let cursor = col.find(filter, { projection });
                if (this.sorts.length) cursor = cursor.sort(this.sorts);
                if (this.rangeFrom !== null && this.rangeTo !== null) {
                    cursor = cursor.skip(this.rangeFrom).limit(this.rangeTo - this.rangeFrom + 1);
                } else if (this.limitNum !== null) {
                    cursor = cursor.limit(this.limitNum);
                }

                const rows = (await cursor.toArray()).map(stripMongoId);
                return this.formatResult(rows, totalCount);
            }

            if (this.operation === 'insert') {
                const docs = this.payload.map(item => ({
                    id: item.id || crypto.randomUUID(),
                    created_at: item.created_at || nowIso,
                    ...item
                }));
                await col.insertMany(docs);
                const clean = docs.map(stripMongoId);
                return this.formatResult(clean, clean.length, 201);
            }

            if (this.operation === 'upsert') {
                const conflictKey = this.upsertOpts?.onConflict || 'id';
                const results = [];
                for (const item of this.payload) {
                    const keyVal = item[conflictKey] || crypto.randomUUID();
                    const existing = await col.findOne({ [conflictKey]: keyVal });
                    const doc = {
                        ...(existing ? stripMongoId(existing) : { id: keyVal, created_at: nowIso }),
                        ...item,
                        updated_at: nowIso
                    };
                    await col.replaceOne({ [conflictKey]: keyVal }, doc, { upsert: true });
                    results.push(stripMongoId(doc));
                }
                return this.formatResult(results, results.length, 200);
            }

            if (this.operation === 'update') {
                const matching = await col.find(filter).toArray();
                if (matching.length === 0) {
                    return this.formatResult([], 0, 200);
                }
                await col.updateMany(filter, { $set: this.payload });
                const ids = matching.map(d => d.id);
                const updated = (await col.find({ id: { $in: ids } }, { projection }).toArray()).map(stripMongoId);
                return this.formatResult(updated, updated.length, 200);
            }

            if (this.operation === 'delete') {
                const matching = (await col.find(filter, { projection }).toArray()).map(stripMongoId);
                await col.deleteMany(filter);
                return this.formatResult(matching, matching.length, 200);
            }

            return { data: null, error: makeDbError('Unsupported operation.'), status: 400 };
        } catch (err) {
            if (err.code === 11000) {
                return { data: null, error: makeDbError('Duplicate record violates unique constraint.', '23505', 409), status: 409 };
            }
            return { data: null, error: makeDbError(err.message || 'Database error.', err.code || '500', 500), status: 500 };
        }
    }

    formatResult(rows, count = null, status = 200) {
        if (this.expectSingle) {
            if (rows.length === 0) {
                return { data: null, error: makeDbError('No rows found.', 'PGRST116', 406), count, status: 406 };
            }
            if (rows.length > 1) {
                return { data: null, error: makeDbError('Multiple rows returned for single().', 'PGRST116', 406), count, status: 406 };
            }
            return { data: rows[0], error: null, count, status };
        }
        if (this.expectMaybeSingle) {
            if (rows.length > 1) {
                return { data: null, error: makeDbError('Multiple rows returned for maybeSingle().', 'PGRST116', 406), count, status: 406 };
            }
            return { data: rows[0] || null, error: null, count, status };
        }
        return { data: rows, error: null, count, status };
    }
}

// --- RPC Stored Procedure Implementations ---
async function executeRpc(fnName, params = {}) {
    const db = await getDb();
    const nowIso = new Date().toISOString();

    if (fnName === 'acs_adjust_inventory_stock') {
        const { p_item_id, p_direction, p_quantity, p_user_id, p_note } = params;
        const inventoryCol = db.collection('inventory');
        const auditCol = db.collection('audit_logs');

        const item = await inventoryCol.findOne({ id: p_item_id });
        if (!item) return { data: null, error: makeDbError('Inventory item not found.', 'P0002', 404) };

        const qty = Number(p_quantity);
        if (!Number.isSafeInteger(qty) || qty <= 0) {
            return { data: null, error: makeDbError('Quantity must be a positive integer.', '22023', 422) };
        }

        const currentStock = Number(item.stock_quantity || 0);
        const nextStock = p_direction === 'IN' ? currentStock + qty : currentStock - qty;
        if (nextStock < 0) {
            return { data: null, error: makeDbError('Stock-out exceeds available stock.', 'P0001', 409) };
        }

        await inventoryCol.updateOne(
            { id: p_item_id },
            { $set: { stock_quantity: nextStock, updated_at: nowIso } }
        );

        await auditCol.insertOne({
            id: crypto.randomUUID(),
            user_id: p_user_id || null,
            action: p_direction === 'IN' ? `Restocked ${item.item_name} (+${qty})` : `Stock-out ${item.item_name} (-${qty})`,
            module: 'inventory',
            entity_type: 'inventory',
            entity_id: item.id,
            details: {
                event: 'inventory_stock_movement',
                item_id: item.id,
                item_name: item.item_name,
                direction: p_direction,
                quantity: qty,
                unit: item.unit || '',
                previous_stock: currentStock,
                resulting_stock: nextStock,
                note: p_note || null
            },
            created_at: nowIso
        });

        const updated = await inventoryCol.findOne({ id: p_item_id }, { projection: { _id: 0 } });
        return { data: updated, error: null };
    }

    if (fnName === 'acs_create_order_transaction') {
        const { p_order, p_payment, p_actor } = params;
        const inventoryCol = db.collection('inventory');
        const ordersCol = db.collection('orders');
        const paymentsCol = db.collection('payments');
        const auditCol = db.collection('audit_logs');

        const consumption = Array.isArray(p_order?.order_details?.inventory_consumption)
            ? p_order.order_details.inventory_consumption
            : [];

        for (const row of consumption) {
            const inv = await inventoryCol.findOne({ id: row.item_id });
            if (!inv) return { data: null, error: makeDbError(`Inventory item ${row.item_id} not found.`, 'P0001', 409) };
            if (Number(inv.stock_quantity || 0) < Number(row.quantity)) {
                return { data: null, error: makeDbError(`Insufficient stock for ${inv.item_name}.`, 'P0001', 409) };
            }
        }

        for (const row of consumption) {
            const inv = await inventoryCol.findOne({ id: row.item_id });
            const prevStock = Number(inv.stock_quantity || 0);
            const nextStock = prevStock - Number(row.quantity);
            await inventoryCol.updateOne({ id: row.item_id }, { $set: { stock_quantity: nextStock, updated_at: nowIso } });
            await auditCol.insertOne({
                id: crypto.randomUUID(),
                user_id: p_actor || null,
                action: `Order consumed ${row.quantity} ${inv.unit || 'unit(s)'} of ${inv.item_name}`,
                module: 'inventory',
                entity_type: 'inventory',
                entity_id: inv.id,
                details: {
                    event: 'order_inventory_consumption',
                    item_id: inv.id,
                    item_name: inv.item_name,
                    direction: 'OUT',
                    quantity: Number(row.quantity),
                    unit: inv.unit || '',
                    resulting_stock: nextStock,
                    reasons: row.reasons || []
                },
                created_at: nowIso
            });
        }

        const orderDoc = {
            id: crypto.randomUUID(),
            created_at: nowIso,
            ...p_order
        };
        await ordersCol.insertOne(orderDoc);

        const paymentDoc = {
            id: crypto.randomUUID(),
            order_id: orderDoc.id,
            created_at: nowIso,
            ...p_payment
        };
        await paymentsCol.insertOne(paymentDoc);

        await auditCol.insertOne({
            id: crypto.randomUUID(),
            user_id: p_actor || null,
            action: `Created ${orderDoc.service_type} order ${orderDoc.id}`,
            module: 'orders',
            entity_type: 'order',
            entity_id: orderDoc.id,
            details: { event: 'order_created', status: orderDoc.status, total_price: orderDoc.total_price },
            created_at: nowIso
        });

        return {
            data: { order: stripMongoId(orderDoc), payment: stripMongoId(paymentDoc) },
            error: null
        };
    }

    if (fnName === 'acs_update_order_transaction') {
        const { p_order_id, p_actor, p_expected_status, p_updates, p_note } = params;
        const ordersCol = db.collection('orders');
        const auditCol = db.collection('audit_logs');

        const current = await ordersCol.findOne({ id: p_order_id });
        if (!current) return { data: null, error: makeDbError('Order not found.', 'P0002', 404) };
        if (p_expected_status && current.status !== p_expected_status) {
            return { data: null, error: makeDbError('Order status changed concurrently. Reload and try again.', 'P0001', 409) };
        }

        const merged = { ...stripMongoId(current), ...p_updates, updated_at: nowIso };
        await ordersCol.replaceOne({ id: p_order_id }, merged);

        const statusChanged = p_updates?.status && p_updates.status !== current.status;
        await auditCol.insertOne({
            id: crypto.randomUUID(),
            user_id: p_actor || null,
            action: statusChanged ? `Order status changed to ${p_updates.status}` : 'Order details updated',
            module: 'orders',
            entity_type: 'order',
            entity_id: current.id,
            details: {
                event: statusChanged ? 'status_updated' : 'order_updated',
                from_status: current.status,
                to_status: merged.status,
                note: p_note || null
            },
            created_at: nowIso
        });

        if (statusChanged && current.user_id) {
            await auditCol.insertOne({
                id: crypto.randomUUID(),
                user_id: current.user_id,
                action: `Order ${merged.status}`,
                module: 'notifications',
                entity_type: 'notification',
                entity_id: current.id,
                details: {
                    event: 'customer_notification',
                    order_id: current.id,
                    title: `Order ${merged.status}`,
                    message: `Your ${current.service_type} order is now ${merged.status}.`,
                    is_read: false
                },
                created_at: nowIso
            });
        }

        return { data: merged, error: null };
    }

    if (fnName === 'acs_cancel_order') {
        const { p_order_id, p_actor } = params;
        const ordersCol = db.collection('orders');
        const auditCol = db.collection('audit_logs');

        const current = await ordersCol.findOne({ id: p_order_id });
        if (!current) return { data: null, error: makeDbError('Order not found.', 'P0002', 404) };
        if (['Completed', 'Cancelled'].includes(current.status)) {
            return { data: null, error: makeDbError(`Cannot cancel an order that is already ${current.status}.`, 'P0001', 409) };
        }

        const wasStarted = current.status !== 'Pending';
        const nextDetails = {
            ...(current.order_details || {}),
            cancellation_inventory_action: wasStarted ? 'manual_review' : 'none'
        };

        await ordersCol.updateOne(
            { id: p_order_id },
            { $set: { status: 'Cancelled', order_details: nextDetails, updated_at: nowIso } }
        );

        await auditCol.insertOne({
            id: crypto.randomUUID(),
            user_id: p_actor || null,
            action: 'Order cancelled',
            module: 'orders',
            entity_type: 'order',
            entity_id: current.id,
            details: { event: 'order_cancelled', previous_status: current.status },
            created_at: nowIso
        });

        const updated = await ordersCol.findOne({ id: p_order_id }, { projection: { _id: 0 } });
        return { data: updated, error: null };
    }

    if (fnName === 'acs_record_order_payment') {
        const { p_order_id, p_actor, p_method, p_reference, p_receipt } = params;
        const ordersCol = db.collection('orders');
        const paymentsCol = db.collection('payments');
        const auditCol = db.collection('audit_logs');

        const order = await ordersCol.findOne({ id: p_order_id });
        if (!order) return { data: null, error: makeDbError('Order not found.', 'P0002', 404) };
        if (order.status === 'Cancelled') {
            return { data: null, error: makeDbError('Cannot record payment for a cancelled order.', 'P0001', 409) };
        }

        const nextPaymentStatus = p_method === 'gcash' ? 'submitted' : 'pending';
        const existing = await paymentsCol.findOne({ order_id: p_order_id });
        let paymentDoc;
        let created = false;

        if (existing) {
            if (['verified', 'refunded'].includes(existing.payment_status)) {
                return { data: null, error: makeDbError('This payment has already been finalized.', 'P0001', 409) };
            }
            paymentDoc = {
                ...stripMongoId(existing),
                payment_method: p_method,
                payment_status: nextPaymentStatus,
                reference_number: p_reference || existing.reference_number || null,
                updated_at: nowIso
            };
            await paymentsCol.replaceOne({ id: existing.id }, paymentDoc);
        } else {
            created = true;
            paymentDoc = {
                id: crypto.randomUUID(),
                order_id: order.id,
                payment_method: p_method,
                amount: Number(order.total_price || 0),
                payment_status: nextPaymentStatus,
                received_by: null,
                reference_number: p_reference || null,
                created_at: nowIso
            };
            await paymentsCol.insertOne(paymentDoc);
        }

        if (p_receipt) {
            await ordersCol.updateOne(
                { id: order.id },
                { $set: { 'order_details.receipt_url': p_receipt, updated_at: nowIso } }
            );
        }

        await auditCol.insertOne({
            id: crypto.randomUUID(),
            user_id: p_actor || null,
            action: created ? 'Payment submitted' : 'Payment details updated',
            module: 'payments',
            entity_type: 'payment',
            entity_id: paymentDoc.id,
            details: { event: 'payment_metadata', payment_id: paymentDoc.id, order_id: order.id, payment_method: p_method },
            created_at: nowIso
        });

        return { data: { created, payment: stripMongoId(paymentDoc) }, error: null };
    }

    if (fnName === 'acs_update_payment_status') {
        const { p_payment_id, p_payment_status, p_received_by, p_verification_note } = params;
        const paymentsCol = db.collection('payments');
        const ordersCol = db.collection('orders');
        const auditCol = db.collection('audit_logs');

        const payment = await paymentsCol.findOne({ id: p_payment_id });
        if (!payment) return { data: null, error: makeDbError('Payment not found.', 'P0002', 404) };

        if (p_payment_status !== 'refunded' && ['verified', 'rejected', 'refunded'].includes(payment.payment_status)) {
            return { data: null, error: makeDbError('This payment has already been finalized.', 'P0001', 409) };
        }

        const updatedPayment = {
            ...stripMongoId(payment),
            payment_status: p_payment_status,
            received_by: p_received_by,
            updated_at: nowIso
        };
        await paymentsCol.replaceOne({ id: p_payment_id }, updatedPayment);

        const orderPayStatus = p_payment_status === 'verified' ? 'paid'
            : p_payment_status === 'refunded' ? 'refunded'
            : 'pending';

        await ordersCol.updateOne(
            { id: payment.order_id },
            { $set: { payment_status: orderPayStatus, updated_at: nowIso } }
        );

        await auditCol.insertOne({
            id: crypto.randomUUID(),
            user_id: p_received_by || null,
            action: `Payment marked ${p_payment_status}`,
            module: 'payments',
            entity_type: 'payment',
            entity_id: payment.id,
            details: {
                event: 'payment_verification',
                payment_id: payment.id,
                order_id: payment.order_id,
                payment_status: p_payment_status,
                verification_note: p_verification_note
            },
            created_at: nowIso
        });

        return { data: stripMongoId(updatedPayment), error: null };
    }

    return { data: null, error: makeDbError(`Unknown RPC function: ${fnName}`, 'PGRST202', 404) };
}

// --- Auth Subsystem mimicking Supabase Auth ---
function buildAuthInterface(defaultToken = null) {
    return {
        async signUp({ email, password, options = {} }) {
            try {
                const db = await getDb();
                const cleanEmail = String(email || '').trim().toLowerCase();
                const existing = await db.collection('auth_users').findOne({ email: cleanEmail });
                if (existing) {
                    return { data: { user: null, session: null }, error: { message: 'This email address is already registered.', code: 'email_exists', status: 409 } };
                }

                const userId = crypto.randomUUID();
                const nowIso = new Date().toISOString();
                const meta = options.data || {};

                await db.collection('auth_users').insertOne({
                    id: userId,
                    email: cleanEmail,
                    password_hash: hashPassword(password),
                    created_at: nowIso
                });

                await db.collection('profiles').insertOne({
                    id: userId,
                    full_name: meta.full_name || cleanEmail.split('@')[0],
                    email: cleanEmail,
                    phone: meta.phone || null,
                    default_address: meta.default_address || null,
                    role: 'customer',
                    is_active: true,
                    created_at: nowIso
                });

                const access = signToken({ sub: userId, email: cleanEmail, type: 'access' }, 86400);
                const refresh = signToken({ sub: userId, email: cleanEmail, type: 'refresh' }, 86400 * 30);

                return {
                    data: {
                        user: { id: userId, email: cleanEmail, identities: [{ id: userId }] },
                        session: { access_token: access.token, refresh_token: refresh.token, expires_at: access.expires_at }
                    },
                    error: null
                };
            } catch (err) {
                return { data: { user: null, session: null }, error: { message: err.message, status: 500 } };
            }
        },

        async signInWithPassword({ email, password }) {
            try {
                const db = await getDb();
                const cleanEmail = String(email || '').trim().toLowerCase();
                const authUser = await db.collection('auth_users').findOne({ email: cleanEmail });
                if (!authUser || !verifyPassword(password, authUser.password_hash)) {
                    return { data: { user: null, session: null }, error: { message: 'Invalid login credentials.', status: 401 } };
                }

                const access = signToken({ sub: authUser.id, email: authUser.email, type: 'access' }, 86400);
                const refresh = signToken({ sub: authUser.id, email: authUser.email, type: 'refresh' }, 86400 * 30);

                return {
                    data: {
                        user: { id: authUser.id, email: authUser.email },
                        session: { access_token: access.token, refresh_token: refresh.token, expires_at: access.expires_at }
                    },
                    error: null
                };
            } catch (err) {
                return { data: { user: null, session: null }, error: { message: err.message, status: 503 } };
            }
        },

        async getUser(tokenArg) {
            const token = tokenArg || defaultToken;
            const decoded = verifyToken(token);
            if (!decoded || !decoded.sub) {
                return { data: { user: null }, error: { message: 'Invalid or expired token.', status: 401 } };
            }
            try {
                const db = await getDb();
                const authUser = await db.collection('auth_users').findOne({ id: decoded.sub });
                if (!authUser) {
                    return { data: { user: null }, error: { message: 'User not found.', status: 401 } };
                }
                return { data: { user: { id: authUser.id, email: authUser.email } }, error: null };
            } catch (err) {
                return { data: { user: null }, error: { message: err.message, status: 503 } };
            }
        },

        async refreshSession({ refresh_token }) {
            const decoded = verifyToken(refresh_token);
            if (!decoded || decoded.type !== 'refresh' || !decoded.sub) {
                return { data: { session: null }, error: { message: 'Refresh token is invalid or expired.', status: 401 } };
            }
            const access = signToken({ sub: decoded.sub, email: decoded.email, type: 'access' }, 86400);
            const refresh = signToken({ sub: decoded.sub, email: decoded.email, type: 'refresh' }, 86400 * 30);
            return {
                data: {
                    session: { access_token: access.token, refresh_token: refresh.token, expires_at: access.expires_at }
                },
                error: null
            };
        },

        admin: {
            async signOut() {
                return { error: null };
            },

            async updateUserById(userId, attrs = {}) {
                try {
                    const db = await getDb();
                    const updates = {};
                    if (attrs.password) updates.password_hash = hashPassword(attrs.password);
                    if (attrs.email) updates.email = String(attrs.email).trim().toLowerCase();
                    if (Object.keys(updates).length) {
                        await db.collection('auth_users').updateOne({ id: userId }, { $set: updates });
                    }
                    const authUser = await db.collection('auth_users').findOne({ id: userId });
                    if (!authUser) return { data: { user: null }, error: { message: 'User not found.' } };
                    return { data: { user: { id: authUser.id, email: authUser.email } }, error: null };
                } catch (err) {
                    return { data: { user: null }, error: { message: err.message } };
                }
            },

            async inviteUserByEmail(email, options = {}) {
                try {
                    const db = await getDb();
                    const cleanEmail = String(email || '').trim().toLowerCase();
                    const existing = await db.collection('auth_users').findOne({ email: cleanEmail });
                    if (existing) {
                        return { data: { user: null }, error: { message: 'This email address is already registered.' } };
                    }
                    const userId = crypto.randomUUID();
                    const tempPassword = process.env.DEFAULT_STAFF_PASSWORD || 'AlavanzaStaff2026!';
                    await db.collection('auth_users').insertOne({
                        id: userId,
                        email: cleanEmail,
                        password_hash: hashPassword(tempPassword),
                        invited: true,
                        meta: options.data || {},
                        created_at: new Date().toISOString()
                    });
                    return { data: { user: { id: userId, email: cleanEmail } }, error: null };
                } catch (err) {
                    return { data: { user: null }, error: { message: err.message } };
                }
            }
        }
    };
}

function createAdapterClient(token = null) {
    return {
        from(tableName) {
            return new MongoQueryBuilder(tableName);
        },
        rpc(fnName, params) {
            return executeRpc(fnName, params);
        },
        auth: buildAuthInterface(token)
    };
}

const supabase = createAdapterClient(null);
const supabaseAdmin = createAdapterClient(null);

function createAuthClient() {
    return createAdapterClient(null);
}

function createUserClient(token) {
    if (typeof token !== 'string' || !token.trim()) {
        throw new Error('A user access token is required to create a user-scoped client.');
    }
    return createAdapterClient(token.trim());
}

module.exports = { supabase, supabaseAdmin, createAuthClient, createUserClient, getDb };