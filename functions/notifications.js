const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const axios = require('axios');

const db = admin.firestore();

const SCHEDULED_COLLECTION = 'scheduled_push_dispatches';
const VALID_TARGET_TYPES = new Set(['all', 'unit', 'student']);
const VALID_RECURRENCES = new Set(['once', 'daily', 'weekly', 'monthly']);

/**
 * Verifica se o usuário autenticado possui permissão para gerenciar disparos push.
 */
async function assertCanManagePush(context) {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Usuário não autenticado.');
    }

    if (context.auth.token?.admin === true || context.auth.token?.isAdmin === true) {
        return;
    }

    const userDoc = await db.collection('users').doc(context.auth.uid).get();
    if (userDoc.exists) {
        const u = userDoc.data() || {};
        const hasRole = [u.isAdmin, u.isMarketing, u.isAdministrativo, u.isInstructor].some(
            flag => flag === true || flag === 'true'
        );
        const hasPageAccess = Array.isArray(u.allowedPages) && u.allowedPages.includes('marketing.html');
        if (hasRole || hasPageAccess) {
            return;
        }
    }

    throw new functions.https.HttpsError('permission-denied', 'Sem permissão para gerenciar disparos push.');
}

/**
 * Normaliza e deduplica lista de unidades preservando a capitalização original.
 */
function normalizeUnitNamesList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const result = [];
    for (const item of rawList) {
        const trimmed = String(item || '').trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed || lower === 'all' || seen.has(lower)) continue;
        seen.add(lower);
        result.push(trimmed);
    }
    return result;
}

/**
 * Normaliza nome/slug de unidade removendo acentos, hifens, prefixos da rede e sufixos entre parênteses.
 */
function normalizeUnitCanonical(raw) {
    if (raw === null || raw === undefined) return '';
    let str = String(raw)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[-_/.,]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!str) return '';

    const withoutParens = str.replace(/\(([^)]*)\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (withoutParens) str = withoutParens;

    str = str
        .replace(/^(?:kihap|unidade|escola|atadf)\s+/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    return str;
}

/**
 * Extrai todos os possíveis identificadores/nomes de unidade presentes no documento do usuário.
 */
function extractUserUnitCandidates(user = {}) {
    if (!user || typeof user !== 'object') return [];
    const list = [];
    const pushVal = (val) => {
        if (val === null || val === undefined) return;
        const trimmed = String(val).trim();
        if (trimmed) list.push(trimmed);
    };

    pushVal(user.unidade);
    pushVal(user.unit);
    pushVal(user.unitName);
    pushVal(user.unitId);
    pushVal(user.unidadeId);
    pushVal(user.branchName);
    if (Array.isArray(user.unidades)) {
        user.unidades.forEach(pushVal);
    }

    return list;
}

/**
 * Retorna a unidade principal legível de um usuário para relatórios e métricas.
 */
function formatUserPrimaryUnit(user = {}) {
    return String(
        user?.unidade ||
        user?.unit ||
        user?.unitName ||
        user?.branchName ||
        user?.unitId ||
        user?.unidadeId ||
        'Sem Unidade'
    ).trim() || 'Sem Unidade';
}

/**
 * Verifica se a unidade de um aluno (string, array ou doc de usuário) corresponde às unidades selecionadas.
 */
function matchesSelectedUnits(userUnitOrUser, unitNames = [], unitName = '') {
    let rawTargets = [];
    if (Array.isArray(unitNames) && unitNames.length > 0) {
        rawTargets = unitNames;
    } else if (unitName && String(unitName).trim().toLowerCase() !== 'all') {
        rawTargets = String(unitName).split(',').map(s => s.trim()).filter(Boolean);
    }

    const normalizedTargets = rawTargets
        .map(u => normalizeUnitCanonical(u))
        .filter(u => u && u !== 'all');

    if (normalizedTargets.length === 0) {
        return true;
    }

    let candidates = [];
    if (typeof userUnitOrUser === 'string') {
        candidates = [userUnitOrUser];
    } else if (Array.isArray(userUnitOrUser)) {
        candidates = userUnitOrUser;
    } else if (userUnitOrUser && typeof userUnitOrUser === 'object') {
        candidates = extractUserUnitCandidates(userUnitOrUser);
    }

    const normalizedCandidates = candidates
        .map(c => normalizeUnitCanonical(c))
        .filter(Boolean);

    if (normalizedCandidates.length === 0) {
        return false;
    }

    return normalizedCandidates.some(cand => {
        const candCompact = cand.replace(/\s+/g, '');
        return normalizedTargets.some(target => {
            if (cand === target) return true;
            const targetCompact = target.replace(/\s+/g, '');
            if (candCompact === targetCompact) return true;
            const paddedCand = ` ${cand} `;
            const paddedTarget = ` ${target} `;
            return paddedCand.includes(paddedTarget) || paddedTarget.includes(paddedCand);
        });
    });
}

/**
 * Valida e normaliza o payload de envio imediato ou agendado.
 */
function normalizePushPayload(data = {}, { requireSchedule = false } = {}) {
    const title = String(data.title || '').trim();
    const body = String(data.body || '').trim();
    const targetType = String(data.targetType || 'all').trim();
    const studentId = targetType === 'student' ? String(data.studentId || '').trim() : '';
    const studentName = targetType === 'student' && data.studentName
        ? String(data.studentName).trim()
        : null;
    const url = String(data.url || '/(tabs)/notificacoes').trim() || '/(tabs)/notificacoes';
    const testMode = Boolean(data.testMode);

    if (!title) {
        throw new functions.https.HttpsError('invalid-argument', 'O título da notificação é obrigatório.');
    }
    if (title.length > 120) {
        throw new functions.https.HttpsError('invalid-argument', 'O título da notificação deve ter no máximo 120 caracteres.');
    }
    if (!body) {
        throw new functions.https.HttpsError('invalid-argument', 'A mensagem da notificação é obrigatória.');
    }
    if (body.length > 500) {
        throw new functions.https.HttpsError('invalid-argument', 'A mensagem da notificação deve ter no máximo 500 caracteres.');
    }
    if (!VALID_TARGET_TYPES.has(targetType)) {
        throw new functions.https.HttpsError('invalid-argument', 'Tipo de destinatário inválido.');
    }
    if (targetType === 'student' && !studentId) {
        throw new functions.https.HttpsError('invalid-argument', 'ID do aluno é obrigatório.');
    }

    let unitNames = [];
    let unitName = '';
    if (targetType === 'unit') {
        const deduped = normalizeUnitNamesList(data.unitNames);
        const rawUnitName = typeof data.unitName === 'string' ? data.unitName.trim() : '';
        if (deduped.length > 0) {
            unitNames = deduped;
            unitName = deduped.join(', ');
        } else if (rawUnitName) {
            if (rawUnitName.toLowerCase() === 'all') {
                unitNames = [];
                unitName = 'all';
            } else {
                unitNames = [rawUnitName];
                unitName = rawUnitName;
            }
        } else {
            throw new functions.https.HttpsError('invalid-argument', 'Selecione pelo menos uma unidade.');
        }
    }

    const basePayload = {
        title,
        body,
        targetType,
        unitName,
        unitNames,
        studentId,
        studentName,
        url,
        testMode
    };

    if (!requireSchedule) {
        return basePayload;
    }

    const recurrence = String(data.recurrence || 'once').trim();
    if (!VALID_RECURRENCES.has(recurrence)) {
        throw new functions.https.HttpsError('invalid-argument', 'Recorrência de agendamento inválida.');
    }

    const scheduledDate = data.scheduledForIso ? new Date(data.scheduledForIso) : null;
    if (!scheduledDate || Number.isNaN(scheduledDate.getTime())) {
        throw new functions.https.HttpsError('invalid-argument', 'Data e hora do agendamento inválidas.');
    }
    if (scheduledDate.getTime() <= Date.now() + 30000) {
        throw new functions.https.HttpsError(
            'invalid-argument',
            'A data e hora do agendamento devem estar no futuro (pelo menos 1 minuto à frente).'
        );
    }

    const rawOffset = Number(data.utcOffsetMinutes);
    const utcOffsetMinutes = Number.isFinite(rawOffset)
        ? Math.max(-720, Math.min(840, Math.trunc(rawOffset)))
        : -180;
    const anchorDayOfMonth = new Date(scheduledDate.getTime() + utcOffsetMinutes * 60000).getUTCDate();
    const timezone = String(data.timezone || 'America/Sao_Paulo').trim() || 'America/Sao_Paulo';

    return {
        ...basePayload,
        recurrence,
        scheduledDate,
        scheduledForIso: scheduledDate.toISOString(),
        utcOffsetMinutes,
        anchorDayOfMonth,
        timezone
    };
}

/**
 * Calcula a próxima ocorrência futura preservando o horário local e o dia-âncora mensal.
 */
function computeNextOccurrence(
    currentDate,
    recurrence,
    utcOffsetMinutes = -180,
    anchorDayOfMonth = null,
    nowMs = Date.now()
) {
    if (!currentDate || Number.isNaN(currentDate.getTime())) {
        return null;
    }
    if (!recurrence || recurrence === 'once' || !VALID_RECURRENCES.has(recurrence)) {
        return null;
    }

    const offset = Number.isFinite(Number(utcOffsetMinutes))
        ? Math.max(-720, Math.min(840, Math.trunc(Number(utcOffsetMinutes))))
        : -180;
    const offsetMs = offset * 60000;

    const localStart = new Date(currentDate.getTime() + offsetMs);
    let year = localStart.getUTCFullYear();
    let month = localStart.getUTCMonth();
    let day = localStart.getUTCDate();
    const hour = localStart.getUTCHours();
    const minute = localStart.getUTCMinutes();
    const second = localStart.getUTCSeconds();

    const parsedAnchor = Number(anchorDayOfMonth);
    const anchorDay = Number.isFinite(parsedAnchor) && parsedAnchor >= 1
        ? Math.min(31, Math.trunc(parsedAnchor))
        : day;

    for (let i = 0; i < 1000; i++) {
        let nextLocalMs;
        if (recurrence === 'daily') {
            day += 1;
            nextLocalMs = Date.UTC(year, month, day, hour, minute, second, 0);
        } else if (recurrence === 'weekly') {
            day += 7;
            nextLocalMs = Date.UTC(year, month, day, hour, minute, second, 0);
        } else if (recurrence === 'monthly') {
            month += 1;
            const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
            const clampedDay = Math.min(anchorDay, daysInMonth);
            nextLocalMs = Date.UTC(year, month, clampedDay, hour, minute, second, 0);
        } else {
            return null;
        }

        const candidateUtcMs = nextLocalMs - offsetMs;
        if (candidateUtcMs > nowMs) {
            return new Date(candidateUtcMs);
        }
    }

    return null;
}

function toIsoOrNull(val) {
    if (!val) return null;
    if (typeof val.toDate === 'function') return val.toDate().toISOString();
    if (val instanceof Date) return val.toISOString();
    if (typeof val === 'string') return val;
    return null;
}

/**
 * Converte documento do Firestore para JSON simples consumível pela Intranet.
 */
function serializeScheduledDoc(docSnap) {
    const data = docSnap.data() || {};
    const unitNames = Array.isArray(data.unitNames) && data.unitNames.length > 0
        ? data.unitNames
        : (data.targetType === 'unit' && data.unitName && data.unitName !== 'all' ? [data.unitName] : []);
    return {
        id: docSnap.id,
        title: data.title || '',
        body: data.body || '',
        targetType: data.targetType || 'all',
        unitName: data.unitName || '',
        unitNames,
        studentId: data.studentId || '',
        studentName: data.studentName || null,
        url: data.url || '/(tabs)/notificacoes',
        testMode: Boolean(data.testMode),
        status: data.status || 'pending',
        recurrence: data.recurrence || 'once',
        utcOffsetMinutes: typeof data.utcOffsetMinutes === 'number' ? data.utcOffsetMinutes : -180,
        anchorDayOfMonth: data.anchorDayOfMonth || null,
        timezone: data.timezone || 'America/Sao_Paulo',
        runCount: Number(data.runCount || 0),
        createdBy: data.createdBy || '',
        updatedBy: data.updatedBy || null,
        cancelledBy: data.cancelledBy || null,
        dispatchId: data.dispatchId || null,
        lastResult: data.lastResult || null,
        lastError: data.lastError || null,
        scheduledForIso: toIsoOrNull(data.scheduledFor) || data.scheduledForIso || null,
        createdAtIso: toIsoOrNull(data.createdAt),
        updatedAtIso: toIsoOrNull(data.updatedAt),
        lastRunAtIso: toIsoOrNull(data.lastRunAt),
        sentAtIso: toIsoOrNull(data.sentAt),
        cancelledAtIso: toIsoOrNull(data.cancelledAt)
    };
}

/**
 * Agrega os resultados dos Push Receipts retornados pela API da Expo.
 */
function aggregateReceiptResults(tickets = [], receiptMap = {}) {
    const safeTickets = Array.isArray(tickets) ? tickets : [];
    const safeReceipts = receiptMap && typeof receiptMap === 'object' ? receiptMap : {};

    let deliveredCount = 0;
    let failedCount = 0;
    const errorBreakdown = {};
    const invalidTokenSets = new Map();
    const remainingTickets = [];

    for (const ticket of safeTickets) {
        if (!ticket || !ticket.id) continue;
        const receipt = safeReceipts[ticket.id];
        if (!receipt) {
            remainingTickets.push(ticket);
            continue;
        }

        if (receipt.status === 'ok') {
            deliveredCount += 1;
        } else {
            failedCount += 1;
            const code = String(receipt.details?.error || 'UnknownError');
            errorBreakdown[code] = (errorBreakdown[code] || 0) + 1;

            if (code === 'DeviceNotRegistered' && ticket.token && Array.isArray(ticket.userIds)) {
                for (const uid of ticket.userIds) {
                    if (!uid) continue;
                    if (!invalidTokenSets.has(uid)) {
                        invalidTokenSets.set(uid, new Set());
                    }
                    invalidTokenSets.get(uid).add(ticket.token);
                }
            }
        }
    }

    const invalidTokensByUser = {};
    for (const [uid, tokenSet] of invalidTokenSets.entries()) {
        invalidTokensByUser[uid] = Array.from(tokenSet);
    }

    return {
        deliveredCount,
        failedCount,
        errorBreakdown,
        invalidTokensByUser,
        remainingTickets
    };
}

/**
 * Remove tokens inválidos/desregistrados dos documentos dos usuários sem abortar em falhas pontuais.
 */
async function cleanupInvalidTokens(invalidExpoByUser = {}, invalidFcmByUser = {}) {
    const toEntries = (objOrMap) => {
        if (!objOrMap) return [];
        if (objOrMap instanceof Map) {
            return Array.from(objOrMap.entries()).map(([k, v]) => [k, Array.from(v || [])]);
        }
        return Object.entries(objOrMap).map(([k, v]) => [k, Array.isArray(v) ? v : []]);
    };

    const mergedByUser = new Map();
    for (const [uid, tokens] of toEntries(invalidExpoByUser)) {
        if (!uid || tokens.length === 0) continue;
        if (!mergedByUser.has(uid)) mergedByUser.set(uid, { expo: [], fcm: [] });
        mergedByUser.get(uid).expo.push(...tokens);
    }
    for (const [uid, tokens] of toEntries(invalidFcmByUser)) {
        if (!uid || tokens.length === 0) continue;
        if (!mergedByUser.has(uid)) mergedByUser.set(uid, { expo: [], fcm: [] });
        mergedByUser.get(uid).fcm.push(...tokens);
    }

    for (const [uid, entry] of mergedByUser.entries()) {
        const updateData = {};
        if (entry.expo.length > 0) {
            updateData.pushTokens = admin.firestore.FieldValue.arrayRemove(...entry.expo);
        }
        if (entry.fcm.length > 0) {
            updateData.fcmTokens = admin.firestore.FieldValue.arrayRemove(...entry.fcm);
        }
        if (Object.keys(updateData).length === 0) continue;

        try {
            await db.collection('users').doc(uid).update(updateData);
        } catch (err) {
            console.warn(`[Push Cleanup] Falha ao remover tokens inválidos do usuário ${uid}:`, err.message);
        }
    }
}

/**
 * Serializa documento de push_dispatches para consumo no Histórico e Relatório da Intranet.
 */
function serializeDispatchDoc(docSnap) {
    const data = docSnap.data() || {};
    const unitNames = Array.isArray(data.unitNames) && data.unitNames.length > 0
        ? data.unitNames
        : (data.targetType === 'unit' && data.unitName && data.unitName !== 'all' && data.unitName !== 'Todas as Unidades'
            ? String(data.unitName).split(',').map(s => s.trim()).filter(Boolean)
            : []);

    const hasReceiptSchema = data.receiptStatus !== undefined && data.receiptStatus !== null;
    const receiptStatus = hasReceiptSchema ? data.receiptStatus : 'legacy';

    return {
        id: docSnap.id,
        title: data.title || '',
        body: data.body || '',
        targetType: data.targetType || 'all',
        unitName: data.unitName || 'Todas as Unidades',
        unitNames,
        studentId: data.studentId || null,
        url: data.url || '/(tabs)/notificacoes',
        testMode: Boolean(data.testMode),
        isScheduled: Boolean(data.isScheduled),
        scheduledDispatchId: data.scheduledDispatchId || null,
        recurrence: data.recurrence || null,
        sentBy: data.sentBy || 'Admin',
        totalRecipients: Number(data.totalRecipients || 0),
        tokensCount: Number(data.tokensCount || 0),
        usersWithTokensCount: data.usersWithTokensCount !== undefined ? Number(data.usersWithTokensCount || 0) : null,
        successCount: Number(data.successCount || 0),
        errorCount: Number(data.errorCount || 0),
        fcmDeliveredCount: Number(data.fcmDeliveredCount || 0),
        fcmFailedCount: Number(data.fcmFailedCount || 0),
        expoTicketCount: Number(data.expoTicketCount || 0),
        expoDeliveredCount: Number(data.expoDeliveredCount || 0),
        expoReceiptErrorCount: Number(data.expoReceiptErrorCount || 0),
        receiptStatus,
        deliveredCount: data.deliveredCount !== undefined ? Number(data.deliveredCount || 0) : null,
        receiptErrorCount: data.receiptErrorCount !== undefined ? Number(data.receiptErrorCount || 0) : null,
        receiptErrorBreakdown: data.receiptErrorBreakdown && typeof data.receiptErrorBreakdown === 'object'
            ? data.receiptErrorBreakdown
            : {},
        receiptAttempts: Number(data.receiptAttempts || 0),
        openedCount: Number(data.openedCount || 0),
        pushTapCount: Number(data.pushTapCount || 0),
        inAppReadCount: Number(data.inAppReadCount || 0),
        createdAtIso: toIsoOrNull(data.createdAt),
        receiptCheckedAtIso: toIsoOrNull(data.receiptCheckedAt)
    };
}

/**
 * Motor reutilizável de disparo Push (Expo + FCM + coleção in-app 'notifications' + histórico).
 */
async function executePushDispatch({
    title,
    body,
    targetType = 'all',
    unitName = '',
    unitNames = [],
    studentId = '',
    url = '/(tabs)/notificacoes',
    testMode = false,
    sentBy = 'Admin',
    scheduledDispatchId = null,
    recurrence = null
}) {
    const effectiveUnitNames = targetType === 'unit'
        ? (normalizeUnitNamesList(unitNames).length > 0
            ? normalizeUnitNamesList(unitNames)
            : (unitName && unitName.trim().toLowerCase() !== 'all' ? [unitName.trim()] : []))
        : [];

    // 1. Busca os usuários destinatários
    const recipients = [];
    const usersRef = db.collection('users');

    if (targetType === 'student') {
        if (!studentId) {
            throw new functions.https.HttpsError('invalid-argument', 'ID do aluno é obrigatório.');
        }
        const userDoc = await usersRef.doc(studentId).get();
        if (userDoc.exists) {
            recipients.push({ id: userDoc.id, ...userDoc.data() });
        }
    } else if (targetType === 'unit') {
        const snap = await usersRef.get();
        if (effectiveUnitNames.length === 0) {
            snap.forEach(d => recipients.push({ id: d.id, ...d.data() }));
        } else {
            const usersMissingUnitWithEvo = [];
            snap.forEach(d => {
                const u = d.data();
                const candidates = extractUserUnitCandidates(u);
                if (candidates.length > 0) {
                    if (matchesSelectedUnits(candidates, effectiveUnitNames, unitName)) {
                        recipients.push({ id: d.id, ...u });
                    }
                    return;
                }

                const hasAnyToken =
                    (Array.isArray(u.pushTokens) && u.pushTokens.length > 0) ||
                    Boolean(u.pushToken) ||
                    (Array.isArray(u.fcmTokens) && u.fcmTokens.length > 0) ||
                    Boolean(u.fcmToken);

                if (hasAnyToken && u.evoMemberId) {
                    usersMissingUnitWithEvo.push({ id: d.id, ...u });
                }
            });

            // Fallback via evo_students apenas para usuários com token que não possuíam unidade no perfil users
            if (usersMissingUnitWithEvo.length > 0) {
                const evoRefs = Array.from(new Set(
                    usersMissingUnitWithEvo.map(u => String(u.evoMemberId).trim()).filter(Boolean)
                )).map(id => db.collection('evo_students').doc(id));

                const evoByMemberId = new Map();
                for (let i = 0; i < evoRefs.length; i += 100) {
                    const chunk = evoRefs.slice(i, i + 100);
                    const evoSnaps = await db.getAll(...chunk);
                    evoSnaps.forEach(s => {
                        if (s.exists) evoByMemberId.set(s.id, s.data());
                    });
                }

                for (const u of usersMissingUnitWithEvo) {
                    const evoDoc = evoByMemberId.get(String(u.evoMemberId).trim());
                    if (evoDoc && matchesSelectedUnits(evoDoc, effectiveUnitNames, unitName)) {
                        recipients.push(u);
                    }
                }
            }
        }
    } else {
        // 'all'
        const snap = await usersRef.get();
        snap.forEach(d => recipients.push({ id: d.id, ...d.data() }));
    }

    console.log(`[Push] Total de usuários correspondentes: ${recipients.length}`);

    // 2. Extrai tokens de push e mapeia token -> usuários
    const expoPushTokens = new Set();
    const fcmTokens = new Set();
    const expoTokenToUsers = new Map(); // token -> Set<userId>
    const fcmTokenToUsers = new Map(); // token -> Set<userId>
    const userNotificationMap = new Map(); // userId -> { name, tokens }

    for (const r of recipients) {
        const userTokens = [];
        // Expo tokens
        const pTokens = Array.isArray(r.pushTokens) ? r.pushTokens : (r.pushToken ? [r.pushToken] : []);
        for (const t of pTokens) {
            if (typeof t === 'string' && (t.startsWith('ExponentPushToken[') || t.startsWith('ExpoPushToken['))) {
                expoPushTokens.add(t);
                userTokens.push(t);
                if (!expoTokenToUsers.has(t)) expoTokenToUsers.set(t, new Set());
                expoTokenToUsers.get(t).add(r.id);
            }
        }

        // Native FCM tokens
        const fTokens = Array.isArray(r.fcmTokens) ? r.fcmTokens : (r.fcmToken ? [r.fcmToken] : []);
        for (const f of fTokens) {
            if (typeof f === 'string' && f.length > 20) {
                fcmTokens.add(f);
                userTokens.push(f);
                if (!fcmTokenToUsers.has(f)) fcmTokenToUsers.set(f, new Set());
                fcmTokenToUsers.get(f).add(r.id);
            }
        }

        if (userTokens.length > 0) {
            userNotificationMap.set(r.id, {
                name: r.name || r.nome || 'Aluno',
                tokens: userTokens
            });
        }
    }

    const totalTokens = expoPushTokens.size + fcmTokens.size;
    console.log(`[Push] Tokens únicos encontrados: Expo=${expoPushTokens.size}, FCM=${fcmTokens.size}`);

    if (totalTokens === 0 && !testMode) {
        return {
            success: true,
            testMode: false,
            totalRecipients: recipients.length,
            tokensCount: 0,
            successCount: 0,
            errorCount: 0,
            dispatchId: null,
            message: 'Nenhum dispositivo registrado encontrado para os destinatários selecionados.'
        };
    }

    const dispatchRef = db.collection('push_dispatches').doc();
    const dispatchId = dispatchRef.id;
    const targetRoute = url || '/(tabs)/notificacoes';

    let successCount = 0;
    let errorCount = 0;
    let fcmDeliveredCount = 0;
    let fcmFailedCount = 0;
    const expoTickets = [];
    const immediateInvalidExpoByUser = new Map();
    const immediateInvalidFcmByUser = new Map();

    const recordInvalidToken = (map, userSet, token) => {
        if (!userSet) return;
        for (const uid of userSet) {
            if (!map.has(uid)) map.set(uid, new Set());
            map.get(uid).add(token);
        }
    };

    if (!testMode) {
        // 3. Envia via Expo Push API (suporta Android e iOS com canal configurado)
        const expoTokensArray = Array.from(expoPushTokens);
        const CHUNK_SIZE = 100;

        for (let i = 0; i < expoTokensArray.length; i += CHUNK_SIZE) {
            const chunk = expoTokensArray.slice(i, i + CHUNK_SIZE);
            const messages = chunk.map(token => ({
                to: token,
                sound: 'default',
                title: title.trim(),
                body: body.trim(),
                data: {
                    url: targetRoute,
                    dispatchId
                },
                channelId: 'default',
                priority: 'high',
                badge: 1
            }));

            try {
                const response = await axios.post('https://exp.host/--/api/v2/push/send', messages, {
                    headers: {
                        'Accept': 'application/json',
                        'Accept-encoding': 'gzip, deflate',
                        'Content-Type': 'application/json'
                    }
                });

                const tickets = response.data?.data || [];
                chunk.forEach((token, idx) => {
                    const ticket = tickets[idx];
                    if (ticket && ticket.status === 'ok') {
                        successCount++;
                        if (ticket.id) {
                            expoTickets.push({
                                id: ticket.id,
                                token,
                                userIds: Array.from(expoTokenToUsers.get(token) || [])
                            });
                        }
                    } else {
                        errorCount++;
                        if (ticket?.details?.error === 'DeviceNotRegistered') {
                            recordInvalidToken(immediateInvalidExpoByUser, expoTokenToUsers.get(token), token);
                        }
                    }
                });
            } catch (err) {
                console.error('[Push] Erro no lote Expo:', err.message);
                errorCount += chunk.length;
            }
        }

        // 4. Se houver tokens FCM diretos, envia via Firebase Admin
        if (fcmTokens.size > 0) {
            const fcmArray = Array.from(fcmTokens);
            for (let i = 0; i < fcmArray.length; i += 500) {
                const fcmChunk = fcmArray.slice(i, i + 500);
                try {
                    const response = await admin.messaging().sendEachForMulticast({
                        tokens: fcmChunk,
                        notification: {
                            title: title.trim(),
                            body: body.trim()
                        },
                        data: {
                            url: String(targetRoute),
                            dispatchId: String(dispatchId)
                        },
                        android: {
                            priority: 'high',
                            notification: {
                                channelId: 'default',
                                color: '#eab308'
                            }
                        }
                    });
                    fcmDeliveredCount += response.successCount;
                    fcmFailedCount += response.failureCount;
                    successCount += response.successCount;
                    errorCount += response.failureCount;

                    if (Array.isArray(response.responses)) {
                        response.responses.forEach((resp, idx) => {
                            if (!resp.success) {
                                const code = resp.error?.code;
                                if (
                                    code === 'messaging/registration-token-not-registered' ||
                                    code === 'messaging/invalid-registration-token'
                                ) {
                                    const badToken = fcmChunk[idx];
                                    recordInvalidToken(immediateInvalidFcmByUser, fcmTokenToUsers.get(badToken), badToken);
                                }
                            }
                        });
                    }
                } catch (fcmErr) {
                    console.error('[Push] Erro no lote FCM:', fcmErr.message);
                    fcmFailedCount += fcmChunk.length;
                    errorCount += fcmChunk.length;
                }
            }
        }

        if (immediateInvalidExpoByUser.size > 0 || immediateInvalidFcmByUser.size > 0) {
            await cleanupInvalidTokens(immediateInvalidExpoByUser, immediateInvalidFcmByUser);
        }

        // 5. Salva na coleção in-app 'notifications' para cada usuário encontrado
        let batch = db.batch();
        let batchCount = 0;
        for (const [userId] of userNotificationMap) {
            const notifRef = db.collection('notifications').doc();
            batch.set(notifRef, {
                userId: userId,
                dispatchId,
                title: title.trim(),
                body: body.trim(),
                type: 'push',
                read: false,
                data: {
                    url: targetRoute,
                    dispatchId
                },
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
            batchCount++;
            if (batchCount >= 450) {
                await batch.commit();
                batch = db.batch();
                batchCount = 0;
            }
        }
        if (batchCount > 0) {
            await batch.commit();
        }
    } else {
        // Simulação modo teste
        successCount = totalTokens;
    }

    // 6. Grava histórico de disparos e lotes de tickets para checagem de Push Receipts
    const historyUnitName = targetType === 'unit'
        ? (effectiveUnitNames.length > 0
            ? effectiveUnitNames.join(', ')
            : (unitName && unitName !== 'all' ? unitName : 'Todas as Unidades'))
        : (unitName || 'Todas as Unidades');

    const receiptStatus = testMode
        ? 'simulated'
        : (expoTickets.length > 0 ? 'pending' : 'completed');

    await dispatchRef.set({
        title: title.trim(),
        body: body.trim(),
        targetType,
        unitName: historyUnitName,
        unitNames: effectiveUnitNames,
        studentId: studentId || null,
        url: targetRoute,
        testMode: Boolean(testMode),
        isScheduled: Boolean(scheduledDispatchId),
        scheduledDispatchId: scheduledDispatchId || null,
        recurrence: recurrence || null,
        totalRecipients: recipients.length,
        tokensCount: totalTokens,
        usersWithTokensCount: userNotificationMap.size,
        successCount,
        errorCount,
        fcmDeliveredCount: testMode ? 0 : fcmDeliveredCount,
        fcmFailedCount: testMode ? 0 : fcmFailedCount,
        expoTicketCount: testMode ? 0 : expoTickets.length,
        expoDeliveredCount: 0,
        expoReceiptErrorCount: 0,
        receiptStatus,
        deliveredCount: testMode ? 0 : fcmDeliveredCount,
        receiptErrorCount: testMode ? 0 : errorCount,
        receiptErrorBreakdown: {},
        receiptCheckedAt: null,
        receiptAttempts: 0,
        openedCount: 0,
        pushTapCount: 0,
        inAppReadCount: 0,
        sentBy,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    if (!testMode && expoTickets.length > 0) {
        const RECEIPT_BATCH_SIZE = 300;
        let rBatch = db.batch();
        let rCount = 0;
        for (let i = 0; i < expoTickets.length; i += RECEIPT_BATCH_SIZE) {
            const slice = expoTickets.slice(i, i + RECEIPT_BATCH_SIZE);
            const batchDocRef = dispatchRef.collection('receipt_batches').doc();
            rBatch.set(batchDocRef, {
                tickets: slice,
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
            rCount++;
            if (rCount >= 400) {
                await rBatch.commit();
                rBatch = db.batch();
                rCount = 0;
            }
        }
        if (rCount > 0) {
            await rBatch.commit();
        }
    }

    return {
        success: true,
        testMode: Boolean(testMode),
        totalRecipients: recipients.length,
        tokensCount: totalTokens,
        successCount,
        errorCount,
        dispatchId,
        message: testMode
            ? `Simulação concluída! ${totalTokens} dispositivos seriam notificados.`
            : `Disparo realizado com sucesso para ${successCount} dispositivos.`
    };
}

/**
 * Envia notificação Push imediata para o app (Expo / Android / iOS)
 * Suporta envio para:
 * - 'all': Todos os usuários com token registrado
 * - 'unit': Alunos de uma unidade específica
 * - 'student': Um aluno específico (userId)
 */
exports.sendPushNotification = functions
    .runWith({ timeoutSeconds: 300, memory: '512MB' })
    .https.onCall(async (data, context) => {
        await assertCanManagePush(context);

        const payload = normalizePushPayload(data, { requireSchedule: false });
        const callerEmail = context.auth.token.email || 'Admin';

        console.log(
            `[Push] Iniciando disparo por ${callerEmail}. Destino: ${payload.targetType} ` +
            `(Unidade: ${payload.unitName}, Aluno: ${payload.studentId}), TestMode: ${payload.testMode}`
        );

        try {
            return await executePushDispatch({
                ...payload,
                sentBy: callerEmail
            });
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('[Push] Erro fatal no disparo:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Erro ao enviar notificação.');
        }
    });

/**
 * Cria um novo disparo Push programado (único ou recorrente).
 */
exports.schedulePushNotification = functions
    .runWith({ timeoutSeconds: 60, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCanManagePush(context);

        const payload = normalizePushPayload(data, { requireSchedule: true });
        const callerEmail = context.auth.token.email || 'Admin';

        try {
            const docRef = await db.collection(SCHEDULED_COLLECTION).add({
                title: payload.title,
                body: payload.body,
                targetType: payload.targetType,
                unitName: payload.unitName,
                unitNames: payload.unitNames,
                studentId: payload.studentId,
                studentName: payload.studentName,
                url: payload.url,
                testMode: payload.testMode,
                status: 'pending',
                recurrence: payload.recurrence,
                scheduledFor: admin.firestore.Timestamp.fromDate(payload.scheduledDate),
                scheduledForIso: payload.scheduledForIso,
                utcOffsetMinutes: payload.utcOffsetMinutes,
                anchorDayOfMonth: payload.anchorDayOfMonth,
                timezone: payload.timezone,
                runCount: 0,
                createdBy: callerEmail,
                createdByUid: context.auth.uid,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            console.log(`[Push Schedule] Agendamento ${docRef.id} criado por ${callerEmail} para ${payload.scheduledForIso} (${payload.recurrence})`);

            return {
                success: true,
                id: docRef.id,
                scheduledForIso: payload.scheduledForIso,
                message: 'Disparo programado com sucesso!'
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('[Push Schedule] Erro ao criar agendamento:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Erro ao programar disparo.');
        }
    });

/**
 * Edita um disparo Push programado que ainda esteja pendente.
 */
exports.updateScheduledPushNotification = functions
    .runWith({ timeoutSeconds: 60, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCanManagePush(context);

        const scheduleId = String(data?.scheduleId || '').trim();
        if (!scheduleId) {
            throw new functions.https.HttpsError('invalid-argument', 'ID do agendamento é obrigatório.');
        }

        const payload = normalizePushPayload(data, { requireSchedule: true });
        const callerEmail = context.auth.token.email || 'Admin';
        const docRef = db.collection(SCHEDULED_COLLECTION).doc(scheduleId);

        try {
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(docRef);
                if (!snap.exists) {
                    throw new functions.https.HttpsError('not-found', 'Agendamento não encontrado.');
                }
                const current = snap.data() || {};
                if (current.status !== 'pending') {
                    throw new functions.https.HttpsError(
                        'failed-precondition',
                        'Apenas agendamentos pendentes podem ser editados.'
                    );
                }

                tx.update(docRef, {
                    title: payload.title,
                    body: payload.body,
                    targetType: payload.targetType,
                    unitName: payload.unitName,
                    unitNames: payload.unitNames,
                    studentId: payload.studentId,
                    studentName: payload.studentName,
                    url: payload.url,
                    testMode: payload.testMode,
                    recurrence: payload.recurrence,
                    scheduledFor: admin.firestore.Timestamp.fromDate(payload.scheduledDate),
                    scheduledForIso: payload.scheduledForIso,
                    utcOffsetMinutes: payload.utcOffsetMinutes,
                    anchorDayOfMonth: payload.anchorDayOfMonth,
                    timezone: payload.timezone,
                    updatedBy: callerEmail,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
            });

            console.log(`[Push Schedule] Agendamento ${scheduleId} atualizado por ${callerEmail} para ${payload.scheduledForIso}`);

            return {
                success: true,
                id: scheduleId,
                scheduledForIso: payload.scheduledForIso,
                message: 'Agendamento atualizado com sucesso!'
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('[Push Schedule] Erro ao atualizar agendamento:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Erro ao atualizar agendamento.');
        }
    });

/**
 * Cancela um disparo Push programado pendente.
 */
exports.cancelScheduledPushNotification = functions
    .runWith({ timeoutSeconds: 60, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCanManagePush(context);

        const scheduleId = String(data?.scheduleId || '').trim();
        if (!scheduleId) {
            throw new functions.https.HttpsError('invalid-argument', 'ID do agendamento é obrigatório.');
        }

        const callerEmail = context.auth.token.email || 'Admin';
        const docRef = db.collection(SCHEDULED_COLLECTION).doc(scheduleId);

        try {
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(docRef);
                if (!snap.exists) {
                    throw new functions.https.HttpsError('not-found', 'Agendamento não encontrado.');
                }
                const current = snap.data() || {};
                if (current.status !== 'pending') {
                    throw new functions.https.HttpsError(
                        'failed-precondition',
                        'Apenas agendamentos pendentes podem ser cancelados.'
                    );
                }

                tx.update(docRef, {
                    status: 'cancelled',
                    cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
                    cancelledBy: callerEmail,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
            });

            console.log(`[Push Schedule] Agendamento ${scheduleId} cancelado por ${callerEmail}`);

            return {
                success: true,
                id: scheduleId,
                message: 'Agendamento cancelado com sucesso.'
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('[Push Schedule] Erro ao cancelar agendamento:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Erro ao cancelar agendamento.');
        }
    });

/**
 * Lista agendamentos pendentes, em processamento e histórico recente de agendamentos.
 */
exports.listScheduledPushNotifications = functions
    .runWith({ timeoutSeconds: 60, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCanManagePush(context);

        try {
            const collRef = db.collection(SCHEDULED_COLLECTION);
            const [pendingSnap, processingSnap, recentSnap] = await Promise.all([
                collRef.where('status', '==', 'pending').get(),
                collRef.where('status', '==', 'processing').get(),
                collRef.orderBy('updatedAt', 'desc').limit(40).get()
            ]);

            const itemsMap = new Map();
            const collect = (snap) => {
                snap.forEach((docSnap) => {
                    itemsMap.set(docSnap.id, serializeScheduledDoc(docSnap));
                });
            };

            collect(recentSnap);
            collect(processingSnap);
            collect(pendingSnap);

            const items = Array.from(itemsMap.values());
            const pendingCount = items.filter((item) => item.status === 'pending').length;

            const isActive = (status) => status === 'pending' || status === 'processing';
            items.sort((a, b) => {
                const aActive = isActive(a.status);
                const bActive = isActive(b.status);
                if (aActive && !bActive) return -1;
                if (!aActive && bActive) return 1;
                if (aActive && bActive) {
                    const ta = a.scheduledForIso ? new Date(a.scheduledForIso).getTime() : Number.MAX_SAFE_INTEGER;
                    const tb = b.scheduledForIso ? new Date(b.scheduledForIso).getTime() : Number.MAX_SAFE_INTEGER;
                    return ta - tb;
                }
                const ua = a.updatedAtIso ? new Date(a.updatedAtIso).getTime() : 0;
                const ub = b.updatedAtIso ? new Date(b.updatedAtIso).getTime() : 0;
                return ub - ua;
            });

            return {
                success: true,
                pendingCount,
                items
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('[Push Schedule] Erro ao listar agendamentos:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Erro ao listar agendamentos.');
        }
    });

/**
 * Worker agendado (a cada 1 minuto) que processa disparos pendentes vencidos com trava contra duplicidade.
 */
exports.processScheduledPushNotifications = functions
    .runWith({ timeoutSeconds: 300, memory: '512MB' })
    .pubsub.schedule('every 1 minutes')
    .timeZone('America/Sao_Paulo')
    .onRun(async () => {
        const nowMs = Date.now();
        const pendingSnap = await db.collection(SCHEDULED_COLLECTION)
            .where('status', '==', 'pending')
            .get();

        const dueDocs = pendingSnap.docs.filter((docSnap) => {
            const ts = docSnap.data()?.scheduledFor;
            return ts && typeof ts.toMillis === 'function' && ts.toMillis() <= nowMs;
        });

        if (dueDocs.length === 0) {
            return null;
        }

        console.log(`[Push Scheduler] ${dueDocs.length} agendamento(s) vencido(s) encontrado(s).`);

        for (const dueDoc of dueDocs) {
            const claimedData = await db.runTransaction(async (tx) => {
                const freshSnap = await tx.get(dueDoc.ref);
                if (!freshSnap.exists) return null;
                const data = freshSnap.data() || {};
                if (data.status !== 'pending') return null;

                const schedMs = data.scheduledFor && typeof data.scheduledFor.toMillis === 'function'
                    ? data.scheduledFor.toMillis()
                    : null;
                if (!schedMs || schedMs > Date.now()) return null;

                tx.update(dueDoc.ref, {
                    status: 'processing',
                    processingStartedAt: admin.firestore.FieldValue.serverTimestamp(),
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
                return data;
            });

            if (!claimedData) {
                continue;
            }

            try {
                const res = await executePushDispatch({
                    title: claimedData.title,
                    body: claimedData.body,
                    targetType: claimedData.targetType || 'all',
                    unitName: claimedData.unitName || '',
                    unitNames: Array.isArray(claimedData.unitNames) ? claimedData.unitNames : [],
                    studentId: claimedData.studentId || '',
                    url: claimedData.url || '/(tabs)/notificacoes',
                    testMode: Boolean(claimedData.testMode),
                    sentBy: claimedData.createdBy || 'Agendador',
                    scheduledDispatchId: dueDoc.id,
                    recurrence: claimedData.recurrence || 'once'
                });

                const lastResult = {
                    totalRecipients: Number(res.totalRecipients || 0),
                    tokensCount: Number(res.tokensCount || 0),
                    successCount: Number(res.successCount || 0),
                    errorCount: Number(res.errorCount || 0),
                    message: String(res.message || '')
                };

                const recurrence = claimedData.recurrence || 'once';
                const currentScheduledDate = claimedData.scheduledFor?.toDate
                    ? claimedData.scheduledFor.toDate()
                    : new Date(claimedData.scheduledForIso || Date.now());
                const nextDate = recurrence !== 'once'
                    ? computeNextOccurrence(
                        currentScheduledDate,
                        recurrence,
                        claimedData.utcOffsetMinutes,
                        claimedData.anchorDayOfMonth,
                        Date.now()
                    )
                    : null;

                if (nextDate) {
                    await dueDoc.ref.update({
                        status: 'pending',
                        scheduledFor: admin.firestore.Timestamp.fromDate(nextDate),
                        scheduledForIso: nextDate.toISOString(),
                        lastRunAt: admin.firestore.FieldValue.serverTimestamp(),
                        dispatchId: res.dispatchId || null,
                        lastResult,
                        lastError: null,
                        runCount: (Number(claimedData.runCount) || 0) + 1,
                        updatedAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                    console.log(`[Push Scheduler] Recorrente ${dueDoc.id} executado e reagendado para ${nextDate.toISOString()}`);
                } else {
                    await dueDoc.ref.update({
                        status: 'sent',
                        sentAt: admin.firestore.FieldValue.serverTimestamp(),
                        lastRunAt: admin.firestore.FieldValue.serverTimestamp(),
                        dispatchId: res.dispatchId || null,
                        lastResult,
                        lastError: null,
                        runCount: (Number(claimedData.runCount) || 0) + 1,
                        updatedAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                    console.log(`[Push Scheduler] Disparo único ${dueDoc.id} concluído com sucesso.`);
                }
            } catch (err) {
                console.error(`[Push Scheduler] Erro ao executar agendamento ${dueDoc.id}:`, err);
                await dueDoc.ref.update({
                    status: 'failed',
                    lastRunAt: admin.firestore.FieldValue.serverTimestamp(),
                    lastError: String(err?.message || err).slice(0, 500),
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }
        }

        return null;
    });

/**
 * Retorna contagem de dispositivos cadastrados por unidade
 */
exports.getPushStats = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Usuário não autenticado.');
    }

    try {
        const snap = await db.collection('users').get();
        let totalDevices = 0;
        let totalUsersWithTokens = 0;
        const byUnit = {};

        snap.forEach(docSnap => {
            const u = docSnap.data();
            const pTokens = Array.isArray(u.pushTokens) ? u.pushTokens : (u.pushToken ? [u.pushToken] : []);
            const fTokens = Array.isArray(u.fcmTokens) ? u.fcmTokens : (u.fcmToken ? [u.fcmToken] : []);
            const count = pTokens.length + fTokens.length;

            if (count > 0) {
                totalUsersWithTokens++;
                totalDevices += count;
                const unit = formatUserPrimaryUnit(u);
                byUnit[unit] = (byUnit[unit] || 0) + count;
            }
        });

        return {
            totalDevices,
            totalUsersWithTokens,
            byUnit
        };
    } catch (e) {
        console.error('[Push] Erro ao carregar estatísticas:', e);
        throw new functions.https.HttpsError('internal', e.message);
    }
});

/**
 * Consulta os Push Receipts da Expo para confirmar entregas reais (APNs/FCM) e limpar tokens inativos.
 */
async function checkReceiptsForDispatch(dispatchSnap, { force = false } = {}) {
    const data = dispatchSnap.data() || {};
    if (data.receiptStatus !== 'pending') {
        return null;
    }

    const createdAtMs = data.createdAt?.toMillis ? data.createdAt.toMillis() : 0;
    const ageMs = createdAtMs > 0 ? Date.now() - createdAtMs : 0;
    if (!force && createdAtMs > 0 && ageMs < 5 * 60 * 1000) {
        return null;
    }

    const batchesSnap = await dispatchSnap.ref.collection('receipt_batches').get();
    const allTickets = [];
    batchesSnap.forEach((b) => {
        const tickets = b.data()?.tickets;
        if (Array.isArray(tickets)) {
            allTickets.push(...tickets);
        }
    });

    if (allTickets.length === 0) {
        await dispatchSnap.ref.update({
            receiptStatus: 'completed',
            receiptCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
            receiptAttempts: Number(data.receiptAttempts || 0) + 1
        });
        return null;
    }

    const combinedReceiptMap = {};
    const CHUNK_SIZE = 300;
    const receiptIds = allTickets.map(t => t.id).filter(Boolean);

    for (let i = 0; i < receiptIds.length; i += CHUNK_SIZE) {
        const idsChunk = receiptIds.slice(i, i + CHUNK_SIZE);
        const resp = await axios.post(
            'https://exp.host/--/api/v2/push/getReceipts',
            { ids: idsChunk },
            {
                headers: {
                    'Accept': 'application/json',
                    'Accept-encoding': 'gzip, deflate',
                    'Content-Type': 'application/json'
                }
            }
        );
        const chunkMap = resp.data?.data;
        if (chunkMap && typeof chunkMap === 'object') {
            Object.assign(combinedReceiptMap, chunkMap);
        }
    }

    const agg = aggregateReceiptResults(allTickets, combinedReceiptMap);

    if (Object.keys(agg.invalidTokensByUser).length > 0) {
        await cleanupInvalidTokens(agg.invalidTokensByUser, {});
    }

    const newExpoDelivered = Number(data.expoDeliveredCount || 0) + agg.deliveredCount;
    const newExpoReceiptError = Number(data.expoReceiptErrorCount || 0) + agg.failedCount;
    const deliveredCount = Number(data.fcmDeliveredCount || 0) + newExpoDelivered;
    const receiptErrorCount = Number(data.errorCount || 0) + newExpoReceiptError;

    const mergedBreakdown = {
        ...(data.receiptErrorBreakdown && typeof data.receiptErrorBreakdown === 'object'
            ? data.receiptErrorBreakdown
            : {})
    };
    for (const [code, count] of Object.entries(agg.errorBreakdown)) {
        mergedBreakdown[code] = Number(mergedBreakdown[code] || 0) + Number(count || 0);
    }

    const attempts = Number(data.receiptAttempts || 0) + 1;
    const shouldComplete = agg.remainingTickets.length === 0
        || attempts >= 6
        || (createdAtMs > 0 && ageMs > 24 * 60 * 60 * 1000);
    const nextStatus = shouldComplete ? 'completed' : 'pending';

    // Substitui lotes antigos pelos pendentes restantes (ou remove todos ao concluir)
    let rBatch = db.batch();
    let rOps = 0;
    const commitIfFull = async () => {
        if (rOps >= 400) {
            await rBatch.commit();
            rBatch = db.batch();
            rOps = 0;
        }
    };

    for (const bDoc of batchesSnap.docs) {
        rBatch.delete(bDoc.ref);
        rOps++;
        await commitIfFull();
    }

    if (!shouldComplete && agg.remainingTickets.length > 0) {
        for (let i = 0; i < agg.remainingTickets.length; i += CHUNK_SIZE) {
            const slice = agg.remainingTickets.slice(i, i + CHUNK_SIZE);
            const newBatchRef = dispatchSnap.ref.collection('receipt_batches').doc();
            rBatch.set(newBatchRef, {
                tickets: slice,
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
            rOps++;
            await commitIfFull();
        }
    }

    if (rOps > 0) {
        await rBatch.commit();
    }

    await dispatchSnap.ref.update({
        expoDeliveredCount: newExpoDelivered,
        expoReceiptErrorCount: newExpoReceiptError,
        deliveredCount,
        receiptErrorCount,
        receiptErrorBreakdown: mergedBreakdown,
        receiptAttempts: attempts,
        receiptCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
        receiptStatus: nextStatus
    });

    return {
        expoDeliveredCount: newExpoDelivered,
        expoReceiptErrorCount: newExpoReceiptError,
        deliveredCount,
        receiptErrorCount,
        receiptErrorBreakdown: mergedBreakdown,
        receiptAttempts: attempts,
        receiptStatus: nextStatus
    };
}

/**
 * Worker agendado (a cada 15 min) que verifica Push Receipts pendentes da Expo.
 */
exports.checkPushReceipts = functions
    .runWith({ timeoutSeconds: 300, memory: '512MB' })
    .pubsub.schedule('every 15 minutes')
    .timeZone('America/Sao_Paulo')
    .onRun(async () => {
        const pendingSnap = await db.collection('push_dispatches')
            .where('receiptStatus', '==', 'pending')
            .get();

        if (pendingSnap.empty) {
            return null;
        }

        for (const dispatchSnap of pendingSnap.docs) {
            try {
                await checkReceiptsForDispatch(dispatchSnap, { force: false });
            } catch (err) {
                console.error(`[Push Receipts] Erro ao checar receipts de ${dispatchSnap.id}:`, err.message);
            }
        }

        return null;
    });

/**
 * Registra quando um aluno abre o push ou lê a notificação dentro do app (deduplicado por usuário).
 */
exports.trackPushEngagement = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Usuário não autenticado.');
        }

        const uid = context.auth.uid;
        const dispatchId = String(data?.dispatchId || '').trim();
        if (!dispatchId) {
            throw new functions.https.HttpsError('invalid-argument', 'ID do disparo é obrigatório.');
        }

        const source = data?.source === 'in_app_read' ? 'in_app_read' : 'push_tap';
        const rawPlatform = String(data?.platform || 'unknown').toLowerCase();
        const platform = ['ios', 'android', 'web'].includes(rawPlatform) ? rawPlatform : 'unknown';
        const notificationId = data?.notificationId ? String(data.notificationId).trim() : null;

        let userName = String(context.auth.token?.name || context.auth.token?.email || 'Aluno').trim();
        let userUnit = 'Sem Unidade';
        let userEmail = String(context.auth.token?.email || '').trim();

        try {
            const userSnap = await db.collection('users').doc(uid).get();
            if (userSnap.exists) {
                const u = userSnap.data() || {};
                userName = String(u.name || u.nome || userName).trim();
                userUnit = formatUserPrimaryUnit(u);
                if (userUnit === 'Sem Unidade') userUnit = String(userUnit || 'Sem Unidade').trim();
                userEmail = String(u.email || userEmail).trim();
            }
        } catch (userErr) {
            console.warn(`[Push Engagement] Não foi possível ler perfil ${uid}:`, userErr.message);
        }

        const dispatchRef = db.collection('push_dispatches').doc(dispatchId);
        const openRef = dispatchRef.collection('opens').doc(uid);
        const nowTs = admin.firestore.FieldValue.serverTimestamp();

        const txResult = await db.runTransaction(async (tx) => {
            const [dispatchSnap, openSnap] = await Promise.all([
                tx.get(dispatchRef),
                tx.get(openRef)
            ]);

            if (!dispatchSnap.exists) {
                return { success: false, ignored: true };
            }

            const existing = openSnap.exists ? (openSnap.data() || {}) : null;
            const isFirstOpen = !existing;
            const isFirstPushTap = source === 'push_tap' && !existing?.tappedPushAt;
            const isFirstInAppRead = source === 'in_app_read' && !existing?.readInAppAt;

            if (!isFirstOpen && !isFirstPushTap && !isFirstInAppRead) {
                return { success: true, alreadyTracked: true };
            }

            const openUpdate = {
                userId: uid,
                userName,
                userUnit,
                userEmail,
                platform,
                lastInteractedAt: nowTs
            };
            if (isFirstOpen) openUpdate.firstOpenedAt = nowTs;
            if (isFirstPushTap) openUpdate.tappedPushAt = nowTs;
            if (isFirstInAppRead) openUpdate.readInAppAt = nowTs;

            tx.set(openRef, openUpdate, { merge: true });

            const counterUpdate = {};
            if (isFirstOpen) counterUpdate.openedCount = admin.firestore.FieldValue.increment(1);
            if (isFirstPushTap) counterUpdate.pushTapCount = admin.firestore.FieldValue.increment(1);
            if (isFirstInAppRead) counterUpdate.inAppReadCount = admin.firestore.FieldValue.increment(1);

            tx.update(dispatchRef, counterUpdate);
            return { success: true, alreadyTracked: false };
        });

        if (notificationId) {
            try {
                const notifRef = db.collection('notifications').doc(notificationId);
                const notifSnap = await notifRef.get();
                if (notifSnap.exists && notifSnap.data()?.userId === uid) {
                    await notifRef.update({
                        read: true,
                        readAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                }
            } catch (notifErr) {
                console.warn('[Push Engagement] Erro ao marcar notificação como lida:', notifErr.message);
            }
        }

        return txResult;
    });

/**
 * Lista o histórico de disparos push com métricas de entrega e visualizações.
 */
exports.listPushDispatches = functions
    .runWith({ timeoutSeconds: 60, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCanManagePush(context);

        try {
            const snap = await db.collection('push_dispatches')
                .orderBy('createdAt', 'desc')
                .limit(30)
                .get();

            const monthFmt = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'America/Sao_Paulo',
                year: 'numeric',
                month: '2-digit'
            });
            const currentYearMonth = monthFmt.format(new Date());

            let monthCount = 0;
            const items = snap.docs.map((docSnap) => {
                const createdDate = docSnap.data()?.createdAt?.toDate
                    ? docSnap.data().createdAt.toDate()
                    : null;
                if (createdDate && monthFmt.format(createdDate) === currentYearMonth) {
                    monthCount++;
                }
                return serializeDispatchDoc(docSnap);
            });

            return {
                success: true,
                monthCount,
                items
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('[Push Report] Erro ao listar disparos:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Erro ao listar disparos.');
        }
    });

/**
 * Retorna relatório detalhado de entrega e lista de alunos que abriram um disparo.
 */
exports.getPushDispatchReport = functions
    .runWith({ timeoutSeconds: 60, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCanManagePush(context);

        const dispatchId = String(data?.dispatchId || '').trim();
        if (!dispatchId) {
            throw new functions.https.HttpsError('invalid-argument', 'ID do disparo é obrigatório.');
        }

        const refreshReceipts = Boolean(data?.refreshReceipts);

        try {
            const dispatchRef = db.collection('push_dispatches').doc(dispatchId);
            let dispatchSnap = await dispatchRef.get();
            if (!dispatchSnap.exists) {
                throw new functions.https.HttpsError('not-found', 'Disparo não encontrado.');
            }

            if (refreshReceipts && dispatchSnap.data()?.receiptStatus === 'pending') {
                await checkReceiptsForDispatch(dispatchSnap, { force: true });
                dispatchSnap = await dispatchRef.get();
            }

            const opensSnap = await dispatchRef.collection('opens')
                .orderBy('firstOpenedAt', 'desc')
                .limit(200)
                .get();

            const opens = opensSnap.docs.map((docSnap) => {
                const o = docSnap.data() || {};
                return {
                    userId: o.userId || docSnap.id,
                    userName: o.userName || 'Aluno',
                    userUnit: o.userUnit || 'Sem Unidade',
                    userEmail: o.userEmail || '',
                    platform: o.platform || 'unknown',
                    firstOpenedAtIso: toIsoOrNull(o.firstOpenedAt),
                    tappedPushAtIso: toIsoOrNull(o.tappedPushAt),
                    readInAppAtIso: toIsoOrNull(o.readInAppAt),
                    lastInteractedAtIso: toIsoOrNull(o.lastInteractedAt)
                };
            });

            return {
                success: true,
                dispatch: serializeDispatchDoc(dispatchSnap),
                opens
            };
        } catch (error) {
            if (error instanceof functions.https.HttpsError) throw error;
            console.error('[Push Report] Erro ao carregar relatório:', error);
            throw new functions.https.HttpsError('internal', error.message || 'Erro ao carregar relatório.');
        }
    });

exports._computeNextOccurrence = computeNextOccurrence;
exports._matchesSelectedUnits = matchesSelectedUnits;
exports._aggregateReceiptResults = aggregateReceiptResults;
