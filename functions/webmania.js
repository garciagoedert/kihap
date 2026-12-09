const axios = require('axios');
const admin = require('firebase-admin');
const nodemailer = require('nodemailer');

const WEBMANIA_NFE_BASE_URL = 'https://api.webmania.com.br';
const WEBMANIA_NFSE_BASE_URL = 'https://api.webmania.com.br';
const WEBMANIA_WEBHOOK_URL = 'https://us-central1-intranet-kihap.cloudfunctions.net/webmaniaWebhook';

const normalizeDigits = (val) => String(val ?? '').replace(/\D/g, '');
const normalizeCnpj = (val) => normalizeDigits(val).slice(0, 14);
const normalizeCpf = (val) => normalizeDigits(val).slice(0, 11);
const normalizeCep = (val) => normalizeDigits(val).slice(0, 8);

const normalizeFiscalSlug = (raw) => String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');

const maskLast4 = (str) => {
    const clean = String(str || '').trim();
    return clean ? clean.slice(-4) : '';
};

const formatCurrencyNumber = (cents) => (Math.max(0, Number(cents) || 0) / 100);
const formatMoneyStr = (cents) => formatCurrencyNumber(cents).toFixed(2);

/**
 * Normaliza configurações fiscais de um produto (com fallback para produtos legados).
 * @param {object} product
 * @returns {object}
 */
function resolveProductFiscalConfig(product = {}) {
    const ncm = normalizeDigits(product.ncm || '');
    const cest = normalizeDigits(product.cest || '');
    const explicitType = String(product.fiscalType || '').trim().toLowerCase();

    let fiscalType = 'none';
    if (explicitType === 'nfe' || explicitType === 'nfse' || explicitType === 'none') {
        fiscalType = explicitType;
    } else if (product.emitNfe === false) {
        fiscalType = 'none';
    } else if (ncm.length === 8) {
        fiscalType = 'nfe';
    }

    const rawIssRate = product.nfseIssRate;
    const parsedIssRate = (rawIssRate !== undefined && rawIssRate !== null && rawIssRate !== '')
        ? Number(rawIssRate)
        : null;

    return {
        fiscalType,
        fiscalAccountId: String(product.fiscalAccountId || 'default').trim() || 'default',
        ncm,
        origem: String(product.origem !== undefined && product.origem !== null ? product.origem : '0').trim() || '0',
        unidadeFiscal: String(product.unidadeFiscal || 'UN').trim().toUpperCase() || 'UN',
        cest,
        nfeTaxClass: String(product.nfeTaxClass || '').trim(),
        nfseServiceCode: String(product.nfseServiceCode || '').trim(),
        nfseCnae: normalizeDigits(product.nfseCnae || ''),
        nfseIssRate: Number.isFinite(parsedIssRate) ? parsedIssRate : null,
        nfseDescription: String(product.nfseDescription || '').trim()
    };
}

/**
 * Resolve conta fiscal Webmania + credenciais (suporte a conta padrão única e múltiplos CNPJs futuros).
 * @param {FirebaseFirestore.Firestore|null} db
 * @param {string} requestedId
 * @returns {Promise<object|null>}
 */
async function resolveFiscalAccount(db, requestedId = 'default') {
    const targetId = String(requestedId || 'default').trim() || 'default';

    const buildAccountResult = (accountId, accData = {}, secretData = {}) => {
        const nfeConsumerKey = String(secretData.nfeConsumerKey || '').trim();
        const nfeConsumerSecret = String(secretData.nfeConsumerSecret || '').trim();
        const nfeAccessToken = String(secretData.nfeAccessToken || '').trim();
        const nfeAccessTokenSecret = String(secretData.nfeAccessTokenSecret || '').trim();
        const nfseBearerToken = String(secretData.nfseBearerToken || '').trim();

        const hasNfeCredentials = Boolean(
            nfeConsumerKey && nfeConsumerSecret && nfeAccessToken && nfeAccessTokenSecret
        );
        const hasNfseCredentials = Boolean(nfseBearerToken);

        return {
            accountId,
            label: String(accData.label || accountId).trim(),
            cnpj: normalizeCnpj(accData.cnpj || ''),
            razaoSocial: String(accData.razaoSocial || accData.label || '').trim(),
            inscricaoMunicipal: String(accData.inscricaoMunicipal || '').trim(),
            environment: accData.environment === 'producao' ? 'producao' : 'homologacao',
            autoEmit: accData.autoEmit !== false,
            isDefault: Boolean(accData.isDefault),
            active: accData.active !== false,
            defaultNfeTaxClass: String(accData.defaultNfeTaxClass || '').trim(),
            defaultNfseServiceCode: String(accData.defaultNfseServiceCode || '').trim(),
            defaultNfseCnae: normalizeDigits(accData.defaultNfseCnae || ''),
            defaultNfseIssRate: (accData.defaultNfseIssRate !== undefined && accData.defaultNfseIssRate !== null && accData.defaultNfseIssRate !== '')
                ? Number(accData.defaultNfseIssRate)
                : null,
            hasNfeCredentials,
            hasNfseCredentials,
            nfeCredentials: {
                consumerKey: nfeConsumerKey,
                consumerSecret: nfeConsumerSecret,
                accessToken: nfeAccessToken,
                accessTokenSecret: nfeAccessTokenSecret
            },
            nfseBearerToken
        };
    };

    if (targetId === 'default') {
        if (db) {
            const defaultSnap = await db.collection('fiscalAccounts')
                .where('isDefault', '==', true)
                .limit(3)
                .get();

            const activeDefaultDoc = defaultSnap.docs.find((d) => (d.data() || {}).active !== false) || defaultSnap.docs[0];
            if (activeDefaultDoc) {
                const secretSnap = await db.collection('fiscalAccountSecrets').doc(activeDefaultDoc.id).get();
                return buildAccountResult(activeDefaultDoc.id, activeDefaultDoc.data(), secretSnap.exists ? secretSnap.data() : {});
            }

            const [fallbackAcc, fallbackSec] = await Promise.all([
                db.collection('fiscalAccounts').doc('kihap-store').get(),
                db.collection('fiscalAccountSecrets').doc('kihap-store').get()
            ]);
            if (fallbackAcc.exists) {
                return buildAccountResult('kihap-store', fallbackAcc.data(), fallbackSec.exists ? fallbackSec.data() : {});
            }
        }

        const envNfeKey = String(process.env.WEBMANIA_NFE_CONSUMER_KEY || '').trim();
        const envNfseToken = String(process.env.WEBMANIA_NFSE_BEARER_TOKEN || '').trim();
        if (envNfeKey || envNfseToken) {
            return buildAccountResult('env-default', {
                label: process.env.WEBMANIA_DEFAULT_LABEL || 'Kihap Matriz',
                cnpj: process.env.WEBMANIA_DEFAULT_CNPJ || '',
                razaoSocial: process.env.WEBMANIA_DEFAULT_RAZAO || '',
                inscricaoMunicipal: process.env.WEBMANIA_DEFAULT_IM || '',
                environment: process.env.WEBMANIA_ENV === 'producao' ? 'producao' : 'homologacao',
                autoEmit: process.env.WEBMANIA_AUTO_EMIT !== 'false',
                defaultNfeTaxClass: process.env.WEBMANIA_DEFAULT_TAX_CLASS || '',
                defaultNfseServiceCode: process.env.WEBMANIA_DEFAULT_SERVICE_CODE || '',
                defaultNfseCnae: process.env.WEBMANIA_DEFAULT_CNAE || '',
                defaultNfseIssRate: process.env.WEBMANIA_DEFAULT_ISS_RATE || null,
                isDefault: true,
                active: true
            }, {
                nfeConsumerKey: envNfeKey,
                nfeConsumerSecret: process.env.WEBMANIA_NFE_CONSUMER_SECRET || '',
                nfeAccessToken: process.env.WEBMANIA_NFE_ACCESS_TOKEN || '',
                nfeAccessTokenSecret: process.env.WEBMANIA_NFE_ACCESS_TOKEN_SECRET || '',
                nfseBearerToken: envNfseToken
            });
        }

        return null;
    }

    if (!db) return null;

    const [accSnap, secretSnap] = await Promise.all([
        db.collection('fiscalAccounts').doc(targetId).get(),
        db.collection('fiscalAccountSecrets').doc(targetId).get()
    ]);

    if (!accSnap.exists) return null;
    return buildAccountResult(targetId, accSnap.data(), secretSnap.exists ? secretSnap.data() : {});
}

/**
 * Agrupa vendas pagas por `(fiscalAccountId, fiscalType)` ignorando itens sem emissão ou gratuitos.
 * @param {Array<{sale: object, product: object}>} entries
 */
function groupSalesForFiscal(entries = []) {
    const groups = new Map();

    for (const entry of entries) {
        const sale = entry?.sale || {};
        const product = entry?.product || {};
        const fiscalCfg = resolveProductFiscalConfig(product);

        if (fiscalCfg.fiscalType === 'none') continue;
        if ((Number(sale.amountTotal) || 0) <= 0) continue;

        const key = `${fiscalCfg.fiscalAccountId}::${fiscalCfg.fiscalType}`;
        if (!groups.has(key)) {
            groups.set(key, {
                key,
                fiscalAccountId: fiscalCfg.fiscalAccountId,
                fiscalType: fiscalCfg.fiscalType,
                items: []
            });
        }
        groups.get(key).items.push({ sale, product, fiscalCfg });
    }

    return Array.from(groups.values());
}

function buildInvoiceId(orderGroupKey, fiscalAccountId, fiscalType) {
    const safeOrder = normalizeFiscalSlug(orderGroupKey) || 'venda';
    const safeAcc = normalizeFiscalSlug(fiscalAccountId) || 'default';
    return `${safeOrder}__${safeAcc}__${fiscalType}`;
}

function extractAddressObject(sale = {}) {
    const raw = (sale.userAddress && typeof sale.userAddress === 'object') ? sale.userAddress : {};
    return {
        cep: normalizeCep(raw.cep || sale.cep || ''),
        logradouro: String(raw.logradouro || raw.endereco || raw.street || '').trim(),
        numero: String(raw.numero || raw.number || '').trim(),
        complemento: String(raw.complemento || raw.complement || '').trim(),
        bairro: String(raw.bairro || raw.neighborhood || '').trim(),
        cidade: String(raw.cidade || raw.city || '').trim(),
        estado: String(raw.estado || raw.uf || raw.state || '').trim().toUpperCase().slice(0, 2)
    };
}

function validateAddressForNfe(address = {}) {
    if (normalizeCep(address.cep).length !== 8) return 'CEP inválido ou não informado para emissão de NF-e.';
    if (!address.logradouro) return 'Logradouro (rua/avenida) não informado para emissão de NF-e.';
    if (!address.numero) return 'Número do endereço não informado para emissão de NF-e.';
    if (!address.bairro) return 'Bairro não informado para emissão de NF-e.';
    if (!address.cidade) return 'Cidade não informada para emissão de NF-e.';
    if (!address.estado || address.estado.length !== 2) return 'UF (estado) inválida ou não informada para emissão de NF-e.';
    return null;
}

/**
 * Monta payload oficial WebmaniaBR para NF-e v1 (/1/nfe/emissao/).
 */
function buildNfePayload({ account, items, buyer, address, orderId, webhookUrl = WEBMANIA_WEBHOOK_URL }) {
    const totalCents = items.reduce((sum, it) => sum + Math.max(0, Number(it.sale?.amountTotal) || 0), 0);

    const produtos = items.map(({ sale, product, fiscalCfg }) => {
        const itemCents = Math.max(0, Number(sale?.amountTotal) || 0);
        const qty = Math.max(1, parseInt(sale?.quantity, 10) || 1);
        const unitPriceCents = Math.round(itemCents / qty);
        const taxClass = fiscalCfg.nfeTaxClass || account.defaultNfeTaxClass || '';

        const prodPayload = {
            nome: String(sale?.productName || product?.name || 'Produto Kihap').trim().slice(0, 120),
            codigo: String(product?.sku || sale?.productId || 'KIHAP').trim().slice(0, 60),
            ncm: fiscalCfg.ncm,
            quantidade: qty,
            unidade: fiscalCfg.unidadeFiscal || 'UN',
            origem: Number.parseInt(fiscalCfg.origem, 10) || 0,
            subtotal: formatMoneyStr(unitPriceCents),
            total: formatMoneyStr(itemCents),
            classe_imposto: taxClass
        };
        if (fiscalCfg.cest) {
            prodPayload.cest = fiscalCfg.cest;
        }
        return prodPayload;
    });

    const cliente = {
        cpf: normalizeCpf(buyer.cpf),
        nome_completo: String(buyer.name || 'Cliente Kihap').trim(),
        endereco: address.logradouro,
        complemento: address.complemento || '',
        numero: address.numero,
        bairro: address.bairro,
        cidade: address.cidade,
        uf: address.estado,
        cep: normalizeCep(address.cep),
        telefone: normalizeDigits(buyer.phone || ''),
        email: String(buyer.email || '').trim()
    };

    const paymentCode = buyer.paymentMethod === 'pix' ? 17 : 3;

    return {
        ID: String(orderId),
        url_notificacao: webhookUrl,
        operacao: 1,
        natureza_operacao: 'Venda de mercadoria',
        modelo: 1,
        finalidade: 1,
        ambiente: account.environment === 'producao' ? 1 : 2,
        cliente,
        produtos,
        pedido: {
            pagamento: 0,
            presenca: 2,
            modalidade_frete: 9,
            frete: '0.00',
            desconto: '0.00',
            total: formatMoneyStr(totalCents),
            forma_pagamento: paymentCode
        }
    };
}

/**
 * Monta payload oficial WebmaniaBR para NFS-e v2 (/2/nfse/emissao).
 */
function buildNfsePayload({ account, items, buyer, address, orderId, webhookUrl = WEBMANIA_WEBHOOK_URL }) {
    const firstCfg = items[0]?.fiscalCfg || {};
    const totalCents = items.reduce((sum, it) => sum + Math.max(0, Number(it.sale?.amountTotal) || 0), 0);

    const serviceCode = firstCfg.nfseServiceCode || account.defaultNfseServiceCode || '';
    const cnae = firstCfg.nfseCnae || account.defaultNfseCnae || '';
    const issRate = (firstCfg.nfseIssRate !== null && firstCfg.nfseIssRate !== undefined)
        ? firstCfg.nfseIssRate
        : account.defaultNfseIssRate;

    const descriptions = items.map(({ sale, product, fiscalCfg }) => {
        if (fiscalCfg.nfseDescription) return fiscalCfg.nfseDescription;
        const name = sale?.productName || product?.name || 'Serviço Kihap';
        const participant = (sale?.userName && sale.userName !== buyer.name) ? ` (${sale.userName})` : '';
        return `${name}${participant}`;
    });

    const tomador = {
        cpf: normalizeCpf(buyer.cpf),
        nome_completo: String(buyer.name || 'Cliente Kihap').trim(),
        email: String(buyer.email || '').trim(),
        telefone: normalizeDigits(buyer.phone || '')
    };

    if (address.logradouro && address.cidade && address.estado) {
        tomador.endereco = {
            logradouro: address.logradouro,
            numero: address.numero || 'S/N',
            complemento: address.complemento || '',
            bairro: address.bairro || 'Centro',
            cidade: address.cidade,
            uf: address.estado,
            cep: normalizeCep(address.cep)
        };
    }

    const servico = {
        codigo_servico: serviceCode,
        descricao: descriptions.join(' | ').slice(0, 1500),
        valor_servico: Number(formatMoneyStr(totalCents))
    };
    if (cnae) servico.cnae = cnae;

    const payload = {
        ambiente: account.environment === 'producao' ? 1 : 2,
        referencia: String(orderId),
        url_notificacao: webhookUrl,
        prestador: {
            cnpj: account.cnpj,
            inscricao_municipal: account.inscricaoMunicipal || ''
        },
        tomador,
        servico
    };

    if (Number.isFinite(issRate)) {
        payload.impostos = {
            iss: {
                retido: false,
                aliquota: issRate
            }
        };
    }

    return payload;
}

function buildNfeHeaders(account) {
    return {
        'X-Consumer-Key': account.nfeCredentials.consumerKey,
        'X-Consumer-Secret': account.nfeCredentials.consumerSecret,
        'X-Access-Token': account.nfeCredentials.accessToken,
        'X-Access-Token-Secret': account.nfeCredentials.accessTokenSecret,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
    };
}

function buildNfseHeaders(account) {
    return {
        'Authorization': `Bearer ${account.nfseBearerToken}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
    };
}

function mapWebmaniaResponseStatus(rawStatus, fiscalType) {
    const normalized = String(rawStatus || '').trim().toLowerCase();
    if (!normalized) return 'processing';
    if (['aprovado', 'aprovada', 'emitida', 'emitido', 'autorizada', 'autorizado'].includes(normalized)) {
        return 'approved';
    }
    if (['cancelado', 'cancelada'].includes(normalized)) {
        return 'canceled';
    }
    if (['reprovado', 'reprovada', 'denegado', 'erro', 'rejeitada', 'rejeitado'].includes(normalized)) {
        return 'rejected';
    }
    if (['processando', 'em_processamento', 'contingencia', 'aguardando'].includes(normalized)) {
        return 'processing';
    }
    return fiscalType === 'nfse' ? 'processing' : 'rejected';
}

function extractWebmaniaFields(data = {}, fiscalType = 'nfe') {
    const log = data.log && typeof data.log === 'object' ? data.log : {};
    const status = mapWebmaniaResponseStatus(data.status || log.status, fiscalType);
    const errorMessage = data.error || data.motivo || log.xMotivo || (Array.isArray(data.erros) ? data.erros.join('; ') : '') || null;

    return {
        status,
        rawStatus: String(data.status || log.status || ''),
        uuid: String(data.uuid || data.id || '').trim() || null,
        chave: String(data.chave || log.chave || '').trim() || null,
        numero: String(data.nfe || data.nfse || data.numero || log.nNF || '').trim() || null,
        serie: String(data.serie || log.serie || '').trim() || null,
        danfeUrl: String(data.danfe || data.pdf || data.link_pdf || '').trim() || null,
        xmlUrl: String(data.xml || data.link_xml || '').trim() || null,
        errorMessage: status === 'rejected' ? (errorMessage || 'Nota rejeitada pela SEFAZ / Prefeitura.') : null,
        rawResponse: data
    };
}

/**
 * Envia e-mail com DANFE/PDF e XML da nota aprovada para o comprador.
 */
async function sendFiscalDocumentEmail(db, invoiceDoc, buyerEmail, buyerName) {
    if (!buyerEmail || invoiceDoc.emailSent) return false;
    const gmailEmail = process.env.GMAIL_EMAIL;
    const gmailPassword = process.env.GMAIL_APP_PASSWORD;
    if (!gmailEmail || !gmailPassword) return false;

    try {
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: { user: gmailEmail, pass: gmailPassword }
        });

        const docLabel = invoiceDoc.fiscalType === 'nfse' ? 'NFS-e (Nota Fiscal de Serviço)' : 'NF-e (Nota Fiscal Eletrônica)';
        const numeroStr = invoiceDoc.numero ? `Nº ${invoiceDoc.numero}` : '';

        const linksHtml = [
            invoiceDoc.danfeUrl
                ? `<a href="${invoiceDoc.danfeUrl}" style="display:inline-block;padding:12px 22px;background:#FF9800;color:#111111;font-weight:800;border-radius:10px;text-decoration:none;margin-right:8px;">Visualizar PDF / DANFE</a>`
                : '',
            invoiceDoc.xmlUrl
                ? `<a href="${invoiceDoc.xmlUrl}" style="display:inline-block;padding:12px 22px;background:#111111;color:#FFFFFF;font-weight:700;border-radius:10px;text-decoration:none;">Baixar XML</a>`
                : ''
        ].filter(Boolean).join('');

        await transporter.sendMail({
            from: `"Kihap Store" <${gmailEmail}>`,
            to: buyerEmail,
            subject: `Sua Nota Fiscal Kihap está disponível (${docLabel} ${numeroStr})`.trim(),
            html: `
                <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;background:#F8F7F4;color:#111111;border-radius:16px;border:1px solid #D6D0C6;">
                    <h2 style="margin:0 0 12px;color:#111111;">Olá, ${buyerName || 'Aluno Kihap'}!</h2>
                    <p style="color:#4A453E;line-height:1.6;">A sua <strong>${docLabel}</strong> referente à compra na <strong>Kihap Store</strong> foi emitida com sucesso.</p>
                    ${invoiceDoc.numero ? `<p style="margin:8px 0;"><strong>Número:</strong> ${invoiceDoc.numero}${invoiceDoc.serie ? ` • Série ${invoiceDoc.serie}` : ''}</p>` : ''}
                    ${invoiceDoc.chave ? `<p style="margin:8px 0;font-size:12px;color:#4A453E;word-break:break-all;"><strong>Chave de Acesso:</strong> ${invoiceDoc.chave}</p>` : ''}
                    <div style="margin-top:20px;">${linksHtml}</div>
                </div>
            `
        });

        await db.collection('fiscalInvoices').doc(invoiceDoc.id).update({
            emailSent: true,
            emailSentAt: admin.firestore.FieldValue.serverTimestamp()
        });
        return true;
    } catch (err) {
        console.error('[Webmania] Erro ao enviar e-mail da nota fiscal:', err.message);
        return false;
    }
}

async function mirrorFiscalSummaryToSales(db, saleIds, summary) {
    if (!Array.isArray(saleIds) || saleIds.length === 0) return;
    const batch = db.batch();
    for (const sid of saleIds) {
        batch.update(db.collection('inscricoesFaixaPreta').doc(sid), {
            fiscal: summary
        });
    }
    await batch.commit();
}

async function loadSiblingPaidSales(db, primarySaleId, primarySale) {
    const groupQueries = [];
    if (primarySale.checkoutGroupId) {
        groupQueries.push(db.collection('inscricoesFaixaPreta').where('checkoutGroupId', '==', primarySale.checkoutGroupId).get());
    } else if (primarySale.cieloOrderNumber) {
        groupQueries.push(db.collection('inscricoesFaixaPreta').where('cieloOrderNumber', '==', primarySale.cieloOrderNumber).get());
    } else if (primarySale.pagarmeOrderId) {
        groupQueries.push(db.collection('inscricoesFaixaPreta').where('pagarmeOrderId', '==', primarySale.pagarmeOrderId).get());
    } else if (primarySale.mercadoPagoPaymentId) {
        groupQueries.push(db.collection('inscricoesFaixaPreta').where('mercadoPagoPaymentId', '==', primarySale.mercadoPagoPaymentId).get());
    } else if (primarySale.checkoutSessionId) {
        groupQueries.push(db.collection('inscricoesFaixaPreta').where('checkoutSessionId', '==', primarySale.checkoutSessionId).get());
    }

    if (groupQueries.length === 0) {
        return {
            orderKey: primarySaleId,
            sales: [{ id: primarySaleId, ...primarySale }]
        };
    }

    const snap = await groupQueries[0];
    const paidSiblings = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() || {}) }))
        .filter((s) => s.paymentStatus === 'paid');

    const sales = paidSiblings.length > 0 ? paidSiblings : [{ id: primarySaleId, ...primarySale }];
    const orderKey = primarySale.checkoutGroupId
        || primarySale.cieloOrderNumber
        || primarySale.pagarmeOrderId
        || primarySale.mercadoPagoPaymentId
        || primarySale.checkoutSessionId
        || primarySaleId;

    return { orderKey, sales };
}

/**
 * Emite NF-e / NFS-e para uma venda paga (agrupando irmãos do mesmo carrinho por emissor + tipo).
 */
async function emitFiscalForSale({ db, saleId, force = false, triggeredBy = 'auto' }) {
    const primarySnap = await db.collection('inscricoesFaixaPreta').doc(saleId).get();
    if (!primarySnap.exists) {
        throw new Error('Venda não encontrada.');
    }

    const primarySale = primarySnap.data() || {};
    if (primarySale.paymentStatus !== 'paid') {
        return { skipped: true, reason: 'sale_not_paid' };
    }

    const { orderKey, sales } = await loadSiblingPaidSales(db, saleId, primarySale);

    const uniqueProductIds = [...new Set(sales.map((s) => s.productId).filter(Boolean))];
    const productMap = new Map();
    if (uniqueProductIds.length > 0) {
        const productRefs = uniqueProductIds.map((pid) => db.collection('products').doc(pid));
        const productSnaps = await db.getAll(...productRefs);
        productSnaps.forEach((ps) => {
            if (ps.exists) productMap.set(ps.id, { id: ps.id, ...(ps.data() || {}) });
        });
    }

    const entries = sales.map((s) => ({
        sale: s,
        product: productMap.get(s.productId) || {}
    }));

    const groups = groupSalesForFiscal(entries);
    if (groups.length === 0) {
        return { skipped: true, reason: 'no_fiscal_items' };
    }

    const buyerSource = sales.find((s) => s.payerName || s.userCpf || s.userAddress) || primarySale;
    const buyer = {
        name: buyerSource.payerName || buyerSource.userName || '',
        email: buyerSource.userEmail || '',
        phone: buyerSource.userPhone || '',
        cpf: normalizeCpf(buyerSource.userCpf || ''),
        paymentMethod: buyerSource.paymentMethod || ''
    };
    const address = extractAddressObject(buyerSource);

    const results = [];

    for (const group of groups) {
        const saleIds = group.items.map((it) => it.sale.id);
        const invoiceId = buildInvoiceId(orderKey, group.fiscalAccountId, group.fiscalType);
        const invoiceRef = db.collection('fiscalInvoices').doc(invoiceId);
        const account = await resolveFiscalAccount(db, group.fiscalAccountId);

        const hasCreds = group.fiscalType === 'nfse'
            ? Boolean(account?.hasNfseCredentials)
            : Boolean(account?.hasNfeCredentials);

        if (!account || account.active === false || !hasCreds) {
            const awaitingSummary = {
                invoiceId,
                status: 'awaiting_config',
                type: group.fiscalType,
                fiscalAccountId: group.fiscalAccountId,
                environment: account?.environment || 'homologacao',
                errorMessage: 'Conta Webmania ou credenciais ainda não configuradas na Intranet.',
                updatedAt: new Date().toISOString()
            };
            await mirrorFiscalSummaryToSales(db, saleIds, awaitingSummary);
            results.push({ invoiceId, ...awaitingSummary });
            continue;
        }

        if (!force && !account.autoEmit) {
            const manualPending = {
                invoiceId,
                status: 'pending_manual',
                type: group.fiscalType,
                fiscalAccountId: account.accountId,
                environment: account.environment,
                errorMessage: null,
                updatedAt: new Date().toISOString()
            };
            await mirrorFiscalSummaryToSales(db, saleIds, manualPending);
            results.push({ invoiceId, ...manualPending });
            continue;
        }

        const lockResult = await db.runTransaction(async (tx) => {
            const invSnap = await tx.get(invoiceRef);
            if (invSnap.exists) {
                const existing = invSnap.data() || {};
                if (existing.status === 'approved') {
                    return { skip: true, existing };
                }
                if (existing.status === 'processing' && !force) {
                    return { skip: true, existing };
                }
            }

            tx.set(invoiceRef, {
                invoiceId,
                orderKey,
                saleIds,
                fiscalType: group.fiscalType,
                fiscalAccountId: account.accountId,
                environment: account.environment,
                status: 'processing',
                triggeredBy,
                buyerName: buyer.name,
                buyerEmail: buyer.email,
                buyerCpf: buyer.cpf,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                createdAt: invSnap.exists ? (invSnap.data().createdAt || admin.firestore.FieldValue.serverTimestamp()) : admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            return { skip: false };
        });

        if (lockResult.skip) {
            results.push({ invoiceId, skipped: true, status: lockResult.existing.status });
            continue;
        }

        // Validações pré-emissão (CPF, Endereço, NCM/Classe ou Código Serviço)
        let validationError = null;
        if (buyer.cpf.length !== 11) {
            validationError = 'CPF do responsável inválido ou ausente (11 dígitos obrigatórios).';
        } else if (group.fiscalType === 'nfe') {
            validationError = validateAddressForNfe(address);
            if (!validationError) {
                for (const it of group.items) {
                    if (it.fiscalCfg.ncm.length !== 8) {
                        validationError = `Produto "${it.sale.productName || it.product.name}" sem código NCM de 8 dígitos.`;
                        break;
                    }
                    if (!(it.fiscalCfg.nfeTaxClass || account.defaultNfeTaxClass)) {
                        validationError = 'Classe de Imposto (REF) não configurada para emissão de NF-e.';
                        break;
                    }
                }
            }
        } else if (group.fiscalType === 'nfse') {
            if (!account.cnpj || account.cnpj.length !== 14) {
                validationError = 'CNPJ do prestador não configurado na conta Webmania.';
            } else {
                const serviceCode = group.items[0]?.fiscalCfg?.nfseServiceCode || account.defaultNfseServiceCode;
                if (!serviceCode) {
                    validationError = 'Código de Serviço Municipal (LC 116) não configurado para NFS-e.';
                }
            }
        }

        if (validationError) {
            await invoiceRef.set({
                status: 'validation_error',
                errorMessage: validationError,
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            await mirrorFiscalSummaryToSales(db, saleIds, {
                invoiceId,
                status: 'validation_error',
                type: group.fiscalType,
                fiscalAccountId: account.accountId,
                environment: account.environment,
                errorMessage: validationError,
                updatedAt: new Date().toISOString()
            });

            results.push({ invoiceId, status: 'validation_error', errorMessage: validationError });
            continue;
        }

        try {
            let apiResponse;
            let requestPayload;
            if (group.fiscalType === 'nfe') {
                requestPayload = buildNfePayload({ account, items: group.items, buyer, address, orderId: invoiceId });
                apiResponse = await axios.post(`${WEBMANIA_NFE_BASE_URL}/1/nfe/emissao/`, requestPayload, {
                    headers: buildNfeHeaders(account),
                    timeout: 25000
                });
            } else {
                requestPayload = buildNfsePayload({ account, items: group.items, buyer, address, orderId: invoiceId });
                apiResponse = await axios.post(`${WEBMANIA_NFSE_BASE_URL}/2/nfse/emissao`, requestPayload, {
                    headers: buildNfseHeaders(account),
                    timeout: 25000
                });
            }

            const parsed = extractWebmaniaFields(apiResponse.data || {}, group.fiscalType);
            const invoiceUpdate = {
                status: parsed.status,
                rawStatus: parsed.rawStatus,
                uuid: parsed.uuid,
                chave: parsed.chave,
                numero: parsed.numero,
                serie: parsed.serie,
                danfeUrl: parsed.danfeUrl,
                xmlUrl: parsed.xmlUrl,
                errorMessage: parsed.errorMessage,
                rawResponse: parsed.rawResponse,
                emittedAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            };

            await invoiceRef.set(invoiceUpdate, { merge: true });

            const saleSummary = {
                invoiceId,
                status: parsed.status,
                type: group.fiscalType,
                fiscalAccountId: account.accountId,
                environment: account.environment,
                uuid: parsed.uuid,
                chave: parsed.chave,
                numero: parsed.numero,
                serie: parsed.serie,
                danfeUrl: parsed.danfeUrl,
                xmlUrl: parsed.xmlUrl,
                errorMessage: parsed.errorMessage,
                updatedAt: new Date().toISOString()
            };
            await mirrorFiscalSummaryToSales(db, saleIds, saleSummary);

            if (parsed.status === 'approved') {
                await sendFiscalDocumentEmail(db, {
                    id: invoiceId,
                    fiscalType: group.fiscalType,
                    numero: parsed.numero,
                    serie: parsed.serie,
                    chave: parsed.chave,
                    danfeUrl: parsed.danfeUrl,
                    xmlUrl: parsed.xmlUrl,
                    emailSent: false
                }, buyer.email, buyer.name);
            }

            results.push(saleSummary);
        } catch (err) {
            const errMsg = err?.response?.data?.error || err?.response?.data?.message || err.message || 'Erro ao comunicar com Webmania.';
            console.error(`[Webmania] Erro ao emitir ${group.fiscalType.toUpperCase()} (${invoiceId}):`, errMsg);

            await invoiceRef.set({
                status: 'rejected',
                errorMessage: String(errMsg).slice(0, 500),
                rawErrorResponse: err?.response?.data || null,
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            const errorSummary = {
                invoiceId,
                status: 'rejected',
                type: group.fiscalType,
                fiscalAccountId: account.accountId,
                environment: account.environment,
                errorMessage: String(errMsg).slice(0, 500),
                updatedAt: new Date().toISOString()
            };
            await mirrorFiscalSummaryToSales(db, saleIds, errorSummary);
            results.push(errorSummary);
        }
    }

    return { skipped: false, results };
}

/**
 * Wrapper seguro chamado pelo trigger onSalePaid.
 */
async function handleSalePaidFiscal(db, saleId, saleData) {
    try {
        if (!saleData || saleData.paymentStatus !== 'paid') return;
        await emitFiscalForSale({ db, saleId, force: false, triggeredBy: 'auto' });
    } catch (err) {
        console.error(`[Webmania] Falha não-bloqueante em handleSalePaidFiscal(${saleId}):`, err.message);
    }
}

/**
 * Consulta status atualizado da nota diretamente na Webmania.
 */
async function consultInvoiceStatus({ db, invoiceId }) {
    const invRef = db.collection('fiscalInvoices').doc(invoiceId);
    const invSnap = await invRef.get();
    if (!invSnap.exists) {
        throw new Error('Registro de nota fiscal não encontrado.');
    }

    const inv = invSnap.data() || {};
    const account = await resolveFiscalAccount(db, inv.fiscalAccountId || 'default');
    if (!account) {
        throw new Error('Conta fiscal Webmania não encontrada.');
    }

    const fiscalType = inv.fiscalType || 'nfe';
    let apiRes;

    if (fiscalType === 'nfse') {
        if (!inv.uuid) throw new Error('UUID da NFS-e ausente para consulta.');
        apiRes = await axios.get(`${WEBMANIA_NFSE_BASE_URL}/2/nfse/consulta/${encodeURIComponent(inv.uuid)}`, {
            headers: buildNfseHeaders(account),
            timeout: 20000
        });
    } else {
        const queryParam = inv.uuid
            ? `uuid=${encodeURIComponent(inv.uuid)}`
            : (inv.chave ? `chave=${encodeURIComponent(inv.chave)}` : null);
        if (!queryParam) throw new Error('UUID ou chave de acesso ausente para consulta.');
        apiRes = await axios.get(`${WEBMANIA_NFE_BASE_URL}/1/nfe/consulta/?${queryParam}`, {
            headers: buildNfeHeaders(account),
            timeout: 20000
        });
    }

    const parsed = extractWebmaniaFields(apiRes.data || {}, fiscalType);
    await invRef.set({
        status: parsed.status,
        rawStatus: parsed.rawStatus,
        uuid: parsed.uuid || inv.uuid || null,
        chave: parsed.chave || inv.chave || null,
        numero: parsed.numero || inv.numero || null,
        serie: parsed.serie || inv.serie || null,
        danfeUrl: parsed.danfeUrl || inv.danfeUrl || null,
        xmlUrl: parsed.xmlUrl || inv.xmlUrl || null,
        errorMessage: parsed.errorMessage,
        rawResponse: parsed.rawResponse,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    const summary = {
        invoiceId,
        status: parsed.status,
        type: fiscalType,
        fiscalAccountId: account.accountId,
        environment: account.environment,
        uuid: parsed.uuid || inv.uuid || null,
        chave: parsed.chave || inv.chave || null,
        numero: parsed.numero || inv.numero || null,
        serie: parsed.serie || inv.serie || null,
        danfeUrl: parsed.danfeUrl || inv.danfeUrl || null,
        xmlUrl: parsed.xmlUrl || inv.xmlUrl || null,
        errorMessage: parsed.errorMessage,
        updatedAt: new Date().toISOString()
    };
    await mirrorFiscalSummaryToSales(db, inv.saleIds || [], summary);

    if (parsed.status === 'approved' && !inv.emailSent) {
        await sendFiscalDocumentEmail(db, {
            id: invoiceId,
            fiscalType,
            numero: summary.numero,
            serie: summary.serie,
            chave: summary.chave,
            danfeUrl: summary.danfeUrl,
            xmlUrl: summary.xmlUrl,
            emailSent: false
        }, inv.buyerEmail, inv.buyerName);
    }

    return summary;
}

/**
 * Cancela uma NF-e ou NFS-e autorizada na Webmania (justificativa mínima de 15 caracteres).
 */
async function cancelInvoice({ db, invoiceId, motivo, canceledBy }) {
    const reason = String(motivo || '').trim();
    if (reason.length < 15) {
        throw new Error('A justificativa de cancelamento exige no mínimo 15 caracteres (regra SEFAZ).');
    }

    const invRef = db.collection('fiscalInvoices').doc(invoiceId);
    const invSnap = await invRef.get();
    if (!invSnap.exists) {
        throw new Error('Nota fiscal não encontrada.');
    }

    const inv = invSnap.data() || {};
    if (inv.status === 'canceled') {
        throw new Error('Esta nota fiscal já está cancelada.');
    }

    const account = await resolveFiscalAccount(db, inv.fiscalAccountId || 'default');
    if (!account) {
        throw new Error('Conta fiscal Webmania não encontrada.');
    }

    const fiscalType = inv.fiscalType || 'nfe';
    if (!inv.chave && !inv.uuid) {
        throw new Error('Nota sem UUID ou chave de acesso para cancelamento.');
    }

    let apiRes;
    if (fiscalType === 'nfse') {
        apiRes = await axios.put(`${WEBMANIA_NFSE_BASE_URL}/2/nfse/cancelar`, {
            uuid: inv.uuid,
            motivo: reason
        }, { headers: buildNfseHeaders(account), timeout: 20000 });
    } else {
        apiRes = await axios.put(`${WEBMANIA_NFE_BASE_URL}/1/nfe/cancelar/`, {
            chave: inv.chave || undefined,
            uuid: inv.uuid || undefined,
            motivo: reason
        }, { headers: buildNfeHeaders(account), timeout: 20000 });
    }

    const resData = apiRes.data || {};
    const statusLower = String(resData.status || '').toLowerCase();
    if (statusLower === 'erro' || resData.error) {
        throw new Error(resData.error || resData.motivo || 'Falha ao cancelar nota fiscal na Webmania.');
    }

    await invRef.set({
        status: 'canceled',
        cancelReason: reason,
        canceledBy: canceledBy || null,
        canceledAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        rawCancelResponse: resData
    }, { merge: true });

    const summary = {
        invoiceId,
        status: 'canceled',
        type: fiscalType,
        fiscalAccountId: account.accountId,
        environment: account.environment,
        uuid: inv.uuid || null,
        chave: inv.chave || null,
        numero: inv.numero || null,
        serie: inv.serie || null,
        danfeUrl: inv.danfeUrl || null,
        xmlUrl: inv.xmlUrl || null,
        errorMessage: null,
        cancelReason: reason,
        updatedAt: new Date().toISOString()
    };
    await mirrorFiscalSummaryToSales(db, inv.saleIds || [], summary);

    return summary;
}

/**
 * Processa retorno assíncrono enviado pelo webhook da WebmaniaBR.
 */
async function processWebmaniaWebhook(db, body = {}) {
    const uuid = String(body.uuid || body.id || '').trim();
    const chave = String(body.chave || '').trim();
    const referencia = String(body.referencia || body.ID || '').trim();

    let invSnap = null;
    if (referencia) {
        const directSnap = await db.collection('fiscalInvoices').doc(referencia).get();
        if (directSnap.exists) invSnap = directSnap;
    }
    if (!invSnap && uuid) {
        const byUuid = await db.collection('fiscalInvoices').where('uuid', '==', uuid).limit(1).get();
        if (!byUuid.empty) invSnap = byUuid.docs[0];
    }
    if (!invSnap && chave) {
        const byChave = await db.collection('fiscalInvoices').where('chave', '==', chave).limit(1).get();
        if (!byChave.empty) invSnap = byChave.docs[0];
    }

    if (!invSnap) {
        return { matched: false };
    }

    const inv = invSnap.data() || {};
    const fiscalType = inv.fiscalType || 'nfe';
    const parsed = extractWebmaniaFields(body, fiscalType);

    await invSnap.ref.set({
        status: parsed.status,
        rawStatus: parsed.rawStatus,
        uuid: parsed.uuid || inv.uuid || null,
        chave: parsed.chave || inv.chave || null,
        numero: parsed.numero || inv.numero || null,
        serie: parsed.serie || inv.serie || null,
        danfeUrl: parsed.danfeUrl || inv.danfeUrl || null,
        xmlUrl: parsed.xmlUrl || inv.xmlUrl || null,
        errorMessage: parsed.errorMessage,
        rawWebhookResponse: body,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    const summary = {
        invoiceId: invSnap.id,
        status: parsed.status,
        type: fiscalType,
        fiscalAccountId: inv.fiscalAccountId || 'default',
        environment: inv.environment || 'homologacao',
        uuid: parsed.uuid || inv.uuid || null,
        chave: parsed.chave || inv.chave || null,
        numero: parsed.numero || inv.numero || null,
        serie: parsed.serie || inv.serie || null,
        danfeUrl: parsed.danfeUrl || inv.danfeUrl || null,
        xmlUrl: parsed.xmlUrl || inv.xmlUrl || null,
        errorMessage: parsed.errorMessage,
        updatedAt: new Date().toISOString()
    };
    await mirrorFiscalSummaryToSales(db, inv.saleIds || [], summary);

    if (parsed.status === 'approved' && !inv.emailSent) {
        await sendFiscalDocumentEmail(db, {
            id: invSnap.id,
            fiscalType,
            numero: summary.numero,
            serie: summary.serie,
            chave: summary.chave,
            danfeUrl: summary.danfeUrl,
            xmlUrl: summary.xmlUrl,
            emailSent: false
        }, inv.buyerEmail, inv.buyerName);
    }

    return { matched: true, invoiceId: invSnap.id, status: parsed.status };
}

/**
 * Salva ou atualiza uma conta fiscal Webmania (credenciais ficam isoladas em fiscalAccountSecrets).
 */
async function saveFiscalAccountHandler(db, data = {}, updatedBy = '') {
    const label = String(data.label || '').trim();
    if (label.length < 2 || label.length > 80) {
        throw new Error('Informe um apelido/nome válido para a conta fiscal (entre 2 e 80 caracteres).');
    }

    const slug = normalizeFiscalSlug(data.slug || label);
    if (!slug || slug === 'default') {
        throw new Error('Slug inválido para conta fiscal (não pode ser vazio ou "default").');
    }

    const cnpj = normalizeCnpj(data.cnpj || '');
    if (cnpj && cnpj.length !== 14) {
        throw new Error('CNPJ inválido. Informe os 14 dígitos do CNPJ.');
    }

    const accountRef = db.collection('fiscalAccounts').doc(slug);
    const secretRef = db.collection('fiscalAccountSecrets').doc(slug);
    const [existingAccSnap, existingSecSnap] = await Promise.all([accountRef.get(), secretRef.get()]);
    const existingAcc = existingAccSnap.exists ? (existingAccSnap.data() || {}) : {};
    const existingSec = existingSecSnap.exists ? (existingSecSnap.data() || {}) : {};

    const nfeConsumerKey = String(data.nfeConsumerKey || '').trim() || String(existingSec.nfeConsumerKey || '').trim();
    const nfeConsumerSecret = String(data.nfeConsumerSecret || '').trim() || String(existingSec.nfeConsumerSecret || '').trim();
    const nfeAccessToken = String(data.nfeAccessToken || '').trim() || String(existingSec.nfeAccessToken || '').trim();
    const nfeAccessTokenSecret = String(data.nfeAccessTokenSecret || '').trim() || String(existingSec.nfeAccessTokenSecret || '').trim();
    const nfseBearerToken = String(data.nfseBearerToken || '').trim() || String(existingSec.nfseBearerToken || '').trim();

    const hasNfeCredentials = Boolean(nfeConsumerKey && nfeConsumerSecret && nfeAccessToken && nfeAccessTokenSecret);
    const hasNfseCredentials = Boolean(nfseBearerToken);
    const isDefault = Boolean(data.isDefault);

    if (isDefault) {
        const currentDefaults = await db.collection('fiscalAccounts').where('isDefault', '==', true).get();
        if (!currentDefaults.empty) {
            const batch = db.batch();
            currentDefaults.docs.forEach((d) => {
                if (d.id !== slug) {
                    batch.update(d.ref, { isDefault: false });
                }
            });
            await batch.commit();
        }
    }

    const rawIss = data.defaultNfseIssRate;
    const defaultNfseIssRate = (rawIss !== undefined && rawIss !== null && rawIss !== '') ? Number(rawIss) : null;

    const accountPayload = {
        label,
        slug,
        cnpj,
        razaoSocial: String(data.razaoSocial || '').trim(),
        inscricaoMunicipal: String(data.inscricaoMunicipal || '').trim(),
        environment: data.environment === 'producao' ? 'producao' : 'homologacao',
        autoEmit: data.autoEmit !== false,
        isDefault,
        active: data.active === undefined ? true : Boolean(data.active),
        defaultNfeTaxClass: String(data.defaultNfeTaxClass || '').trim(),
        defaultNfseServiceCode: String(data.defaultNfseServiceCode || '').trim(),
        defaultNfseCnae: normalizeDigits(data.defaultNfseCnae || ''),
        defaultNfseIssRate: Number.isFinite(defaultNfseIssRate) ? defaultNfseIssRate : null,
        hasNfeCredentials,
        hasNfseCredentials,
        nfeKeyLast4: maskLast4(nfeConsumerKey) || existingAcc.nfeKeyLast4 || '',
        nfseTokenLast4: maskLast4(nfseBearerToken) || existingAcc.nfseTokenLast4 || '',
        updatedBy,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    if (!existingAccSnap.exists) {
        accountPayload.createdAt = admin.firestore.FieldValue.serverTimestamp();
    }

    await accountRef.set(accountPayload, { merge: true });

    const secretPayload = {
        updatedBy,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };
    if (String(data.nfeConsumerKey || '').trim()) secretPayload.nfeConsumerKey = String(data.nfeConsumerKey).trim();
    if (String(data.nfeConsumerSecret || '').trim()) secretPayload.nfeConsumerSecret = String(data.nfeConsumerSecret).trim();
    if (String(data.nfeAccessToken || '').trim()) secretPayload.nfeAccessToken = String(data.nfeAccessToken).trim();
    if (String(data.nfeAccessTokenSecret || '').trim()) secretPayload.nfeAccessTokenSecret = String(data.nfeAccessTokenSecret).trim();
    if (String(data.nfseBearerToken || '').trim()) secretPayload.nfseBearerToken = String(data.nfseBearerToken).trim();

    await secretRef.set(secretPayload, { merge: true });

    return {
        success: true,
        id: slug,
        label,
        hasNfeCredentials,
        hasNfseCredentials,
        message: existingAccSnap.exists
            ? `Conta fiscal "${label}" atualizada com sucesso!`
            : `Conta fiscal "${label}" cadastrada com sucesso!`
    };
}

async function deleteFiscalAccountHandler(db, data = {}) {
    const slug = normalizeFiscalSlug(data.slug || data.id || '');
    if (!slug || slug === 'default') {
        throw new Error('ID inválido para exclusão de conta fiscal.');
    }

    await Promise.all([
        db.collection('fiscalAccounts').doc(slug).delete(),
        db.collection('fiscalAccountSecrets').doc(slug).delete()
    ]);

    return { success: true, id: slug };
}

module.exports = {
    WEBMANIA_WEBHOOK_URL,
    normalizeDigits,
    normalizeCnpj,
    normalizeCpf,
    normalizeCep,
    normalizeFiscalSlug,
    resolveProductFiscalConfig,
    resolveFiscalAccount,
    groupSalesForFiscal,
    buildInvoiceId,
    extractAddressObject,
    validateAddressForNfe,
    buildNfePayload,
    buildNfsePayload,
    extractWebmaniaFields,
    emitFiscalForSale,
    handleSalePaidFiscal,
    consultInvoiceStatus,
    cancelInvoice,
    processWebmaniaWebhook,
    saveFiscalAccountHandler,
    deleteFiscalAccountHandler
};
