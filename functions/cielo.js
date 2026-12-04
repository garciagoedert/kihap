const axios = require('axios');
const crypto = require('crypto');

const CIELO_CHECKOUT_ORDERS_URL = 'https://cieloecommerce.cielo.com.br/api/public/v1/orders/';
const CIELO_QUERY_BASE_URL = 'https://apiquery.cieloecommerce.cielo.com.br';
const DEFAULT_RETURN_URL = 'https://kihap.com.br/compra-success.html';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PAYMENT_METHOD_TYPE_MAP = {
    1: { method: 'credit_card', paymentMethodId: 'credit_card' },
    2: { method: 'boleto', paymentMethodId: 'bolbradesco' },
    3: { method: 'bank_transfer', paymentMethodId: 'online_debit' },
    4: { method: 'debit_card', paymentMethodId: 'debit_card' },
    5: { method: 'qrcode', paymentMethodId: 'qrcode' },
    6: { method: 'bank_transfer', paymentMethodId: 'pix' }
};

const PAYMENT_METHOD_BRAND_MAP = {
    1: 'Visa',
    2: 'Mastercard',
    3: 'Amex',
    4: 'Diners',
    5: 'Elo',
    6: 'Aura',
    7: 'JCB',
    8: 'Discover',
    9: 'Hipercard'
};

const PAYMENT_STATUS_MAP = {
    1: 'pending',
    2: 'paid',
    3: 'denied',
    4: 'expired',
    5: 'cancelled',
    6: 'not_finalized',
    7: 'authorized',
    8: 'chargeback'
};

/**
 * Validates whether a string is a UUID v1-v5.
 * @param {string} str
 * @returns {boolean}
 */
function isValidUuid(str) {
    return typeof str === 'string' && UUID_REGEX.test(str.trim());
}

/**
 * Generates a unique uppercase alphanumeric OrderNumber up to 20 chars.
 * @returns {string}
 */
function generateCieloOrderNumber() {
    const timePart = Date.now().toString(36).toUpperCase();
    const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `KH${timePart}${randPart}`.slice(0, 20);
}

/**
 * Removes unsupported emojis/control chars, collapses whitespace, and trims to maxLen.
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function sanitizeCieloText(text, maxLen = 128) {
    if (!text) return '';
    return String(text)
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

/**
 * Sanitizes a SoftDescriptor to strict ASCII alphanumeric chars, max 13 chars.
 * @param {string} text
 * @returns {string}
 */
function sanitizeSoftDescriptor(text) {
    const cleaned = String(text || 'KIHAPSTORE')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z0-9]+/g, '')
        .slice(0, 13);
    return cleaned || 'KIHAPSTORE';
}

/**
 * Resolves Cielo Merchant credentials from env default or Firestore account + secrets collections.
 * @param {FirebaseFirestore.Firestore} db
 * @param {string} cieloAccountId
 * @returns {Promise<object>}
 */
async function resolveCieloCredentials(db, cieloAccountId = 'default') {
    const requestedId = String(cieloAccountId || 'default').trim() || 'default';

    if (requestedId === 'default') {
        const envMerchantId = String(process.env.CIELO_MERCHANT_ID || '').trim();
        const envMerchantKey = String(process.env.CIELO_MERCHANT_KEY || '').trim();
        const envLabel = String(process.env.CIELO_DEFAULT_FANTASY_NAME || 'KIHAP STORE').trim() || 'KIHAP STORE';

        if (isValidUuid(envMerchantId)) {
            return {
                accountId: 'default',
                label: envLabel,
                fantasyName: envLabel,
                softDescriptor: sanitizeSoftDescriptor(envLabel),
                merchantId: envMerchantId,
                merchantKey: envMerchantKey
            };
        }

        if (db) {
            const [accSnap, secretSnap] = await Promise.all([
                db.collection('cieloAccounts').doc('kihap-store').get(),
                db.collection('cieloAccountSecrets').doc('kihap-store').get()
            ]);
            if (accSnap.exists) {
                const accData = accSnap.data() || {};
                const secretData = secretSnap.exists ? (secretSnap.data() || {}) : {};
                const merchantId = String(accData.merchantId || secretData.merchantId || '').trim();
                if (!isValidUuid(merchantId)) {
                    throw new Error('MerchantId padrão da Cielo inválido ou ausente.');
                }
                const label = String(accData.label || accData.fantasyName || envLabel).trim();
                return {
                    accountId: 'kihap-store',
                    label,
                    fantasyName: String(accData.fantasyName || label).trim(),
                    softDescriptor: sanitizeSoftDescriptor(accData.softDescriptor || label),
                    merchantId,
                    merchantKey: String(secretData.merchantKey || '').trim()
                };
            }
        }

        throw new Error('Credenciais padrão da Cielo não configuradas no servidor.');
    }

    if (!db) {
        throw new Error('Firestore não disponível para resolver conta Cielo.');
    }

    const [accSnap, secretSnap] = await Promise.all([
        db.collection('cieloAccounts').doc(requestedId).get(),
        db.collection('cieloAccountSecrets').doc(requestedId).get()
    ]);

    if (!accSnap.exists) {
        throw new Error(`Conta Cielo "${requestedId}" não encontrada.`);
    }

    const accData = accSnap.data() || {};
    if (accData.active === false) {
        throw new Error(`Conta Cielo "${accData.label || requestedId}" está desativada.`);
    }

    const secretData = secretSnap.exists ? (secretSnap.data() || {}) : {};
    const merchantId = String(accData.merchantId || secretData.merchantId || '').trim();
    if (!isValidUuid(merchantId)) {
        throw new Error(`MerchantId inválido na conta Cielo "${accData.label || requestedId}".`);
    }

    const label = String(accData.label || accData.fantasyName || requestedId).trim();
    return {
        accountId: requestedId,
        label,
        fantasyName: String(accData.fantasyName || label).trim(),
        softDescriptor: sanitizeSoftDescriptor(accData.softDescriptor || label),
        merchantId,
        merchantKey: String(secretData.merchantKey || '').trim()
    };
}

/**
 * Builds reconciled Cart.Items array whose sum(UnitPrice * Quantity) equals targetTotalCents.
 * @param {Array<object>} rawItems
 * @param {number|null|undefined} finalTotalAmount
 * @returns {Array<object>}
 */
function buildReconciledCartItems(rawItems, finalTotalAmount) {
    const normalized = (Array.isArray(rawItems) ? rawItems : [])
        .map((item) => {
            const quantity = Math.max(1, parseInt(item.quantity, 10) || 1);
            const rawUnitCents = Math.round(Number(item.unitPriceCents ?? item.amount ?? 0));
            const type = ['Asset', 'Digital', 'Service'].includes(item.type) ? item.type : 'Digital';
            return {
                name: sanitizeCieloText(item.name || item.productName || 'Produto Kihap', 128) || 'Produto Kihap',
                description: sanitizeCieloText(item.description || item.name || item.productName || 'Pedido Kihap', 256),
                unitPriceCents: rawUnitCents,
                quantity,
                type
            };
        })
        .filter((item) => item.quantity > 0 && item.unitPriceCents > 0);

    if (normalized.length === 0) {
        const fallbackAmount = Math.max(1, Math.round(Number(finalTotalAmount || 100)));
        return [{
            Name: 'Pedido Kihap',
            Description: 'Compra na loja Kihap',
            UnitPrice: fallbackAmount,
            Quantity: 1,
            Type: 'Digital'
        }];
    }

    const hasExplicitTarget = typeof finalTotalAmount === 'number' && !Number.isNaN(finalTotalAmount) && finalTotalAmount > 0;
    const targetCents = hasExplicitTarget ? Math.round(finalTotalAmount) : null;
    const rawTotal = normalized.reduce((acc, item) => acc + item.unitPriceCents * item.quantity, 0);

    if (!targetCents || targetCents === rawTotal) {
        return normalized.map((item) => ({
            Name: item.name,
            Description: item.description || item.name,
            UnitPrice: item.unitPriceCents,
            Quantity: item.quantity,
            Type: item.type
        }));
    }

    if (normalized.length === 1 && normalized[0].quantity === 1) {
        const single = normalized[0];
        return [{
            Name: single.name,
            Description: single.description || single.name,
            UnitPrice: Math.max(1, targetCents),
            Quantity: 1,
            Type: single.type
        }];
    }

    // Proportionally scale unit prices when all items fit cleanly; fall back to consolidated line if rounding drifts.
    const ratio = rawTotal > 0 ? targetCents / rawTotal : 1;
    const scaled = [];
    for (const item of normalized) {
        if (item.quantity === 1) {
            scaled.push({ ...item, unitPriceCents: Math.max(1, Math.round(item.unitPriceCents * ratio)) });
        } else {
            const perUnit = Math.max(1, Math.round(item.unitPriceCents * ratio));
            scaled.push({ ...item, unitPriceCents: perUnit });
        }
    }

    let scaledSum = scaled.reduce((acc, item) => acc + item.unitPriceCents * item.quantity, 0);
    let diff = targetCents - scaledSum;

    if (diff !== 0) {
        const singleIdx = scaled.findIndex((item) => item.quantity === 1 && item.unitPriceCents + diff >= 1);
        if (singleIdx !== -1) {
            scaled[singleIdx].unitPriceCents += diff;
            diff = 0;
        }
    }

    if (diff === 0) {
        return scaled.map((item) => ({
            Name: item.name,
            Description: item.description || item.name,
            UnitPrice: item.unitPriceCents,
            Quantity: item.quantity,
            Type: item.type
        }));
    }

    const joinedNames = sanitizeCieloText(normalized.map((i) => i.name).join(' + '), 128) || 'Pedido Kihap';
    const breakdown = sanitizeCieloText(
        normalized.map((i) => `${i.quantity}x ${i.name}`).join('; '),
        256
    ) || joinedNames;

    return [{
        Name: joinedNames,
        Description: breakdown,
        UnitPrice: Math.max(1, targetCents),
        Quantity: 1,
        Type: normalized[0].type
    }];
}

/**
 * Formats valid Customer fields for Checkout Cielo payload.
 * @param {object} buyerData
 * @returns {object|undefined}
 */
function buildCieloCustomer(buyerData) {
    if (!buyerData || typeof buyerData !== 'object') return undefined;

    const customer = {};
    const fullName = sanitizeCieloText(buyerData.userName || buyerData.payerName || buyerData.name, 256);
    if (fullName) customer.FullName = fullName;

    const email = String(buyerData.userEmail || buyerData.email || '').trim().slice(0, 128);
    if (email && email.includes('@')) customer.Email = email;

    const identityDigits = String(buyerData.userCpf || buyerData.cpf || buyerData.identity || '').replace(/\D/g, '');
    if (identityDigits.length === 11 || identityDigits.length === 14) {
        customer.Identity = identityDigits;
    }

    let phoneDigits = String(buyerData.userPhone || buyerData.phone || '').replace(/\D/g, '');
    if ((phoneDigits.length === 12 || phoneDigits.length === 13) && phoneDigits.startsWith('55')) {
        phoneDigits = phoneDigits.slice(2);
    }
    if (phoneDigits.length === 10 || phoneDigits.length === 11) {
        customer.Phone = phoneDigits;
    }

    return Object.keys(customer).length > 0 ? customer : undefined;
}

/**
 * Builds the complete Checkout Cielo POST /api/public/v1/orders/ request payload.
 * @param {object} params
 * @returns {object}
 */
function buildCieloOrderPayload({
    orderNumber,
    softDescriptor,
    items,
    finalTotalAmount,
    buyerData,
    returnUrl,
    paymentMethod,
    maxInstallments
}) {
    const cartItems = buildReconciledCartItems(items, finalTotalAmount);
    const installments = paymentMethod === 'pix'
        ? 1
        : Math.min(12, Math.max(1, parseInt(maxInstallments, 10) || 12));

    const payload = {
        OrderNumber: String(orderNumber || generateCieloOrderNumber()).slice(0, 20),
        Cart: {
            Items: cartItems
        },
        Shipping: {
            Type: 'WithoutShipping'
        },
        Payment: {
            MaxNumberOfInstallments: installments
        },
        Options: {
            AntifraudEnabled: true
        }
    };

    const descriptor = softDescriptor ? sanitizeSoftDescriptor(softDescriptor) : '';
    if (descriptor) {
        payload.SoftDescriptor = descriptor;
    }

    if (returnUrl) {
        payload.Options.ReturnUrl = String(returnUrl);
    }

    const customer = buildCieloCustomer(buyerData);
    if (customer) {
        payload.Customer = customer;
    }

    return payload;
}

/**
 * Creates a Checkout Cielo hosted payment order and stores mapping in Firestore cieloOrders/{orderNumber}.
 * @param {FirebaseFirestore.Firestore} db
 * @param {object} params
 * @returns {Promise<object>}
 */
async function createCieloCheckoutOrder(db, {
    items,
    finalTotalAmount,
    saleDocIds = [],
    cieloAccountId = 'default',
    buyerData = {},
    paymentMethod = 'card',
    returnUrl = DEFAULT_RETURN_URL,
    maxInstallments = 12
}) {
    const creds = await resolveCieloCredentials(db, cieloAccountId);
    const orderNumber = generateCieloOrderNumber();

    const baseReturnUrl = returnUrl || DEFAULT_RETURN_URL;
    const separator = baseReturnUrl.includes('?') ? '&' : '?';
    const finalReturnUrl = baseReturnUrl.includes('cielo_order=')
        ? baseReturnUrl
        : `${baseReturnUrl}${separator}cielo_order=${encodeURIComponent(orderNumber)}`;

    const payload = buildCieloOrderPayload({
        orderNumber,
        softDescriptor: creds.softDescriptor,
        items,
        finalTotalAmount,
        buyerData,
        returnUrl: finalReturnUrl,
        paymentMethod,
        maxInstallments
    });

    console.log(`[Cielo] Criando ordem ${orderNumber} na conta '${creds.accountId}' (${creds.label})...`);

    const response = await axios.post(CIELO_CHECKOUT_ORDERS_URL, payload, {
        headers: {
            MerchantId: creds.merchantId,
            'Content-Type': 'application/json',
            Accept: 'application/json'
        },
        timeout: 20000
    });

    const data = response.data || {};
    const checkoutUrl = data.settings?.checkoutUrl
        || data.Settings?.CheckoutUrl
        || data.checkoutUrl
        || data.CheckoutUrl;

    if (!checkoutUrl) {
        throw new Error(`Resposta da Cielo sem checkoutUrl para o pedido ${orderNumber}.`);
    }

    const nowTs = new Date();
    await db.collection('cieloOrders').doc(orderNumber).set({
        orderNumber,
        saleDocIds: Array.isArray(saleDocIds) ? saleDocIds : [],
        cieloAccountId: creds.accountId,
        cieloAccountLabel: creds.label,
        merchantId: creds.merchantId,
        totalAmount: Math.round(Number(finalTotalAmount || 0)),
        paymentMethod: paymentMethod || 'card',
        status: 'pending',
        checkoutUrl,
        checkoutCieloOrderNumber: null,
        tid: null,
        createdAt: nowTs,
        updatedAt: nowTs
    });

    return {
        orderNumber,
        checkoutUrl,
        cieloAccountId: creds.accountId,
        cieloAccountLabel: creds.label,
        merchantId: creds.merchantId
    };
}

/**
 * Extracts normalized payment details from a Cielo Notification or Status Change webhook payload.
 * @param {object} payload
 * @returns {object|null}
 */
function extractCieloPaymentDetails(payload) {
    if (!payload || typeof payload !== 'object') return null;

    const methodTypeCode = Number(payload.payment_method_type ?? payload.PaymentMethodType);
    const brandCode = Number(payload.payment_method_brand ?? payload.PaymentMethodBrand);
    const statusCode = Number(payload.payment_status ?? payload.PaymentStatus);

    const methodInfo = PAYMENT_METHOD_TYPE_MAP[methodTypeCode] || {
        method: 'other',
        paymentMethodId: 'cielo'
    };
    const brandName = PAYMENT_METHOD_BRAND_MAP[brandCode] || null;
    const statusLabel = PAYMENT_STATUS_MAP[statusCode] || 'unknown';
    const installmentsRaw = parseInt(payload.payment_installments ?? payload.PaymentInstallments, 10);

    const maskedCard = String(payload.payment_maskedcreditcard || payload.PaymentMaskedCreditCard || '').trim();
    const cardLast4 = maskedCard ? maskedCard.slice(-4) : null;

    return {
        provider: 'cielo',
        method: methodInfo.method,
        paymentMethodId: brandName ? brandName.toLowerCase() : methodInfo.paymentMethodId,
        brand: brandName,
        installments: Number.isFinite(installmentsRaw) && installmentsRaw > 0 ? installmentsRaw : 1,
        cardLast4,
        cardHolder: sanitizeCieloText(payload.customer_name || payload.CustomerName || '', 128) || null,
        dateApproved: statusCode === 2 ? new Date().toISOString() : null,
        cieloOrderNumber: String(payload.order_number || payload.OrderNumber || '').trim() || null,
        checkoutCieloOrderNumber: String(payload.checkout_cielo_order_number || payload.CheckoutCieloOrderNumber || '').trim() || null,
        tid: String(payload.tid || payload.Tid || '').trim() || null,
        nsu: String(payload.payment_nsu || payload.nsu || '').trim() || null,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
        statusLabel
    };
}

/**
 * Queries Cielo API 3.0 Query endpoint by MerchantOrderId when MerchantKey is available.
 * @param {string} orderNumber
 * @param {string} merchantId
 * @param {string} merchantKey
 * @returns {Promise<object|null>}
 */
async function queryCieloSalesByMerchantOrderId(orderNumber, merchantId, merchantKey) {
    if (!orderNumber || !isValidUuid(merchantId) || !merchantKey) {
        return null;
    }

    try {
        const url = `${CIELO_QUERY_BASE_URL}/1/sales?merchantOrderId=${encodeURIComponent(orderNumber)}`;
        const response = await axios.get(url, {
            headers: {
                MerchantId: merchantId.trim(),
                MerchantKey: merchantKey.trim(),
                Accept: 'application/json'
            },
            timeout: 10000
        });
        return response.data || null;
    } catch (err) {
        if (err.response && err.response.status === 404) {
            return null;
        }
        console.warn(`[Cielo Query] Falha ao consultar pedido ${orderNumber}:`, err.response?.status || err.message);
        return null;
    }
}

module.exports = {
    CIELO_CHECKOUT_ORDERS_URL,
    CIELO_QUERY_BASE_URL,
    PAYMENT_STATUS_MAP,
    isValidUuid,
    generateCieloOrderNumber,
    sanitizeCieloText,
    sanitizeSoftDescriptor,
    resolveCieloCredentials,
    buildCieloOrderPayload,
    createCieloCheckoutOrder,
    extractCieloPaymentDetails,
    queryCieloSalesByMerchantOrderId
};
