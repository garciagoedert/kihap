import { db } from './firebase-config.js';
import {
    collection, getDocs, doc, getDoc, updateDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { getCurrentUser } from './auth.js';
import QrScanner from './qr-scanner.min.js';

function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeText(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

function digitsOnly(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\D/g, '');
}

function extractSeatList(saleData) {
    const seats = [];
    const pushSeat = (s) => {
        if (s === null || s === undefined) return;
        const clean = String(s).trim();
        if (clean && !seats.includes(clean)) seats.push(clean);
    };

    pushSeat(saleData?.seatId);
    if (Array.isArray(saleData?.selectedSeats)) {
        saleData.selectedSeats.forEach(pushSeat);
    } else if (typeof saleData?.selectedSeats === 'string') {
        saleData.selectedSeats.split(',').forEach(pushSeat);
    }
    return seats;
}

function extractSaleCandidate(raw) {
    if (raw === null || raw === undefined) return '';
    let value = String(raw).trim().replace(/^#+/, '').trim();
    if (!value) return '';

    // Se vier URL no QR ou na busca, tenta extrair ?saleId= / ?id= ou o último segmento
    if (/^https?:\/\//i.test(value)) {
        try {
            const url = new URL(value);
            const paramId = url.searchParams.get('saleId') || url.searchParams.get('id') || url.searchParams.get('ticket');
            if (paramId) {
                value = paramId.trim().replace(/^#+/, '');
            } else {
                const segments = url.pathname.split('/').filter(Boolean);
                if (segments.length > 0) {
                    value = segments[segments.length - 1].trim();
                }
            }
        } catch (_) {
            // Mantém texto original caso a URL seja inválida
        }
    }

    return value;
}

function getCreatedMillis(created) {
    if (!created) return 0;
    if (typeof created.toMillis === 'function') return created.toMillis();
    if (typeof created.toDate === 'function') return created.toDate().getTime();
    const parsed = new Date(created).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
}

function formatTimestamp(ts) {
    if (!ts) return 'N/A';
    try {
        const d = typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts);
        if (Number.isNaN(d.getTime())) return 'N/A';
        return d.toLocaleString('pt-BR');
    } catch (_) {
        return 'N/A';
    }
}

function getPaymentBadgeHtml(paymentStatus) {
    const st = normalizeText(paymentStatus);
    if (st === 'paid' || st === 'approved') {
        return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800"><i class="fas fa-check-circle text-[10px]"></i> Pago / Confirmado</span>`;
    }
    if (st === 'pending' || st === 'waiting_payment') {
        return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700"><i class="fas fa-clock text-[10px]"></i> Pagamento Pendente</span>`;
    }
    if (st === 'canceled' || st === 'cancelled' || st === 'failed' || st === 'refunded') {
        const label = st === 'refunded' ? 'Estornado' : 'Cancelado / Recusado';
        return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border border-rose-300 dark:border-rose-700"><i class="fas fa-times-circle text-[10px]"></i> ${label}</span>`;
    }
    return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-700">${escapeHtml(paymentStatus || 'Status não informado')}</span>`;
}

export async function setupCheckinPage() {
    const videoElem = document.getElementById('scanner-video');
    const statusElem = document.getElementById('scanner-status');
    const resultContainer = document.getElementById('result-container');
    const searchForm = document.getElementById('manual-search-form');
    const searchInput = document.getElementById('search-input');
    const restartBtn = document.getElementById('btn-restart-scanner');
    const cameraBadge = document.getElementById('camera-badge');
    const cacheStatusElem = document.getElementById('cache-status');
    const refreshCacheBtn = document.getElementById('btn-refresh-cache');

    const currentUser = await getCurrentUser();
    if (!currentUser) {
        window.location.href = 'login.html';
        return;
    }

    let cachedSales = null;
    let ticketProductIds = new Set();
    let cachePromise = null;
    let isProcessing = false;

    const setCacheStatus = (text, tone = 'muted') => {
        if (!cacheStatusElem) return;
        cacheStatusElem.textContent = text;
        cacheStatusElem.className = 'truncate ';
        if (tone === 'error') {
            cacheStatusElem.className += 'text-rose-600 dark:text-rose-400 font-semibold';
        } else if (tone === 'ready') {
            cacheStatusElem.className += 'text-emerald-700 dark:text-emerald-400 font-medium';
        } else {
            cacheStatusElem.className += 'text-gray-500 dark:text-gray-400';
        }
    };

    const setCameraBadge = (active, label) => {
        if (!cameraBadge) return;
        if (active) {
            cameraBadge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800';
            cameraBadge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span> ${escapeHtml(label || 'Ativa')}`;
        } else {
            cameraBadge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 dark:bg-gray-800 text-gray-500 border border-gray-200 dark:border-gray-700';
            cameraBadge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-gray-400"></span> ${escapeHtml(label || 'Pausada')}`;
        }
    };

    const displayResult = (html, status) => {
        resultContainer.innerHTML = html;
        resultContainer.className = 'p-6 border-2 rounded-2xl transition-all duration-300';
        switch (status) {
            case 'success':
                resultContainer.classList.add('border-emerald-500', 'bg-emerald-50/70', 'dark:bg-emerald-950/20', 'text-left');
                break;
            case 'warning':
                resultContainer.classList.add('border-amber-500', 'bg-amber-50/70', 'dark:bg-amber-950/20', 'text-left');
                break;
            case 'error':
                resultContainer.classList.add('border-rose-500', 'bg-rose-50/70', 'dark:bg-rose-950/20', 'text-center');
                break;
            default:
                resultContainer.classList.add('border-gray-200', 'dark:border-gray-800', 'border-dashed', 'bg-gray-50/50', 'dark:bg-gray-900/20', 'text-left');
        }
    };

    const buildCacheEntry = (id, data) => {
        const seats = extractSeatList(data);
        const isTicketCandidate = !data.productId ||
            ticketProductIds.has(data.productId) ||
            Boolean(data.isEvent) ||
            Boolean(data.isTicket) ||
            Boolean(data.hasSeatMap) ||
            seats.length > 0;

        const nameFields = [
            data.userName,
            data.payerName,
            data.buyerName,
            data.studentName
        ].filter(Boolean);

        const emailFields = [
            data.userEmail,
            data.payerEmail
        ].filter(Boolean);

        const searchText = normalizeText([
            ...nameFields,
            ...emailFields,
            data.productName,
            data.locationName,
            data.locationVenue,
            data.sessionLabel,
            data.sessionName
        ].filter(Boolean).join(' '));

        const cpfDigits = digitsOnly(data.userCpf || data.payerCpf || data.cpf);
        const seatsNorm = seats.map(s => normalizeText(s));
        const paymentNorm = normalizeText(data.paymentStatus);

        return {
            id,
            idLower: id.toLowerCase(),
            raw: data,
            seats,
            seatsNorm,
            isTicketCandidate,
            searchText,
            cpfDigits,
            attendeeNumberLower: normalizeText(data.attendeeNumber),
            orderRefsLower: [
                data.cieloOrderNumber,
                data.mpPreferenceId,
                data.stripeSessionId,
                data.paymentId
            ].map(v => normalizeText(v)).filter(Boolean),
            createdMs: getCreatedMillis(data.created),
            isPaid: paymentNorm === 'paid' || paymentNorm === 'approved',
            checkinStatus: data.checkinStatus || 'pendente',
            paymentStatus: data.paymentStatus || ''
        };
    };

    const upsertCacheEntry = (id, data) => {
        if (!Array.isArray(cachedSales)) return;
        const nextEntry = buildCacheEntry(id, data);
        const idx = cachedSales.findIndex(item => item.id === id);
        if (idx >= 0) {
            cachedSales[idx] = nextEntry;
        } else {
            cachedSales.unshift(nextEntry);
        }
    };

    const ensureCacheLoaded = async (force = false) => {
        if (cachedSales !== null && !force) {
            return cachedSales;
        }
        if (cachePromise && !force) {
            return cachePromise;
        }

        if (refreshCacheBtn) {
            refreshCacheBtn.disabled = true;
            refreshCacheBtn.querySelector('i')?.classList.add('fa-spin');
        }
        setCacheStatus('Atualizando base de ingressos...');

        cachePromise = (async () => {
            try {
                const [productsSnap, salesSnap] = await Promise.all([
                    getDocs(collection(db, 'products')),
                    getDocs(collection(db, 'inscricoesFaixaPreta'))
                ]);

                const nextTicketIds = new Set();
                productsSnap.forEach((pDoc) => {
                    const pData = pDoc.data();
                    if (pData && (pData.isTicket || pData.isEvent || pData.hasSeatMap)) {
                        nextTicketIds.add(pDoc.id);
                    }
                });
                ticketProductIds = nextTicketIds;

                const nextSales = [];
                salesSnap.forEach((sDoc) => {
                    nextSales.push(buildCacheEntry(sDoc.id, sDoc.data()));
                });

                nextSales.sort((a, b) => {
                    if (a.isPaid !== b.isPaid) return a.isPaid ? -1 : 1;
                    return b.createdMs - a.createdMs;
                });

                cachedSales = nextSales;
                const ticketCount = nextSales.filter(s => s.isTicketCandidate).length;
                setCacheStatus(`Base pronta (${ticketCount} ingressos carregados)`, 'ready');
                return cachedSales;
            } catch (err) {
                console.error('Erro ao carregar base de ingressos:', err);
                setCacheStatus('Erro ao carregar base (tente atualizar)', 'error');
                throw err;
            } finally {
                cachePromise = null;
                if (refreshCacheBtn) {
                    refreshCacheBtn.disabled = false;
                    refreshCacheBtn.querySelector('i')?.classList.remove('fa-spin');
                }
            }
        })();

        return cachePromise;
    };

    const renderPickerList = (matches, headingText) => {
        const total = matches.length;
        const visible = matches.slice(0, 30);

        let html = `<p class="font-bold text-sm text-gray-800 dark:text-gray-200 mb-3">${escapeHtml(headingText)} (${total}):</p>`;
        if (total > 30) {
            html += `<p class="text-xs text-amber-700 dark:text-amber-400 mb-3">Exibindo os 30 primeiros resultados. Refine a busca por sobrenome, CPF, cadeira ou ID para filtrar mais.</p>`;
        }
        html += '<ul class="space-y-2 text-left">';

        visible.forEach((entry) => {
            const s = entry.raw;
            const displayName = s.userName || s.payerName || s.buyerName || s.studentName || 'N/A';
            const seatStr = entry.seats.length > 0 ? `Cadeira ${entry.seats.join(', ')}` : null;
            const payNorm = normalizeText(s.paymentStatus);
            const payLabel = (payNorm === 'paid' || payNorm === 'approved')
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">Pago</span>'
                : (payNorm === 'pending' || payNorm === 'waiting_payment')
                    ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">Pendente</span>'
                    : '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">Cancelado</span>';
            const checkinLabel = s.checkinStatus === 'realizado'
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">Check-in OK</span>'
                : '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300">Aguardando</span>';

            html += `
                <li class="p-3 bg-white dark:bg-gray-800/80 border border-gray-200 dark:border-gray-700 rounded-xl hover:border-blue-500 hover:shadow-sm transition-all">
                    <button type="button" class="select-sale-btn w-full text-left" data-id="${escapeHtml(entry.id)}">
                        <div class="flex flex-wrap items-center justify-between gap-2">
                            <div>
                                <strong class="text-gray-900 dark:text-white font-bold">${escapeHtml(displayName)}</strong>
                                <span class="text-xs font-mono text-gray-400 ml-1">#${escapeHtml(entry.id.slice(-8).toUpperCase())}</span>
                            </div>
                            <div class="flex flex-wrap items-center gap-1.5">
                                ${seatStr ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">${escapeHtml(seatStr)}</span>` : ''}
                                ${payLabel}
                                ${checkinLabel}
                            </div>
                        </div>
                        <div class="text-xs text-blue-600 dark:text-blue-400 font-semibold mt-1">${escapeHtml(s.productName || 'Produto Kihap')}</div>
                        <div class="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
                            ${escapeHtml(s.userEmail || s.payerEmail || '')}${s.locationName ? ` • ${escapeHtml(s.locationName)}` : ''}${s.sessionLabel ? ` • ${escapeHtml(s.sessionLabel)}` : ''}
                        </div>
                    </button>
                </li>
            `;
        });

        html += '</ul>';
        displayResult(html, null);
    };

    const renderSaleDetail = (saleId, saleData) => {
        upsertCacheEntry(saleId, saleData);

        const participantName = saleData.userName || saleData.payerName || saleData.buyerName || saleData.studentName || 'N/A';
        const participantEmail = saleData.userEmail || saleData.payerEmail || '';
        const seats = extractSeatList(saleData);
        const seatDisplay = seats.length > 0 ? seats.join(', ') : null;
        const payNorm = normalizeText(saleData.paymentStatus);
        const isPaymentWarning = payNorm === 'pending' || payNorm === 'waiting_payment' || payNorm === 'canceled' || payNorm === 'cancelled' || payNorm === 'failed' || payNorm === 'refunded';

        let resultHtml = `
            <div class="mb-4 pb-4 border-b border-gray-200 dark:border-gray-700/60">
                <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div class="flex flex-wrap items-center gap-2">
                        <span class="text-xs font-black uppercase tracking-wider text-blue-600 dark:text-blue-400">Dados do Participante</span>
                        ${getPaymentBadgeHtml(saleData.paymentStatus)}
                    </div>
                    <span class="text-xs font-mono text-gray-500 dark:text-gray-400" title="${escapeHtml(saleId)}">#${escapeHtml(saleId.slice(-8).toUpperCase())}</span>
                </div>
                <h3 class="text-xl font-black text-gray-900 dark:text-white leading-tight">${escapeHtml(participantName)}</h3>
                ${participantEmail ? `<p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(participantEmail)}</p>` : ''}
                <p class="text-sm font-semibold text-gray-700 dark:text-gray-300 mt-1.5">${escapeHtml(saleData.productName || 'N/A')}</p>
                ${saleData.userSize ? `<span class="inline-block mt-2 px-2.5 py-0.5 rounded-md text-xs font-bold bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300">Tamanho: ${escapeHtml(saleData.userSize)}</span>` : ''}
                <p class="text-xs text-gray-400 dark:text-gray-500 mt-2">Comprado em: ${escapeHtml(formatTimestamp(saleData.created))}</p>
            </div>
        `;

        if (isPaymentWarning) {
            resultHtml += `
                <div class="mb-4 p-3 rounded-xl border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 text-xs font-semibold">
                    <i class="fas fa-exclamation-circle mr-1"></i> Atenção: o pagamento deste registro está com status "${escapeHtml(saleData.paymentStatus)}". Confirme antes de liberar a entrada.
                </div>
            `;
        }

        if (seatDisplay || saleData.sessionLabel || saleData.locationName) {
            resultHtml += `
                <div class="mb-4 p-4 bg-amber-50 dark:bg-amber-950/40 border-2 border-amber-500 rounded-2xl text-center shadow-sm">
                    <span class="text-amber-800 dark:text-amber-300 block uppercase text-[11px] font-black tracking-widest mb-1">🪑 Assento Marcado / Cadeira</span>
                    <div class="text-gray-900 dark:text-white font-black text-3xl tracking-tight">${seatDisplay ? `CADEIRA ${escapeHtml(seatDisplay)}` : 'Sem Cadeira Marcada'}</div>
                    ${saleData.locationName ? `<p class="text-xs font-semibold text-gray-700 dark:text-gray-200 mt-2">📍 <strong>Local:</strong> ${escapeHtml(saleData.locationName)}${saleData.locationVenue ? ` - ${escapeHtml(saleData.locationVenue)}` : ''}</p>` : ''}
                    ${saleData.locationAddress ? `<p class="text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(saleData.locationAddress)}</p>` : ''}
                    ${saleData.sessionLabel ? `<p class="text-xs font-bold text-blue-700 dark:text-blue-300 mt-2">🕒 <strong>Sessão:</strong> ${escapeHtml(saleData.sessionLabel)}</p>` : ''}
                </div>
            `;
        }

        if (saleData.isEvent || saleData.attendeeNumber || saleData.eventRing || saleData.eventDay) {
            resultHtml += `
                <div class="mb-4 p-4 bg-white dark:bg-gray-800/80 border border-gray-200 dark:border-gray-700 rounded-xl grid grid-cols-2 gap-3 text-left">
                    <div>
                        <span class="text-gray-400 block uppercase text-[10px] font-bold tracking-widest">Número</span>
                        <span class="text-amber-600 dark:text-amber-400 font-black text-2xl">#${escapeHtml(saleData.attendeeNumber || '---')}</span>
                    </div>
                    <div>
                        <span class="text-gray-400 block uppercase text-[10px] font-bold tracking-widest">Ringue</span>
                        <span class="text-gray-900 dark:text-white font-black text-2xl">${escapeHtml(saleData.eventRing || 'TBD')}</span>
                    </div>
                    <div>
                        <span class="text-gray-400 block uppercase text-[10px] font-bold tracking-widest">Dia</span>
                        <span class="text-gray-800 dark:text-gray-200 font-bold text-sm">${escapeHtml(saleData.eventDay || 'TBD')}</span>
                    </div>
                    <div>
                        <span class="text-gray-400 block uppercase text-[10px] font-bold tracking-widest">Horário</span>
                        <span class="text-gray-800 dark:text-gray-200 font-bold text-sm">${escapeHtml(saleData.eventTime || 'TBD')}</span>
                    </div>
                </div>
            `;
        }

        if (saleData.checkinStatus === 'realizado') {
            resultHtml += `
                <div class="mt-4 p-4 bg-amber-500/15 border border-amber-500/30 rounded-xl text-center">
                    <div class="inline-flex items-center gap-1.5 font-bold text-amber-700 dark:text-amber-400 text-sm uppercase tracking-wide">
                        <i class="fas fa-exclamation-triangle"></i> Check-in Já Realizado
                    </div>
                    <p class="text-xs text-gray-600 dark:text-gray-400 mt-1">
                        Efetuado em ${escapeHtml(formatTimestamp(saleData.checkinTimestamp))}${saleData.checkinByName ? ` por ${escapeHtml(saleData.checkinByName)}` : ''}
                    </p>
                </div>
                <button type="button" class="btn-scan-next mt-3 w-full py-2.5 px-4 bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 font-semibold text-xs uppercase tracking-wider rounded-xl transition-all flex items-center justify-center gap-2">
                    <i class="fas fa-redo-alt text-xs"></i> Ler Próximo Ingresso
                </button>
            `;
            displayResult(resultHtml, 'warning');
        } else {
            resultHtml += `
                <button id="confirm-checkin-btn" type="button" data-id="${escapeHtml(saleId)}" class="mt-4 w-full py-3.5 px-6 font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-md transition-all text-sm uppercase tracking-wider flex items-center justify-center gap-2">
                    <i class="fas fa-check-circle"></i> Confirmar Entrada / Check-in
                </button>
                <button type="button" class="btn-scan-next mt-2 w-full py-2 px-4 text-gray-500 hover:text-gray-700 dark:text-gray-400 text-xs font-semibold">
                    Cancelar e ler próximo
                </button>
            `;
            displayResult(resultHtml, isPaymentWarning ? 'warning' : 'success');
        }
    };

    const processSale = async (rawInput) => {
        if (isProcessing) return;
        const candidateId = extractSaleCandidate(rawInput);
        if (!candidateId) {
            displayResult('<p class="text-rose-600 dark:text-rose-400 font-bold">Código do ingresso inválido.</p>', 'error');
            return;
        }

        isProcessing = true;
        displayResult(`
            <div class="py-6 text-center">
                <i class="fas fa-spinner fa-spin text-2xl text-blue-600 mb-2"></i>
                <p class="text-sm font-semibold text-gray-700 dark:text-gray-300">Validando ingresso...</p>
            </div>
        `, null);

        try {
            // Fast path: busca direta pelo ID do documento (sempre atualizado)
            if (!candidateId.includes('/') && candidateId.length >= 10) {
                const directSnap = await getDoc(doc(db, 'inscricoesFaixaPreta', candidateId));
                if (directSnap.exists()) {
                    renderSaleDetail(directSnap.id, directSnap.data());
                    return;
                }
            }

            // Fallback: busca na base em cache por ID parcial (prefixo/sufixo), número do participante ou ID de pedido/pagamento
            const sales = await ensureCacheLoaded();
            const candidateLower = candidateId.toLowerCase();
            const matches = sales.filter((entry) =>
                entry.idLower === candidateLower ||
                entry.idLower.endsWith(candidateLower) ||
                entry.idLower.startsWith(candidateLower) ||
                (entry.attendeeNumberLower && entry.attendeeNumberLower === candidateLower) ||
                entry.orderRefsLower.some(ref => ref === candidateLower)
            );

            if (matches.length === 1) {
                const freshSnap = await getDoc(doc(db, 'inscricoesFaixaPreta', matches[0].id));
                if (freshSnap.exists()) {
                    renderSaleDetail(freshSnap.id, freshSnap.data());
                    return;
                }
            } else if (matches.length > 1) {
                renderPickerList(matches, 'Múltiplos registros encontrados para este código');
                return;
            }

            displayResult(`
                <div class="py-4">
                    <div class="w-12 h-12 rounded-full bg-rose-100 dark:bg-rose-950/50 text-rose-600 flex items-center justify-center mx-auto mb-3">
                        <i class="fas fa-times text-xl"></i>
                    </div>
                    <h3 class="text-lg font-bold text-gray-900 dark:text-white">Ingresso Não Encontrado</h3>
                    <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">
                        Nenhuma compra encontrada para: <span class="font-mono text-xs break-all">${escapeHtml(String(rawInput).trim())}</span>
                    </p>
                    <button type="button" class="btn-scan-next mt-4 px-4 py-2 bg-gray-100 hover:bg-gray-200 dark:bg-gray-800 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200 text-xs font-bold uppercase rounded-xl">
                        Escanear Próximo
                    </button>
                </div>
            `, 'error');
        } catch (error) {
            console.error('Erro ao processar venda:', error);
            displayResult('<p class="text-rose-600 dark:text-rose-400">Ocorreu um erro ao verificar o ingresso. Tente novamente.</p>', 'error');
        } finally {
            isProcessing = false;
        }
    };

    const handleManualSearch = async (e) => {
        e.preventDefault();
        const searchTerm = searchInput.value.trim();
        if (!searchTerm) return;

        displayResult(`
            <div class="py-6 text-center">
                <i class="fas fa-spinner fa-spin text-2xl text-blue-600 mb-2"></i>
                <p class="text-sm font-semibold text-gray-700 dark:text-gray-300">Buscando ingresso...</p>
            </div>
        `, null);

        try {
            const candidateId = extractSaleCandidate(searchTerm);
            // Se for um ID completo do Firestore (20 caracteres), busca direto antes mesmo do cache
            if (candidateId && !candidateId.includes('/') && candidateId.length === 20) {
                const saleSnap = await getDoc(doc(db, 'inscricoesFaixaPreta', candidateId));
                if (saleSnap.exists()) {
                    renderSaleDetail(saleSnap.id, saleSnap.data());
                    return;
                }
            }

            const sales = await ensureCacheLoaded();
            const normalizedQuery = normalizeText(searchTerm);
            const cleanIdQuery = normalizeText(candidateId);
            const queryDigits = digitsOnly(searchTerm);

            const ticketPool = sales.filter(s => s.isTicketCandidate);
            const matchEntry = (entry) => {
                if (normalizedQuery && entry.searchText.includes(normalizedQuery)) return true;
                if (queryDigits.length >= 3 && entry.cpfDigits && entry.cpfDigits.includes(queryDigits)) return true;
                if (cleanIdQuery.length >= 4 && (
                    entry.idLower.includes(cleanIdQuery) ||
                    entry.orderRefsLower.some(ref => ref.includes(cleanIdQuery))
                )) return true;
                if (normalizedQuery && entry.seatsNorm.some(seat => seat === normalizedQuery || seat.includes(normalizedQuery))) return true;
                if (normalizedQuery && entry.attendeeNumberLower && entry.attendeeNumberLower === normalizedQuery) return true;
                return false;
            };

            const results = ticketPool.filter(matchEntry);

            if (results.length === 0) {
                displayResult(`
                    <div class="py-4 text-center">
                        <i class="fas fa-search text-gray-400 text-xl mb-2"></i>
                        <p class="text-sm font-bold text-gray-700 dark:text-gray-300">Nenhum ingresso encontrado</p>
                        <p class="text-xs text-gray-400 mt-1">Verifique o nome, CPF, cadeira ou ID digitado — ou clique em "Atualizar base" se acabou de comprar.</p>
                    </div>
                `, 'error');
            } else if (results.length === 1) {
                await processSale(results[0].id);
            } else {
                renderPickerList(results, 'Múltiplos ingressos encontrados. Selecione');
            }
        } catch (error) {
            console.error('Erro na busca manual:', error);
            displayResult('<p class="text-rose-600 dark:text-rose-400">Ocorreu um erro na busca. Tente novamente.</p>', 'error');
        }
    };

    const handleConfirmCheckin = async (e) => {
        const btn = e.target.closest('#confirm-checkin-btn');
        const saleId = btn?.dataset?.id;
        if (!saleId || !btn) return;

        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Confirmando...';

        try {
            const saleRef = doc(db, 'inscricoesFaixaPreta', saleId);
            await updateDoc(saleRef, {
                checkinStatus: 'realizado',
                checkinTimestamp: serverTimestamp(),
                checkinBy: currentUser.uid,
                checkinByName: currentUser.displayName || currentUser.email || ''
            });
            await processSale(saleId);
        } catch (error) {
            console.error('Erro ao confirmar check-in:', error);
            btn.disabled = false;
            btn.innerHTML = '<i class="fas fa-check-circle"></i> Confirmar Entrada / Check-in';

            const message = error?.code === 'permission-denied'
                ? 'Sem permissão para confirmar check-in. Confirme se seu usuário possui acesso administrativo/staff.'
                : 'Ocorreu um erro ao confirmar o check-in. Tente novamente.';
            displayResult(`<p class="text-rose-600 dark:text-rose-400 font-semibold">${escapeHtml(message)}</p>`, 'error');
        }
    };

    // Inicialização do QR Scanner
    let qrScanner = null;
    const startScanner = () => {
        if (!videoElem) return;
        if (!qrScanner) {
            qrScanner = new QrScanner(
                videoElem,
                (result) => {
                    const decodedText = typeof result === 'string' ? result : result?.data;
                    console.log('decoded qr code:', decodedText);
                    qrScanner.stop();
                    setCameraBadge(false, 'Leitura Feita');
                    if (statusElem) statusElem.textContent = 'QR Code detectado! Verificando...';
                    processSale(decodedText);
                },
                {
                    highlightScanRegion: true,
                    highlightCodeOutline: true,
                    preferredCamera: 'environment',
                    maxScansPerSecond: 10,
                    returnDetailedScanResult: true,
                    onDecodeError: (error) => {
                        if (error !== QrScanner.NO_QR_CODE_FOUND && String(error) !== 'No QR code found') {
                            console.warn('[QR decode]', error);
                        }
                    }
                }
            );
        }
        qrScanner.start().then(() => {
            setCameraBadge(true, 'Ativa');
            if (statusElem) statusElem.textContent = 'Aponte a câmera para o QR Code do ingresso';
        }).catch((err) => {
            setCameraBadge(false, 'Erro');
            if (statusElem) {
                statusElem.textContent = `Erro ao iniciar leitor/câmera (${err?.message || 'verifique permissões de vídeo'}). Use a busca manual ao lado.`;
            }
            console.error('Erro ao iniciar QrScanner:', err);
        });
    };

    // Inicia leitor imediatamente e pré-carrega a base em paralelo sem travar a UI
    startScanner();
    ensureCacheLoaded().catch(() => {});

    if (restartBtn) {
        restartBtn.addEventListener('click', () => {
            startScanner();
        });
    }

    if (refreshCacheBtn) {
        refreshCacheBtn.addEventListener('click', () => {
            ensureCacheLoaded(true).catch(() => {});
        });
    }

    searchForm.addEventListener('submit', handleManualSearch);
    resultContainer.addEventListener('click', (e) => {
        if (e.target && e.target.closest('#confirm-checkin-btn')) {
            handleConfirmCheckin(e);
        }
        if (e.target && e.target.closest('.select-sale-btn')) {
            const saleId = e.target.closest('.select-sale-btn').dataset.id;
            processSale(saleId);
        }
        if (e.target && e.target.closest('.btn-scan-next')) {
            startScanner();
        }
    });
}
