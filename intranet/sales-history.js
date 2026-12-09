import { db } from './firebase-config.js';
import { collection, getDocs, getDoc, doc, query, orderBy, where, updateDoc, writeBatch, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";
import { loadComponents } from './common-ui.js';
import { onAuthReady } from './auth.js';

let allSales = [];
let allProducts = [];
const productsByIdMap = new Map();
const mpAccountsMap = new Map();
const cieloAccountsMap = new Map();
let currentPage = 1;
const rowsPerPage = 15;

function escapeHtml(val) {
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function resolveSalePaymentAccount(sale) {
    if (!sale || typeof sale !== 'object') {
        return { gatewayKey: 'other', gateway: 'Outros', account: 'Não identificado' };
    }
    const prod = sale.productId ? (productsByIdMap.get(sale.productId) || allProducts.find(p => p.id === sale.productId)) : null;

    if (sale.saleType === 'manual' || sale.paymentMethod === 'manual_update') {
        return {
            gatewayKey: 'manual',
            gateway: 'Manual',
            account: sale.manualPaymentAccount || 'Manual (Admin)'
        };
    }

    const hasGatewayRef = Boolean(
        sale.paymentProvider ||
        sale.cieloOrderNumber ||
        sale.cieloAccountId ||
        sale.mercadoPagoPreferenceId ||
        sale.mercadoPagoPaymentId ||
        sale.mpAccountId ||
        sale.pagarmeOrderId ||
        sale.stripeSessionId
    );
    if (!hasGatewayRef && (Number(sale.amountTotal || 0) === 0 || sale.paymentMethod === 'free')) {
        return {
            gatewayKey: 'free',
            gateway: 'Gratuito',
            account: 'Gratuito (R$ 0,00)'
        };
    }

    if (sale.paymentProvider === 'cielo' || sale.cieloOrderNumber || sale.cieloAccountId) {
        const accId = sale.cieloAccountId || prod?.cieloAccountId || 'default';
        const accLabel = accId === 'default'
            ? 'KIHAP STORE (Padrão)'
            : (cieloAccountsMap.get(accId) || accId);
        return { gatewayKey: 'cielo', gateway: 'Cielo', account: accLabel };
    }

    if (sale.paymentProvider === 'mercadopago' || sale.mercadoPagoPreferenceId || sale.mercadoPagoPaymentId || sale.mpAccountId) {
        const prodMpAcc = prod && prod.paymentProvider !== 'cielo' ? prod.mpAccountId : '';
        const accId = sale.mpAccountId || prodMpAcc || 'default';
        const accLabel = accId === 'default'
            ? 'STORE MP (Padrão)'
            : (mpAccountsMap.get(accId) || accId);
        return { gatewayKey: 'mercadopago', gateway: 'Mercado Pago', account: accLabel };
    }

    if (sale.paymentProvider === 'pagarme' || sale.pagarmeOrderId) {
        return { gatewayKey: 'pagarme', gateway: 'Pagar.me', account: 'Pagar.me' };
    }

    if (sale.stripeSessionId || sale.paymentProvider === 'stripe') {
        return { gatewayKey: 'stripe', gateway: 'Stripe', account: 'Stripe' };
    }

    return {
        gatewayKey: 'other',
        gateway: sale.paymentProvider || 'Outros',
        account: 'Não identificado'
    };
}

function getSaleSeatLabel(sale) {
    if (!sale) return '';
    if (sale.seatId && String(sale.seatId).trim()) return String(sale.seatId).trim();
    if (Array.isArray(sale.selectedSeats) && sale.selectedSeats.length > 0) {
        return sale.selectedSeats.filter(Boolean).join(', ');
    }
    if (Array.isArray(sale.seats) && sale.seats.length > 0) {
        return sale.seats.filter(Boolean).join(', ');
    }
    return '';
}

function getSaleSessionLabel(sale) {
    if (!sale) return '';
    return sale.sessionLabel || sale.sessionName || '';
}

const NAME_CONNECTORS = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);
let studentAgeIndexCache = null;
let studentAgeIndexPromise = null;

function normalizeText(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanDigits(str) {
    return String(str || '').replace(/\D/g, '');
}

function parseBirthDate(raw) {
    if (!raw) return null;
    const maxYear = new Date().getFullYear();

    if (typeof raw?.toDate === 'function') {
        const d = raw.toDate();
        if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
        return d.getFullYear() >= 1920 && d.getFullYear() <= maxYear ? d : null;
    }

    if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) return null;
        return raw.getFullYear() >= 1920 && raw.getFullYear() <= maxYear ? raw : null;
    }

    const s = String(raw).trim();
    if (!s) return null;

    // YYYY-MM-DD ou ISO começando com YYYY-MM-DD: constrói no calendário local para evitar desvio de fuso
    const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
    if (isoMatch) {
        const year = Number(isoMatch[1]);
        const month = Number(isoMatch[2]);
        const day = Number(isoMatch[3]);
        if (year < 1920 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return null;
        const d = new Date(year, month - 1, day);
        if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
        return d;
    }

    // DD/MM/YYYY
    const brMatch = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (brMatch) {
        const day = Number(brMatch[1]);
        const month = Number(brMatch[2]);
        const year = Number(brMatch[3]);
        if (year < 1920 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return null;
        const d = new Date(year, month - 1, day);
        if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
        return d;
    }

    const parsed = new Date(s);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.getFullYear() >= 1920 && parsed.getFullYear() <= maxYear ? parsed : null;
}

function calculateAgeFromBirthDate(birthDate, refDate = new Date()) {
    if (!(birthDate instanceof Date) || Number.isNaN(birthDate.getTime())) return null;
    let age = refDate.getFullYear() - birthDate.getFullYear();
    const m = refDate.getMonth() - birthDate.getMonth();
    if (m < 0 || (m === 0 && refDate.getDate() < birthDate.getDate())) {
        age -= 1;
    }
    return age >= 0 && age <= 110 ? age : null;
}

function formatBirthDatePtBr(birthDate) {
    if (!(birthDate instanceof Date) || Number.isNaN(birthDate.getTime())) return '';
    const dd = String(birthDate.getDate()).padStart(2, '0');
    const mm = String(birthDate.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${birthDate.getFullYear()}`;
}

function extractRecordEmails(rec) {
    const emails = new Set();
    const addEmail = (val) => {
        const norm = String(val || '').trim().toLowerCase();
        if (norm && norm.includes('@')) emails.add(norm);
    };
    addEmail(rec?.email);
    addEmail(rec?.userEmail);
    if (Array.isArray(rec?.contacts)) {
        rec.contacts.forEach((c) => {
            if (c && (c.contactType === 'E-mail' || c.idContactType === 4 || String(c.description || '').includes('@'))) {
                addEmail(c.description);
            }
        });
    }
    return Array.from(emails);
}

function getFirstAndLastTokens(normName) {
    const tokens = normalizeText(normName)
        .split(' ')
        .filter(t => t && !NAME_CONNECTORS.has(t));
    if (tokens.length === 0) return { first: '', last: '', tokens: [] };
    return {
        first: tokens[0],
        last: tokens[tokens.length - 1],
        tokens
    };
}

function namesAreCompatible(saleNormName, candidateNormName) {
    const a = normalizeText(saleNormName);
    const b = normalizeText(candidateNormName);
    if (!a || !b) return false;
    if (a === b || a.includes(b) || b.includes(a)) return true;
    const firstA = getFirstAndLastTokens(a).first;
    const firstB = getFirstAndLastTokens(b).first;
    return Boolean(firstA && firstB && firstA === firstB);
}

function unitMatches(saleUnitNorm, recUnitNorm) {
    if (!saleUnitNorm || !recUnitNorm) return false;
    const cleanA = saleUnitNorm.replace(/-/g, ' ');
    const cleanB = recUnitNorm.replace(/-/g, ' ');
    return cleanA === cleanB || cleanA.includes(cleanB) || cleanB.includes(cleanA);
}

function extractRawBirthDate(rec) {
    if (!rec || typeof rec !== 'object') return null;
    return rec.birthDate || rec.dataNascimento || rec.birthday || rec.birth_date || rec.dtNascimento || rec.alunoDataNascimento || null;
}

function buildStudentAgeLookupIndex(userRecords = [], evoRecords = []) {
    const usersById = new Map();
    const evoById = new Map();
    const evoByName = new Map();
    const usersByName = new Map();
    const evoByEmail = new Map();
    const evoByCpf = new Map();
    const usersByEmail = new Map();
    const usersByCpf = new Map();
    const evoList = [];

    const pushToMap = (map, key, val) => {
        if (!key) return;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(val);
    };

    const normalizeEvoRecord = (raw, fallbackId = '') => {
        const idMember = String(raw?.idMember || raw?.id || fallbackId || '').trim();
        const fullName = raw?.name || `${raw?.firstName || ''} ${raw?.lastName || ''}`;
        const normName = normalizeText(fullName);
        const tokensInfo = getFirstAndLastTokens(normName);
        return {
            sourceType: 'evo',
            id: idMember,
            normName,
            firstToken: tokensInfo.first,
            lastToken: tokensInfo.last,
            unitNorm: normalizeText(raw?.unitId || raw?.branchName || ''),
            emails: extractRecordEmails(raw),
            cpf: cleanDigits(raw?.document || raw?.cpf),
            birthDate: parseBirthDate(extractRawBirthDate(raw))
        };
    };

    const normalizeUserRecord = (raw, docId = '') => {
        const id = String(raw?.uid || raw?.id || docId || '').trim();
        const fullName = raw?.name || raw?.nome || `${raw?.firstName || ''} ${raw?.lastName || ''}`;
        const normName = normalizeText(fullName);
        const tokensInfo = getFirstAndLastTokens(normName);
        return {
            sourceType: 'user',
            id,
            normName,
            firstToken: tokensInfo.first,
            lastToken: tokensInfo.last,
            unitNorm: normalizeText(raw?.unidade || raw?.unit || raw?.unitName || ''),
            emails: extractRecordEmails(raw),
            cpf: cleanDigits(raw?.cpf || raw?.document),
            evoMemberId: raw?.evoMemberId ? String(raw.evoMemberId).trim() : '',
            birthDate: parseBirthDate(extractRawBirthDate(raw))
        };
    };

    for (const rawEvo of evoRecords) {
        const entry = normalizeEvoRecord(rawEvo, rawEvo?.id);
        if (entry.id && !evoById.has(entry.id)) {
            evoById.set(entry.id, entry);
        }
        evoList.push(entry);
        pushToMap(evoByName, entry.normName, entry);
        entry.emails.forEach(em => pushToMap(evoByEmail, em, entry));
        if (entry.cpf.length >= 11) pushToMap(evoByCpf, entry.cpf, entry);
    }

    for (const rawUser of userRecords) {
        const entry = normalizeUserRecord(rawUser, rawUser?.id);
        if (entry.id) usersById.set(entry.id, entry);
        pushToMap(usersByName, entry.normName, entry);
        entry.emails.forEach(em => pushToMap(usersByEmail, em, entry));
        if (entry.cpf.length >= 11) pushToMap(usersByCpf, entry.cpf, entry);
    }

    return {
        usersById,
        evoById,
        evoByName,
        usersByName,
        evoByEmail,
        evoByCpf,
        usersByEmail,
        usersByCpf,
        evoList
    };
}

async function getStudentAgeLookupIndex() {
    if (studentAgeIndexCache) return studentAgeIndexCache;
    if (studentAgeIndexPromise) return studentAgeIndexPromise;

    studentAgeIndexPromise = (async () => {
        const [usersRes, evoRes, evoCacheRes] = await Promise.allSettled([
            getDocs(collection(db, 'users')),
            getDocs(collection(db, 'evo_students')),
            getDocs(collection(db, 'evo_students_cache'))
        ]);

        const userRecords = [];
        if (usersRes.status === 'fulfilled') {
            usersRes.value.forEach(d => userRecords.push({ id: d.id, ...d.data() }));
        } else {
            console.warn('[Sales Export] Falha ao carregar coleção users:', usersRes.reason);
        }

        const evoRecords = [];
        const seenEvoIds = new Set();
        if (evoRes.status === 'fulfilled') {
            evoRes.value.forEach(d => {
                const rec = { id: d.id, ...d.data() };
                const mId = String(rec.idMember || d.id).trim();
                if (mId) seenEvoIds.add(mId);
                evoRecords.push(rec);
            });
        } else {
            console.warn('[Sales Export] Falha ao carregar coleção evo_students:', evoRes.reason);
        }

        if (evoCacheRes.status === 'fulfilled') {
            evoCacheRes.value.forEach(d => {
                const students = d.data()?.students;
                if (Array.isArray(students)) {
                    students.forEach(st => {
                        const mId = String(st?.idMember || st?.id || '').trim();
                        if (mId && seenEvoIds.has(mId)) return;
                        if (mId) seenEvoIds.add(mId);
                        evoRecords.push({ unitId: st?.unitId || d.id, ...st });
                    });
                }
            });
        } else {
            console.warn('[Sales Export] Falha ao carregar coleção evo_students_cache:', evoCacheRes.reason);
        }

        studentAgeIndexCache = buildStudentAgeLookupIndex(userRecords, evoRecords);
        return studentAgeIndexCache;
    })().catch((err) => {
        studentAgeIndexPromise = null;
        throw err;
    });

    return studentAgeIndexPromise;
}

function resolveCandidateBirthDate(cand, index) {
    if (!cand) return null;
    if (cand.birthDate) return cand.birthDate;
    if (cand.sourceType === 'user' && cand.evoMemberId && index?.evoById) {
        return index.evoById.get(cand.evoMemberId)?.birthDate || null;
    }
    return null;
}

function pickBestCandidate(candidates, saleEmails, saleCpf, saleUnitNorm, index) {
    const scored = [];
    for (const cand of candidates) {
        const bd = resolveCandidateBirthDate(cand, index);
        if (!bd) continue;
        let score = cand.sourceType === 'evo' ? 1 : 0;
        if (saleEmails.some(em => cand.emails?.includes(em))) score += 4;
        if (saleCpf && cand.cpf === saleCpf) score += 4;
        if (unitMatches(saleUnitNorm, cand.unitNorm)) score += 2;
        scored.push({ birthDate: bd, score, dateKey: formatBirthDatePtBr(bd) });
    }
    if (scored.length === 0) return null;
    scored.sort((a, b) => b.score - a.score);
    return scored[0].birthDate;
}

function resolveSaleAgeInfo(sale, index, refDate = new Date()) {
    const rawSaleAge = sale?.userAge;
    const hasSaleAge = rawSaleAge !== null && rawSaleAge !== undefined && String(rawSaleAge).trim() !== '' && String(rawSaleAge).trim().toUpperCase() !== 'N/A';
    const existingAge = hasSaleAge ? rawSaleAge : null;

    if (!index) {
        return {
            age: existingAge,
            birthDateFormatted: null,
            source: existingAge !== null ? 'sale' : null
        };
    }

    const saleNormName = normalizeText(sale?.userName);
    const saleTokens = getFirstAndLastTokens(saleNormName);
    const saleUnitNorm = normalizeText(sale?.userUnit);
    const saleEmails = extractRecordEmails(sale);
    const saleCpf = cleanDigits(sale?.userCpf);

    let resolvedBirthDate = null;

    // 1. Correspondência exata do nome em evo_students
    if (saleNormName && index.evoByName.has(saleNormName)) {
        resolvedBirthDate = pickBestCandidate(index.evoByName.get(saleNormName), saleEmails, saleCpf, saleUnitNorm, index);
    }

    // 2. Correspondência exata do nome em users (próprio campo ou evoMemberId)
    if (!resolvedBirthDate && saleNormName && index.usersByName.has(saleNormName)) {
        resolvedBirthDate = pickBestCandidate(index.usersByName.get(saleNormName), saleEmails, saleCpf, saleUnitNorm, index);
    }

    // 3. Por userId direto do aluno (apenas quando não é ingresso extra e o nome é compatível com a conta)
    if (!resolvedBirthDate && !sale?.isExtraTicket && sale?.userId && index.usersById.has(sale.userId)) {
        const u = index.usersById.get(sale.userId);
        const linkedEvo = u.evoMemberId ? index.evoById.get(u.evoMemberId) : null;
        const candBirthDate = u.birthDate || linkedEvo?.birthDate || null;
        const candNormName = u.normName || linkedEvo?.normName || '';
        if (candBirthDate && (!saleNormName || !candNormName || namesAreCompatible(saleNormName, candNormName))) {
            resolvedBirthDate = candBirthDate;
        }
    }

    // 4. Nome parcial/abreviado dentro do mesmo e-mail ou CPF (protegido pelo primeiro nome contra troca entre irmãos)
    if (!resolvedBirthDate && (saleEmails.length > 0 || saleCpf.length >= 11)) {
        const sharedCandidates = [];
        saleEmails.forEach(em => {
            if (index.evoByEmail.has(em)) sharedCandidates.push(...index.evoByEmail.get(em));
            if (index.usersByEmail.has(em)) sharedCandidates.push(...index.usersByEmail.get(em));
        });
        if (saleCpf.length >= 11) {
            if (index.evoByCpf.has(saleCpf)) sharedCandidates.push(...index.evoByCpf.get(saleCpf));
            if (index.usersByCpf.has(saleCpf)) sharedCandidates.push(...index.usersByCpf.get(saleCpf));
        }

        const compatibleShared = sharedCandidates.filter(cand => {
            if (!saleNormName) return false;
            return !cand.normName || !saleTokens.first || cand.firstToken === saleTokens.first;
        });
        resolvedBirthDate = pickBestCandidate(compatibleShared, saleEmails, saleCpf, saleUnitNorm, index);
    }

    // 5. Primeiro + último token no EVO (somente se não houver ambiguidade entre datas)
    if (!resolvedBirthDate && saleTokens.tokens.length >= 2) {
        const matches = index.evoList.filter(e =>
            e.birthDate && e.firstToken === saleTokens.first && e.lastToken === saleTokens.last
        );
        if (matches.length > 0) {
            const unitSpecific = saleUnitNorm ? matches.filter(m => unitMatches(saleUnitNorm, m.unitNorm)) : [];
            const pool = unitSpecific.length > 0 ? unitSpecific : matches;
            const uniqueDates = new Set(pool.map(m => formatBirthDatePtBr(m.birthDate)));
            if (uniqueDates.size === 1) {
                resolvedBirthDate = pool[0].birthDate;
            }
        }
    }

    const calculatedAge = resolvedBirthDate ? calculateAgeFromBirthDate(resolvedBirthDate, refDate) : null;
    const birthDateFormatted = resolvedBirthDate ? formatBirthDatePtBr(resolvedBirthDate) : null;

    if (existingAge !== null) {
        return {
            age: existingAge,
            birthDateFormatted,
            source: 'sale'
        };
    }

    return {
        age: calculatedAge,
        birthDateFormatted,
        source: calculatedAge !== null ? 'lookup' : null
    };
}

document.addEventListener('DOMContentLoaded', () => {
    onAuthReady(user => {
        loadComponents(initializeHistory);
    });
});

async function initializeHistory() {
    await Promise.all([fetchProducts(), fetchPaymentAccounts()]);
    await fetchSales();
    populateFilters();
    applyFilters();

    const searchInput = document.getElementById('search-input');
    const unitFilter = document.getElementById('filter-unit');
    const productFilter = document.getElementById('filter-product');
    const periodFilter = document.getElementById('filter-period');
    const monthFilter = document.getElementById('filter-month');
    const dateFilter = document.getElementById('filter-date');
    const filterStartDate = document.getElementById('filter-start-date');
    const filterEndDate = document.getElementById('filter-end-date');
    const containerMonth = document.getElementById('filter-container-month');
    const containerSingle = document.getElementById('filter-container-single');
    const containerCustom = document.getElementById('filter-container-custom');
    const clearFiltersBtn = document.getElementById('clear-filters-btn');
    const fulfillmentFilter = document.getElementById('filter-fulfillment');
    const paymentStatusFilter = document.getElementById('filter-payment-status');
    const gatewayFilter = document.getElementById('filter-gateway');
    const resendMissingTicketsBtn = document.getElementById('resend-missing-tickets-btn');
    const exportBtn = document.getElementById('export-btn');
    const exportModal = document.getElementById('export-modal');
    const closeExportModalBtn = document.getElementById('close-export-modal-btn');
    const cancelExportBtn = document.getElementById('cancel-export-btn');
    const exportForm = document.getElementById('export-form');

    // Period selector change logic
    if (periodFilter) {
        periodFilter.addEventListener('change', () => {
            const val = periodFilter.value;
            if (val === 'month') {
                containerMonth?.classList.remove('hidden');
                containerSingle?.classList.add('hidden');
                containerCustom?.classList.add('hidden');
                if (monthFilter && !monthFilter.value) {
                    const now = new Date();
                    const m = String(now.getMonth() + 1).padStart(2, '0');
                    monthFilter.value = `${now.getFullYear()}-${m}`;
                }
            } else if (val === 'single') {
                containerMonth?.classList.add('hidden');
                containerSingle?.classList.remove('hidden');
                containerCustom?.classList.add('hidden');
                if (dateFilter && !dateFilter.value) {
                    const now = new Date();
                    const m = String(now.getMonth() + 1).padStart(2, '0');
                    const d = String(now.getDate()).padStart(2, '0');
                    dateFilter.value = `${now.getFullYear()}-${m}-${d}`;
                }
            } else if (val === 'custom') {
                containerMonth?.classList.add('hidden');
                containerSingle?.classList.add('hidden');
                containerCustom?.classList.remove('hidden');
            } else {
                containerMonth?.classList.add('hidden');
                containerSingle?.classList.add('hidden');
                containerCustom?.classList.add('hidden');
            }
            currentPage = 1;
            applyFilters();
        });
    }

    // Filter Listeners
    [searchInput, unitFilter, productFilter, monthFilter, dateFilter, filterStartDate, filterEndDate, fulfillmentFilter, paymentStatusFilter, gatewayFilter].forEach(el => {
        if (!el) return;
        el.addEventListener('change', () => {
            currentPage = 1;
            applyFilters();
        });
        if (el === searchInput || el === monthFilter || el === dateFilter || el === filterStartDate || el === filterEndDate) {
            el.addEventListener('input', () => {
                currentPage = 1;
                applyFilters();
            });
        }
    });

    // Clear filters button logic
    if (clearFiltersBtn) {
        clearFiltersBtn.addEventListener('click', () => {
            if (searchInput) searchInput.value = '';
            if (unitFilter) unitFilter.value = '';
            if (productFilter) productFilter.value = '';
            if (periodFilter) periodFilter.value = 'all';
            if (monthFilter) monthFilter.value = '';
            if (dateFilter) dateFilter.value = '';
            if (filterStartDate) filterStartDate.value = '';
            if (filterEndDate) filterEndDate.value = '';
            if (fulfillmentFilter) fulfillmentFilter.value = '';
            if (paymentStatusFilter) paymentStatusFilter.value = '';
            if (gatewayFilter) gatewayFilter.value = '';

            containerMonth?.classList.add('hidden');
            containerSingle?.classList.add('hidden');
            containerCustom?.classList.add('hidden');

            currentPage = 1;
            applyFilters();
        });
    }

    // Reenviar todos logic
    if (resendMissingTicketsBtn) {
        resendMissingTicketsBtn.onclick = async () => {
            if (!confirm('Deseja reenviar TODOS os ingressos de vendas aprovadas que ainda não foram enviados?')) return;
            resendMissingTicketsBtn.disabled = true;
            const originalText = resendMissingTicketsBtn.innerHTML;
            resendMissingTicketsBtn.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>Enviando...';
            try {
                const functions = getFunctions();
                const resendAllMissingTickets = httpsCallable(functions, 'resendAllMissingTickets');
                const result = await resendAllMissingTickets();
                alert(`Sucesso! ${result.data.sentCount} ingressos foram colocados na fila de envio.`);
                fetchSales().then(() => applyFilters());
            } catch (error) {
                console.error('Erro ao reenviar ingressos:', error);
                alert('Erro ao processar reenvio: ' + error.message);
            } finally {
                resendMissingTicketsBtn.disabled = false;
                resendMissingTicketsBtn.innerHTML = originalText;
            }
        };
    }

    // Modal Details elements and close logic
    const closeModalBtn = document.getElementById('close-modal-btn');
    if (closeModalBtn) closeModalBtn.addEventListener('click', closeDetailsModal);
    
    window.addEventListener('click', (e) => {
        const saleDetailsModal = document.getElementById('sale-details-modal');
        if (e.target === saleDetailsModal) closeDetailsModal();
    });

    // Export Logic
    if (exportBtn) exportBtn.addEventListener('click', openExportModal);
    if (closeExportModalBtn) closeExportModalBtn.addEventListener('click', closeExportModal);
    if (cancelExportBtn) cancelExportBtn.addEventListener('click', closeExportModal);
    if (exportForm) exportForm.addEventListener('submit', handleExport);
}

const openExportModal = () => {
    const exportModal = document.getElementById('export-modal');
    const unitFilter = document.getElementById('filter-unit');
    const productFilter = document.getElementById('filter-product');
    const fulfillmentFilter = document.getElementById('filter-fulfillment');
    const gatewayFilter = document.getElementById('filter-gateway');
    const exportFilterUnit = document.getElementById('export-filter-unit');
    const exportFilterProduct = document.getElementById('export-filter-product');
    const exportFilterStatus = document.getElementById('export-filter-status');
    const exportFilterFulfillment = document.getElementById('export-filter-fulfillment');
    const exportFilterGateway = document.getElementById('export-filter-gateway');
    const exportFilterStartDate = document.getElementById('export-start-date');
    const exportFilterEndDate = document.getElementById('export-end-date');

    if (!allSales || allSales.length === 0) {
        alert("Não há dados de vendas carregados.");
        return;
    }
    
    if (unitFilter && exportFilterUnit) exportFilterUnit.innerHTML = unitFilter.innerHTML;
    if (exportFilterUnit) exportFilterUnit.value = unitFilter.value;
    if (productFilter && exportFilterProduct) exportFilterProduct.innerHTML = productFilter.innerHTML;
    if (exportFilterProduct) exportFilterProduct.value = productFilter.value;
    if (exportFilterStatus) exportFilterStatus.value = '';
    if (exportFilterFulfillment) exportFilterFulfillment.value = fulfillmentFilter.value;
    if (exportFilterGateway) exportFilterGateway.value = gatewayFilter ? gatewayFilter.value : '';
    
    const { startDate: activeStart, endDate: activeEnd } = getFilterDateRange();
    if (exportFilterStartDate) {
        if (activeStart) {
            const y = activeStart.getFullYear();
            const m = String(activeStart.getMonth() + 1).padStart(2, '0');
            const d = String(activeStart.getDate()).padStart(2, '0');
            exportFilterStartDate.value = `${y}-${m}-${d}`;
        } else {
            exportFilterStartDate.value = '';
        }
    }
    if (exportFilterEndDate) {
        if (activeEnd) {
            const y = activeEnd.getFullYear();
            const m = String(activeEnd.getMonth() + 1).padStart(2, '0');
            const d = String(activeEnd.getDate()).padStart(2, '0');
            exportFilterEndDate.value = `${y}-${m}-${d}`;
        } else {
            exportFilterEndDate.value = '';
        }
    }

    exportModal.classList.remove('hidden');
};

const closeExportModal = () => {
    const exportModal = document.getElementById('export-modal');
    if (exportModal) exportModal.classList.add('hidden');
};

const handleExport = async (e) => {
    e.preventDefault();
    const searchInput = document.getElementById('search-input');
    const exportFilterStartDate = document.getElementById('export-start-date');
    const exportFilterEndDate = document.getElementById('export-end-date');
    const exportFilterUnit = document.getElementById('export-filter-unit');
    const exportFilterProduct = document.getElementById('export-filter-product');
    const exportFilterStatus = document.getElementById('export-filter-status');
    const exportFilterFulfillment = document.getElementById('export-filter-fulfillment');
    const exportFilterGateway = document.getElementById('export-filter-gateway');
    const confirmExportBtn = document.getElementById('confirm-export-btn');
    
    const selectedStartDate = exportFilterStartDate.value;
    const selectedEndDate = exportFilterEndDate.value;
    const selectedUnit = exportFilterUnit.value;
    const selectedProduct = exportFilterProduct ? exportFilterProduct.value : '';
    const selectedStatus = exportFilterStatus.value;
    const selectedFulfillment = exportFilterFulfillment.value;
    const selectedGateway = exportFilterGateway ? exportFilterGateway.value : '';
    const searchTerm = searchInput ? searchInput.value.toLowerCase() : '';

    const flatSales = allSales.flat();

    let filtered = flatSales.filter(sale => {
        const nameMatch = !searchTerm || (sale.userName && sale.userName.toLowerCase().includes(searchTerm));
        const emailMatch = !searchTerm || (sale.userEmail && sale.userEmail.toLowerCase().includes(searchTerm));
        const unitMatch = !selectedUnit || sale.userUnit === selectedUnit;
        const productMatch = !selectedProduct || sale.productId === selectedProduct;
        const statusMatch = !selectedStatus || sale.paymentStatus === selectedStatus;
        const fulfillmentMatch = !selectedFulfillment || sale.fulfillmentStatus === selectedFulfillment || (selectedFulfillment === 'pending' && !sale.fulfillmentStatus);
        const gatewayMatch = !selectedGateway || resolveSalePaymentAccount(sale).gatewayKey === selectedGateway;

        let dateMatch = true;
        if (sale.created) {
            const saleDateObj = sale.created.toDate();
            saleDateObj.setHours(0, 0, 0, 0);
            const saleTime = saleDateObj.getTime();

            if (selectedStartDate) {
                const startStr = selectedStartDate.split('-');
                const startDateObj = new Date(startStr[0], startStr[1] - 1, startStr[2]);
                startDateObj.setHours(0, 0, 0, 0);
                if (saleTime < startDateObj.getTime()) dateMatch = false;
            }
            if (selectedEndDate) {
                const endStr = selectedEndDate.split('-');
                const endDateObj = new Date(endStr[0], endStr[1] - 1, endStr[2]);
                endDateObj.setHours(23, 59, 59, 999);
                if (saleTime > endDateObj.getTime()) dateMatch = false;
            }
        } else if (selectedStartDate || selectedEndDate) {
            dateMatch = false;
        }

        return (nameMatch || emailMatch) && unitMatch && productMatch && dateMatch && statusMatch && fulfillmentMatch && gatewayMatch;
    });

    const checkboxes = document.querySelectorAll('#export-columns-container input[type="checkbox"]:checked');
    const selectedColumns = Array.from(checkboxes).map(cb => cb.dataset.column);

    if (selectedColumns.length === 0) {
        alert('Por favor, selecione pelo menos uma coluna para exportar.');
        return;
    }

    if (filtered.length === 0) {
        alert('Nenhuma venda encontrada com os filtros selecionados.');
        return;
    }

    const needsAgeLookup = selectedColumns.includes('userAge') || selectedColumns.includes('userBirthDate');
    const origBtnHtml = confirmExportBtn ? confirmExportBtn.innerHTML : '';

    if (confirmExportBtn && needsAgeLookup) {
        confirmExportBtn.disabled = true;
        confirmExportBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>Buscando idades dos alunos...</span>';
    }

    try {
        let ageIndex = null;
        if (needsAgeLookup) {
            try {
                ageIndex = await getStudentAgeLookupIndex();
            } catch (lookupErr) {
                console.warn('[Sales Export] Não foi possível consultar idades no cadastro:', lookupErr);
            }
        }

        const methodMap = {
            'credit_card': 'Cartão de Crédito',
            'debit_card': 'Cartão de Débito',
            'ticket': 'Boleto',
            'bank_transfer': 'Pix/Transferência',
            'account_money': 'Saldo Mercado Pago',
            'pix': 'PIX',
            'card': 'Cartão',
            'cash': 'Dinheiro',
            'manual_update': 'Manual (Admin)'
        };

        const worksheetData = filtered.map(sale => {
            const ageInfo = needsAgeLookup ? resolveSaleAgeInfo(sale, ageIndex) : null;
            const resolvedAge = ageInfo && ageInfo.age !== null && ageInfo.age !== undefined ? ageInfo.age : 'N/A';
            const resolvedBirthDate = ageInfo && ageInfo.birthDateFormatted ? ageInfo.birthDateFormatted : 'N/A';
            const paymentAccountInfo = resolveSalePaymentAccount(sale);
            const paymentStatusLabel = (sale.paymentStatus === 'paid' || sale.paymentStatus === 'approved')
                ? 'Pago'
                : ((sale.paymentStatus === 'canceled' || sale.paymentStatus === 'cancelled') ? 'Cancelado' : 'Pendente');

            const allPossibleColumns = {
                id: { header: 'ID da Venda', value: sale.id || 'N/A' },
                date: { header: 'Data da Compra', value: sale.created ? new Date(sale.created.toDate()).toLocaleString('pt-BR') : 'N/A' },
                productName: { header: 'Produto', value: sale.productName || 'N/A' },
                userSize: { header: 'Tamanho', value: sale.userSize || 'N/A' },
                sessionLabel: { header: 'Sessão', value: getSaleSessionLabel(sale) || 'N/A' },
                seatId: { header: 'Assento / Cadeira', value: getSaleSeatLabel(sale) || 'N/A' },
                userName: { header: 'Nome do Cliente', value: sale.userName || 'N/A' },
                payerName: { header: 'Responsável/Pagador', value: sale.payerName || 'N/A' },
                userEmail: { header: 'Email', value: sale.userEmail || 'N/A' },
                userPhone: { header: 'Telefone', value: sale.userPhone || 'N/A' },
                userCpf: { header: 'CPF', value: sale.userCpf || 'N/A' },
                userAge: { header: 'Idade', value: resolvedAge },
                userBirthDate: { header: 'Data de Nascimento', value: resolvedBirthDate },
                userUnit: { header: 'Unidade', value: sale.userUnit || 'N/A' },
                userPrograma: { header: 'Programa', value: sale.userPrograma || 'N/A' },
                userGraduacao: { header: 'Graduação', value: sale.userGraduacao || 'N/A' },
                userProfessor: { header: 'Professor', value: sale.userProfessor || 'N/A' },
                amountTotal: { header: 'Valor Unitário', value: (sale.amountTotal / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) },
                paymentStatus: { header: 'Status do Pagamento', value: paymentStatusLabel },
                paymentGateway: { header: 'Gateway de Pagamento', value: paymentAccountInfo.gateway },
                paymentAccount: { header: 'Conta de Recebimento', value: paymentAccountInfo.account },
                paymentMethod: { header: 'Método de Pagamento', value: methodMap[sale.paymentMethod || (sale.paymentDetails && sale.paymentDetails.method)] || sale.paymentMethod || (sale.paymentDetails && sale.paymentDetails.method) || 'N/A' },
                cardLast4: { header: 'Cartão (Final)', value: (sale.paymentDetails && sale.paymentDetails.cardLast4) ? `**** **** **** ${sale.paymentDetails.cardLast4}` : 'N/A' },
                cardBrand: { header: 'Bandeira', value: (sale.paymentDetails && (sale.paymentDetails.cardBrand || sale.paymentDetails.paymentMethodId)) ? (sale.paymentDetails.cardBrand || sale.paymentDetails.paymentMethodId).toUpperCase() : 'N/A' },
                installments: { header: 'Parcelas', value: (sale.paymentDetails && sale.paymentDetails.installments) ? `${sale.paymentDetails.installments}x` : 'N/A' },
                fulfillmentStatus: { header: 'Status de Entrega', value: getFulfillmentStatusLabel(sale.fulfillmentStatus) }
            };

            const rowData = {};
            selectedColumns.forEach(colKey => {
                if (allPossibleColumns[colKey]) {
                    rowData[allPossibleColumns[colKey].header] = allPossibleColumns[colKey].value;
                }
            });
            return rowData;
        });

        const worksheet = XLSX.utils.json_to_sheet(worksheetData);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, 'Vendas');
        XLSX.writeFile(workbook, 'RelatorioDeVendas.xlsx');

        closeExportModal();
    } finally {
        if (confirmExportBtn) {
            confirmExportBtn.disabled = false;
            if (origBtnHtml) confirmExportBtn.innerHTML = origBtnHtml;
        }
    }
};

const closeDetailsModal = () => {
    const saleDetailsModal = document.getElementById('sale-details-modal');
    if (saleDetailsModal) saleDetailsModal.classList.add('hidden');
};

const openSaleDetailsModal = async (saleIds) => {
    const saleDetailsModal = document.getElementById('sale-details-modal');
    const modalContent = document.getElementById('modal-content');
    const fulfillmentStatusSelect = document.getElementById('sale-fulfillment-status');
    const resendEmailBtnModal = document.getElementById('resend-email-btn-modal');
    const resendEmailText = document.getElementById('resend-email-text');
    const recoverCartBtnModal = document.getElementById('recover-cart-btn-modal');

    const idList = saleIds.split(',');
    const primarySaleId = idList[0];
    const saleDoc = await getDoc(doc(db, 'inscricoesFaixaPreta', primarySaleId));
    
    if (!saleDoc.exists()) {
        alert('Venda não encontrada.');
        return;
    }

    const sale = { id: saleDoc.id, ...saleDoc.data() };

    let resolvedAgeInfo = null;
    if (!sale.userAge) {
        try {
            const ageIndex = await getStudentAgeLookupIndex();
            resolvedAgeInfo = resolveSaleAgeInfo(sale, ageIndex);
        } catch (err) {
            console.warn('[Sales Details] Falha ao buscar idade no cadastro:', err);
        }
    }
    const ageDisplayHtml = sale.userAge
        ? `<p><span class="text-gray-500 dark:text-gray-400">Idade:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userAge}</span></p>`
        : (resolvedAgeInfo && resolvedAgeInfo.age !== null
            ? `<p><span class="text-gray-500 dark:text-gray-400">Idade:</span> <span class="text-gray-900 dark:text-white font-medium">${resolvedAgeInfo.age} anos (cadastro)</span>${resolvedAgeInfo.birthDateFormatted ? ` <span class="text-xs text-gray-400">— Nasc.: ${resolvedAgeInfo.birthDateFormatted}</span>` : ''}</p>`
            : '');
    
    let allGroupSales = [sale];
    if (sale.checkoutSessionId) {
        const q = query(collection(db, 'inscricoesFaixaPreta'), where('checkoutSessionId', '==', sale.checkoutSessionId));
        const querySnapshot = await getDocs(q);
        allGroupSales = querySnapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    }

    let productDetailsHtml = allGroupSales.map(s => {
        const seatLabel = getSaleSeatLabel(s);
        const sessionLabel = getSaleSessionLabel(s);
        return `
        <div class="p-4 bg-gray-50 dark:bg-gray-800/50 rounded-xl border border-gray-100 dark:border-gray-700/50 mb-3 shadow-sm">
            <p class="font-bold text-blue-600 dark:text-blue-400">${s.productName || 'Produto N/A'}</p>
            ${s.userSize ? `<p class="text-xs text-gray-500 dark:text-gray-400 mt-1">Tamanho: <span class="text-gray-900 dark:text-white font-medium">${s.userSize}</span></p>` : ''}
            ${sessionLabel ? `<p class="text-xs text-gray-500 dark:text-gray-400 mt-1">Sessão: <span class="text-blue-600 dark:text-blue-400 font-medium">${sessionLabel}</span></p>` : ''}
            ${seatLabel ? `<p class="text-xs text-gray-500 dark:text-gray-400 mt-1">Assento / Cadeira: <span class="text-amber-600 dark:text-amber-400 font-bold">${seatLabel}</span></p>` : ''}
            ${s.kitSelections ? Object.entries(s.kitSelections).map(([key, val]) => `<p class="text-xs text-gray-500 dark:text-gray-400">${key}: <span class="text-gray-900 dark:text-white font-medium">${val}</span></p>`).join('') : ''}
            <div class="mt-2 pt-2 border-t border-gray-100 dark:border-gray-700/50 flex justify-between items-center">
                <span class="text-[10px] font-bold uppercase tracking-widest text-gray-400">Subtotal</span>
                <span class="text-sm font-bold text-green-600 dark:text-green-400">${(s.amountTotal / 100).toLocaleString('pt-BR', { style: 'currency', currency: s.currency || 'BRL' })}</span>
            </div>
        </div>
    `;
    }).join('');

    modalContent.innerHTML = `
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div class="space-y-4">
                <div class="bg-gray-50 dark:bg-gray-800/30 p-5 rounded-2xl border border-gray-100 dark:border-gray-700/50 shadow-sm">
                    <h4 class="text-blue-600 dark:text-blue-400 font-bold mb-4 flex items-center gap-2 uppercase tracking-widest text-[10px]">
                        <i class="fas fa-user-circle"></i> Dados do Cliente
                    </h4>
                    <div class="space-y-3 text-sm">
                        <p><span class="text-gray-500 dark:text-gray-400">Nome:</span> <span class="text-gray-900 dark:text-white font-bold">${sale.userName || 'N/A'}</span></p>
                        <p><span class="text-gray-500 dark:text-gray-400">Email:</span> <span class="text-gray-900 dark:text-white break-all">${sale.userEmail || 'N/A'}</span></p>
                        <p><span class="text-gray-500 dark:text-gray-400">Telefone:</span> <span class="text-gray-900 dark:text-white">${sale.userPhone || 'N/A'}</span></p>
                        <p><span class="text-gray-500 dark:text-gray-400">CPF:</span> <span class="text-gray-900 dark:text-white">${sale.userCpf || 'N/A'}</span></p>
                        ${ageDisplayHtml}
                        <p><span class="text-gray-500 dark:text-gray-400">Unidade:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userUnit || 'N/A'}</span></p>
                        <p><span class="text-gray-500 dark:text-gray-400">Programa:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userPrograma || 'N/A'}</span></p>
                        <p><span class="text-gray-500 dark:text-gray-400">Graduação:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userGraduacao || 'N/A'}</span></p>
                        ${sale.userProfessor ? `<p><span class="text-gray-500 dark:text-gray-400">Professor:</span> <span class="text-gray-900 dark:text-white font-bold">${sale.userProfessor}</span></p>` : ''}
                    </div>
                </div>
            </div>
            <div class="space-y-4">
                <div class="bg-gray-50 dark:bg-gray-800/30 p-5 rounded-2xl border border-gray-100 dark:border-gray-700/50 shadow-sm">
                    <h4 class="text-purple-600 dark:text-purple-400 font-bold mb-4 flex items-center gap-2 uppercase tracking-widest text-[10px]">
                        <i class="fas fa-shopping-bag"></i> Itens do Pedido
                    </h4>
                    <div class="max-h-64 overflow-y-auto pr-2 custom-scrollbar">
                        ${productDetailsHtml}
                    </div>
                </div>
            </div>
        </div>
        <div class="bg-gray-50 dark:bg-gray-800/30 p-5 rounded-2xl border border-gray-100 dark:border-gray-700/50 shadow-sm mt-6">
            <h4 class="text-green-600 dark:text-green-400 font-bold mb-4 flex items-center gap-2 uppercase tracking-widest text-[10px]">
                <i class="fas fa-credit-card"></i> Resumo do Pagamento
            </h4>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-6 text-sm">
                <div class="space-y-3">
                    <p class="flex items-center justify-between"><span class="text-gray-500 dark:text-gray-400">Status:</span> ${renderStatusTag(sale.paymentStatus)}</p>
                    <p class="flex items-center justify-between"><span class="text-gray-500 dark:text-gray-400">Total Pago:</span> <span class="text-green-600 dark:text-green-400 font-bold text-xl">${(allGroupSales.reduce((acc, curr) => acc + curr.amountTotal, 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</span></p>
                    <p class="flex items-center justify-between"><span class="text-gray-500 dark:text-gray-400">Data:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.created ? new Date(sale.created.toDate()).toLocaleString('pt-BR') : 'N/A'}</span></p>
                </div>
                <div class="md:border-l border-gray-200 dark:border-gray-700 md:pl-6 space-y-3">
                    ${(() => {
                        const accInfo = resolveSalePaymentAccount(sale);
                        return `
                            <p class="flex items-center justify-between"><span class="text-gray-500 dark:text-gray-400">Gateway:</span> <span class="text-gray-900 dark:text-white font-bold">${escapeHtml(accInfo.gateway)}</span></p>
                            <p class="flex items-center justify-between"><span class="text-gray-500 dark:text-gray-400">Conta:</span> <span class="text-gray-900 dark:text-white font-semibold">${escapeHtml(accInfo.account)}</span></p>
                        `;
                    })()}
                    <p class="flex items-center justify-between"><span class="text-gray-500 dark:text-gray-400">Método:</span> <span class="text-gray-900 dark:text-white uppercase font-bold">${sale.paymentMethod || 'N/A'}</span></p>
                    ${sale.cieloOrderNumber ? `<p class="text-[10px] kihap-muted-text mt-1 break-all">Pedido Cielo: ${escapeHtml(sale.cieloOrderNumber)}</p>` : ''}
                    ${sale.stripeSessionId ? `<p class="text-[10px] text-blue-600 dark:text-blue-400 mt-2 break-all opacity-70" title="${sale.stripeSessionId}">Stripe ID: ${sale.stripeSessionId}</p>` : ''}
                    ${sale.mercadoPagoPreferenceId ? `<p class="text-[10px] text-blue-600 dark:text-blue-400 mt-1 break-all opacity-70" title="${sale.mercadoPagoPreferenceId}">MP ID: ${sale.mercadoPagoPreferenceId}</p>` : ''}
                </div>
            </div>
        </div>
    `;

    await loadEmailLogs(primarySaleId);
    saleDetailsModal.classList.remove('hidden');

    if (fulfillmentStatusSelect) {
        fulfillmentStatusSelect.value = sale.fulfillmentStatus || 'pending';
        fulfillmentStatusSelect.onchange = async () => {
            const newStatus = fulfillmentStatusSelect.value;
            if (!confirm(`Deseja atualizar o status de entrega para "${getFulfillmentStatusLabel(newStatus)}" em todos os itens deste pedido?`)) {
                fulfillmentStatusSelect.value = sale.fulfillmentStatus || 'pending';
                return;
            }
            try {
                const batch = writeBatch(db);
                idList.forEach(id => {
                    const ref = doc(db, 'inscricoesFaixaPreta', id);
                    batch.update(ref, { fulfillmentStatus: newStatus, lastModifiedAt: serverTimestamp() });
                });
                await batch.commit();
                sale.fulfillmentStatus = newStatus;
                alert('Status atualizado com sucesso!');
                await fetchSales();
                applyFilters();
            } catch (error) {
                console.error("Erro ao atualizar status:", error);
                alert('Erro ao atualizar status.');
                fulfillmentStatusSelect.value = sale.fulfillmentStatus || 'pending';
            }
        };
    }

    if (resendEmailBtnModal) {
        resendEmailBtnModal.onclick = async () => {
            if (!confirm('Deseja reenviar o e-mail deste pedido para o cliente?')) return;
            resendEmailBtnModal.disabled = true;
            resendEmailText.innerText = 'Enviando...';
            try {
                const functions = getFunctions();
                const sendManualTicket = httpsCallable(functions, 'sendPurchaseReceiptManual');
                await sendManualTicket({ saleId: primarySaleId });
                alert('E-mail colocado na fila de envio com sucesso!');
                await loadEmailLogs(primarySaleId);
            } catch (error) {
                console.error('Erro ao reenviar email:', error);
                alert('Erro ao enviar e-mail: ' + error.message);
            } finally {
                resendEmailBtnModal.disabled = false;
                resendEmailText.innerText = 'Reenviar Email';
            }
        };
    }

    if (sale.paymentStatus === 'pending' && sale.mercadoPagoPreferenceId) {
        recoverCartBtnModal.classList.remove('hidden');
        recoverCartBtnModal.onclick = () => {
            const isSub = sale.isSubscription || false;
            const link = isSub
                ? `https://www.mercadopago.com.br/preapproval/client/signin?preapproval_id=${sale.mercadoPagoPreferenceId}`
                : `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${sale.mercadoPagoPreferenceId}`;
            navigator.clipboard.writeText(link).then(() => alert('Link copiado!'));
        };
    } else {
        recoverCartBtnModal.classList.add('hidden');
    }

    // Manual Payment Update Logic
    const paymentStatusModal = document.getElementById('sale-payment-status-modal');
    const paymentReasonModal = document.getElementById('sale-payment-reason');
    const updatePaymentBtnModal = document.getElementById('update-payment-btn-modal');

    if (paymentStatusModal) paymentStatusModal.value = sale.paymentStatus || 'pending';
    if (paymentReasonModal) paymentReasonModal.value = '';

    if (updatePaymentBtnModal) {
        updatePaymentBtnModal.onclick = async () => {
            const newStatus = paymentStatusModal.value;
            const reason = paymentReasonModal.value.trim();

            if (!reason) {
                alert('Por favor, insira uma justificativa para a alteração manual.');
                return;
            }

            if (!confirm(`Deseja alterar o status de pagamento de "${sale.paymentStatus}" para "${newStatus}"?`)) return;

            updatePaymentBtnModal.disabled = true;
            const originalText = updatePaymentBtnModal.innerHTML;
            updatePaymentBtnModal.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>Atualizando...';

            try {
                const functions = getFunctions();
                const manuallyUpdateSaleStatus = httpsCallable(functions, 'manuallyUpdateSaleStatus');
                
                // We send all IDs in the group to ensure the whole checkout is updated
                const result = await manuallyUpdateSaleStatus({
                    saleIds: idList,
                    newStatus: newStatus,
                    reason: reason
                });

                if (result.data && result.data.results) {
                    const failures = result.data.results.filter(r => !r.success);
                    if (failures.length > 0) {
                        const errorMsg = failures.map(f => `ID ${f.saleId}: ${f.error}`).join('\n');
                        alert(`Atenção: Alguns itens não puderam ser atualizados:\n${errorMsg}`);
                        // Even if some failed, we should refresh to see what DID work
                    } else {
                        alert('Status de pagamento atualizado com sucesso!');
                    }
                } else {
                    alert('Status de pagamento atualizado com sucesso!');
                }
                
                // Refresh data
                await fetchSales();
                applyFilters();
                
                // Close modal or update UI?
                // For better UX, let's just close it or refresh the current view
                closeDetailsModal();
            } catch (error) {
                console.error('Erro ao atualizar status de pagamento:', error);
                alert('Erro ao atualizar: ' + (error.message || 'Erro desconhecido no servidor'));
            } finally {
                updatePaymentBtnModal.disabled = false;
                updatePaymentBtnModal.innerHTML = originalText;
            }
        };
    }
};

const loadEmailLogs = async (saleId) => {
    const emailLogsSection = document.getElementById('email-logs-section');
    const emailLogsList = document.getElementById('email-logs-list');
    try {
        const emailLogsRef = collection(db, 'inscricoesFaixaPreta', saleId, 'emailLogs');
        const q = query(emailLogsRef, orderBy('sentAt', 'desc'));
        const querySnapshot = await getDocs(q);
        if (querySnapshot.empty) {
            emailLogsSection.classList.add('hidden');
            return;
        }
        emailLogsSection.classList.remove('hidden');
        emailLogsList.innerHTML = '';
        querySnapshot.forEach((doc) => {
            const log = doc.data();
            const typeIcon = log.type === 'ticket' ? '🎫' : '📧';
            const statusIcon = log.success ? '✅' : '❌';
            const dateStr = log.sentAt ? new Date(log.sentAt.toDate()).toLocaleString('pt-BR') : 'N/A';
            const logItem = document.createElement('div');
            logItem.className = 'bg-gray-50 dark:bg-[#2a2a2a] p-4 rounded-xl text-sm border border-gray-100 dark:border-gray-800/50 shadow-sm transition-all hover:bg-white dark:hover:bg-[#333333]';
            logItem.innerHTML = `
                <div class="flex items-center justify-between">
                    <span class="font-bold text-gray-900 dark:text-white flex items-center gap-2">
                        <span>${typeIcon}</span>
                        <span>${log.type === 'ticket' ? 'Ingresso' : 'Recibo'}</span>
                        <span class="ml-1">${statusIcon}</span>
                    </span>
                    <span class="text-[10px] font-bold uppercase tracking-widest text-gray-400">${dateStr}</span>
                </div>
                ${log.error ? `<p class="text-red-600 dark:text-red-400 text-xs mt-2 p-2 bg-red-50 dark:bg-red-900/10 rounded-lg border border-red-100 dark:border-red-900/20">Erro: ${log.error}</p>` : ''}
            `;
            emailLogsList.appendChild(logItem);
        });
    } catch (error) {
        console.error('Erro ao carregar logs de email:', error);
    }
};


const getFulfillmentStatusLabel = (status) => {
    const labels = {
        'pending': 'Pendente',
        'processing': 'Em Preparação',
        'shipped': 'Enviado',
        'delivered': 'Entregue',
        'returned': 'Devolvido',
        'canceled': 'Cancelado'
    };
    return labels[status] || 'Pendente';
};

async function fetchProducts() {
    try {
        const q = query(collection(db, 'products'), orderBy('name', 'asc'));
        const querySnapshot = await getDocs(q);
        productsByIdMap.clear();
        allProducts = querySnapshot.docs.map(docSnap => {
            const p = { id: docSnap.id, ...docSnap.data() };
            productsByIdMap.set(docSnap.id, p);
            return p;
        });
    } catch (error) {
        console.error('Error fetching products:', error);
    }
}

async function fetchPaymentAccounts() {
    try {
        const [mpSnap, cieloSnap] = await Promise.all([
            getDocs(collection(db, 'mercadopagoAccounts')),
            getDocs(collection(db, 'cieloAccounts'))
        ]);
        mpAccountsMap.clear();
        mpSnap.forEach(docSnap => {
            const d = docSnap.data() || {};
            mpAccountsMap.set(docSnap.id, d.label || d.name || docSnap.id);
        });
        cieloAccountsMap.clear();
        cieloSnap.forEach(docSnap => {
            const d = docSnap.data() || {};
            cieloAccountsMap.set(docSnap.id, d.label || d.fantasyName || docSnap.id);
        });
    } catch (error) {
        console.warn('[History] Erro ao carregar contas MP/Cielo:', error);
    }
}

async function fetchSales() {
    try {
        const q = query(collection(db, 'inscricoesFaixaPreta'), orderBy('created', 'desc'));
        const querySnapshot = await getDocs(q);
        const salesData = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

        const salesBySession = salesData.reduce((acc, sale) => {
            const key = sale.checkoutSessionId || sale.id;
            if (!acc[key]) {
                acc[key] = [];
            }
            acc[key].push(sale);
            return acc;
        }, {});

        allSales = Object.values(salesBySession);
    } catch (error) {
        console.error('Error fetching sales:', error);
    }
}

function getSaleDate(sale) {
    if (!sale || !sale.created) return null;
    if (typeof sale.created.toDate === 'function') {
        return sale.created.toDate();
    }
    if (sale.created instanceof Date) {
        return sale.created;
    }
    if (sale.created.seconds) {
        return new Date(sale.created.seconds * 1000);
    }
    if (typeof sale.created === 'string' || typeof sale.created === 'number') {
        const d = new Date(sale.created);
        return isNaN(d.getTime()) ? null : d;
    }
    return null;
}

function getFilterDateRange() {
    const periodFilter = document.getElementById('filter-period');
    const selectedPeriod = periodFilter ? periodFilter.value : 'all';

    if (selectedPeriod === 'all') {
        return { startDate: null, endDate: null };
    }

    const now = new Date();

    if (selectedPeriod === 'today') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === 'yesterday') {
        const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        const start = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate(), 0, 0, 0, 0);
        const end = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate(), 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === '7') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === '15') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 15, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === '30') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === 'this_month') {
        const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === 'last_month') {
        const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === 'this_year') {
        const start = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
        return { startDate: start, endDate: end };
    }

    if (selectedPeriod === 'month') {
        const monthInput = document.getElementById('filter-month');
        if (monthInput && monthInput.value) {
            const [year, month] = monthInput.value.split('-').map(Number);
            const start = new Date(year, month - 1, 1, 0, 0, 0, 0);
            const end = new Date(year, month, 0, 23, 59, 59, 999);
            return { startDate: start, endDate: end };
        }
        return { startDate: null, endDate: null };
    }

    if (selectedPeriod === 'single') {
        const dateInput = document.getElementById('filter-date');
        if (dateInput && dateInput.value) {
            const [year, month, day] = dateInput.value.split('-').map(Number);
            const start = new Date(year, month - 1, day, 0, 0, 0, 0);
            const end = new Date(year, month - 1, day, 23, 59, 59, 999);
            return { startDate: start, endDate: end };
        }
        return { startDate: null, endDate: null };
    }

    if (selectedPeriod === 'custom') {
        const startInput = document.getElementById('filter-start-date');
        const endInput = document.getElementById('filter-end-date');
        let start = null;
        let end = null;
        if (startInput && startInput.value) {
            const [year, month, day] = startInput.value.split('-').map(Number);
            start = new Date(year, month - 1, day, 0, 0, 0, 0);
        }
        if (endInput && endInput.value) {
            const [year, month, day] = endInput.value.split('-').map(Number);
            end = new Date(year, month - 1, day, 23, 59, 59, 999);
        }
        return { startDate: start, endDate: end };
    }

    return { startDate: null, endDate: null };
}

function applyFilters() {
    const searchInput = document.getElementById('search-input');
    const unitFilter = document.getElementById('filter-unit');
    const productFilter = document.getElementById('filter-product');
    const fulfillmentFilter = document.getElementById('filter-fulfillment');
    const paymentStatusFilter = document.getElementById('filter-payment-status');
    const gatewayFilter = document.getElementById('filter-gateway');

    const searchTerm = searchInput ? searchInput.value.toLowerCase() : '';
    const selectedUnit = unitFilter ? unitFilter.value : '';
    const selectedProduct = productFilter ? productFilter.value : '';
    const selectedFulfillment = fulfillmentFilter ? fulfillmentFilter.value : '';
    const selectedPaymentStatus = paymentStatusFilter ? paymentStatusFilter.value : '';
    const selectedGateway = gatewayFilter ? gatewayFilter.value : '';

    const { startDate, endDate } = getFilterDateRange();

    let filteredGroups = allSales.filter(group => {
        return group.some(sale => {
            const nameMatch = !searchTerm || (sale.userName && sale.userName.toLowerCase().includes(searchTerm));
            const emailMatch = !searchTerm || (sale.userEmail && sale.userEmail.toLowerCase().includes(searchTerm));
            const unitMatch = !selectedUnit || sale.userUnit === selectedUnit;
            const productMatch = !selectedProduct || sale.productId === selectedProduct;
            const fulfillmentMatch = !selectedFulfillment || sale.fulfillmentStatus === selectedFulfillment || (selectedFulfillment === 'pending' && !sale.fulfillmentStatus);
            const paymentStatusMatch = !selectedPaymentStatus || sale.paymentStatus === selectedPaymentStatus;
            const gatewayMatch = !selectedGateway || resolveSalePaymentAccount(sale).gatewayKey === selectedGateway;

            let dateMatch = true;
            if (startDate || endDate) {
                const saleDate = getSaleDate(sale);
                if (!saleDate) {
                    dateMatch = false;
                } else {
                    const saleTime = saleDate.getTime();
                    if (startDate && saleTime < startDate.getTime()) dateMatch = false;
                    if (endDate && saleTime > endDate.getTime()) dateMatch = false;
                }
            }

            return (nameMatch || emailMatch) && unitMatch && productMatch && dateMatch && fulfillmentMatch && paymentStatusMatch && gatewayMatch;
        });
    });

    const statsEl = document.getElementById('sales-stats');
    if (statsEl) {
        const totalAmount = filteredGroups.reduce((acc, group) => acc + group.reduce((sum, s) => sum + s.amountTotal, 0), 0);
        statsEl.textContent = `${filteredGroups.length} ${filteredGroups.length === 1 ? 'venda encontrada' : 'vendas encontradas'} • Total: ${(totalAmount / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`;
    }

    renderSalesLog(filteredGroups);
}

function renderSalesLog(groupsToDisplay) {
    const logBody = document.getElementById('sales-table-body');
    if (!logBody) return;

    const paginatedGroups = groupsToDisplay.slice((currentPage - 1) * rowsPerPage, currentPage * rowsPerPage);

    if (paginatedGroups.length === 0) {
        logBody.innerHTML = `<tr><td colspan="13" class="text-center p-4 text-gray-500">Nenhuma venda encontrada.</td></tr>`;
        renderPagination(0);
        return;
    }

    logBody.innerHTML = paginatedGroups.map(group => {
        const mainSale = group[0];
        const totalAmount = group.reduce((sum, sale) => sum + sale.amountTotal, 0);
        const date = mainSale.created ? new Date(mainSale.created.toDate()).toLocaleString('pt-BR') : 'N/A';
        const amount = (totalAmount / 100).toLocaleString('pt-BR', { style: 'currency', currency: mainSale.currency || 'BRL' });
        const status = renderStatusTag(mainSale.paymentStatus);
        const productName = group.length > 1 ? `${mainSale.productName} (x${group.length})` : mainSale.productName;
        const seatBadgesHtml = group.map(sale => {
            const seat = getSaleSeatLabel(sale);
            const session = getSaleSessionLabel(sale);
            if (!seat && !session) return '';
            return `<div class="mt-1 flex flex-wrap items-center gap-1">
                ${session ? `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 rounded">${session}</span>` : ''}
                ${seat ? `<span class="px-1.5 py-0.5 text-[9px] font-black bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 rounded"><i class="fas fa-chair mr-0.5"></i> Cadeira ${seat}</span>` : ''}
            </div>`;
        }).filter(Boolean).join('');
        
        const namesList = group.map(sale => sale.userName || 'N/A').join('<br>');
        const emailsList = group.map(sale => sale.userEmail || 'N/A').join('<br>');
        const phonesList = group.map(sale => sale.userPhone || 'N/A').join('<br>');
        const agesList = group.map(sale => sale.userAge || 'N/A').join('<br>');

        // Verifica se pelo menos um e-mail no grupo foi enviado
        const isAnyEmailSent = group.some(sale => sale.emailSent);
        const emailSentStatusHtml = isAnyEmailSent
            ? `<span class="kihap-badge kihap-badge-paid"><i class="fas fa-check-circle text-[9px]" aria-hidden="true"></i><span>Enviado</span></span>`
            : `<span class="kihap-badge kihap-badge-pending"><i class="fas fa-clock text-[9px]" aria-hidden="true"></i><span>Pendente</span></span>`;

        return `
            <tr class="group">
                <td class="font-bold">${namesList}</td>
                <td class="kihap-muted-text text-xs">${emailsList}</td>
                <td class="kihap-muted-text text-xs kihap-tabular">${phonesList}</td>
                <td class="kihap-muted-text text-xs kihap-tabular">${agesList}</td>
                <td class="font-medium">${productName}${seatBadgesHtml}</td>
                <td class="kihap-muted-text text-xs">${mainSale.userPrograma || 'N/A'}</td>
                <td class="kihap-muted-text text-xs">${mainSale.userGraduacao || 'N/A'}</td>
                <td class="kihap-muted-text text-xs font-bold">${mainSale.userProfessor || 'N/A'}</td>
                <td class="font-bold kihap-tabular whitespace-nowrap">${amount}</td>
                <td>${status}</td>
                <td>${emailSentStatusHtml}</td>
                <td class="kihap-muted-text text-[11px] font-medium kihap-tabular whitespace-nowrap">${date}</td>
                <td class="text-center">
                    <button type="button" class="update-status-btn kihap-action-icon-btn mx-auto"
                        data-ids="${group.map(s => s.id).join(',')}"
                        data-name="${escapeHtml(mainSale.userName || '')}"
                        data-product="${escapeHtml(productName || '')}"
                        data-status="${escapeHtml(mainSale.paymentStatus || '')}"
                        aria-label="Ver detalhes da venda de ${escapeHtml(mainSale.userName || 'cliente')}">
                        <i class="fas fa-eye text-[11px] mr-1" aria-hidden="true"></i> Ver
                    </button>
                </td>
            </tr>
        `;
    }).join('');

    renderPagination(groupsToDisplay.length);
    
    // Add event delegation for update buttons
    logBody.onclick = (e) => {
        const btn = e.target.closest('.update-status-btn');
        if (btn) {
            const ids = btn.dataset.ids;
            openSaleDetailsModal(ids);
        }
    };
}

function renderPagination(totalItems) {
    const paginationContainer = document.getElementById('pagination-container');
    if (!paginationContainer) return;

    const totalPages = Math.ceil(totalItems / rowsPerPage);
    if (totalPages <= 1) {
        paginationContainer.innerHTML = '';
        return;
    }

    let paginationHTML = `
        <span class="text-xs sm:text-sm font-semibold kihap-muted-text kihap-tabular">
            Página ${currentPage} de ${totalPages}
        </span>
        <div class="flex items-center gap-2">
    `;

    paginationHTML += `
        <button type="button" id="prev-page-btn" class="kihap-btn-secondary !min-h-[36px] !py-1.5 !px-3.5 !text-xs ${currentPage === 1 ? 'opacity-50 cursor-not-allowed' : ''}" ${currentPage === 1 ? 'disabled' : ''}>
            <i class="fas fa-chevron-left text-[10px]" aria-hidden="true"></i>
            <span>Anterior</span>
        </button>
    `;

    paginationHTML += `
        <button type="button" id="next-page-btn" class="kihap-btn-secondary !min-h-[36px] !py-1.5 !px-3.5 !text-xs ${currentPage === totalPages ? 'opacity-50 cursor-not-allowed' : ''}" ${currentPage === totalPages ? 'disabled' : ''}>
            <span>Próxima</span>
            <i class="fas fa-chevron-right text-[10px]" aria-hidden="true"></i>
        </button>
    `;

    paginationHTML += `</div>`;
    paginationContainer.innerHTML = paginationHTML;

    document.getElementById('prev-page-btn')?.addEventListener('click', () => {
        if (currentPage > 1) {
            currentPage--;
            applyFilters();
        }
    });

    document.getElementById('next-page-btn')?.addEventListener('click', () => {
        if (currentPage < totalPages) {
            currentPage++;
            applyFilters();
        }
    });
}

function populateFilters() {
    const unitFilter = document.getElementById('filter-unit');
    const productFilter = document.getElementById('filter-product');

    const flatSales = allSales.flat();
    const units = [...new Set(flatSales.map(sale => sale.userUnit).filter(Boolean))];
    unitFilter.innerHTML = '<option value="">Todas as Unidades</option>';
    units.sort().forEach(unit => {
        const option = document.createElement('option');
        option.value = unit;
        option.textContent = unit.charAt(0).toUpperCase() + unit.slice(1).replace('-', ' ');
        unitFilter.appendChild(option);
    });

    productFilter.innerHTML = '<option value="">Todos os Produtos</option>';
    allProducts.forEach(product => {
        const option = document.createElement('option');
        option.value = product.id;
        option.textContent = product.name;
        productFilter.appendChild(option);
    });
}

const renderStatusTag = (status) => {
    if (!status) return 'N/A';

    const statusMap = {
        paid: { text: 'Pago', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
        approved: { text: 'Pago', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
        active: { text: 'Ativa', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
        authorized: { text: 'Ativa', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
        canceled: { text: 'Cancelado', cls: 'kihap-badge-canceled', icon: 'fa-ban' },
        cancelled: { text: 'Cancelado', cls: 'kihap-badge-canceled', icon: 'fa-ban' },
        pending: { text: 'Pendente', cls: 'kihap-badge-pending', icon: 'fa-clock' }
    };
    const cfg = statusMap[status] || {
        text: escapeHtml(status.charAt(0).toUpperCase() + status.slice(1)),
        cls: 'kihap-badge-neutral',
        icon: 'fa-circle'
    };

    return `<span class="kihap-badge ${cfg.cls}"><i class="fas ${cfg.icon} text-[9px]" aria-hidden="true"></i><span>${cfg.text}</span></span>`;
};

