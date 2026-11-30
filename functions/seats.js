const admin = require('firebase-admin');

function hasExtraTicketModeFor(productData, loc) {
    return Boolean(
        productData && productData.hasSeatMap && (
            productData.hasExtraTicketPrice ||
            (productData.extraTicketPrice || 0) > 0 ||
            (loc && (loc.extraTicketPrice || 0) > 0) ||
            (!loc && productData.hasLocations && Array.isArray(productData.locations) && productData.locations.some(l => l && (l.extraTicketPrice || 0) > 0))
        )
    );
}

function getClosingRulesForProductLocation(productData, loc) {
    const hasExtra = hasExtraTicketModeFor(productData, loc);
    if (productData && productData.hasLocations && Array.isArray(productData.locations) && productData.locations.length > 0) {
        const registrationClosed = Boolean(loc && (loc.salesClosed === true || loc.registrationClosed === true));
        const seatsClosed = Boolean(loc && (loc.salesClosed === true || loc.seatsClosed === true));
        const fullyClosed = Boolean(
            loc && (
                loc.salesClosed === true ||
                (hasExtra ? (registrationClosed && seatsClosed) : (registrationClosed || seatsClosed))
            )
        );
        return { hasExtra, registrationClosed, seatsClosed, fullyClosed };
    }
    const registrationClosed = Boolean(productData && productData.hasSeatMap && productData.registrationClosed === true);
    const seatsClosed = Boolean(productData && productData.hasSeatMap && productData.seatsClosed === true);
    const fullyClosed = Boolean(
        productData && productData.hasSeatMap && (
            hasExtra ? (registrationClosed && seatsClosed) : (registrationClosed || seatsClosed)
        )
    );
    return { hasExtra, registrationClosed, seatsClosed, fullyClosed };
}

function validateProductItemClosingRules(productData, cartItem, forms) {
    if (!productData) return;
    const rawForms = Array.isArray(forms) ? forms : [];
    const hasRegistration = rawForms.length > 0
        ? rawForms.some(f => !f || (f.isExtraTicket !== true && f.isMultiSessionFree !== true))
        : !(cartItem && (cartItem.isExtraTicketOnly === true || cartItem.purchaseMode === 'extra_only'));
    const hasSeatsOrExtra = Boolean(
        (cartItem && (
            cartItem.isExtraTicketOnly === true ||
            cartItem.purchaseMode === 'extra_only' ||
            (Array.isArray(cartItem.seats) && cartItem.seats.length > 0)
        )) ||
        rawForms.some(f => f && (f.isExtraTicket === true || Boolean(f.seatId)))
    );

    if (productData.hasLocations && Array.isArray(productData.locations) && productData.locations.length > 0) {
        const normLoc = (s) => String(s || '').trim().toLowerCase();
        const candidateLocIds = new Set();
        const candidateLocNames = new Set();
        const candidateSessIds = new Set();

        if (cartItem && cartItem.locationId) candidateLocIds.add(cartItem.locationId);
        if (cartItem && cartItem.locationName) candidateLocNames.add(normLoc(cartItem.locationName));
        if (cartItem && cartItem.sessionId) candidateSessIds.add(cartItem.sessionId);

        for (const f of rawForms) {
            if (!f) continue;
            if (f.locationId) candidateLocIds.add(f.locationId);
            if (f.locationName) candidateLocNames.add(normLoc(f.locationName));
            if (f.sessionId) candidateSessIds.add(f.sessionId);
        }

        if (productData.locations.every(l => getClosingRulesForProductLocation(productData, l).fullyClosed)) {
            throw new Error(`As vendas para "${productData.name || 'este evento'}" foram encerradas.`);
        }

        const matchedLocs = productData.locations.filter(loc => {
            if (!loc) return false;
            const matchesId = Boolean(loc.id && candidateLocIds.has(loc.id));
            const matchesName = Boolean(loc.name && candidateLocNames.has(normLoc(loc.name)));
            const matchesSess = Array.isArray(loc.sessions) && loc.sessions.some(s => s && s.id && candidateSessIds.has(s.id));
            return matchesId || matchesName || matchesSess;
        });

        for (const loc of matchedLocs) {
            const rules = getClosingRulesForProductLocation(productData, loc);
            if (rules.fullyClosed) {
                throw new Error(`As vendas para "${loc.name || 'este local'}" foram encerradas.`);
            }
            if (hasRegistration && rules.registrationClosed) {
                throw new Error(`As inscrições para "${loc.name || 'este local'}" foram encerradas. Apenas ingressos/assentos extras estão disponíveis.`);
            }
            if (hasSeatsOrExtra && rules.seatsClosed) {
                throw new Error(`A venda de assentos/ingressos extras para "${loc.name || 'este local'}" foi encerrada.`);
            }
        }

        if (matchedLocs.length === 0) {
            if (hasRegistration && productData.locations.every(l => getClosingRulesForProductLocation(productData, l).registrationClosed)) {
                throw new Error(`As inscrições para "${productData.name || 'este evento'}" foram encerradas.`);
            }
            if (hasSeatsOrExtra && productData.locations.every(l => getClosingRulesForProductLocation(productData, l).seatsClosed)) {
                throw new Error(`A venda de assentos para "${productData.name || 'este evento'}" foi encerrada.`);
            }
        }
    } else if (productData.hasSeatMap) {
        const rules = getClosingRulesForProductLocation(productData, null);
        if (rules.fullyClosed) {
            throw new Error(`As vendas para "${productData.name || 'este evento'}" foram encerradas.`);
        }
        if (hasRegistration && rules.registrationClosed) {
            throw new Error(`As inscrições para "${productData.name || 'este evento'}" foram encerradas. Apenas ingressos/assentos extras estão disponíveis.`);
        }
        if (hasSeatsOrExtra && rules.seatsClosed) {
            throw new Error(`A venda de assentos/ingressos extras para "${productData.name || 'este evento'}" foi encerrada.`);
        }
    }
}

/**
 * Retorna referência ao documento de reservas de uma sessão específica de um produto.
 * Coleção: productSeatReservations
 * Documento: {productId}_{sessionId}
 */
function getSeatDocRef(productId, sessionId) {
    const db = admin.firestore();
    const docId = `${productId}_${sessionId || 'default'}`;
    return db.collection('productSeatReservations').doc(docId);
}

/**
 * Bloqueia temporariamente uma lista de assentos (15 minutos).
 */
async function lockSeatsHandler(req, res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(204).send('');
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const { productId, sessionId, locationId, seatIds, userIdentifier } = req.body;

    if (!productId || !seatIds || !Array.isArray(seatIds) || seatIds.length === 0 || !userIdentifier) {
        return res.status(400).json({ error: 'Parâmetros obrigatórios ausentes: productId, seatIds (array) e userIdentifier.' });
    }

    const db = admin.firestore();

    try {
        const productSnap = await db.collection('products').doc(productId).get();
        if (productSnap.exists) {
            const productData = productSnap.data();
            if (productData && productData.hasLocations && Array.isArray(productData.locations) && productData.locations.length > 0) {
                const matchedLoc = productData.locations.find(loc =>
                    loc && (
                        (locationId && loc.id === locationId) ||
                        (sessionId && Array.isArray(loc.sessions) && loc.sessions.some(s => s && s.id === sessionId))
                    )
                );
                const allFullyClosed = productData.locations.every(l => getClosingRulesForProductLocation(productData, l).fullyClosed);
                const isLocSeatsBlocked = (l) => {
                    const r = getClosingRulesForProductLocation(productData, l);
                    return r.fullyClosed || r.seatsClosed;
                };
                const allSeatsBlocked = productData.locations.every(isLocSeatsBlocked);
                const matchedRules = matchedLoc ? getClosingRulesForProductLocation(productData, matchedLoc) : null;

                if (allSeatsBlocked || (matchedLoc && isLocSeatsBlocked(matchedLoc))) {
                    const locLabel = (matchedLoc && matchedLoc.name) || productData.name || 'este local';
                    const isTotal = Boolean(allFullyClosed || (matchedRules && matchedRules.fullyClosed));
                    return res.status(400).json({
                        error: isTotal
                            ? `As vendas para "${locLabel}" foram encerradas.`
                            : `A venda de assentos para "${locLabel}" foi encerrada.`
                    });
                }
            } else if (productData && productData.hasSeatMap) {
                const rules = getClosingRulesForProductLocation(productData, null);
                if (rules.fullyClosed || rules.seatsClosed) {
                    const prodLabel = productData.name || 'este evento';
                    return res.status(400).json({
                        error: rules.fullyClosed
                            ? `As vendas para "${prodLabel}" foram encerradas.`
                            : `A venda de assentos para "${prodLabel}" foi encerrada.`
                    });
                }
            }
        }
    } catch (prodCheckErr) {
        console.warn('[lockSeatsHandler] Falha ao verificar status do local no produto:', prodCheckErr);
    }

    const docRef = getSeatDocRef(productId, sessionId);
    const lockDurationMs = 15 * 60 * 1000; // 15 minutos
    const now = Date.now();
    const expiresAt = now + lockDurationMs;

    try {
        const result = await db.runTransaction(async (transaction) => {
            const docSnap = await transaction.get(docRef);
            const currentData = docSnap.exists ? docSnap.data() : { seats: {} };
            const seats = currentData.seats || {};

            const conflicts = [];

            for (const seatId of seatIds) {
                const seat = seats[seatId];
                if (seat) {
                    // Já comprado definitivamente
                    if (seat.status === 'booked') {
                        conflicts.push({ seatId, reason: 'bought', message: `A cadeira ${seatId} já foi comprada.` });
                        continue;
                    }
                    // Bloqueado administrativamente
                    if (seat.status === 'disabled' || seat.status === 'blocked_admin') {
                        conflicts.push({ seatId, reason: 'disabled', message: `A cadeira ${seatId} está indisponível.` });
                        continue;
                    }
                    // Bloqueado por outro usuário e ainda não expirou
                    if (seat.status === 'locked' && seat.lockedUntil && seat.lockedUntil > now && seat.lockedBy !== userIdentifier) {
                        conflicts.push({ seatId, reason: 'locked', message: `A cadeira ${seatId} está reservada por outro cliente.` });
                        continue;
                    }
                }
            }

            if (conflicts.length > 0) {
                return { success: false, conflicts };
            }

            // Aplica o lock para cada cadeira
            for (const seatId of seatIds) {
                seats[seatId] = {
                    status: 'locked',
                    lockedUntil: expiresAt,
                    lockedBy: userIdentifier,
                    updatedAt: now
                };
            }

            transaction.set(docRef, {
                productId,
                sessionId: sessionId || 'default',
                seats,
                lastUpdated: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });

            return { success: true, expiresAt, lockedSeats: seatIds };
        });

        if (!result.success) {
            return res.status(409).json({
                error: 'Algumas cadeiras selecionadas não estão mais disponíveis.',
                conflicts: result.conflicts
            });
        }

        return res.status(200).json(result);
    } catch (err) {
        console.error('[lockSeatsHandler] Erro na transação de assentos:', err);
        return res.status(500).json({ error: 'Erro interno ao reservar cadeiras.' });
    }
}

/**
 * Libera cadeiras bloqueadas antes do tempo (se usuário desistir ou remover do carrinho).
 */
async function releaseSeatsHandler(req, res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(204).send('');
    }

    const { productId, sessionId, seatIds, userIdentifier } = req.body;

    if (!productId || !seatIds || !Array.isArray(seatIds) || seatIds.length === 0 || !userIdentifier) {
        return res.status(400).json({ error: 'Parâmetros obrigatórios ausentes: productId, seatIds e userIdentifier.' });
    }

    const db = admin.firestore();
    const docRef = getSeatDocRef(productId, sessionId);

    try {
        await db.runTransaction(async (transaction) => {
            const docSnap = await transaction.get(docRef);
            if (!docSnap.exists) return;

            const currentData = docSnap.data();
            const seats = currentData.seats || {};

            for (const seatId of seatIds) {
                const seat = seats[seatId];
                // Só libera se estiver bloqueado pelo próprio usuário (nunca remove assentos comprados)
                if (seat && seat.status === 'locked' && seat.lockedBy === userIdentifier) {
                    delete seats[seatId];
                }
            }

            transaction.set(docRef, {
                seats,
                lastUpdated: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
        });

        return res.status(200).json({ success: true, releasedSeats: seatIds });
    } catch (err) {
        console.error('[releaseSeatsHandler] Erro ao liberar assentos:', err);
        return res.status(500).json({ error: 'Erro ao liberar assentos.' });
    }
}

/**
 * Retorna status em tempo real dos assentos de uma sessão.
 */
async function getSeatsStatusHandler(req, res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(204).send('');
    }

    const productId = req.query.productId;
    const sessionId = req.query.sessionId || 'default';

    if (!productId) {
        return res.status(400).json({ error: 'productId é obrigatório.' });
    }

    try {
        const docRef = getSeatDocRef(productId, sessionId);
        const docSnap = await docRef.get();

        const now = Date.now();
        const responseSeats = {};

        if (docSnap.exists) {
            const data = docSnap.data();
            const seats = data.seats || {};

            for (const [seatId, info] of Object.entries(seats)) {
                if (info.status === 'booked') {
                    responseSeats[seatId] = {
                        status: 'booked',
                        buyerName: info.buyerName || null
                    };
                } else if (info.status === 'disabled' || info.status === 'blocked_admin') {
                    responseSeats[seatId] = {
                        status: 'disabled'
                    };
                } else if (info.status === 'locked') {
                    // Verifica se o lock expirou
                    if (info.lockedUntil && info.lockedUntil > now) {
                        responseSeats[seatId] = {
                            status: 'locked',
                            lockedUntil: info.lockedUntil,
                            lockedBy: info.lockedBy || null
                        };
                    }
                    // Se expirou, não envia como ocupado (fica available)
                }
            }
        }

        return res.status(200).json({
            productId,
            sessionId,
            seats: responseSeats,
            serverTime: now
        });
    } catch (err) {
        console.error('[getSeatsStatusHandler] Erro ao buscar status dos assentos:', err);
        return res.status(500).json({ error: 'Erro ao buscar status dos assentos.' });
    }
}

/**
 * Marca os assentos permanentemente como comprados após confirmação do pagamento.
 * Chamada internamente pelo webhook ou processamento de venda gratuita.
 */
async function bookSeatsForSale(productId, sessionId, seatIds, saleInfo) {
    if (!productId || !seatIds || !Array.isArray(seatIds) || seatIds.length === 0) {
        return;
    }

    const db = admin.firestore();
    const docRef = getSeatDocRef(productId, sessionId);

    try {
        await db.runTransaction(async (transaction) => {
            const docSnap = await transaction.get(docRef);
            const currentData = docSnap.exists ? docSnap.data() : { seats: {} };
            const seats = currentData.seats || {};

            for (const seatId of seatIds) {
                seats[seatId] = {
                    status: 'booked',
                    buyerName: saleInfo.buyerName || saleInfo.userName || 'Cliente Kihap',
                    buyerEmail: saleInfo.buyerEmail || saleInfo.userEmail || null,
                    buyerPhone: saleInfo.buyerPhone || saleInfo.userPhone || null,
                    saleId: saleInfo.saleId || null,
                    bookedAt: Date.now()
                };
            }

            transaction.set(docRef, {
                productId,
                sessionId: sessionId || 'default',
                seats,
                lastUpdated: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
        });

        console.log(`[bookSeatsForSale] Assentos ${seatIds.join(', ')} confirmados com sucesso para o produto ${productId} (sessão: ${sessionId})`);
    } catch (err) {
        console.error(`[bookSeatsForSale] Erro ao confirmar assentos para venda ${saleInfo.saleId}:`, err);
    }
}

/**
 * Ação administrativa para bloquear ou liberar assentos na Intranet.
 */
async function adminToggleSeatHandler(req, res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(204).send('');
    }

    const { productId, sessionId, seatId, action } = req.body; // action: 'block' | 'free'

    if (!productId || !seatId || !action) {
        return res.status(400).json({ error: 'Parâmetros obrigatórios: productId, seatId e action (block|free).' });
    }

    const db = admin.firestore();
    const docRef = getSeatDocRef(productId, sessionId);

    try {
        await db.runTransaction(async (transaction) => {
            const docSnap = await transaction.get(docRef);
            const currentData = docSnap.exists ? docSnap.data() : { seats: {} };
            const seats = currentData.seats || {};

            if (action === 'block') {
                seats[seatId] = {
                    status: 'disabled',
                    blockedAt: Date.now()
                };
            } else if (action === 'free') {
                delete seats[seatId];
            }

            transaction.set(docRef, {
                productId,
                sessionId: sessionId || 'default',
                seats,
                lastUpdated: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
        });

        return res.status(200).json({ success: true, seatId, action });
    } catch (err) {
        console.error('[adminToggleSeatHandler] Erro ao alternar status do assento:', err);
        return res.status(500).json({ error: 'Erro ao alternar status do assento.' });
    }
}

module.exports = {
    lockSeatsHandler,
    releaseSeatsHandler,
    getSeatsStatusHandler,
    bookSeatsForSale,
    adminToggleSeatHandler,
    getClosingRulesForProductLocation,
    validateProductItemClosingRules
};
