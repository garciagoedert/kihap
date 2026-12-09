import { onAuthReady, checkAdminStatus } from './auth.js';
import { db, functions } from './firebase-config.js';
import { collection, onSnapshot, doc, deleteDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";
import { showConfirm, showAlert } from './common-ui.js';

const saveManualMercadoPagoAccount = httpsCallable(functions, 'saveManualMercadoPagoAccount');
const saveCieloAccountCallable = httpsCallable(functions, 'saveCieloAccount');
const deleteCieloAccountCallable = httpsCallable(functions, 'deleteCieloAccount');
const saveFiscalAccountCallable = httpsCallable(functions, 'saveFiscalAccount');
const deleteFiscalAccountCallable = httpsCallable(functions, 'deleteFiscalAccount');

let activeSnapshotUnsubscribe = null;
let activeCieloSnapshotUnsubscribe = null;
let activeFiscalSnapshotUnsubscribe = null;
let editingAccountId = null;
let editingCieloAccountId = null;
let editingFiscalAccountId = null;
let slugManuallyEdited = false;
let cieloSlugManuallyEdited = false;
let fiscalSlugManuallyEdited = false;
let accountsCache = [];
let cieloAccountsCache = [];
let fiscalAccountsCache = [];

export function setupContasMpPage() {
    onAuthReady(async (user) => {
        if (!user) return;
        const isAdmin = await checkAdminStatus(user);
        if (!isAdmin) {
            alert('Acesso negado. Apenas administradores podem gerenciar contas de pagamento.');
            window.location.href = 'index.html';
            return;
        }

        console.log("👤 Administrador autenticado em Contas Pagamento:", user.email);

        setupGatewayTabs();
        setupModeSwitcher();
        setupManualForm();
        setupLinkButton();
        setupCieloForm();
        setupCieloCopyButtons();
        setupWebmaniaForm();
        setupWebmaniaCopyButtons();
        checkUrlMessages();
        loadConnectedAccounts();
        loadCieloAccounts();
        loadFiscalAccounts();
    });
}

function slugifyAccountId(str) {
    if (!str) return '';
    return String(str)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function showStatusMessage(message, type = 'success') {
    const statusDiv = document.getElementById('oauth-status');
    if (!statusDiv) return;

    statusDiv.textContent = message;
    if (type === 'success') {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/50 block";
    } else if (type === 'info') {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/50 block";
    } else {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 border border-red-200 dark:border-red-800/50 block";
    }
}

function clearStatusMessage() {
    const statusDiv = document.getElementById('oauth-status');
    if (!statusDiv) return;
    statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold hidden";
    statusDiv.textContent = '';
}

function setAuthMode(mode) {
    const manualBtn = document.getElementById('mode-manual-btn');
    const oauthBtn = document.getElementById('mode-oauth-btn');
    const panelManual = document.getElementById('panel-manual');
    const panelOAuth = document.getElementById('panel-oauth');

    const isManual = mode !== 'oauth';

    if (panelManual) panelManual.classList.toggle('hidden', !isManual);
    if (panelOAuth) panelOAuth.classList.toggle('hidden', isManual);

    const activeClasses = ['bg-white', 'dark:bg-gray-800', 'text-gray-900', 'dark:text-white', 'shadow-sm', 'font-bold'];
    const inactiveClasses = ['text-gray-500', 'dark:text-gray-400', 'hover:text-gray-900', 'dark:hover:text-white', 'font-semibold'];

    if (manualBtn && oauthBtn) {
        if (isManual) {
            manualBtn.classList.add(...activeClasses);
            manualBtn.classList.remove(...inactiveClasses);
            oauthBtn.classList.remove(...activeClasses);
            oauthBtn.classList.add(...inactiveClasses);
        } else {
            oauthBtn.classList.add(...activeClasses);
            oauthBtn.classList.remove(...inactiveClasses);
            manualBtn.classList.remove(...activeClasses);
            manualBtn.classList.add(...inactiveClasses);
        }
    }
}

function setupModeSwitcher() {
    const manualBtn = document.getElementById('mode-manual-btn');
    const oauthBtn = document.getElementById('mode-oauth-btn');

    manualBtn?.addEventListener('click', () => {
        setAuthMode('manual');
        clearStatusMessage();
    });
    oauthBtn?.addEventListener('click', () => {
        setAuthMode('oauth');
        clearStatusMessage();
    });
}

function resetManualForm() {
    const labelInput = document.getElementById('manual-account-label');
    const slugInput = document.getElementById('manual-account-slug');
    const tokenInput = document.getElementById('manual-access-token');
    const publicKeyInput = document.getElementById('manual-public-key');
    const editBanner = document.getElementById('manual-edit-banner');
    const tokenHint = document.getElementById('manual-token-hint');
    const saveBtn = document.getElementById('btn-salvar-manual');

    editingAccountId = null;
    slugManuallyEdited = false;

    if (labelInput) labelInput.value = '';
    if (slugInput) {
        slugInput.value = '';
        slugInput.readOnly = false;
        slugInput.classList.remove('opacity-70', 'cursor-not-allowed');
    }
    if (tokenInput) {
        tokenInput.value = '';
        tokenInput.type = 'password';
        tokenInput.placeholder = 'APP_USR-...';
    }
    if (publicKeyInput) publicKeyInput.value = '';
    if (editBanner) {
        editBanner.classList.add('hidden');
        editBanner.classList.remove('flex');
    }
    if (tokenHint) {
        tokenHint.textContent = 'Validado automaticamente na API oficial do Mercado Pago antes de salvar.';
    }
    if (saveBtn) {
        saveBtn.innerHTML = '<i class="fas fa-check-circle"></i> <span>Validar e Salvar Conta</span>';
    }

    const toggleIcon = document.querySelector('#toggle-token-visibility i');
    if (toggleIcon) {
        toggleIcon.className = 'fas fa-eye text-xs';
    }
}

function enterEditAccountMode(acc) {
    const labelInput = document.getElementById('manual-account-label');
    const slugInput = document.getElementById('manual-account-slug');
    const tokenInput = document.getElementById('manual-access-token');
    const publicKeyInput = document.getElementById('manual-public-key');
    const editBanner = document.getElementById('manual-edit-banner');
    const tokenHint = document.getElementById('manual-token-hint');
    const saveBtn = document.getElementById('btn-salvar-manual');

    editingAccountId = acc.id;
    slugManuallyEdited = true;

    setAuthMode('manual');
    clearStatusMessage();

    if (labelInput) labelInput.value = acc.label || acc.name || acc.id;
    if (slugInput) {
        slugInput.value = acc.id;
        slugInput.readOnly = true;
        slugInput.classList.add('opacity-70', 'cursor-not-allowed');
    }
    if (tokenInput) {
        tokenInput.value = '';
        tokenInput.placeholder = acc.tokenLast4
            ? `Token atual (****${acc.tokenLast4}) — deixe em branco para manter`
            : 'Deixe em branco para manter o token atual';
    }
    if (publicKeyInput) publicKeyInput.value = acc.publicKey || '';
    if (editBanner) {
        editBanner.classList.remove('hidden');
        editBanner.classList.add('flex');
    }
    if (tokenHint) {
        tokenHint.textContent = acc.tokenLast4
            ? `Deixe em branco para manter o token atual (final ****${acc.tokenLast4}) ou cole um novo para substituir.`
            : 'Deixe em branco para manter o token atual ou cole um novo Access Token para validar e substituir.';
    }
    if (saveBtn) {
        saveBtn.innerHTML = '<i class="fas fa-save"></i> <span>Salvar Alterações</span>';
    }

    labelInput?.focus();
}

function setupManualForm() {
    const labelInput = document.getElementById('manual-account-label');
    const slugInput = document.getElementById('manual-account-slug');
    const tokenInput = document.getElementById('manual-access-token');
    const publicKeyInput = document.getElementById('manual-public-key');
    const toggleBtn = document.getElementById('toggle-token-visibility');
    const cancelEditBtn = document.getElementById('btn-cancel-manual-edit');
    const saveBtn = document.getElementById('btn-salvar-manual');

    labelInput?.addEventListener('input', () => {
        if (!slugManuallyEdited && !editingAccountId && slugInput) {
            slugInput.value = slugifyAccountId(labelInput.value);
        }
    });

    slugInput?.addEventListener('input', () => {
        if (!editingAccountId) {
            slugManuallyEdited = slugInput.value.trim().length > 0;
        }
    });

    toggleBtn?.addEventListener('click', () => {
        if (!tokenInput) return;
        const showing = tokenInput.type === 'text';
        tokenInput.type = showing ? 'password' : 'text';
        const icon = toggleBtn.querySelector('i');
        if (icon) {
            icon.className = showing ? 'fas fa-eye text-xs' : 'fas fa-eye-slash text-xs';
        }
    });

    cancelEditBtn?.addEventListener('click', () => {
        resetManualForm();
        clearStatusMessage();
    });

    saveBtn?.addEventListener('click', async () => {
        const label = labelInput?.value.trim() || '';
        const slug = slugifyAccountId(slugInput?.value.trim() || label);
        const accessToken = tokenInput?.value.trim() || '';
        const publicKey = publicKeyInput?.value.trim() || '';

        if (label.length < 2) {
            showStatusMessage('Informe o apelido ou nome da unidade.', 'error');
            labelInput?.focus();
            return;
        }
        if (!slug || slug === 'default') {
            showStatusMessage('Informe um slug válido para a conta (ex: cavenatti, asa-sul).', 'error');
            slugInput?.focus();
            return;
        }
        if (!editingAccountId && !accessToken) {
            showStatusMessage('Cole o Access Token de Produção do Mercado Pago (APP_USR-...).', 'error');
            tokenInput?.focus();
            return;
        }

        const isUpdate = Boolean(editingAccountId);
        const origHtml = saveBtn.innerHTML;
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>Validando no Mercado Pago...</span>';
        clearStatusMessage();

        try {
            const payload = {
                label,
                slug,
                accessToken,
                publicKey,
                isUpdate
            };
            const result = await saveManualMercadoPagoAccount(payload);
            const resData = result.data || {};

            if (resData.success) {
                const detail = resData.mpNickname
                    ? ` (ID MP: ${resData.userId} • ${resData.mpNickname})`
                    : (resData.userId ? ` (ID MP: ${resData.userId})` : '');
                resetManualForm();
                showStatusMessage(`${resData.message || 'Conta salva com sucesso!'}${detail}`, 'success');
            } else {
                showStatusMessage(resData.message || 'Não foi possível salvar a conta.', 'error');
            }
        } catch (err) {
            console.error('Erro ao salvar conta manual MP:', err);
            showStatusMessage(err?.message || 'Erro ao validar ou salvar a conta Mercado Pago.', 'error');
        } finally {
            saveBtn.disabled = false;
            if (editingAccountId) {
                saveBtn.innerHTML = '<i class="fas fa-save"></i> <span>Salvar Alterações</span>';
            } else {
                saveBtn.innerHTML = '<i class="fas fa-check-circle"></i> <span>Validar e Salvar Conta</span>';
            }
        }
    });
}

function checkUrlMessages() {
    const urlParams = new URLSearchParams(window.location.search);
    if (!urlParams.has('success') && !urlParams.has('error')) return;

    setAuthMode('oauth');

    if (urlParams.get('success') === 'true') {
        showStatusMessage(`Conta vinculada com sucesso via OAuth! (ID: ${urlParams.get('accountId')})`, 'success');
    } else if (urlParams.get('error') === 'true') {
        showStatusMessage("Erro ao vincular a conta do Mercado Pago via OAuth.", 'error');
    }

    window.history.replaceState({}, document.title, window.location.pathname);
}

function setupLinkButton() {
    const btnVincular = document.getElementById('btn-vincular');
    const btnCopiarOAuth = document.getElementById('btn-copiar-oauth');
    const cloudFunctionUrl = 'https://us-central1-intranet-kihap.cloudfunctions.net/mpOAuthRedirect';

    btnVincular?.addEventListener('click', () => {
        const labelInput = document.getElementById('account-label').value.trim();
        if (!labelInput) {
            showAlert('Por favor, informe o apelido da conta (ex: Cavenatti, centro, asa-sul).', 'Atenção');
            return;
        }
        window.location.href = `${cloudFunctionUrl}?state=${encodeURIComponent(labelInput)}`;
    });

    btnCopiarOAuth?.addEventListener('click', async () => {
        const labelInput = document.getElementById('account-label').value.trim();
        if (!labelInput) {
            showStatusMessage('Digite o apelido/nome da unidade antes de copiar o link.', 'error');
            document.getElementById('account-label')?.focus();
            return;
        }

        const oauthUrl = `${cloudFunctionUrl}?state=${encodeURIComponent(labelInput)}`;
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(oauthUrl);
            } else {
                const tempInput = document.createElement('input');
                tempInput.value = oauthUrl;
                document.body.appendChild(tempInput);
                tempInput.select();
                document.execCommand('copy');
                document.body.removeChild(tempInput);
            }
            showStatusMessage(`Link de autorização copiado para "${labelInput}". Envie para o titular da conta abrir e autorizar.`, 'info');
        } catch (err) {
            console.error('Erro ao copiar link OAuth:', err);
            showStatusMessage(`Não foi possível copiar automaticamente. Link: ${oauthUrl}`, 'info');
        }
    });
}

function loadConnectedAccounts() {
    if (activeSnapshotUnsubscribe) {
        activeSnapshotUnsubscribe();
    }

    const tbody = document.getElementById('accounts-table-body');
    if (!tbody) return;

    const mpCollection = collection(db, 'mercadopagoAccounts');
    activeSnapshotUnsubscribe = onSnapshot(mpCollection, (snapshot) => {
        tbody.innerHTML = '';
        accountsCache = [];

        // Linha fixa da conta padrão do servidor
        const defaultTr = document.createElement('tr');
        defaultTr.className = "bg-gray-50/60 dark:bg-gray-800/20 border-b border-gray-100 dark:border-gray-800";
        defaultTr.innerHTML = `
            <td class="p-4">
                <div class="flex items-center font-semibold text-gray-900 dark:text-white">
                    <span>STORE MP</span>
                    <span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">Principal</span>
                </div>
                <div class="text-[11px] text-gray-400 font-mono mt-0.5">ID: default</div>
            </td>
            <td class="p-4 text-gray-500 dark:text-gray-400 font-mono text-xs">
                <div>Conta padrão do servidor</div>
            </td>
            <td class="p-4 text-gray-500 dark:text-gray-400 text-sm">Ativa (Servidor)</td>
            <td class="p-4 text-right whitespace-nowrap">
                <span class="text-[11px] font-semibold text-gray-400 px-2 py-1 rounded bg-gray-100 dark:bg-gray-800">Padrão</span>
            </td>
        `;
        tbody.appendChild(defaultTr);

        if (snapshot.empty) {
            return;
        }

        snapshot.forEach(docSnap => {
            const acc = docSnap.data() || {};
            accountsCache.push({ id: docSnap.id, ...acc });

            const dateStr = acc.updatedAt?.toDate
                ? acc.updatedAt.toDate().toLocaleDateString('pt-BR')
                : 'Desconhecido';

            const displayName = acc.label || acc.name || docSnap.id;
            const isManual = acc.authType === 'manual' || String(acc.userId || '').includes('manual') || Boolean(acc.tokenLast4);
            const authBadge = isManual
                ? '<span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">Manual</span>'
                : '<span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300">OAuth</span>';

            const subAccountParts = [acc.mpNickname, acc.mpEmail].filter(Boolean);
            const subAccountHtml = subAccountParts.length > 0
                ? `<div class="text-[11px] text-gray-400 mt-0.5">${escapeHtml(subAccountParts.join(' • '))}</div>`
                : '';

            const tr = document.createElement('tr');
            tr.className = "hover:bg-gray-50/80 dark:hover:bg-gray-800/50 transition-colors group";

            tr.innerHTML = `
                <td class="p-4">
                    <div class="flex items-center font-semibold text-gray-900 dark:text-white">
                        <span>${escapeHtml(displayName)}</span>
                        ${authBadge}
                    </div>
                    <div class="text-[11px] text-gray-400 font-mono mt-0.5">ID: ${escapeHtml(docSnap.id)}</div>
                </td>
                <td class="p-4 text-gray-500 dark:text-gray-400 font-mono text-xs">
                    <div>${escapeHtml(acc.userId || '—')}</div>
                    ${subAccountHtml}
                </td>
                <td class="p-4 text-gray-500 dark:text-gray-400 text-sm">${escapeHtml(dateStr)}</td>
                <td class="p-4 text-right whitespace-nowrap">
                    <button type="button" class="edit-account-btn text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 p-2 rounded-lg transition-colors text-sm mr-1"
                        data-id="${escapeHtml(docSnap.id)}" title="Editar Conta / Atualizar Token">
                        <i class="fas fa-edit"></i>
                    </button>
                    <button type="button" class="delete-account-btn text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 p-2 rounded-lg transition-colors text-sm"
                        data-id="${escapeHtml(docSnap.id)}" title="Remover Vínculo">
                        <i class="fas fa-trash-alt"></i>
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        });

        tbody.querySelectorAll('.edit-account-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const docId = btn.dataset.id;
                const acc = accountsCache.find(item => item.id === docId);
                if (acc) {
                    enterEditAccountMode(acc);
                }
            });
        });

        tbody.querySelectorAll('.delete-account-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const docId = btn.dataset.id;
                showConfirm(
                    'Tem certeza que deseja remover esta conta Mercado Pago? Produtos que dependem dela usarão a conta STORE MP.',
                    async () => {
                        try {
                            await deleteDoc(doc(db, 'mercadopagoAccounts', docId));
                            if (editingAccountId === docId) {
                                resetManualForm();
                            }
                            showAlert('Vínculo da conta removido com sucesso.', 'Sucesso');
                        } catch (error) {
                            console.error('Erro ao deletar conta:', error);
                            showAlert('Erro ao remover conta: ' + error.message, 'Erro');
                        }
                    },
                    'Remover Vínculo'
                );
            });
        });
    }, (error) => {
        console.error("Erro ao carregar contas MP:", error);
        tbody.innerHTML = '<tr><td colspan="4" class="p-8 text-center text-red-500">Erro ao carregar as contas vinculadas.</td></tr>';
    });
}

function setGatewayTab(tab) {
    const mpTabBtn = document.getElementById('gateway-tab-mp');
    const cieloTabBtn = document.getElementById('gateway-tab-cielo');
    const webmaniaTabBtn = document.getElementById('gateway-tab-webmania');
    const mpSection = document.getElementById('mp-gateway-section');
    const cieloSection = document.getElementById('cielo-gateway-section');
    const webmaniaSection = document.getElementById('webmania-gateway-section');

    const activeTab = (tab === 'cielo' || tab === 'webmania') ? tab : 'mp';
    if (mpSection) mpSection.classList.toggle('hidden', activeTab !== 'mp');
    if (cieloSection) cieloSection.classList.toggle('hidden', activeTab !== 'cielo');
    if (webmaniaSection) webmaniaSection.classList.toggle('hidden', activeTab !== 'webmania');

    const activeClasses = ['bg-white', 'dark:bg-gray-900', 'text-gray-900', 'dark:text-white', 'shadow-sm', 'font-bold'];
    const inactiveClasses = ['text-gray-600', 'dark:text-gray-300', 'hover:text-gray-900', 'dark:hover:text-white', 'font-semibold'];

    const btnMap = { mp: mpTabBtn, cielo: cieloTabBtn, webmania: webmaniaTabBtn };
    Object.entries(btnMap).forEach(([key, btn]) => {
        if (!btn) return;
        if (key === activeTab) {
            btn.classList.add(...activeClasses);
            btn.classList.remove(...inactiveClasses);
        } else {
            btn.classList.remove(...activeClasses);
            btn.classList.add(...inactiveClasses);
        }
    });
}

function setupGatewayTabs() {
    const mpTabBtn = document.getElementById('gateway-tab-mp');
    const cieloTabBtn = document.getElementById('gateway-tab-cielo');
    const webmaniaTabBtn = document.getElementById('gateway-tab-webmania');

    mpTabBtn?.addEventListener('click', () => setGatewayTab('mp'));
    cieloTabBtn?.addEventListener('click', () => setGatewayTab('cielo'));
    webmaniaTabBtn?.addEventListener('click', () => setGatewayTab('webmania'));

    const urlParams = new URLSearchParams(window.location.search);
    const initialTab = urlParams.get('tab');
    if (initialTab === 'cielo' || initialTab === 'webmania') {
        setGatewayTab(initialTab);
    }
}

function showCieloStatusMessage(message, type = 'success') {
    const statusDiv = document.getElementById('cielo-status');
    if (!statusDiv) return;

    statusDiv.textContent = message;
    if (type === 'success') {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/50 block";
    } else if (type === 'info') {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/50 block";
    } else {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 border border-red-200 dark:border-red-800/50 block";
    }
}

function clearCieloStatusMessage() {
    const statusDiv = document.getElementById('cielo-status');
    if (!statusDiv) return;
    statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold hidden";
    statusDiv.textContent = '';
}

function resetCieloForm() {
    const labelInput = document.getElementById('cielo-account-label');
    const slugInput = document.getElementById('cielo-account-slug');
    const merchantIdInput = document.getElementById('cielo-merchant-id');
    const merchantKeyInput = document.getElementById('cielo-merchant-key');
    const softDescriptorInput = document.getElementById('cielo-soft-descriptor');
    const editBanner = document.getElementById('cielo-edit-banner');
    const keyHint = document.getElementById('cielo-key-hint');
    const saveBtn = document.getElementById('btn-salvar-cielo');

    editingCieloAccountId = null;
    cieloSlugManuallyEdited = false;

    if (labelInput) labelInput.value = '';
    if (slugInput) {
        slugInput.value = '';
        slugInput.readOnly = false;
        slugInput.classList.remove('opacity-70', 'cursor-not-allowed');
    }
    if (merchantIdInput) merchantIdInput.value = '';
    if (merchantKeyInput) {
        merchantKeyInput.value = '';
        merchantKeyInput.type = 'password';
        merchantKeyInput.placeholder = 'Opcional (API de consulta)';
    }
    if (softDescriptorInput) softDescriptorInput.value = '';
    if (editBanner) {
        editBanner.classList.add('hidden');
        editBanner.classList.remove('flex');
    }
    if (keyHint) {
        keyHint.textContent = 'Opcional para o Checkout Cielo; caso informada, é salva apenas no servidor.';
    }
    if (saveBtn) {
        saveBtn.innerHTML = '<i class="fas fa-check-circle"></i> <span>Salvar Conta Cielo</span>';
    }

    const toggleIcon = document.querySelector('#toggle-cielo-key-visibility i');
    if (toggleIcon) toggleIcon.className = 'fas fa-eye text-xs';
}

function enterEditCieloAccountMode(acc) {
    const labelInput = document.getElementById('cielo-account-label');
    const slugInput = document.getElementById('cielo-account-slug');
    const merchantIdInput = document.getElementById('cielo-merchant-id');
    const merchantKeyInput = document.getElementById('cielo-merchant-key');
    const softDescriptorInput = document.getElementById('cielo-soft-descriptor');
    const editBanner = document.getElementById('cielo-edit-banner');
    const keyHint = document.getElementById('cielo-key-hint');
    const saveBtn = document.getElementById('btn-salvar-cielo');

    editingCieloAccountId = acc.id;
    cieloSlugManuallyEdited = true;
    clearCieloStatusMessage();

    if (labelInput) labelInput.value = acc.label || acc.fantasyName || acc.id;
    if (slugInput) {
        slugInput.value = acc.id;
        slugInput.readOnly = true;
        slugInput.classList.add('opacity-70', 'cursor-not-allowed');
    }
    if (merchantIdInput) merchantIdInput.value = acc.merchantId || '';
    if (merchantKeyInput) {
        merchantKeyInput.value = '';
        merchantKeyInput.placeholder = acc.keyLast4
            ? `Key atual (****${acc.keyLast4}) — deixe em branco para manter`
            : 'Deixe em branco para manter a key atual';
    }
    if (softDescriptorInput) softDescriptorInput.value = acc.softDescriptor || '';
    if (editBanner) {
        editBanner.classList.remove('hidden');
        editBanner.classList.add('flex');
    }
    if (keyHint) {
        keyHint.textContent = acc.keyLast4
            ? `Deixe em branco para manter a Merchant Key atual (****${acc.keyLast4}) ou cole uma nova para substituir.`
            : 'Deixe em branco para manter a Merchant Key atual ou cole uma nova.';
    }
    if (saveBtn) {
        saveBtn.innerHTML = '<i class="fas fa-save"></i> <span>Salvar Alterações</span>';
    }

    labelInput?.focus();
}

function setupCieloForm() {
    const labelInput = document.getElementById('cielo-account-label');
    const slugInput = document.getElementById('cielo-account-slug');
    const merchantIdInput = document.getElementById('cielo-merchant-id');
    const merchantKeyInput = document.getElementById('cielo-merchant-key');
    const softDescriptorInput = document.getElementById('cielo-soft-descriptor');
    const toggleBtn = document.getElementById('toggle-cielo-key-visibility');
    const cancelEditBtn = document.getElementById('btn-cancel-cielo-edit');
    const saveBtn = document.getElementById('btn-salvar-cielo');

    labelInput?.addEventListener('input', () => {
        if (!cieloSlugManuallyEdited && !editingCieloAccountId && slugInput) {
            slugInput.value = slugifyAccountId(labelInput.value);
        }
    });

    slugInput?.addEventListener('input', () => {
        if (!editingCieloAccountId) {
            cieloSlugManuallyEdited = slugInput.value.trim().length > 0;
        }
    });

    toggleBtn?.addEventListener('click', () => {
        if (!merchantKeyInput) return;
        const showing = merchantKeyInput.type === 'text';
        merchantKeyInput.type = showing ? 'password' : 'text';
        const icon = toggleBtn.querySelector('i');
        if (icon) {
            icon.className = showing ? 'fas fa-eye text-xs' : 'fas fa-eye-slash text-xs';
        }
    });

    cancelEditBtn?.addEventListener('click', () => {
        resetCieloForm();
        clearCieloStatusMessage();
    });

    saveBtn?.addEventListener('click', async () => {
        const label = labelInput?.value.trim() || '';
        const slug = slugifyAccountId(slugInput?.value.trim() || label);
        const merchantId = merchantIdInput?.value.trim() || '';
        const merchantKey = merchantKeyInput?.value.trim() || '';
        const softDescriptor = softDescriptorInput?.value.trim() || '';

        if (label.length < 2) {
            showCieloStatusMessage('Informe o Nome Fantasia ou apelido da conta Cielo.', 'error');
            labelInput?.focus();
            return;
        }
        if (!slug || slug === 'default') {
            showCieloStatusMessage('Informe um slug válido (não pode ser "default").', 'error');
            slugInput?.focus();
            return;
        }
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!uuidRegex.test(merchantId)) {
            showCieloStatusMessage('Merchant ID inválido. Utilize o UUID fornecido pela Cielo.', 'error');
            merchantIdInput?.focus();
            return;
        }

        const isUpdate = Boolean(editingCieloAccountId);
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>Salvando conta Cielo...</span>';
        clearCieloStatusMessage();

        try {
            const result = await saveCieloAccountCallable({
                label,
                slug,
                merchantId,
                merchantKey,
                softDescriptor,
                isUpdate
            });
            const resData = result.data || {};
            if (resData.success) {
                resetCieloForm();
                showCieloStatusMessage(resData.message || 'Conta Cielo salva com sucesso!', 'success');
            } else {
                showCieloStatusMessage(resData.message || 'Não foi possível salvar a conta Cielo.', 'error');
            }
        } catch (err) {
            console.error('Erro ao salvar conta Cielo:', err);
            showCieloStatusMessage(err?.message || 'Erro ao salvar a conta Cielo.', 'error');
        } finally {
            saveBtn.disabled = false;
            if (editingCieloAccountId) {
                saveBtn.innerHTML = '<i class="fas fa-save"></i> <span>Salvar Alterações</span>';
            } else {
                saveBtn.innerHTML = '<i class="fas fa-check-circle"></i> <span>Salvar Conta Cielo</span>';
            }
        }
    });
}

function setupCieloCopyButtons() {
    document.querySelectorAll('.copy-cielo-url-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const targetId = btn.dataset.copyTarget;
            const input = targetId ? document.getElementById(targetId) : null;
            const value = input?.value || '';
            if (!value) return;

            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(value);
                } else {
                    input.select();
                    document.execCommand('copy');
                }
                showCieloStatusMessage(`URL copiada: ${value}`, 'info');
            } catch (err) {
                console.error('Erro ao copiar URL Cielo:', err);
                showCieloStatusMessage(`Copie manualmente: ${value}`, 'info');
            }
        });
    });
}

function loadCieloAccounts() {
    if (activeCieloSnapshotUnsubscribe) {
        activeCieloSnapshotUnsubscribe();
    }

    const tbody = document.getElementById('cielo-accounts-table-body');
    if (!tbody) return;

    const cieloCollection = collection(db, 'cieloAccounts');
    activeCieloSnapshotUnsubscribe = onSnapshot(cieloCollection, (snapshot) => {
        tbody.innerHTML = '';
        cieloAccountsCache = [];

        const defaultTr = document.createElement('tr');
        defaultTr.className = "bg-gray-50/60 dark:bg-gray-800/20 border-b border-gray-100 dark:border-gray-800";
        defaultTr.innerHTML = `
            <td class="p-4">
                <div class="flex items-center font-semibold text-gray-900 dark:text-white">
                    <span>KIHAP STORE</span>
                    <span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300">Principal</span>
                </div>
                <div class="text-[11px] text-gray-400 font-mono mt-0.5">ID: default</div>
            </td>
            <td class="p-4 text-gray-500 dark:text-gray-400 font-mono text-xs">
                <div>Conta padrão do servidor</div>
            </td>
            <td class="p-4 text-gray-500 dark:text-gray-400 text-sm">Ativa (Servidor)</td>
            <td class="p-4 text-right whitespace-nowrap">
                <span class="text-[11px] font-semibold text-gray-400 px-2 py-1 rounded bg-gray-100 dark:bg-gray-800">Padrão</span>
            </td>
        `;
        tbody.appendChild(defaultTr);

        if (snapshot.empty) {
            return;
        }

        snapshot.forEach((docSnap) => {
            const acc = docSnap.data() || {};
            cieloAccountsCache.push({ id: docSnap.id, ...acc });

            const dateStr = acc.updatedAt?.toDate
                ? acc.updatedAt.toDate().toLocaleDateString('pt-BR')
                : 'Desconhecido';
            const displayName = acc.label || acc.fantasyName || docSnap.id;
            const keyMaskHtml = acc.keyLast4
                ? `<div class="text-[11px] text-gray-400 mt-0.5">Key: ****${escapeHtml(acc.keyLast4)}</div>`
                : '';

            const tr = document.createElement('tr');
            tr.className = "hover:bg-gray-50/80 dark:hover:bg-gray-800/50 transition-colors group";
            tr.innerHTML = `
                <td class="p-4">
                    <div class="flex items-center font-semibold text-gray-900 dark:text-white">
                        <span>${escapeHtml(displayName)}</span>
                    </div>
                    <div class="text-[11px] text-gray-400 font-mono mt-0.5">ID: ${escapeHtml(docSnap.id)}</div>
                </td>
                <td class="p-4 text-gray-500 dark:text-gray-400 font-mono text-xs">
                    <div>${escapeHtml(acc.merchantId || '—')}</div>
                    ${keyMaskHtml}
                </td>
                <td class="p-4 text-gray-500 dark:text-gray-400 text-sm">${escapeHtml(dateStr)}</td>
                <td class="p-4 text-right whitespace-nowrap">
                    <button type="button" class="edit-cielo-account-btn text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 p-2 rounded-lg transition-colors text-sm mr-1"
                        data-id="${escapeHtml(docSnap.id)}" title="Editar Conta Cielo">
                        <i class="fas fa-edit"></i>
                    </button>
                    <button type="button" class="delete-cielo-account-btn text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 p-2 rounded-lg transition-colors text-sm"
                        data-id="${escapeHtml(docSnap.id)}" title="Remover Conta Cielo">
                        <i class="fas fa-trash-alt"></i>
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        });

        tbody.querySelectorAll('.edit-cielo-account-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const docId = btn.dataset.id;
                const acc = cieloAccountsCache.find((item) => item.id === docId);
                if (acc) {
                    enterEditCieloAccountMode(acc);
                }
            });
        });

        tbody.querySelectorAll('.delete-cielo-account-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const docId = btn.dataset.id;
                showConfirm(
                    'Tem certeza que deseja remover esta conta Cielo? Produtos que dependem dela não poderão gerar novas ordens até outra conta ser selecionada.',
                    async () => {
                        try {
                            await deleteCieloAccountCallable({ slug: docId });
                            if (editingCieloAccountId === docId) {
                                resetCieloForm();
                            }
                            showAlert('Conta Cielo removida com sucesso.', 'Sucesso');
                        } catch (error) {
                            console.error('Erro ao deletar conta Cielo:', error);
                            showAlert('Erro ao remover conta Cielo: ' + error.message, 'Erro');
                        }
                    },
                    'Remover Conta Cielo'
                );
            });
        });
    }, (error) => {
        console.error("Erro ao carregar contas Cielo:", error);
        tbody.innerHTML = '<tr><td colspan="4" class="p-8 text-center text-red-500">Erro ao carregar as contas Cielo.</td></tr>';
    });
}

// --- Webmania Fiscal Accounts (NF-e & NFS-e Multi-CNPJ) ---

function showWebmaniaStatusMessage(message, type = 'success') {
    const statusDiv = document.getElementById('webmania-status');
    if (!statusDiv) return;
    statusDiv.textContent = message;
    if (type === 'success') {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/50 block";
    } else if (type === 'info') {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/50 block";
    } else {
        statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 border border-red-200 dark:border-red-800/50 block";
    }
}

function clearWebmaniaStatusMessage() {
    const statusDiv = document.getElementById('webmania-status');
    if (!statusDiv) return;
    statusDiv.className = "mt-4 p-3 rounded-lg text-xs font-semibold hidden";
    statusDiv.textContent = '';
}

function resetWebmaniaForm() {
    editingFiscalAccountId = null;
    fiscalSlugManuallyEdited = false;

    const ids = [
        'webmania-account-label', 'webmania-account-slug', 'webmania-cnpj', 'webmania-im',
        'webmania-razao-social', 'webmania-default-tax-class', 'webmania-default-service-code',
        'webmania-default-cnae', 'webmania-default-iss',
        'webmania-nfe-consumer-key', 'webmania-nfe-consumer-secret',
        'webmania-nfe-access-token', 'webmania-nfe-access-secret', 'webmania-nfse-bearer-token'
    ];
    ids.forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });

    const slugInput = document.getElementById('webmania-account-slug');
    if (slugInput) {
        slugInput.readOnly = false;
        slugInput.classList.remove('opacity-70', 'cursor-not-allowed');
    }

    const envSelect = document.getElementById('webmania-environment');
    if (envSelect) envSelect.value = 'homologacao';

    const autoEmitCb = document.getElementById('webmania-auto-emit');
    if (autoEmitCb) autoEmitCb.checked = true;

    const isDefaultCb = document.getElementById('webmania-is-default');
    if (isDefaultCb) isDefaultCb.checked = true;

    const editBanner = document.getElementById('webmania-edit-banner');
    if (editBanner) {
        editBanner.classList.add('hidden');
        editBanner.classList.remove('flex');
    }

    const saveBtn = document.getElementById('btn-salvar-webmania');
    if (saveBtn) {
        saveBtn.innerHTML = '<i class="fas fa-check-circle"></i> <span>Salvar Conta Fiscal</span>';
    }
}

function enterEditWebmaniaAccountMode(acc) {
    editingFiscalAccountId = acc.id;
    fiscalSlugManuallyEdited = true;
    clearWebmaniaStatusMessage();

    const setVal = (id, v) => {
        const el = document.getElementById(id);
        if (el) el.value = v ?? '';
    };

    setVal('webmania-account-label', acc.label || acc.id);
    setVal('webmania-account-slug', acc.id);
    const slugInput = document.getElementById('webmania-account-slug');
    if (slugInput) {
        slugInput.readOnly = true;
        slugInput.classList.add('opacity-70', 'cursor-not-allowed');
    }
    setVal('webmania-cnpj', acc.cnpj || '');
    setVal('webmania-im', acc.inscricaoMunicipal || '');
    setVal('webmania-razao-social', acc.razaoSocial || '');
    setVal('webmania-environment', acc.environment === 'producao' ? 'producao' : 'homologacao');
    setVal('webmania-default-tax-class', acc.defaultNfeTaxClass || '');
    setVal('webmania-default-service-code', acc.defaultNfseServiceCode || '');
    setVal('webmania-default-cnae', acc.defaultNfseCnae || '');
    setVal('webmania-default-iss', acc.defaultNfseIssRate ?? '');

    const autoEmitCb = document.getElementById('webmania-auto-emit');
    if (autoEmitCb) autoEmitCb.checked = acc.autoEmit !== false;

    const isDefaultCb = document.getElementById('webmania-is-default');
    if (isDefaultCb) isDefaultCb.checked = Boolean(acc.isDefault);

    // Mantém credenciais vazias ao editar para não apagar o segredo atual
    ['webmania-nfe-consumer-key', 'webmania-nfe-consumer-secret', 'webmania-nfe-access-token', 'webmania-nfe-access-secret', 'webmania-nfse-bearer-token']
        .forEach((id) => setVal(id, ''));

    const bearerInput = document.getElementById('webmania-nfse-bearer-token');
    if (bearerInput) {
        bearerInput.placeholder = acc.nfseTokenLast4
            ? `Token atual (****${acc.nfseTokenLast4}) — deixe em branco para manter`
            : 'Bearer Token NFS-e';
    }

    const editBanner = document.getElementById('webmania-edit-banner');
    if (editBanner) {
        editBanner.classList.remove('hidden');
        editBanner.classList.add('flex');
    }

    const saveBtn = document.getElementById('btn-salvar-webmania');
    if (saveBtn) {
        saveBtn.innerHTML = '<i class="fas fa-save"></i> <span>Salvar Alterações</span>';
    }

    document.getElementById('webmania-account-label')?.focus();
}

function setupWebmaniaForm() {
    const labelInput = document.getElementById('webmania-account-label');
    const slugInput = document.getElementById('webmania-account-slug');
    const cancelBtn = document.getElementById('btn-cancel-webmania-edit');
    const saveBtn = document.getElementById('btn-salvar-webmania');

    labelInput?.addEventListener('input', () => {
        if (!fiscalSlugManuallyEdited && !editingFiscalAccountId && slugInput) {
            slugInput.value = slugifyAccountId(labelInput.value);
        }
    });

    slugInput?.addEventListener('input', () => {
        if (!editingFiscalAccountId) {
            fiscalSlugManuallyEdited = slugInput.value.trim().length > 0;
        }
    });

    cancelBtn?.addEventListener('click', () => {
        resetWebmaniaForm();
        clearWebmaniaStatusMessage();
    });

    saveBtn?.addEventListener('click', async () => {
        const label = labelInput?.value.trim() || '';
        const slug = slugifyAccountId(slugInput?.value.trim() || label);

        if (label.length < 2) {
            showWebmaniaStatusMessage('Informe o apelido/nome da empresa emissora.', 'error');
            labelInput?.focus();
            return;
        }
        if (!slug || slug === 'default') {
            showWebmaniaStatusMessage('Informe um slug válido (não pode ser vazio ou "default").', 'error');
            slugInput?.focus();
            return;
        }

        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>Salvando conta fiscal...</span>';
        clearWebmaniaStatusMessage();

        try {
            const payload = {
                label,
                slug,
                cnpj: document.getElementById('webmania-cnpj')?.value.trim() || '',
                inscricaoMunicipal: document.getElementById('webmania-im')?.value.trim() || '',
                razaoSocial: document.getElementById('webmania-razao-social')?.value.trim() || '',
                environment: document.getElementById('webmania-environment')?.value || 'homologacao',
                defaultNfeTaxClass: document.getElementById('webmania-default-tax-class')?.value.trim().toUpperCase() || '',
                defaultNfseServiceCode: document.getElementById('webmania-default-service-code')?.value.trim() || '',
                defaultNfseCnae: document.getElementById('webmania-default-cnae')?.value.trim() || '',
                defaultNfseIssRate: document.getElementById('webmania-default-iss')?.value.trim() || '',
                autoEmit: Boolean(document.getElementById('webmania-auto-emit')?.checked),
                isDefault: Boolean(document.getElementById('webmania-is-default')?.checked),
                nfeConsumerKey: document.getElementById('webmania-nfe-consumer-key')?.value.trim() || '',
                nfeConsumerSecret: document.getElementById('webmania-nfe-consumer-secret')?.value.trim() || '',
                nfeAccessToken: document.getElementById('webmania-nfe-access-token')?.value.trim() || '',
                nfeAccessTokenSecret: document.getElementById('webmania-nfe-access-secret')?.value.trim() || '',
                nfseBearerToken: document.getElementById('webmania-nfse-bearer-token')?.value.trim() || ''
            };

            const result = await saveFiscalAccountCallable(payload);
            const resData = result.data || {};
            if (resData.success) {
                resetWebmaniaForm();
                showWebmaniaStatusMessage(resData.message || 'Conta fiscal salva com sucesso!', 'success');
            } else {
                showWebmaniaStatusMessage(resData.message || 'Não foi possível salvar a conta fiscal.', 'error');
            }
        } catch (err) {
            console.error('Erro ao salvar conta fiscal Webmania:', err);
            showWebmaniaStatusMessage(err?.message || 'Erro ao salvar a conta fiscal.', 'error');
        } finally {
            saveBtn.disabled = false;
            saveBtn.innerHTML = editingFiscalAccountId
                ? '<i class="fas fa-save"></i> <span>Salvar Alterações</span>'
                : '<i class="fas fa-check-circle"></i> <span>Salvar Conta Fiscal</span>';
        }
    });
}

function setupWebmaniaCopyButtons() {
    document.querySelectorAll('.copy-webmania-url-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const targetId = btn.dataset.copyTarget;
            const input = targetId ? document.getElementById(targetId) : null;
            const value = input?.value || '';
            if (!value) return;
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(value);
                } else {
                    input.select();
                    document.execCommand('copy');
                }
                showWebmaniaStatusMessage(`Webhook copiado: ${value}`, 'info');
            } catch {
                showWebmaniaStatusMessage(`Copie manualmente: ${value}`, 'info');
            }
        });
    });
}

function loadFiscalAccounts() {
    if (activeFiscalSnapshotUnsubscribe) {
        activeFiscalSnapshotUnsubscribe();
    }

    const tbody = document.getElementById('webmania-accounts-table-body');
    if (!tbody) return;

    const fiscalCollection = collection(db, 'fiscalAccounts');
    activeFiscalSnapshotUnsubscribe = onSnapshot(fiscalCollection, (snapshot) => {
        tbody.innerHTML = '';
        fiscalAccountsCache = [];

        if (snapshot.empty) {
            tbody.innerHTML = `
                <tr>
                    <td colspan="4" class="p-8 text-center text-gray-400 text-sm">
                        Nenhuma conta fiscal Webmania cadastrada ainda. O sistema está em modo standby seguro até o cadastro da conta.
                    </td>
                </tr>
            `;
            return;
        }

        snapshot.forEach((docSnap) => {
            const acc = docSnap.data() || {};
            fiscalAccountsCache.push({ id: docSnap.id, ...acc });

            const isProd = acc.environment === 'producao';
            const envBadge = isProd
                ? '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">Produção</span>'
                : '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">Homologação</span>';
            const defaultBadge = acc.isDefault
                ? '<span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300">Principal</span>'
                : '';
            const nfeCredBadge = acc.hasNfeCredentials
                ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">NF-e OK</span>'
                : '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400">NF-e Pendente</span>';
            const nfseCredBadge = acc.hasNfseCredentials
                ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300">NFS-e OK</span>'
                : '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400">NFS-e Pendente</span>';

            const tr = document.createElement('tr');
            tr.className = "hover:bg-gray-50/80 dark:hover:bg-gray-800/50 transition-colors";
            tr.innerHTML = `
                <td class="p-4">
                    <div class="flex items-center font-semibold text-gray-900 dark:text-white">
                        <span>${escapeHtml(acc.label || docSnap.id)}</span>
                        ${defaultBadge}
                    </div>
                    <div class="text-[11px] text-gray-400 font-mono mt-0.5">${acc.cnpj ? `CNPJ: ${escapeHtml(acc.cnpj)} • ` : ''}ID: ${escapeHtml(docSnap.id)}</div>
                </td>
                <td class="p-4 text-xs space-y-1">
                    <div>${envBadge}</div>
                    <div class="text-gray-500 dark:text-gray-400">${acc.autoEmit !== false ? 'Automática pós-pagamento' : 'Emissão manual'}</div>
                </td>
                <td class="p-4 text-xs space-y-1">
                    <div class="flex flex-wrap gap-1">${nfeCredBadge} ${nfseCredBadge}</div>
                    ${acc.defaultNfeTaxClass ? `<div class="text-[11px] text-gray-400 font-mono">REF: ${escapeHtml(acc.defaultNfeTaxClass)}</div>` : ''}
                </td>
                <td class="p-4 text-right whitespace-nowrap">
                    <button type="button" class="edit-webmania-account-btn text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 p-2 rounded-lg transition-colors text-sm mr-1"
                        data-id="${escapeHtml(docSnap.id)}" title="Editar Conta Fiscal">
                        <i class="fas fa-edit"></i>
                    </button>
                    <button type="button" class="delete-webmania-account-btn text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 p-2 rounded-lg transition-colors text-sm"
                        data-id="${escapeHtml(docSnap.id)}" title="Remover Conta Fiscal">
                        <i class="fas fa-trash-alt"></i>
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        });

        tbody.querySelectorAll('.edit-webmania-account-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const docId = btn.dataset.id;
                const acc = fiscalAccountsCache.find((item) => item.id === docId);
                if (acc) enterEditWebmaniaAccountMode(acc);
            });
        });

        tbody.querySelectorAll('.delete-webmania-account-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const docId = btn.dataset.id;
                showConfirm(
                    'Tem certeza que deseja remover esta conta fiscal Webmania?',
                    async () => {
                        try {
                            await deleteFiscalAccountCallable({ slug: docId });
                            if (editingFiscalAccountId === docId) resetWebmaniaForm();
                            showAlert('Conta fiscal removida com sucesso.', 'Sucesso');
                        } catch (error) {
                            console.error('Erro ao deletar conta fiscal:', error);
                            showAlert('Erro ao remover conta fiscal: ' + error.message, 'Erro');
                        }
                    },
                    'Remover Conta Fiscal'
                );
            });
        });
    }, (error) => {
        console.error("Erro ao carregar contas fiscais Webmania:", error);
        tbody.innerHTML = '<tr><td colspan="4" class="p-8 text-center text-red-500">Erro ao carregar contas fiscais.</td></tr>';
    });
}
