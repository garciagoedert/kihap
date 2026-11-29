import { httpsCallable } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";
import { collection, getDocs, doc, getDoc, setDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import { db, functions, auth } from "./firebase-config.js";
import { getUnidades, loadComponents } from "./common-ui.js";

// Cloud Functions
const sendPushNotification = httpsCallable(functions, 'sendPushNotification');
const getPushStats = httpsCallable(functions, 'getPushStats');
const schedulePushNotification = httpsCallable(functions, 'schedulePushNotification');
const updateScheduledPushNotification = httpsCallable(functions, 'updateScheduledPushNotification');
const cancelScheduledPushNotification = httpsCallable(functions, 'cancelScheduledPushNotification');
const listScheduledPushNotifications = httpsCallable(functions, 'listScheduledPushNotifications');
const listPushDispatches = httpsCallable(functions, 'listPushDispatches');
const getPushDispatchReport = httpsCallable(functions, 'getPushDispatchReport');

const RECURRENCE_LABELS = {
    once: 'Envio único',
    daily: 'Diariamente',
    weekly: 'Semanalmente',
    monthly: 'Mensalmente'
};

// State
let currentTargetType = 'all'; // 'all' | 'unit' | 'student'
let selectedStudent = null;
let allStudentsCache = [];
let selectedUnits = new Set();
let availableUnitsCache = [];
let currentSendMode = 'now'; // 'now' | 'schedule'
let editingScheduleId = null;
let scheduledItemsCache = [];
let currentScheduledFilter = 'pending'; // 'pending' | 'all'
let historyItemsCache = [];
let currentReportDispatchId = null;
let switchTabFn = null;

// Elements - Navigation
const tabBtnSend = document.getElementById('tabBtnSend');
const tabBtnScheduled = document.getElementById('tabBtnScheduled');
const scheduledCountBadge = document.getElementById('scheduledCountBadge');
const tabBtnHistory = document.getElementById('tabBtnHistory');
const tabBtnTriggers = document.getElementById('tabBtnTriggers');
const tabContentSend = document.getElementById('tabContentSend');
const tabContentScheduled = document.getElementById('tabContentScheduled');
const tabContentHistory = document.getElementById('tabContentHistory');
const tabContentTriggers = document.getElementById('tabContentTriggers');

// Elements - Edit Schedule Banner
const editingScheduleBanner = document.getElementById('editingScheduleBanner');
const cancelEditScheduleBtn = document.getElementById('cancelEditScheduleBtn');

// Elements - Form
const targetTypeBtns = document.querySelectorAll('.target-type-btn');
const unitSelectorContainer = document.getElementById('unitSelectorContainer');
const unitCheckboxesContainer = document.getElementById('unitCheckboxesContainer');
const selectedUnitsCount = document.getElementById('selectedUnitsCount');
const selectAllUnitsBtn = document.getElementById('selectAllUnitsBtn');
const clearUnitsBtn = document.getElementById('clearUnitsBtn');
const studentSelectorContainer = document.getElementById('studentSelectorContainer');
const studentSearchInput = document.getElementById('studentSearchInput');
const studentSearchResults = document.getElementById('studentSearchResults');
const selectedStudentBadge = document.getElementById('selectedStudentBadge');
const selectedStudentName = document.getElementById('selectedStudentName');
const clearSelectedStudent = document.getElementById('clearSelectedStudent');

const pushTitleInput = document.getElementById('pushTitleInput');
const pushBodyInput = document.getElementById('pushBodyInput');
const pushRouteSelect = document.getElementById('pushRouteSelect');
const titleCharCount = document.getElementById('titleCharCount');
const bodyCharCount = document.getElementById('bodyCharCount');

const previewTitle = document.getElementById('previewTitle');
const previewBody = document.getElementById('previewBody');
const previewHeaderTime = document.getElementById('previewHeaderTime');
const previewCardTime = document.getElementById('previewCardTime');

// Elements - Scheduling Controls
const sendModeBtns = document.querySelectorAll('.send-mode-btn');
const scheduleOptionsContainer = document.getElementById('scheduleOptionsContainer');
const scheduleDateTimeInput = document.getElementById('scheduleDateTimeInput');
const scheduleRecurrenceSelect = document.getElementById('scheduleRecurrenceSelect');
const scheduleTimezoneHint = document.getElementById('scheduleTimezoneHint');

const testModeToggle = document.getElementById('testModeToggle');
const sendPushBtn = document.getElementById('sendPushBtn');

// Elements - Modal
const confirmModal = document.getElementById('confirmModal');
const confirmModalTitle = document.getElementById('confirmModalTitle');
const confirmTargetSummary = document.getElementById('confirmTargetSummary');
const confirmTitleSummary = document.getElementById('confirmTitleSummary');
const confirmScheduleRow = document.getElementById('confirmScheduleRow');
const confirmScheduleSummary = document.getElementById('confirmScheduleSummary');
const testNotice = document.getElementById('testNotice');
const testNoticeText = document.getElementById('testNoticeText');
const realNotice = document.getElementById('realNotice');
const realNoticeText = document.getElementById('realNoticeText');
const cancelConfirmBtn = document.getElementById('cancelConfirmBtn');
const executeSendBtn = document.getElementById('executeSendBtn');
const executeSendBtnLabel = document.getElementById('executeSendBtnLabel');

// Elements - Scheduled List, History & Triggers
const scheduledTableBody = document.getElementById('scheduledTableBody');
const refreshScheduledBtn = document.getElementById('refreshScheduledBtn');
const scheduledFilterBtns = document.querySelectorAll('.scheduled-filter-btn');
const historyTableBody = document.getElementById('historyTableBody');
const refreshHistoryBtn = document.getElementById('refreshHistoryBtn');
const saveTriggersBtn = document.getElementById('saveTriggersBtn');

// Elements - Dispatch Report Modal
const dispatchReportModal = document.getElementById('dispatchReportModal');
const reportModalTitle = document.getElementById('reportModalTitle');
const reportModalBody = document.getElementById('reportModalBody');
const reportModalMeta = document.getElementById('reportModalMeta');
const closeReportModalBtn = document.getElementById('closeReportModalBtn');
const refreshReportReceiptsBtn = document.getElementById('refreshReportReceiptsBtn');
const reportSentCount = document.getElementById('reportSentCount');
const reportSentSub = document.getElementById('reportSentSub');
const reportDeliveredCount = document.getElementById('reportDeliveredCount');
const reportDeliveredSub = document.getElementById('reportDeliveredSub');
const reportFailedCount = document.getElementById('reportFailedCount');
const reportFailedSub = document.getElementById('reportFailedSub');
const reportOpenedCount = document.getElementById('reportOpenedCount');
const reportOpenedSub = document.getElementById('reportOpenedSub');
const reportOpensTableBody = document.getElementById('reportOpensTableBody');

// Elements - KPIs
const kpiDevices = document.getElementById('kpiDevices');
const kpiUsers = document.getElementById('kpiUsers');
const kpiDispatches = document.getElementById('kpiDispatches');

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    loadComponents();
    initTabs();
    initLivePreview();
    initTargetSelection();
    initScheduleControls();
    initScheduledTableActions();
    initDispatchReportModal();
    setupStudentSearch();

    onAuthStateChanged(auth, (user) => {
        if (user) {
            loadUnits();
            loadKPIs();
            loadScheduledDispatches();
            loadHistory();
            loadTriggers();
        } else {
            console.log('[Push Center] Aguardando autenticação...');
        }
    });
});

// --- TABS LOGIC ---
function initTabs() {
    function switchTab(activeTab) {
        [tabBtnSend, tabBtnScheduled, tabBtnHistory, tabBtnTriggers].forEach(btn => {
            if (!btn) return;
            btn.classList.remove('border-amber-500', 'text-amber-500', 'font-bold');
            btn.classList.add('border-transparent', 'text-gray-500', 'dark:text-gray-400');
        });
        [tabContentSend, tabContentScheduled, tabContentHistory, tabContentTriggers].forEach(c => {
            c?.classList.add('hidden');
        });

        if (activeTab === 'send') {
            tabBtnSend?.classList.add('border-amber-500', 'text-amber-500', 'font-bold');
            tabBtnSend?.classList.remove('border-transparent', 'text-gray-500', 'dark:text-gray-400');
            tabContentSend?.classList.remove('hidden');
        } else if (activeTab === 'scheduled') {
            tabBtnScheduled?.classList.add('border-amber-500', 'text-amber-500', 'font-bold');
            tabBtnScheduled?.classList.remove('border-transparent', 'text-gray-500', 'dark:text-gray-400');
            tabContentScheduled?.classList.remove('hidden');
            loadScheduledDispatches();
        } else if (activeTab === 'history') {
            tabBtnHistory?.classList.add('border-amber-500', 'text-amber-500', 'font-bold');
            tabBtnHistory?.classList.remove('border-transparent', 'text-gray-500', 'dark:text-gray-400');
            tabContentHistory?.classList.remove('hidden');
            loadHistory();
        } else if (activeTab === 'triggers') {
            tabBtnTriggers?.classList.add('border-amber-500', 'text-amber-500', 'font-bold');
            tabBtnTriggers?.classList.remove('border-transparent', 'text-gray-500', 'dark:text-gray-400');
            tabContentTriggers?.classList.remove('hidden');
        }
    }

    switchTabFn = switchTab;
    tabBtnSend?.addEventListener('click', () => switchTab('send'));
    tabBtnScheduled?.addEventListener('click', () => switchTab('scheduled'));
    tabBtnHistory?.addEventListener('click', () => switchTab('history'));
    tabBtnTriggers?.addEventListener('click', () => switchTab('triggers'));
}

// --- LIVE PREVIEW & INPUTS ---
function updateSendButtonUI() {
    if (!sendPushBtn || !testModeToggle) return;
    const isTest = testModeToggle.checked;

    sendPushBtn.classList.remove(
        'bg-amber-500', 'hover:bg-amber-600',
        'bg-red-600', 'hover:bg-red-700',
        'bg-blue-600', 'hover:bg-blue-700'
    );

    if (currentSendMode === 'schedule') {
        if (editingScheduleId) {
            sendPushBtn.innerHTML = '<i class="fas fa-save"></i> <span>Salvar Agendamento</span>';
            sendPushBtn.classList.add('bg-blue-600', 'hover:bg-blue-700');
        } else if (isTest) {
            sendPushBtn.innerHTML = '<i class="fas fa-calendar-check"></i> <span>Agendar Simulação</span>';
            sendPushBtn.classList.add('bg-amber-500', 'hover:bg-amber-600');
        } else {
            sendPushBtn.innerHTML = '<i class="fas fa-calendar-check"></i> <span>Agendar Disparo</span>';
            sendPushBtn.classList.add('bg-blue-600', 'hover:bg-blue-700');
        }
        return;
    }

    if (isTest) {
        sendPushBtn.innerHTML = '<i class="fas fa-flask"></i> <span>Simular Envio</span>';
        sendPushBtn.classList.add('bg-amber-500', 'hover:bg-amber-600');
    } else {
        sendPushBtn.innerHTML = '<i class="fas fa-paper-plane"></i> <span>Disparar Push REAL</span>';
        sendPushBtn.classList.add('bg-red-600', 'hover:bg-red-700');
    }
}

function updatePreviewTime() {
    if (!previewHeaderTime || !previewCardTime) return;
    if (currentSendMode !== 'schedule') {
        previewHeaderTime.textContent = 'Agora';
        previewCardTime.textContent = 'agora';
        return;
    }

    const raw = scheduleDateTimeInput?.value;
    const recurrence = scheduleRecurrenceSelect?.value || 'once';
    if (raw) {
        const dt = new Date(raw);
        if (!Number.isNaN(dt.getTime())) {
            const formatted = dt.toLocaleDateString('pt-BR', {
                day: '2-digit',
                month: '2-digit',
                hour: '2-digit',
                minute: '2-digit'
            });
            const recSuffix = recurrence !== 'once' ? ` • ${RECURRENCE_LABELS[recurrence]}` : '';
            previewHeaderTime.textContent = `${formatted}${recSuffix}`;
            previewCardTime.textContent = 'agendado';
            return;
        }
    }

    previewHeaderTime.textContent = 'Programado';
    previewCardTime.textContent = 'agendado';
}

function initLivePreview() {
    pushTitleInput?.addEventListener('input', () => {
        const val = pushTitleInput.value.trim();
        titleCharCount.textContent = `${pushTitleInput.value.length}/60`;
        previewTitle.textContent = val || 'Título da Notificação';
    });

    pushBodyInput?.addEventListener('input', () => {
        const val = pushBodyInput.value.trim();
        bodyCharCount.textContent = `${pushBodyInput.value.length}/180`;
        previewBody.textContent = val || 'A mensagem digitada aparecerá aqui exatamente como o aluno verá na tela de bloqueio do celular.';
    });

    testModeToggle?.addEventListener('change', updateSendButtonUI);
}

// --- SCHEDULE CONTROLS ---
function toDateTimeLocalString(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function getDefaultScheduleDateTimeValue() {
    const now = new Date();
    const candidate = new Date(now.getTime());
    candidate.setSeconds(0, 0);
    candidate.setMinutes(0);
    candidate.setHours(candidate.getHours() + 1);
    if (candidate.getTime() - now.getTime() < 10 * 60000) {
        candidate.setTime(now.getTime() + 15 * 60000);
        candidate.setSeconds(0, 0);
    }
    return toDateTimeLocalString(candidate);
}

function setSendMode(mode) {
    currentSendMode = mode === 'schedule' ? 'schedule' : 'now';

    sendModeBtns.forEach(btn => {
        const isActive = btn.dataset.sendMode === currentSendMode;
        btn.classList.toggle('bg-white', isActive);
        btn.classList.toggle('dark:bg-gray-700', isActive);
        btn.classList.toggle('text-gray-900', isActive);
        btn.classList.toggle('dark:text-white', isActive);
        btn.classList.toggle('shadow-sm', isActive);
        btn.classList.toggle('text-gray-500', !isActive);
        btn.classList.toggle('dark:text-gray-400', !isActive);
    });

    if (currentSendMode === 'schedule') {
        scheduleOptionsContainer?.classList.remove('hidden');
        if (scheduleDateTimeInput) {
            scheduleDateTimeInput.min = toDateTimeLocalString(new Date(Date.now() + 60000));
            if (!scheduleDateTimeInput.value) {
                scheduleDateTimeInput.value = getDefaultScheduleDateTimeValue();
            }
        }
    } else {
        scheduleOptionsContainer?.classList.add('hidden');
    }

    updatePreviewTime();
    updateSendButtonUI();
}

function setEditingMode(scheduleId) {
    editingScheduleId = scheduleId || null;
    if (editingScheduleId) {
        editingScheduleBanner?.classList.remove('hidden');
        editingScheduleBanner?.classList.add('flex');
    } else {
        editingScheduleBanner?.classList.add('hidden');
        editingScheduleBanner?.classList.remove('flex');
    }
    updateSendButtonUI();
}

function resetComposeForm() {
    pushTitleInput.value = '';
    pushBodyInput.value = '';
    if (pushRouteSelect) pushRouteSelect.value = '/(tabs)/notificacoes';
    titleCharCount.textContent = '0/60';
    bodyCharCount.textContent = '0/180';
    previewTitle.textContent = 'Título da Notificação';
    previewBody.textContent = 'A mensagem digitada aparecerá aqui exatamente como o aluno verá na tela de bloqueio do celular.';

    if (scheduleDateTimeInput) scheduleDateTimeInput.value = '';
    if (scheduleRecurrenceSelect) scheduleRecurrenceSelect.value = 'once';
    setSelectedUnits([]);

    setEditingMode(null);
    setSendMode('now');
}

function initScheduleControls() {
    const detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo';
    if (scheduleTimezoneHint) {
        scheduleTimezoneHint.textContent = `Fuso horário detectado: ${detectedTz}. Checagem automática a cada 1 minuto.`;
    }

    sendModeBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            setSendMode(btn.dataset.sendMode);
        });
    });

    scheduleDateTimeInput?.addEventListener('input', updatePreviewTime);
    scheduleDateTimeInput?.addEventListener('change', updatePreviewTime);
    scheduleRecurrenceSelect?.addEventListener('change', updatePreviewTime);

    cancelEditScheduleBtn?.addEventListener('click', resetComposeForm);
    updateSendButtonUI();
}

// --- TARGET SELECTION ---
function setTargetType(type) {
    currentTargetType = type || 'all';

    targetTypeBtns.forEach(b => {
        const isActive = b.dataset.target === currentTargetType;
        b.classList.toggle('bg-white', isActive);
        b.classList.toggle('dark:bg-gray-700', isActive);
        b.classList.toggle('text-gray-900', isActive);
        b.classList.toggle('dark:text-white', isActive);
        b.classList.toggle('shadow-sm', isActive);
        b.classList.toggle('text-gray-500', !isActive);
        b.classList.toggle('dark:text-gray-400', !isActive);
    });

    if (currentTargetType === 'unit') {
        unitSelectorContainer?.classList.remove('hidden');
        studentSelectorContainer?.classList.add('hidden');
    } else if (currentTargetType === 'student') {
        studentSelectorContainer?.classList.remove('hidden');
        unitSelectorContainer?.classList.add('hidden');
    } else {
        unitSelectorContainer?.classList.add('hidden');
        studentSelectorContainer?.classList.add('hidden');
    }
}

function updateSelectedUnitsCount() {
    if (!selectedUnitsCount) return;
    const count = selectedUnits.size;
    selectedUnitsCount.textContent = count === 1 ? '1 selecionada' : `${count} selecionadas`;
}

function renderUnitCheckboxes() {
    if (!unitCheckboxesContainer) return;

    const allNames = [];
    const seen = new Set();
    const pushUnique = (name) => {
        const trimmed = String(name || '').trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed || seen.has(lower)) return;
        seen.add(lower);
        allNames.push(trimmed);
    };

    availableUnitsCache.forEach(pushUnique);
    selectedUnits.forEach(pushUnique);

    if (allNames.length === 0) {
        unitCheckboxesContainer.innerHTML = '<div class="col-span-full text-xs text-gray-400 py-2 text-center">Nenhuma unidade encontrada.</div>';
        updateSelectedUnitsCount();
        return;
    }

    unitCheckboxesContainer.innerHTML = allNames.map(name => {
        const isChecked = Array.from(selectedUnits).some(s => s.toLowerCase() === name.toLowerCase());
        const cardClasses = isChecked
            ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 shadow-sm'
            : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:border-amber-300 dark:hover:border-amber-700';

        return `
            <label class="unit-option-label flex items-center gap-2 p-2 rounded-lg border cursor-pointer text-xs font-semibold transition-all select-none ${cardClasses}">
                <input type="checkbox" class="unit-checkbox h-4 w-4 rounded text-amber-500 focus:ring-amber-500 cursor-pointer shrink-0" value="${escapeHtml(name)}" ${isChecked ? 'checked' : ''} />
                <span class="truncate" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
            </label>
        `;
    }).join('');

    updateSelectedUnitsCount();
}

function setSelectedUnits(names) {
    selectedUnits = new Set(
        (Array.isArray(names) ? names : [])
            .map(n => String(n || '').trim())
            .filter(Boolean)
    );
    renderUnitCheckboxes();
}

function initTargetSelection() {
    targetTypeBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            setTargetType(btn.dataset.target);
        });
    });

    unitCheckboxesContainer?.addEventListener('change', (e) => {
        const cb = e.target.closest('input.unit-checkbox');
        if (!cb) return;

        const val = cb.value;
        if (cb.checked) {
            selectedUnits.add(val);
        } else {
            Array.from(selectedUnits).forEach(item => {
                if (item.toLowerCase() === val.toLowerCase()) {
                    selectedUnits.delete(item);
                }
            });
        }

        const label = cb.closest('.unit-option-label');
        if (label) {
            label.classList.toggle('border-amber-500', cb.checked);
            label.classList.toggle('bg-amber-50', cb.checked);
            label.classList.toggle('dark:bg-amber-950/40', cb.checked);
            label.classList.toggle('text-amber-900', cb.checked);
            label.classList.toggle('dark:text-amber-200', cb.checked);
            label.classList.toggle('shadow-sm', cb.checked);
            label.classList.toggle('border-gray-200', !cb.checked);
            label.classList.toggle('dark:border-gray-700', !cb.checked);
            label.classList.toggle('bg-white', !cb.checked);
            label.classList.toggle('dark:bg-gray-800', !cb.checked);
            label.classList.toggle('text-gray-700', !cb.checked);
            label.classList.toggle('dark:text-gray-300', !cb.checked);
            label.classList.toggle('hover:border-amber-300', !cb.checked);
            label.classList.toggle('dark:hover:border-amber-700', !cb.checked);
        }

        updateSelectedUnitsCount();
    });

    selectAllUnitsBtn?.addEventListener('click', () => {
        setSelectedUnits(availableUnitsCache);
    });

    clearUnitsBtn?.addEventListener('click', () => {
        setSelectedUnits([]);
    });

    clearSelectedStudent?.addEventListener('click', () => {
        selectedStudent = null;
        selectedStudentBadge.classList.add('hidden');
        selectedStudentBadge.classList.remove('flex');
        studentSearchInput.value = '';
        studentSearchInput.focus();
    });
}

// --- STUDENT SEARCH AUTOCOMPLETE ---
function setupStudentSearch() {
    let debounceTimer = null;

    studentSearchInput?.addEventListener('input', () => {
        clearTimeout(debounceTimer);
        const term = studentSearchInput.value.trim().toLowerCase();
        if (term.length < 2) {
            studentSearchResults.classList.add('hidden');
            return;
        }

        debounceTimer = setTimeout(async () => {
            await searchStudents(term);
        }, 250);
    });
}

async function searchStudents(term) {
    studentSearchResults.classList.remove('hidden');
    studentSearchResults.innerHTML = '<div class="p-3 text-xs text-gray-400 text-center"><i class="fas fa-spinner fa-spin mr-1"></i> Buscando...</div>';

    try {
        if (allStudentsCache.length === 0) {
            const snap = await getDocs(collection(db, 'users'));
            allStudentsCache = snap.docs.map(d => ({
                id: d.id,
                ...d.data()
            }));
        }

        const filtered = allStudentsCache.filter(u => {
            const name = (u.name || u.nome || '').toLowerCase();
            const email = (u.email || '').toLowerCase();
            const cpf = (u.cpf || '').replace(/\D/g, '');
            return name.includes(term) || email.includes(term) || cpf.includes(term);
        }).slice(0, 8);

        if (filtered.length === 0) {
            studentSearchResults.innerHTML = '<div class="p-3 text-xs text-gray-400 text-center">Nenhum aluno encontrado.</div>';
            return;
        }

        studentSearchResults.innerHTML = filtered.map(s => {
            const name = s.name || s.nome || 'Sem Nome';
            const unit = s.unidade || s.unit || 'Sem Unidade';
            const hasPush = Boolean(
                (Array.isArray(s.pushTokens) && s.pushTokens.length > 0) ||
                (Array.isArray(s.fcmTokens) && s.fcmTokens.length > 0) ||
                s.pushToken || s.fcmToken
            );

            return `
                <div class="p-2.5 hover:bg-gray-50 dark:hover:bg-gray-700/60 cursor-pointer flex items-center justify-between text-xs select-student-item" data-id="${s.id}" data-name="${escapeHtml(name)}">
                    <div>
                        <div class="font-bold text-gray-900 dark:text-white">${escapeHtml(name)}</div>
                        <div class="text-[10px] text-gray-400">📍 ${escapeHtml(unit)} • ${escapeHtml(s.email || '')}</div>
                    </div>
                    <div>
                        ${hasPush 
                            ? '<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">📱 App Ativo</span>'
                            : '<span class="text-[9px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray-400 dark:bg-gray-700 dark:text-gray-400">Sem Token</span>'}
                    </div>
                </div>
            `;
        }).join('');

        studentSearchResults.querySelectorAll('.select-student-item').forEach(item => {
            item.addEventListener('click', () => {
                selectedStudent = {
                    id: item.dataset.id,
                    name: item.dataset.name
                };
                selectedStudentName.textContent = `👤 ${selectedStudent.name}`;
                selectedStudentBadge.classList.remove('hidden');
                selectedStudentBadge.classList.add('flex');
                studentSearchResults.classList.add('hidden');
                studentSearchInput.value = '';
            });
        });

    } catch (e) {
        console.error("Erro na busca de alunos:", e);
        studentSearchResults.innerHTML = `<div class="p-3 text-xs text-red-500 text-center">Erro: ${escapeHtml(e.message)}</div>`;
    }
}

// --- LOAD UNITS ---
async function loadUnits() {
    try {
        const units = await getUnidades();
        const names = [];
        const seen = new Set();
        units.forEach(u => {
            const name = String(u?.name || '').trim();
            if (name && !seen.has(name.toLowerCase())) {
                seen.add(name.toLowerCase());
                names.push(name);
            }
        });
        availableUnitsCache = names;
        renderUnitCheckboxes();
    } catch (e) {
        console.error("Erro ao carregar unidades:", e);
        if (unitCheckboxesContainer) {
            unitCheckboxesContainer.innerHTML = '<div class="col-span-full text-xs text-red-500 py-2 text-center">Erro ao carregar unidades.</div>';
        }
    }
}

// --- LOAD KPIS ---
async function loadKPIs() {
    try {
        const snap = await getDocs(collection(db, 'users'));
        let totalDevices = 0;
        let totalUsers = 0;
        snap.forEach(d => {
            const u = d.data();
            const p = (Array.isArray(u.pushTokens) ? u.pushTokens.length : 0) + (Array.isArray(u.fcmTokens) ? u.fcmTokens.length : 0);
            if (p > 0 || u.pushToken) {
                totalUsers++;
                totalDevices += Math.max(1, p);
            }
        });
        if (kpiDevices) kpiDevices.textContent = String(totalDevices);
        if (kpiUsers) kpiUsers.textContent = `${totalUsers} alunos conectados`;
    } catch (e) {
        if (kpiDevices) kpiDevices.textContent = '0';
        if (kpiUsers) kpiUsers.textContent = '0 alunos conectados';
    }
}

// --- SEND / SCHEDULE PUSH FLOW ---
sendPushBtn?.addEventListener('click', () => {
    const title = pushTitleInput.value.trim();
    const body = pushBodyInput.value.trim();
    const isTest = testModeToggle.checked;

    if (!title) {
        alert("Por favor, digite o título da notificação.");
        pushTitleInput.focus();
        return;
    }
    if (!body) {
        alert("Por favor, digite o corpo da mensagem.");
        pushBodyInput.focus();
        return;
    }

    if (currentTargetType === 'unit' && selectedUnits.size === 0) {
        alert("Selecione pelo menos uma unidade para enviar a notificação.");
        return;
    }

    if (currentTargetType === 'student' && !selectedStudent) {
        alert("Selecione um aluno para enviar a notificação.");
        studentSearchInput.focus();
        return;
    }

    let scheduleDate = null;
    if (currentSendMode === 'schedule') {
        const rawDate = scheduleDateTimeInput?.value;
        scheduleDate = rawDate ? new Date(rawDate) : null;
        if (!scheduleDate || Number.isNaN(scheduleDate.getTime()) || scheduleDate.getTime() <= Date.now() + 30000) {
            alert("Selecione uma data e hora futuras (pelo menos 1 minuto à frente).");
            scheduleDateTimeInput?.focus();
            return;
        }
    }

    let targetSummary = 'Todos os Alunos do App';
    if (currentTargetType === 'unit') {
        const unitsArr = Array.from(selectedUnits);
        if (unitsArr.length === 1) {
            targetSummary = `Unidade ${unitsArr[0]}`;
        } else if (availableUnitsCache.length > 0 && unitsArr.length === availableUnitsCache.length) {
            targetSummary = `Todas as Unidades (${unitsArr.length})`;
        } else {
            targetSummary = `${unitsArr.length} Unidades: ${unitsArr.join(', ')}`;
        }
    } else if (currentTargetType === 'student') {
        targetSummary = `Aluno: ${selectedStudent.name}`;
    }

    confirmTargetSummary.textContent = targetSummary;
    confirmTitleSummary.textContent = title;

    if (currentSendMode === 'schedule') {
        const recurrence = scheduleRecurrenceSelect?.value || 'once';
        const formatted = scheduleDate.toLocaleString('pt-BR', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
        confirmModalTitle.textContent = editingScheduleId
            ? 'Confirmar Alteração do Agendamento'
            : 'Confirmar Agendamento de Push';
        confirmScheduleSummary.textContent = `${formatted} (${RECURRENCE_LABELS[recurrence] || 'Envio único'})`;
        confirmScheduleRow.classList.remove('hidden');

        if (testNoticeText) {
            testNoticeText.textContent = 'Modo Simulação ativo: No horário programado o disparo será apenas simulado e nenhum push real será emitido.';
        }
        if (realNoticeText) {
            realNoticeText.textContent = 'Agendamento REAL: Os alunos selecionados receberão a notificação no horário programado.';
        }
        if (executeSendBtnLabel) {
            executeSendBtnLabel.textContent = editingScheduleId ? 'Salvar Alterações' : 'Confirmar Agendamento';
        }
    } else {
        confirmModalTitle.textContent = 'Confirmar Disparo de Notificação';
        confirmScheduleRow.classList.add('hidden');
        if (testNoticeText) {
            testNoticeText.textContent = 'Modo Simulação ativo: O disparo será registrado mas nenhum push real será emitido.';
        }
        if (realNoticeText) {
            realNoticeText.textContent = 'Disparo REAL: Todos os alunos selecionados receberão a notificação no celular imediatamente.';
        }
        if (executeSendBtnLabel) {
            executeSendBtnLabel.textContent = 'Confirmar e Disparar';
        }
    }

    if (isTest) {
        testNotice.classList.remove('hidden');
        realNotice.classList.add('hidden');
    } else {
        testNotice.classList.add('hidden');
        realNotice.classList.remove('hidden');
    }

    confirmModal.classList.remove('hidden');
});

cancelConfirmBtn?.addEventListener('click', () => confirmModal.classList.add('hidden'));

executeSendBtn?.addEventListener('click', async () => {
    confirmModal.classList.add('hidden');

    const title = pushTitleInput.value.trim();
    const body = pushBodyInput.value.trim();
    const isTest = testModeToggle.checked;
    const route = pushRouteSelect.value;

    executeSendBtn.disabled = true;
    sendPushBtn.disabled = true;
    sendPushBtn.innerHTML = currentSendMode === 'schedule'
        ? '<i class="fas fa-spinner fa-spin"></i> <span>Salvando...</span>'
        : '<i class="fas fa-spinner fa-spin"></i> <span>Enviando...</span>';

    try {
        const unitNamesArr = currentTargetType === 'unit' ? Array.from(selectedUnits) : [];
        const basePayload = {
            title,
            body,
            targetType: currentTargetType,
            unitName: unitNamesArr.join(', '),
            unitNames: unitNamesArr,
            studentId: currentTargetType === 'student' ? selectedStudent?.id : '',
            url: route,
            testMode: isTest
        };

        if (currentSendMode === 'schedule') {
            const schedDate = new Date(scheduleDateTimeInput.value);
            const schedulePayload = {
                ...basePayload,
                studentName: currentTargetType === 'student' ? (selectedStudent?.name || null) : null,
                scheduledForIso: schedDate.toISOString(),
                recurrence: scheduleRecurrenceSelect?.value || 'once',
                utcOffsetMinutes: -new Date().getTimezoneOffset(),
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo'
            };

            const result = editingScheduleId
                ? await updateScheduledPushNotification({ scheduleId: editingScheduleId, ...schedulePayload })
                : await schedulePushNotification(schedulePayload);
            const resData = result.data || {};

            if (resData.success) {
                alert(`✓ ${resData.message || 'Agendamento salvo com sucesso!'}`);
                resetComposeForm();
                await loadScheduledDispatches();
                switchTabFn?.('scheduled');
            } else {
                alert('Aviso: ' + (resData.message || 'O servidor não confirmou o agendamento.'));
            }
        } else {
            const result = await sendPushNotification(basePayload);
            const resData = result.data || {};

            if (resData.success) {
                alert(`✓ ${resData.message || 'Disparo concluído com sucesso!'}`);
                resetComposeForm();
                loadHistory();
                loadKPIs();
            } else {
                alert('Aviso: ' + (resData.message || 'O servidor retornou falha no envio.'));
            }
        }
    } catch (e) {
        console.error("Erro ao processar push:", e);
        alert('Erro no processamento da notificação: ' + (e.message || e));
    } finally {
        executeSendBtn.disabled = false;
        sendPushBtn.disabled = false;
        updateSendButtonUI();
    }
});

// --- SCHEDULED DISPATCHES LOGIC ---
function initScheduledTableActions() {
    scheduledFilterBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            currentScheduledFilter = btn.dataset.filter === 'all' ? 'all' : 'pending';
            scheduledFilterBtns.forEach(b => {
                const isActive = b.dataset.filter === currentScheduledFilter;
                b.classList.toggle('bg-white', isActive);
                b.classList.toggle('dark:bg-gray-700', isActive);
                b.classList.toggle('text-gray-900', isActive);
                b.classList.toggle('dark:text-white', isActive);
                b.classList.toggle('shadow-sm', isActive);
                b.classList.toggle('font-bold', isActive);
                b.classList.toggle('font-semibold', !isActive);
                b.classList.toggle('text-gray-500', !isActive);
                b.classList.toggle('dark:text-gray-400', !isActive);
            });
            renderScheduledTable();
        });
    });

    scheduledTableBody?.addEventListener('click', async (e) => {
        const actionBtn = e.target.closest('button[data-action]');
        if (!actionBtn) return;

        const action = actionBtn.dataset.action;
        const scheduleId = actionBtn.dataset.id;
        const item = scheduledItemsCache.find(i => i.id === scheduleId);
        if (!item) return;

        if (action === 'edit') {
            loadScheduleIntoForm(item, { asEdit: true });
        } else if (action === 'reschedule') {
            loadScheduleIntoForm(item, { asEdit: false });
        } else if (action === 'cancel') {
            await handleCancelSchedule(item, actionBtn);
        }
    });
}

function loadScheduleIntoForm(item, { asEdit }) {
    setTargetType(item.targetType || 'all');

    if (item.targetType === 'unit') {
        let unitsToSelect = [];
        if (Array.isArray(item.unitNames) && item.unitNames.length > 0) {
            unitsToSelect = item.unitNames;
        } else if (item.unitName && item.unitName.trim().toLowerCase() === 'all') {
            unitsToSelect = [...availableUnitsCache];
        } else if (item.unitName) {
            unitsToSelect = item.unitName.split(',').map(s => s.trim()).filter(Boolean);
        }
        setSelectedUnits(unitsToSelect);
    } else if (item.targetType === 'student' && item.studentId) {
        selectedStudent = {
            id: item.studentId,
            name: item.studentName || item.studentId
        };
        selectedStudentName.textContent = `👤 ${selectedStudent.name}`;
        selectedStudentBadge.classList.remove('hidden');
        selectedStudentBadge.classList.add('flex');
    } else {
        selectedStudent = null;
        selectedStudentBadge.classList.add('hidden');
        selectedStudentBadge.classList.remove('flex');
    }

    pushTitleInput.value = item.title || '';
    pushBodyInput.value = item.body || '';
    titleCharCount.textContent = `${pushTitleInput.value.length}/60`;
    bodyCharCount.textContent = `${pushBodyInput.value.length}/180`;
    previewTitle.textContent = item.title || 'Título da Notificação';
    previewBody.textContent = item.body || 'A mensagem digitada aparecerá aqui exatamente como o aluno verá na tela de bloqueio do celular.';

    if (pushRouteSelect) {
        pushRouteSelect.value = Array.from(pushRouteSelect.options).some(o => o.value === item.url)
            ? item.url
            : '/(tabs)/notificacoes';
    }

    if (testModeToggle) {
        testModeToggle.checked = Boolean(item.testMode);
    }

    if (scheduleRecurrenceSelect) {
        scheduleRecurrenceSelect.value = RECURRENCE_LABELS[item.recurrence] ? item.recurrence : 'once';
    }

    if (scheduleDateTimeInput) {
        if (asEdit && item.scheduledForIso) {
            const dt = new Date(item.scheduledForIso);
            scheduleDateTimeInput.value = Number.isNaN(dt.getTime())
                ? getDefaultScheduleDateTimeValue()
                : toDateTimeLocalString(dt);
        } else {
            scheduleDateTimeInput.value = getDefaultScheduleDateTimeValue();
        }
    }

    setEditingMode(asEdit ? item.id : null);
    setSendMode('schedule');
    switchTabFn?.('send');
}

async function handleCancelSchedule(item, btn) {
    const confirmed = confirm(`Deseja cancelar o disparo agendado "${item.title}"?`);
    if (!confirmed) return;

    btn.disabled = true;
    const origHtml = btn.innerHTML;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';

    try {
        const result = await cancelScheduledPushNotification({ scheduleId: item.id });
        const resData = result.data || {};
        if (resData.success) {
            await loadScheduledDispatches();
        } else {
            alert('Não foi possível cancelar o agendamento.');
        }
    } catch (e) {
        console.error('Erro ao cancelar agendamento:', e);
        alert('Erro ao cancelar agendamento: ' + (e.message || e));
    } finally {
        btn.disabled = false;
        btn.innerHTML = origHtml;
    }
}

async function loadScheduledDispatches() {
    if (scheduledTableBody) {
        scheduledTableBody.innerHTML = '<tr><td colspan="5" class="py-6 text-center text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i> Carregando agendamentos...</td></tr>';
    }

    try {
        const result = await listScheduledPushNotifications();
        const resData = result.data || {};
        scheduledItemsCache = Array.isArray(resData.items) ? resData.items : [];
        const pendingCount = Number(resData.pendingCount || 0);

        if (scheduledCountBadge) {
            if (pendingCount > 0) {
                scheduledCountBadge.textContent = String(pendingCount);
                scheduledCountBadge.classList.remove('hidden');
            } else {
                scheduledCountBadge.classList.add('hidden');
            }
        }

        renderScheduledTable();
    } catch (e) {
        console.error("Erro ao carregar agendamentos:", e);
        if (scheduledTableBody) {
            scheduledTableBody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-red-500">Erro ao carregar agendamentos: ${escapeHtml(e.message || String(e))}</td></tr>`;
        }
    }
}

function formatUnitsBadge(unitNames, unitName) {
    let list = [];
    if (Array.isArray(unitNames) && unitNames.length > 0) {
        list = unitNames.map(u => String(u || '').trim()).filter(Boolean);
    } else if (unitName && unitName !== 'all' && unitName !== 'Todas as Unidades') {
        list = String(unitName).split(',').map(u => u.trim()).filter(Boolean);
    }

    if (list.length === 0) {
        return '<span class="px-2 py-0.5 rounded-full bg-purple-50 text-purple-700 dark:bg-purple-950/60 dark:text-purple-300 font-semibold text-[10px]">📍 Todas as Unidades</span>';
    }

    const preview = list.slice(0, 2).join(', ') + (list.length > 2 ? ` (+${list.length - 2})` : '');
    const titleAttr = escapeHtml(list.join(', '));
    return `<span title="${titleAttr}" class="px-2 py-0.5 rounded-full bg-purple-50 text-purple-700 dark:bg-purple-950/60 dark:text-purple-300 font-semibold text-[10px]">📍 ${escapeHtml(preview)}</span>`;
}

function renderScheduledTable() {
    if (!scheduledTableBody) return;

    const filtered = currentScheduledFilter === 'pending'
        ? scheduledItemsCache.filter(item => item.status === 'pending' || item.status === 'processing')
        : scheduledItemsCache;

    if (filtered.length === 0) {
        const emptyMsg = currentScheduledFilter === 'pending'
            ? 'Nenhum disparo programado pendente.'
            : 'Nenhum agendamento encontrado.';
        scheduledTableBody.innerHTML = `<tr><td colspan="5" class="py-8 text-center text-gray-400">${emptyMsg}</td></tr>`;
        return;
    }

    scheduledTableBody.innerHTML = filtered.map(item => {
        const schedDate = item.scheduledForIso ? new Date(item.scheduledForIso) : null;
        const dateStr = schedDate && !Number.isNaN(schedDate.getTime())
            ? schedDate.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
            : '-';

        const recLabel = item.recurrence && item.recurrence !== 'once'
            ? `<div class="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300 text-[10px] font-semibold"><i class="fas fa-redo text-[9px]"></i> ${RECURRENCE_LABELS[item.recurrence] || item.recurrence}</div>`
            : '';

        const runCountInfo = item.runCount > 0
            ? `<div class="text-[10px] text-gray-400 mt-0.5">${item.runCount}x enviado</div>`
            : '';

        let targetBadge = '<span class="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-semibold text-[10px]">🌐 Todos</span>';
        if (item.targetType === 'unit') {
            targetBadge = formatUnitsBadge(item.unitNames, item.unitName);
        } else if (item.targetType === 'student') {
            targetBadge = `<span class="px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 font-semibold text-[10px]">👤 ${escapeHtml(item.studentName || item.studentId || 'Aluno')}</span>`;
        }

        const simBadge = item.testMode
            ? '<div class="mt-1 text-[10px] text-amber-600 dark:text-amber-400 font-semibold"><i class="fas fa-flask mr-1"></i>Simulação</div>'
            : '';

        let statusBadge = '';
        if (item.status === 'pending') {
            statusBadge = '<span class="inline-flex items-center gap-1 text-[10px] text-amber-700 dark:text-amber-300 font-bold bg-amber-50 dark:bg-amber-950/40 px-2 py-0.5 rounded-md"><i class="fas fa-clock"></i> Pendente</span>';
        } else if (item.status === 'processing') {
            statusBadge = '<span class="inline-flex items-center gap-1 text-[10px] text-blue-700 dark:text-blue-300 font-bold bg-blue-50 dark:bg-blue-950/40 px-2 py-0.5 rounded-md"><i class="fas fa-spinner fa-spin"></i> Processando</span>';
        } else if (item.status === 'sent') {
            const delivered = item.lastResult?.successCount ?? 0;
            statusBadge = `<span class="inline-flex items-center gap-1 text-[10px] text-emerald-700 dark:text-emerald-300 font-bold bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 rounded-md"><i class="fas fa-check"></i> Enviado (${delivered})</span>`;
        } else if (item.status === 'cancelled') {
            statusBadge = '<span class="inline-flex items-center gap-1 text-[10px] text-gray-500 dark:text-gray-400 font-bold bg-gray-100 dark:bg-gray-800 px-2 py-0.5 rounded-md"><i class="fas fa-ban"></i> Cancelado</span>';
        } else if (item.status === 'failed') {
            statusBadge = `<span class="inline-flex items-center gap-1 text-[10px] text-red-700 dark:text-red-300 font-bold bg-red-50 dark:bg-red-950/40 px-2 py-0.5 rounded-md" title="${escapeHtml(item.lastError || '')}"><i class="fas fa-exclamation-triangle"></i> Falhou</span>`;
        }

        const errorHint = item.status === 'failed' && item.lastError
            ? `<div class="text-[10px] text-red-500 mt-1 max-w-[160px] truncate" title="${escapeHtml(item.lastError)}">${escapeHtml(item.lastError)}</div>`
            : '';

        let actionsHtml = '';
        if (item.status === 'pending') {
            actionsHtml = `
                <div class="inline-flex items-center justify-end gap-1.5">
                    <button type="button" data-action="edit" data-id="${escapeHtml(item.id)}" class="px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 text-[11px] font-semibold transition-colors">
                        <i class="fas fa-edit mr-1"></i>Editar
                    </button>
                    <button type="button" data-action="cancel" data-id="${escapeHtml(item.id)}" class="px-2.5 py-1 rounded-lg bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/50 text-[11px] font-semibold transition-colors">
                        <i class="fas fa-times mr-1"></i>Cancelar
                    </button>
                </div>
            `;
        } else if (item.status === 'processing') {
            actionsHtml = '<span class="text-[11px] text-gray-400">Em execução...</span>';
        } else {
            actionsHtml = `
                <button type="button" data-action="reschedule" data-id="${escapeHtml(item.id)}" class="px-2.5 py-1 rounded-lg bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 text-[11px] font-semibold transition-colors">
                    <i class="fas fa-redo mr-1"></i>Reagendar
                </button>
            `;
        }

        return `
            <tr class="hover:bg-gray-50/80 dark:hover:bg-gray-800/40 transition-colors">
                <td class="py-3 px-4 whitespace-nowrap text-gray-700 dark:text-gray-300 font-medium">
                    <div>${dateStr}</div>
                    ${recLabel}
                    ${runCountInfo}
                </td>
                <td class="py-3 px-4 max-w-xs">
                    <div class="font-bold text-gray-900 dark:text-white truncate">${escapeHtml(item.title)}</div>
                    <div class="text-[11px] text-gray-500 dark:text-gray-400 truncate">${escapeHtml(item.body)}</div>
                </td>
                <td class="py-3 px-4 whitespace-nowrap">${targetBadge}</td>
                <td class="py-3 px-4 text-center whitespace-nowrap">
                    ${statusBadge}
                    ${simBadge}
                    ${errorHint}
                </td>
                <td class="py-3 px-4 text-right whitespace-nowrap">${actionsHtml}</td>
            </tr>
        `;
    }).join('');
}

refreshScheduledBtn?.addEventListener('click', loadScheduledDispatches);

// --- HISTORY & REPORT LOGIC ---
async function loadHistory() {
    if (!historyTableBody) return;
    historyTableBody.innerHTML = '<tr><td colspan="6" class="py-6 text-center text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i> Carregando histórico...</td></tr>';

    try {
        const result = await listPushDispatches();
        const resData = result.data || {};
        const items = Array.isArray(resData.items) ? resData.items : [];
        historyItemsCache = items;

        if (kpiDispatches) {
            kpiDispatches.textContent = String(resData.monthCount ?? items.length);
        }

        if (items.length === 0) {
            historyTableBody.innerHTML = '<tr><td colspan="6" class="py-8 text-center text-gray-400">Nenhum disparo realizado ainda.</td></tr>';
            return;
        }

        historyTableBody.innerHTML = items.map(data => {
            const createdDt = data.createdAtIso ? new Date(data.createdAtIso) : null;
            const dateStr = createdDt && !Number.isNaN(createdDt.getTime())
                ? createdDt.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
                : 'Hoje';

            let targetBadge = '<span class="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-semibold text-[10px]">🌐 Todos</span>';
            if (data.targetType === 'unit') {
                targetBadge = formatUnitsBadge(data.unitNames, data.unitName);
            } else if (data.targetType === 'student') {
                targetBadge = '<span class="px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 font-semibold text-[10px]">👤 Aluno Específico</span>';
            }

            const scheduledBadge = data.isScheduled
                ? '<span class="ml-1 inline-flex items-center gap-1 text-[10px] text-blue-600 dark:text-blue-300 font-semibold bg-blue-50 dark:bg-blue-950/40 px-1.5 py-0.5 rounded"><i class="fas fa-calendar-check"></i> Agendado</span>'
                : '';

            let deliveryCell = '';
            if (data.testMode || data.receiptStatus === 'simulated') {
                deliveryCell = '<span class="inline-flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400 font-bold bg-amber-50 dark:bg-amber-950/40 px-2 py-0.5 rounded-md"><i class="fas fa-flask"></i> Simulação</span>';
            } else if (data.receiptStatus === 'legacy') {
                deliveryCell = `<span title="Disparo anterior ao rastreamento de recibos" class="inline-flex items-center gap-1 text-[10px] text-gray-600 dark:text-gray-300 font-bold bg-gray-100 dark:bg-gray-800 px-2 py-0.5 rounded-md"><i class="fas fa-paper-plane"></i> ${data.successCount || 0} aceitos</span>`;
            } else if (data.receiptStatus === 'pending') {
                const confirmed = Number(data.deliveredCount || 0);
                const subText = confirmed > 0
                    ? `${confirmed} confirmados • checagem pendente`
                    : 'checagem pendente';
                deliveryCell = `
                    <span class="inline-flex items-center gap-1 text-[10px] text-amber-700 dark:text-amber-300 font-bold bg-amber-50 dark:bg-amber-950/40 px-2 py-0.5 rounded-md">
                        <i class="fas fa-clock"></i> ${data.successCount || 0} aceitos
                    </span>
                    <div class="text-[10px] text-gray-400 mt-0.5">${subText}</div>
                `;
            } else {
                const delivered = Number(data.deliveredCount ?? 0);
                const failed = Number(data.receiptErrorCount ?? 0);
                const failedLine = failed > 0
                    ? `<div class="text-[10px] text-red-500 mt-0.5">${failed} falha${failed === 1 ? '' : 's'}</div>`
                    : '';
                deliveryCell = `
                    <span class="inline-flex items-center gap-1 text-[10px] text-emerald-700 dark:text-emerald-300 font-bold bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 rounded-md">
                        <i class="fas fa-check-double"></i> ${delivered} entregues
                    </span>
                    ${failedLine}
                `;
            }

            let viewsCell = '<span class="text-gray-400">—</span>';
            if (!data.testMode && data.receiptStatus !== 'simulated' && data.receiptStatus !== 'legacy') {
                const opened = Number(data.openedCount || 0);
                const denom = Number(data.usersWithTokensCount || data.deliveredCount || data.successCount || 0);
                const pct = denom > 0 ? Math.min(100, Math.round((opened / denom) * 100)) : 0;
                const pushTap = Number(data.pushTapCount || 0);
                const inApp = Number(data.inAppReadCount || 0);
                const subBreakdown = opened > 0
                    ? `<div class="text-[10px] text-gray-400 mt-0.5">${pushTap} toque • ${inApp} no app</div>`
                    : '';
                viewsCell = `
                    <div>
                        <span class="font-bold text-blue-600 dark:text-blue-400">${opened} ${opened === 1 ? 'aluno' : 'alunos'}</span>
                        <span class="text-[10px] text-gray-400">(${pct}%)</span>
                    </div>
                    ${subBreakdown}
                `;
            }

            return `
                <tr class="hover:bg-gray-50/80 dark:hover:bg-gray-800/40 transition-colors">
                    <td class="py-3 px-4 whitespace-nowrap text-gray-500 font-medium">${dateStr}${scheduledBadge}</td>
                    <td class="py-3 px-4 max-w-xs">
                        <div class="font-bold text-gray-900 dark:text-white truncate">${escapeHtml(data.title || '')}</div>
                        <div class="text-[11px] text-gray-500 dark:text-gray-400 truncate">${escapeHtml(data.body || '')}</div>
                    </td>
                    <td class="py-3 px-4 whitespace-nowrap">${targetBadge}</td>
                    <td class="py-3 px-4 text-center whitespace-nowrap">${deliveryCell}</td>
                    <td class="py-3 px-4 text-center whitespace-nowrap">${viewsCell}</td>
                    <td class="py-3 px-4 text-right whitespace-nowrap">
                        <div class="inline-flex items-center justify-end gap-2">
                            <span class="text-[10px] text-gray-400 hidden xl:inline">${escapeHtml((data.sentBy || 'Admin').split('@')[0])}</span>
                            <button type="button" data-action="report" data-id="${escapeHtml(data.id)}" class="px-2.5 py-1 rounded-lg bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-amber-50 dark:hover:bg-amber-950/40 hover:text-amber-600 text-[11px] font-semibold transition-colors">
                                <i class="fas fa-chart-bar mr-1"></i>Relatório
                            </button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');

    } catch (e) {
        console.error("Erro ao carregar histórico:", e);
        historyTableBody.innerHTML = `<tr><td colspan="6" class="py-4 text-center text-red-500">Erro ao carregar histórico: ${escapeHtml(e.message)}</td></tr>`;
    }
}

refreshHistoryBtn?.addEventListener('click', loadHistory);

function initDispatchReportModal() {
    historyTableBody?.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action="report"]');
        if (!btn) return;
        const dispatchId = btn.dataset.id;
        if (dispatchId) {
            openDispatchReport(dispatchId);
        }
    });

    closeReportModalBtn?.addEventListener('click', () => {
        dispatchReportModal?.classList.add('hidden');
    });

    dispatchReportModal?.addEventListener('click', (e) => {
        if (e.target === dispatchReportModal) {
            dispatchReportModal.classList.add('hidden');
        }
    });

    refreshReportReceiptsBtn?.addEventListener('click', async () => {
        if (!currentReportDispatchId) return;
        await openDispatchReport(currentReportDispatchId, { refreshReceipts: true });
        loadHistory();
    });
}

function formatDispatchMetaSummary(dispatch) {
    const createdDt = dispatch.createdAtIso ? new Date(dispatch.createdAtIso) : null;
    const dateStr = createdDt && !Number.isNaN(createdDt.getTime())
        ? createdDt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : 'Agora';

    let targetLabel = 'Todos os alunos';
    if (dispatch.targetType === 'unit') {
        targetLabel = dispatch.unitNames?.length
            ? `Unidades: ${dispatch.unitNames.join(', ')}`
            : (dispatch.unitName || 'Unidades');
    } else if (dispatch.targetType === 'student') {
        targetLabel = 'Aluno específico';
    }

    const author = (dispatch.sentBy || 'Admin').split('@')[0];
    return `${dateStr} • ${targetLabel} • por ${author}`;
}

async function openDispatchReport(dispatchId, { refreshReceipts = false } = {}) {
    currentReportDispatchId = dispatchId;

    const cached = historyItemsCache.find(item => item.id === dispatchId);
    if (cached) {
        if (reportModalTitle) reportModalTitle.textContent = cached.title || 'Notificação';
        if (reportModalBody) reportModalBody.textContent = cached.body || '';
        if (reportModalMeta) reportModalMeta.textContent = formatDispatchMetaSummary(cached);
    }

    if (reportOpensTableBody) {
        reportOpensTableBody.innerHTML = '<tr><td colspan="5" class="py-6 text-center text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i> Carregando relatório...</td></tr>';
    }
    dispatchReportModal?.classList.remove('hidden');

    if (refreshReportReceiptsBtn) {
        refreshReportReceiptsBtn.disabled = true;
        if (refreshReceipts) {
            refreshReportReceiptsBtn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> Verificando...';
        }
    }

    try {
        const result = await getPushDispatchReport({ dispatchId, refreshReceipts });
        const resData = result.data || {};
        const dispatch = resData.dispatch || cached || {};
        const opens = Array.isArray(resData.opens) ? resData.opens : [];

        if (reportModalTitle) reportModalTitle.textContent = dispatch.title || 'Notificação';
        if (reportModalBody) reportModalBody.textContent = dispatch.body || '';
        if (reportModalMeta) reportModalMeta.textContent = formatDispatchMetaSummary(dispatch);

        const isSimulated = Boolean(dispatch.testMode) || dispatch.receiptStatus === 'simulated';
        const isLegacy = dispatch.receiptStatus === 'legacy';
        const isPending = dispatch.receiptStatus === 'pending';

        if (refreshReportReceiptsBtn) {
            refreshReportReceiptsBtn.classList.toggle('hidden', !isPending);
            refreshReportReceiptsBtn.innerHTML = '<i class="fas fa-sync-alt mr-1"></i> Verificar Entregas';
            refreshReportReceiptsBtn.disabled = false;
        }

        const sentCount = Number(dispatch.successCount || 0);
        const tokensCount = Number(dispatch.tokensCount || 0);
        const usersSub = dispatch.usersWithTokensCount !== null && dispatch.usersWithTokensCount !== undefined
            ? ` • ${dispatch.usersWithTokensCount} alunos`
            : '';
        if (reportSentCount) reportSentCount.textContent = String(sentCount);
        if (reportSentSub) reportSentSub.textContent = `${tokensCount} aparelhos${usersSub}`;

        if (isSimulated) {
            if (reportDeliveredCount) reportDeliveredCount.textContent = '—';
            if (reportDeliveredSub) reportDeliveredSub.textContent = 'Modo simulação';
            if (reportFailedCount) reportFailedCount.textContent = '0';
            if (reportFailedSub) reportFailedSub.textContent = 'Modo simulação';
            if (reportOpenedCount) reportOpenedCount.textContent = '—';
            if (reportOpenedSub) reportOpenedSub.textContent = 'Modo simulação';
        } else if (isLegacy) {
            if (reportDeliveredCount) reportDeliveredCount.textContent = '—';
            if (reportDeliveredSub) reportDeliveredSub.textContent = 'Disparo legado';
            if (reportFailedCount) reportFailedCount.textContent = String(dispatch.errorCount || 0);
            if (reportFailedSub) reportFailedSub.textContent = dispatch.errorCount ? 'Erro no envio' : 'Sem falhas';
            if (reportOpenedCount) reportOpenedCount.textContent = '—';
            if (reportOpenedSub) reportOpenedSub.textContent = 'Sem rastreamento legado';
        } else {
            const delivered = Number(dispatch.deliveredCount ?? 0);
            const deliveryDenom = Math.max(sentCount, delivered);
            const deliveryPct = deliveryDenom > 0 ? Math.min(100, Math.round((delivered / deliveryDenom) * 100)) : 0;
            if (reportDeliveredCount) reportDeliveredCount.textContent = String(delivered);
            if (reportDeliveredSub) {
                reportDeliveredSub.textContent = isPending
                    ? 'Verificando recibos...'
                    : `${deliveryPct}% confirmados`;
            }

            const failed = Number(dispatch.receiptErrorCount ?? dispatch.errorCount ?? 0);
            const breakdownEntries = Object.entries(dispatch.receiptErrorBreakdown || {});
            if (reportFailedCount) reportFailedCount.textContent = String(failed);
            if (reportFailedSub) {
                reportFailedSub.textContent = breakdownEntries.length > 0
                    ? breakdownEntries.map(([code, cnt]) => `${code}: ${cnt}`).join(', ')
                    : (failed > 0 ? 'Falha no envio' : 'Sem falhas');
            }

            const opened = Number(dispatch.openedCount || 0);
            const openDenom = Number(dispatch.usersWithTokensCount || delivered || sentCount || 0);
            const openPct = openDenom > 0 ? Math.min(100, Math.round((opened / openDenom) * 100)) : 0;
            const pushTap = Number(dispatch.pushTapCount || 0);
            const inApp = Number(dispatch.inAppReadCount || 0);
            if (reportOpenedCount) reportOpenedCount.textContent = String(opened);
            if (reportOpenedSub) reportOpenedSub.textContent = `${openPct}% • ${pushTap} toque / ${inApp} no app`;
        }

        if (reportOpensTableBody) {
            if (opens.length === 0) {
                const msg = isSimulated
                    ? 'Disparos em modo simulação não geram visualizações reais.'
                    : 'Nenhum aluno registrou abertura desta notificação ainda.';
                reportOpensTableBody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-gray-400">${msg}</td></tr>`;
            } else {
                reportOpensTableBody.innerHTML = opens.map(o => {
                    const origins = [];
                    if (o.tappedPushAtIso) {
                        origins.push('<span class="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300 text-[10px] font-semibold">Tocou no push</span>');
                    }
                    if (o.readInAppAtIso) {
                        origins.push('<span class="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 text-[10px] font-semibold">Leu no app</span>');
                    }
                    const originsHtml = origins.length > 0 ? origins.join(' ') : '<span class="text-gray-400">Abriu</span>';

                    const platLabel = o.platform === 'ios'
                        ? 'iOS'
                        : (o.platform === 'android' ? 'Android' : (o.platform === 'web' ? 'Web' : '—'));

                    const dt = o.firstOpenedAtIso ? new Date(o.firstOpenedAtIso) : null;
                    const dtStr = dt && !Number.isNaN(dt.getTime())
                        ? dt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
                        : '-';

                    return `
                        <tr class="hover:bg-gray-50/70 dark:hover:bg-gray-800/40">
                            <td class="py-2.5 px-3">
                                <div class="font-bold text-gray-900 dark:text-white">${escapeHtml(o.userName || 'Aluno')}</div>
                                ${o.userEmail ? `<div class="text-[10px] text-gray-400">${escapeHtml(o.userEmail)}</div>` : ''}
                            </td>
                            <td class="py-2.5 px-3 text-gray-600 dark:text-gray-300 whitespace-nowrap">${escapeHtml(o.userUnit || 'Sem Unidade')}</td>
                            <td class="py-2.5 px-3 whitespace-nowrap">${originsHtml}</td>
                            <td class="py-2.5 px-3 text-center text-gray-500 dark:text-gray-400 whitespace-nowrap">${platLabel}</td>
                            <td class="py-2.5 px-3 text-right text-gray-500 whitespace-nowrap">${dtStr}</td>
                        </tr>
                    `;
                }).join('');
            }
        }
    } catch (e) {
        console.error('Erro ao carregar relatório do disparo:', e);
        if (refreshReportReceiptsBtn) {
            refreshReportReceiptsBtn.innerHTML = '<i class="fas fa-sync-alt mr-1"></i> Verificar Entregas';
            refreshReportReceiptsBtn.disabled = false;
        }
        if (reportOpensTableBody) {
            reportOpensTableBody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-red-500">Erro ao carregar relatório: ${escapeHtml(e.message || String(e))}</td></tr>`;
        }
    }
}

// --- TRIGGERS LOGIC ---
async function loadTriggers() {
    try {
        const docSnap = await getDoc(doc(db, 'system_settings', 'push_triggers'));
        if (docSnap.exists()) {
            const data = docSnap.data();
            document.querySelectorAll('.trigger-toggle').forEach(input => {
                const triggerId = input.dataset.trigger;
                if (data[triggerId] !== undefined) {
                    input.checked = Boolean(data[triggerId]);
                }
            });
        }
    } catch (e) {
        console.warn("Não foi possível carregar gatilhos do Firestore:", e);
    }
}

saveTriggersBtn?.addEventListener('click', async () => {
    saveTriggersBtn.disabled = true;
    const origHtml = saveTriggersBtn.innerHTML;
    saveTriggersBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>Salvando...</span>';

    try {
        const triggersState = {};
        document.querySelectorAll('.trigger-toggle').forEach(input => {
            triggersState[input.dataset.trigger] = input.checked;
        });

        await setDoc(doc(db, 'system_settings', 'push_triggers'), {
            ...triggersState,
            updatedAt: new Date().toISOString()
        }, { merge: true });

        alert('✓ Preferências de gatilhos automáticos salvas com sucesso!');
    } catch (e) {
        console.error("Erro ao salvar gatilhos:", e);
        alert('Erro ao salvar gatilhos: ' + e.message);
    } finally {
        saveTriggersBtn.disabled = false;
        saveTriggersBtn.innerHTML = origHtml;
    }
});

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}
