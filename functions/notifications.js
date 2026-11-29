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
 * Verifica se a unidade de um aluno corresponde a alguma das unidades selecionadas.
 */
function matchesSelectedUnits(userUnitRaw, unitNames = [], unitName = '') {
    let normalizedTargets = [];
    if (Array.isArray(unitNames) && unitNames.length > 0) {
        normalizedTargets = unitNames
            .map(u => String(u || '').trim().toLowerCase())
            .filter(u => u && u !== 'all');
    } else if (unitName && String(unitName).trim().toLowerCase() !== 'all') {
        normalizedTargets = [String(unitName).trim().toLowerCase()];
    }

    if (normalizedTargets.length === 0) {
        return true;
    }

    const userUnit = String(userUnitRaw || '').trim().toLowerCase();
    if (!userUnit) {
        return false;
    }

    return normalizedTargets.some(
        normUnit => userUnit === normUnit || userUnit.includes(normUnit) || normUnit.includes(userUnit)
    );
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
            snap.forEach(d => {
                const u = d.data();
                if (matchesSelectedUnits(u.unidade || u.unit || u.unitName, effectiveUnitNames, unitName)) {
                    recipients.push({ id: d.id, ...u });
                }
            });
        }
    } else {
        // 'all'
        const snap = await usersRef.get();
        snap.forEach(d => recipients.push({ id: d.id, ...d.data() }));
    }

    console.log(`[Push] Total de usuários correspondentes: ${recipients.length}`);

    // 2. Extrai tokens de push
    const expoPushTokens = new Set();
    const fcmTokens = new Set();
    const userNotificationMap = new Map(); // userId -> { name, tokens }

    for (const r of recipients) {
        const userTokens = [];
        // Expo tokens
        const pTokens = Array.isArray(r.pushTokens) ? r.pushTokens : (r.pushToken ? [r.pushToken] : []);
        for (const t of pTokens) {
            if (typeof t === 'string' && (t.startsWith('ExponentPushToken[') || t.startsWith('ExpoPushToken['))) {
                expoPushTokens.add(t);
                userTokens.push(t);
            }
        }

        // Native FCM tokens
        const fTokens = Array.isArray(r.fcmTokens) ? r.fcmTokens : (r.fcmToken ? [r.fcmToken] : []);
        for (const f of fTokens) {
            if (typeof f === 'string' && f.length > 20) {
                fcmTokens.add(f);
                userTokens.push(f);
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

    let successCount = 0;
    let errorCount = 0;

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
                data: { url: url || '/(tabs)/notificacoes' },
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
                tickets.forEach(ticket => {
                    if (ticket.status === 'ok') successCount++;
                    else errorCount++;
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
                            url: url || '/(tabs)/notificacoes'
                        },
                        android: {
                            priority: 'high',
                            notification: {
                                channelId: 'default',
                                color: '#eab308'
                            }
                        }
                    });
                    successCount += response.successCount;
                    errorCount += response.failureCount;
                } catch (fcmErr) {
                    console.error('[Push] Erro no lote FCM:', fcmErr.message);
                    errorCount += fcmChunk.length;
                }
            }
        }

        // 5. Salva na coleção in-app 'notifications' para cada usuário encontrado
        let batch = db.batch();
        let batchCount = 0;
        for (const [userId] of userNotificationMap) {
            const notifRef = db.collection('notifications').doc();
            batch.set(notifRef, {
                userId: userId,
                title: title.trim(),
                body: body.trim(),
                type: 'push',
                read: false,
                data: { url: url || '/(tabs)/notificacoes' },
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

    // 6. Grava histórico de disparos
    const historyUnitName = targetType === 'unit'
        ? (effectiveUnitNames.length > 0
            ? effectiveUnitNames.join(', ')
            : (unitName && unitName !== 'all' ? unitName : 'Todas as Unidades'))
        : (unitName || 'Todas as Unidades');

    const dispatchRef = await db.collection('push_dispatches').add({
        title: title.trim(),
        body: body.trim(),
        targetType,
        unitName: historyUnitName,
        unitNames: effectiveUnitNames,
        studentId: studentId || null,
        url: url || '/(tabs)/notificacoes',
        testMode: Boolean(testMode),
        isScheduled: Boolean(scheduledDispatchId),
        scheduledDispatchId: scheduledDispatchId || null,
        recurrence: recurrence || null,
        totalRecipients: recipients.length,
        tokensCount: totalTokens,
        successCount,
        errorCount,
        sentBy,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return {
        success: true,
        testMode: Boolean(testMode),
        totalRecipients: recipients.length,
        tokensCount: totalTokens,
        successCount,
        errorCount,
        dispatchId: dispatchRef.id,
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
                const unit = String(u.unidade || u.unit || u.unitName || 'Sem Unidade').trim();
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

exports._computeNextOccurrence = computeNextOccurrence;
exports._matchesSelectedUnits = matchesSelectedUnits;
