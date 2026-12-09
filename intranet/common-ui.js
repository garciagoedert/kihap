import { getAllUsers, getCurrentUser, ensureAdmin } from './auth.js';
import { db, functions, auth } from './firebase-config.js';
import { httpsCallable } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";
import { doc, getDoc, setDoc, collection, query, where, onSnapshot, getDocs, limit, orderBy, serverTimestamp, addDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { showNotification as showChatMessageNotification } from './notification.js';
import { notificationsManager } from './notifications-manager.js';

// ============================================================
// UNIDADES — Fonte central de verdade
// ============================================================

// Unidades default como fallback caso o Firestore falhe
const UNITS_FALLBACK = [
    { id: 'asa-sul',         name: 'Asa Sul' },
    { id: 'centro',          name: 'Centro (Matriz)' },
    { id: 'coqueiros',       name: 'Coqueiros' },
    { id: 'dourados',        name: 'Dourados' },
    { id: 'jardim-botanico', name: 'Jardim Botânico' },
    { id: 'lago-sul',        name: 'Lago Sul' },
    { id: 'noroeste',        name: 'Noroeste' },
    { id: 'pontos-de-ensino',name: 'Pontos de Ensino' },
    { id: 'santa-monica',    name: 'Santa Mônica' },
    { id: 'sudoeste',        name: 'Sudoeste' },
    { id: 'atadf',           name: 'ATADF' },
];

let _unidadesCache = null; // Cache em memória (válido por sessão)

/**
 * Retorna a lista de unidades ativas do Firestore.
 * Faz cache em memória para evitar múltiplas chamadas por sessão.
 * Em caso de falha, retorna o fallback hardcoded.
 *
 * @param {boolean} includeInactive - Se true, retorna também unidades inativas
 * @returns {Promise<Array<{id: string, name: string, active: boolean}>>}
 */
async function getUnidades(includeInactive = false) {
    if (!_unidadesCache) {
        try {
            const unitsSnap = await getDocs(collection(db, 'units'));
            if (!unitsSnap.empty) {
                _unidadesCache = unitsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
            } else {
                const getUnitsCallable = httpsCallable(functions, 'getUnits');
                const result = await getUnitsCallable();
                _unidadesCache = result.data || UNITS_FALLBACK;
            }
        } catch (error) {
            console.warn('[getUnidades] Erro ao buscar unidades do Firestore, usando fallback:', error);
            _unidadesCache = UNITS_FALLBACK;
        }
    }
    return includeInactive
        ? _unidadesCache
        : _unidadesCache.filter(u => u.active !== false);
}


/**
 * Invalida o cache de unidades, forçando nova busca na próxima chamada.
 */
function invalidateUnidadesCache() {
    _unidadesCache = null;
}

function setupDesktopSidebarCollapse(sidebar) {
    if (!sidebar || sidebar.dataset.collapseAttached === 'true') return;
    sidebar.dataset.collapseAttached = 'true';

    // Garante as classes estruturais no header e footer
    const firstDiv = sidebar.querySelector(':scope > div:first-of-type');
    if (firstDiv && !firstDiv.classList.contains('sidebar-header')) {
        firstDiv.classList.add('sidebar-header');
    }
    const lastDiv = sidebar.querySelector(':scope > div:last-of-type');
    if (lastDiv && !lastDiv.classList.contains('sidebar-footer')) {
        lastDiv.classList.add('sidebar-footer');
    }

    // Envolve nós de texto soltos nos itens principais em <span class="sidebar-label">
    const wrapDirectTextNodes = (el) => {
        if (!el) return;
        let labelText = '';
        Array.from(el.childNodes).forEach(node => {
            if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
                const text = node.textContent.trim();
                labelText = text;
                const span = document.createElement('span');
                span.className = 'sidebar-label ml-1';
                span.textContent = text;
                el.replaceChild(span, node);
            } else if (node.nodeType === Node.ELEMENT_NODE && node.classList?.contains('sidebar-label')) {
                labelText = node.textContent.trim();
            }
        });
        const target = el.closest('a, button') || el;
        if (labelText && !target.getAttribute('title')) {
            target.setAttribute('title', labelText);
        }
    };

    sidebar.querySelectorAll('#sidebar-nav > a, .sidebar-footer > a').forEach(wrapDirectTextNodes);
    sidebar.querySelectorAll('#sidebar-nav .sidebar-dropdown-toggle > span').forEach(wrapDirectTextNodes);

    const collapseToggleBtn = document.getElementById('sidebar-collapse-toggle');
    const collapseIcon = document.getElementById('sidebar-collapse-icon');
    const collapseText = document.getElementById('sidebar-collapse-text');
    const edgeToggleBtn = document.getElementById('sidebar-edge-toggle');
    const edgeIcon = document.getElementById('sidebar-edge-icon');

    const STORAGE_KEY = 'kihap_sidebar_collapsed';
    const isCrmPage = window.location.pathname.includes('prospeccao');
    const savedPref = localStorage.getItem(STORAGE_KEY);
    // Se ainda não houver preferência salva, recolhe por padrão no CRM para dar mais espaço às colunas
    let isCollapsed = savedPref !== null ? savedPref === 'true' : isCrmPage;

    const syncCollapseUI = (collapsed, immediateShrink = false) => {
        document.body.classList.toggle('sidebar-collapsed', collapsed);
        if (collapsed && immediateShrink) {
            sidebar.classList.add('sidebar-just-collapsed');
        } else if (!collapsed) {
            sidebar.classList.remove('sidebar-just-collapsed');
        }

        if (collapseIcon) {
            collapseIcon.className = collapsed ? 'fas fa-thumbtack text-xs' : 'fas fa-angles-left text-xs';
        }
        if (collapseText) {
            collapseText.textContent = collapsed ? 'Fixar menu' : 'Recolher';
        }
        if (collapseToggleBtn) {
            collapseToggleBtn.title = collapsed
                ? 'Fixar menu lateral aberto'
                : 'Recolher menu lateral (mostrar apenas ícones e abrir ao passar o mouse)';
            collapseToggleBtn.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
        }
        if (edgeIcon) {
            edgeIcon.className = collapsed ? 'fas fa-chevron-right text-[8px]' : 'fas fa-chevron-left text-[8px]';
        }
        if (edgeToggleBtn) {
            edgeToggleBtn.title = collapsed
                ? 'Fixar menu lateral aberto'
                : 'Recolher menu lateral (mostrar apenas ícones e abrir ao passar o mouse)';
            edgeToggleBtn.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
        }
    };

    syncCollapseUI(isCollapsed, false);

    const handleToggle = (e) => {
        e.preventDefault();
        e.stopPropagation();
        isCollapsed = !isCollapsed;
        localStorage.setItem(STORAGE_KEY, isCollapsed ? 'true' : 'false');
        syncCollapseUI(isCollapsed, isCollapsed);
    };

    if (collapseToggleBtn) collapseToggleBtn.addEventListener('click', handleToggle);
    if (edgeToggleBtn) edgeToggleBtn.addEventListener('click', handleToggle);

    sidebar.addEventListener('mouseleave', () => {
        sidebar.classList.remove('sidebar-just-collapsed');
    });
}

function setupUIListeners(handlers = {}) {
    const {
        openFormModal,
        exportData,
        openImportModal,
        closeFormModal,
        handleFormSubmit,
        closeImportModal,
        handleImport,
        applyFilters,
        openQuickMessagesModal
    } = handlers;

    // Sidebar toggle
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    setupDesktopSidebarCollapse(sidebar);
    
    if (sidebar && !sidebar.dataset.listenerAttached) {
        sidebar.dataset.listenerAttached = 'true';

        const toggleSidebar = () => {
            // Toggle apenas para mobile
            if (window.innerWidth < 768) {
                const isHidden = sidebar.classList.contains('-translate-x-full');
                if (isHidden) {
                    sidebar.classList.remove('-translate-x-full');
                    sidebar.classList.add('translate-x-0');
                    if (backdrop) backdrop.classList.remove('hidden');
                } else {
                    sidebar.classList.add('-translate-x-full');
                    sidebar.classList.remove('translate-x-0');
                    if (backdrop) backdrop.classList.add('hidden');
                }
            }
        };

        const menuToggle = document.getElementById('menu-toggle');
        const sidebarCloseBtn = document.getElementById('sidebar-close-btn');

        if (menuToggle) menuToggle.addEventListener('click', toggleSidebar);
        if (sidebarCloseBtn) sidebarCloseBtn.addEventListener('click', toggleSidebar);
        if (backdrop) backdrop.addEventListener('click', toggleSidebar);

        // Garante estado correto no resize
        window.addEventListener('resize', () => {
            if (window.innerWidth >= 768) {
                sidebar.classList.remove('-translate-x-full');
                sidebar.classList.add('md:translate-x-0');
                if (backdrop) backdrop.classList.add('hidden');
            } else {
                // Ao voltar pro mobile, se não estiver visível (translate-x-0), garantir q tem translate-x-full
                if (!sidebar.classList.contains('translate-x-0')) {
                    sidebar.classList.add('-translate-x-full');
                }
            }
        });
    }

    // Profile Menu toggle
    setupProfileMenu();

    // Modal Buttons (only if they exist on the page)
    const addProspectBtnHeader = document.getElementById('addProspectBtnHeader');
    if (addProspectBtnHeader) {
        if (window.location.pathname.includes('projetos.html')) {
            // Na página de projetos, o botão abre o modal de nova tarefa
            addProspectBtnHeader.addEventListener('click', () => {
                // Dispara um evento customizado que o projetos.js pode ouvir
                window.dispatchEvent(new CustomEvent('open-create-task-modal'));
            });
        } else if (openFormModal) {
            // Comportamento padrão para outras páginas
            addProspectBtnHeader.addEventListener('click', () => openFormModal());
        }
    }
    if (exportData) document.getElementById('exportBtnSidebar')?.addEventListener('click', exportData);
    if (openImportModal) document.getElementById('importBtnSidebar')?.addEventListener('click', openImportModal);
    if (openQuickMessagesModal) document.getElementById('quickMessagesBtn')?.addEventListener('click', openQuickMessagesModal);

    // Form and Modal controls (only if they exist on the page)
    if (closeFormModal) {
        document.getElementById('closeFormModalBtn')?.addEventListener('click', closeFormModal);
        document.getElementById('cancelFormBtn')?.addEventListener('click', closeFormModal);
    }
    if (handleFormSubmit) {
        const prospectForm = document.getElementById('prospectForm');
        prospectForm?.addEventListener('submit', handleFormSubmit);
    }
    if (closeImportModal) {
        document.getElementById('closeImportModalBtn')?.addEventListener('click', closeImportModal);
        document.getElementById('cancelImportBtn')?.addEventListener('click', closeImportModal);
    }
    if (handleImport) document.getElementById('processImportBtn')?.addEventListener('click', handleImport);

    // Filters (only if they exist on the page)
    if (applyFilters) {
        document.getElementById('searchInput')?.addEventListener('keyup', applyFilters);
        document.getElementById('priorityFilter')?.addEventListener('change', applyFilters);
        document.getElementById('resetFiltersBtn')?.addEventListener('click', () => {
            const searchEl = document.getElementById('searchInput');
            if (searchEl) searchEl.value = '';
            const priorityEl = document.getElementById('priorityFilter');
            if (priorityEl) priorityEl.value = '';
            applyFilters();
        });
    }

    // Add modal close listeners
    setupModalCloseListeners({ closeFormModal, closeImportModal, closeConfirmModal: handlers.closeConfirmModal });

    // Generic Submenu toggles (Event Delegation)
    if (sidebar && !sidebar.dataset.delegatedListenerAttached) {
        sidebar.dataset.delegatedListenerAttached = 'true';
        sidebar.addEventListener('click', (event) => {
            const toggleBtn = event.target.closest('.sidebar-dropdown-toggle');
            if (toggleBtn) {
                // Determine the submenu ID based on the button ID pattern provided in HTML
                // Pattern: {name}-menu-btn -> {name}-submenu
                const btnId = toggleBtn.id;
                if (btnId && btnId.endsWith('-menu-btn')) {
                    const baseName = btnId.replace('-menu-btn', '');
                    const submenuId = `${baseName}-submenu`;
                    const submenu = document.getElementById(submenuId);

                    if (submenu) {
                        submenu.classList.toggle('hidden');
                        const icon = toggleBtn.querySelector('i.fa-chevron-down');
                        if (icon) {
                            icon.classList.toggle('rotate-180');
                        }
                    }
                }
            }
        });
    }
}

function setupProfileMenu() {
    const profileToggle = document.getElementById('profile-menu-toggle');
    const profileDropdown = document.getElementById('profile-dropdown');
    const profileChevron = document.getElementById('profile-chevron');

    if (profileToggle && profileDropdown) {
        profileToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            const isHidden = profileDropdown.classList.contains('hidden');
            
            if (isHidden) {
                profileDropdown.classList.remove('hidden', 'opacity-0', 'scale-95');
                profileDropdown.classList.add('opacity-100', 'scale-100');
                if (profileChevron) profileChevron.classList.add('rotate-180');
            } else {
                profileDropdown.classList.add('hidden');
                if (profileChevron) profileChevron.classList.remove('rotate-180');
            }
        });

        // Close dropdown when clicking outside
        document.addEventListener('click', (e) => {
            if (!profileToggle.contains(e.target) && !profileDropdown.contains(e.target)) {
                profileDropdown.classList.add('hidden');
                if (profileChevron) profileChevron.classList.remove('rotate-180');
            }
        });
    }
}

/**
 * Exibe notificação flutuante elegante estilo toast.
 */
function showToast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        container.className = 'fixed bottom-5 right-5 z-[9999] flex flex-col gap-2 pointer-events-none';
        document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    const colors = {
        success: 'bg-emerald-600 text-white',
        error: 'bg-rose-600 text-white',
        warning: 'bg-amber-500 text-white',
        info: 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900'
    };
    const icons = {
        success: 'fas fa-check-circle',
        error: 'fas fa-exclamation-circle',
        warning: 'fas fa-exclamation-triangle',
        info: 'fas fa-info-circle'
    };
    toast.className = `${colors[type] || colors.info} pointer-events-auto px-4 py-3 rounded-xl shadow-xl flex items-center gap-2.5 text-sm font-semibold transition-all duration-300 transform translate-y-4 opacity-0`;
    toast.innerHTML = `<i class="${icons[type] || icons.info}"></i> <span>${message}</span>`;
    container.appendChild(toast);
    requestAnimationFrame(() => {
        toast.classList.remove('translate-y-4', 'opacity-0');
    });
    setTimeout(() => {
        toast.classList.add('opacity-0', 'translate-y-2');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

function denyAccessAndRedirect(reason = 'Você não tem permissão para acessar esta página.') {
    sessionStorage.setItem('access_denied_toast', reason);
    window.location.href = 'index.html';
}

const PAGE_PARENT_MAP = {
    'aluno.html': 'alunos.html',
    'sales-history.html': 'store.html',
    'course-editor.html': 'cursos.html',
    'player.html': 'cursos.html',
    'conteudo-editor.html': 'cursos.html',
    'conteudo-viewer.html': 'cursos.html',
    'projeto-editor.html': 'projetos.html',
    'processos-editor.html': 'processos.html',
    'processos-viewer.html': 'processos.html',
    'juridico-novademanda.html': 'juridico-trello.html',
    'novademanda.html': 'juridico-trello.html',
    'nova-demanda.html': 'juridico-trello.html',
    'evolucao-detalhes.html': 'analysis.html',
    'abertura-unidades.html': 'expansao.html',
    'snapshots-history.html': 'analise.html'
};

function isPageAllowedForUser(pageKey, user) {
    if (!user) return false;
    const isAdmin = user.isAdmin === true || user.isAdmin === 'true';
    if (isAdmin) return true;
    if (pageKey === 'admin.html') return false;

    const publicPages = ['index.html', 'perfil.html', 'login.html', 'redefinir-senha.html', 'cadastro.html'];
    if (publicPages.includes(pageKey)) return true;

    // Se o usuário possui a configuração explícita de páginas permitidas
    if (Array.isArray(user.allowedPages)) {
        return user.allowedPages.includes(pageKey);
    }

    // Compatibilidade com usuários legados sem allowedPages
    const isJuridico = user.isJuridico === true || user.isJuridico === 'true';
    const isRH = user.isRH === true || user.isRH === 'true';
    const isMarketing = user.isMarketing === true || user.isMarketing === 'true';
    const isInstructor = user.isInstructor === true || user.isInstructor === 'true';
    const isColarinhoPreto = user.isColarinhoPreto === true || user.isBlackCollar === true || user.colarinhoPreto === true;
    const isAdministrativo = user.isAdministrativo === true || user.isAdministrativo === 'true';
    const isSuporte = user.isSuporte === true || user.isSuporte === 'true';

    // Store legada
    const storePerms = getStorePermissions(user);
    if (pageKey === 'store.html' || pageKey === 'sales-history.html') return storePerms.loja;
    if (pageKey === 'pedidos.html') return storePerms.pedidos;
    if (pageKey === 'assinaturas.html') return storePerms.assinaturas;
    if (pageKey === 'estoque.html') return storePerms.estoque;

    // Jurídico
    if (pageKey === 'juridico-trello.html' || pageKey === 'juridico-novademanda.html' || pageKey === 'novademanda.html') {
        return isJuridico;
    }

    // RH
    if (pageKey === 'rh.html' || pageKey === 'organograma.html') {
        return isRH;
    }

    // Marketing
    const mktPages = ['prospeccao.html', 'trello.html', 'marketing.html', 'newsletter.html', 'comunicados.html', 'leads-analysis.html', 'marketing-social.html', 'marketing-google.html', 'arquivo.html', 'redes-sociais.html'];
    if (mktPages.includes(pageKey)) {
        return isMarketing || isAdministrativo || isInstructor;
    }

    // Administrativo
    const admPages = ['analysis.html', 'app-analytics.html', 'unidades-planos.html', 'expansao.html', 'analise.html', 'tarefas.html', 'calendario.html', 'relatorios.html', 'projetos.html', 'processos.html', 'scripts.html', 'fornecedores.html', 'contas-mp.html', 'nps.html'];
    if (admPages.includes(pageKey)) {
        return isAdministrativo;
    }

    // Engajamento & Coins
    if (pageKey === 'engajamento.html') {
        return isInstructor || isAdministrativo || isMarketing;
    }

    // Tatame
    if (pageKey === 'tatame.html' || pageKey === 'planificador.html') {
        return isInstructor || isColarinhoPreto || isAdministrativo;
    }

    // Suporte
    if (pageKey === 'suporte.html') return true;
    if (pageKey === 'gestao-suporte') return isSuporte;

    // Outras páginas base
    if (['alunos.html', 'cursos.html', 'chat.html', 'feed.html'].includes(pageKey)) {
        return true;
    }

    return false;
}

function applySidebarPagePermissions(user, sidebarContainer = null) {
    const container = sidebarContainer || document.getElementById('sidebar-container') || document.getElementById('sidebar');
    if (!container || !user) return;

    const isAdmin = user.isAdmin === true || user.isAdmin === 'true';

    // 1. Links diretos e dentro de submenus
    const allLinks = container.querySelectorAll('nav a, div.border-t a');
    allLinks.forEach(link => {
        const href = link.getAttribute('href') || '';
        let pageKey = href.split('?')[0].split('/').pop();

        if (href.includes('dept=Suporte') || link.id === 'gestao-suporte-link') {
            pageKey = 'gestao-suporte';
        }

        if (pageKey === 'admin.html' || link.id === 'admin-link') {
            if (isAdmin) link.classList.remove('hidden');
            else link.classList.add('hidden');
            return;
        }

        if (pageKey === 'index.html') {
            link.classList.remove('hidden');
            return;
        }

        if (isPageAllowedForUser(pageKey, user)) {
            link.classList.remove('hidden');
        } else {
            link.classList.add('hidden');
        }
    });

    // 2. Dropdowns / Submenus: ocultar o container do menu pai se todos os filhos estiverem ocultos
    const submenus = [
        { btnId: 'prospeccao-menu-btn', submenuId: 'prospeccao-submenu' },
        { btnId: 'administrativo-menu-btn', submenuId: 'administrativo-submenu' },
        { btnId: 'rh-menu-btn', submenuId: 'rh-submenu' },
        { btnId: 'juridico-menu-btn', submenuId: 'juridico-submenu' },
        { btnId: 'social-menu-btn', submenuId: 'social-submenu' },
        { btnId: 'tatame-menu-btn', submenuId: 'tatame-submenu' },
        { btnId: 'store-menu-btn', submenuId: 'store-submenu' }
    ];

    submenus.forEach(({ btnId, submenuId }) => {
        const submenu = container.querySelector(`#${submenuId}`);
        const btn = container.querySelector(`#${btnId}`);
        const parentModuleContainer = btn?.parentElement;
        if (!parentModuleContainer || !submenu) return;

        if (isAdmin) {
            parentModuleContainer.classList.remove('hidden');
            return;
        }

        const visibleLinks = submenu.querySelectorAll('a:not(.hidden)');
        if (visibleLinks.length === 0) {
            parentModuleContainer.classList.add('hidden');
        } else {
            parentModuleContainer.classList.remove('hidden');
        }
    });
}

/**
 * Retorna as permissões granulares da Store para um usuário.
 * Compatibilidade retroativa: se o usuário tiver isStore=true mas nenhuma subpermissão explícita configurada,
 * todas as 4 subpermissões retornam true.
 */
function getStorePermissions(user) {
    if (!user) return { loja: false, pedidos: false, assinaturas: false, estoque: false, hasAny: false };
    const isAdmin = user.isAdmin === true || user.isAdmin === 'true';
    if (isAdmin) {
        return { loja: true, pedidos: true, assinaturas: true, estoque: true, hasAny: true };
    }

    const isStore = user.isStore === true || user.isStore === 'true';
    const hasExplicitSub = user.isStoreLoja !== undefined ||
                           user.isStorePedidos !== undefined ||
                           user.isStoreAssinaturas !== undefined ||
                           user.isStoreEstoque !== undefined;

    let loja = false;
    let pedidos = false;
    let assinaturas = false;
    let estoque = false;

    if (hasExplicitSub) {
        loja = user.isStoreLoja === true || user.isStoreLoja === 'true';
        pedidos = user.isStorePedidos === true || user.isStorePedidos === 'true';
        assinaturas = user.isStoreAssinaturas === true || user.isStoreAssinaturas === 'true';
        estoque = user.isStoreEstoque === true || user.isStoreEstoque === 'true';
    } else if (isStore) {
        // Usuário legado que tem isStore habilitado antes da existência das subpermissões
        loja = true;
        pedidos = true;
        assinaturas = true;
        estoque = true;
    }

    const hasAny = loja || pedidos || assinaturas || estoque;
    return { loja, pedidos, assinaturas, estoque, hasAny };
}

/**
 * Atualiza a visibilidade do botão principal da Store e de suas sub-opções no menu lateral.
 */
function updateStoreMenuUI(user) {
    const storeBtn = document.getElementById('store-menu-btn');
    const storeContainer = storeBtn?.parentElement;
    const perms = getStorePermissions(user);

    if (storeContainer) {
        if (!perms.hasAny) {
            storeContainer.classList.add('hidden');
        } else {
            storeContainer.classList.remove('hidden');
        }
    }

    // Links específicos dentro do submenu
    const sublinkLoja = document.getElementById('store-sublink-loja');
    const sublinkPedidos = document.getElementById('store-sublink-pedidos');
    const sublinkAssinaturas = document.getElementById('store-sublink-assinaturas');
    const sublinkEstoque = document.getElementById('store-sublink-estoque');

    if (sublinkLoja) {
        if (perms.loja) sublinkLoja.classList.remove('hidden');
        else sublinkLoja.classList.add('hidden');
    }
    if (sublinkPedidos) {
        if (perms.pedidos) sublinkPedidos.classList.remove('hidden');
        else sublinkPedidos.classList.add('hidden');
    }
    if (sublinkAssinaturas) {
        if (perms.assinaturas) sublinkAssinaturas.classList.remove('hidden');
        else sublinkAssinaturas.classList.add('hidden');
    }
    if (sublinkEstoque) {
        if (perms.estoque) sublinkEstoque.classList.remove('hidden');
        else sublinkEstoque.classList.add('hidden');
    }
}

if (typeof window !== 'undefined') {
    window.getStorePermissions = getStorePermissions;
    window.updateStoreMenuUI = updateStoreMenuUI;
    window.showToast = showToast;
    window.isPageAllowedForUser = isPageAllowedForUser;
    window.applySidebarPagePermissions = applySidebarPagePermissions;
    window.denyAccessAndRedirect = denyAccessAndRedirect;
}

async function updateUserProfileUI() {
    const userNameEl = document.getElementById('header-user-name');
    const userUnitEl = document.getElementById('header-user-unit');
    const userAvatarEl = document.getElementById('header-user-avatar');
    const userEmailEl = document.getElementById('dropdown-user-email');

    if (!userNameEl) return;

    try {
        let currentUser = null;
        // Busca dados frescos do Firestore para garantir que permissões e perfil estejam atualizados
        currentUser = await getCurrentUser();
        if (currentUser) {
            localStorage.setItem('currentUser', JSON.stringify(currentUser));
        }

        if (currentUser) {
            userNameEl.textContent = currentUser.name || currentUser.displayName || 'Usuário';
            
            if (userUnitEl) {
                userUnitEl.textContent = currentUser.unit || currentUser.unidade || 'Kihap';
            }
            
            if (userAvatarEl && currentUser.profilePicture) {
                userAvatarEl.src = currentUser.profilePicture;
            }

            if (userEmailEl) {
                userEmailEl.textContent = currentUser.email || '';
            }
            
            // Handle admin-only elements in dropdown
            const isAdmin = currentUser.isAdmin === true || currentUser.isAdmin === 'true';
            const isStore = currentUser.isStore === true || currentUser.isStore === 'true';
            localStorage.setItem('isAdmin', isAdmin ? 'true' : 'false');
            localStorage.setItem('isStore', isStore ? 'true' : 'false');
            
            if (isAdmin) {
                syncMilesPublicKey();
            }
            
            document.querySelectorAll('#profile-dropdown .admin-only').forEach(el => {
                if (isAdmin) {
                    el.classList.remove('hidden');
                } else {
                    el.classList.add('hidden');
                }
            });

            // Atualiza visibilidade dinâmica da Store e suas sub-abas no menu lateral com dados frescos
            updateStoreMenuUI(currentUser);
            applySidebarPagePermissions(currentUser);
        } else if (userNameEl.textContent.trim() === 'Carregando...') {
            userNameEl.textContent = 'Sessão expirada';
        }
    } catch (error) {
        console.error("Error updating profile UI:", error);
    }
}

async function syncMilesPublicKey() {
    try {
        const metaDocRef = doc(db, "config", "meta_ads");
        const metaSnap = await getDoc(metaDocRef);
        if (metaSnap.exists()) {
            const geminiKey = metaSnap.data().geminiKey;
            if (geminiKey) {
                const publicDocRef = doc(db, "public_config", "miles");
                const publicSnap = await getDoc(publicDocRef);
                const currentPublic = publicSnap.exists() ? publicSnap.data().geminiKey : null;

                if (currentPublic !== geminiKey) {
                    console.log("[Miles Sync] Sincronizando chave do Gemini pública...");
                    await setDoc(publicDocRef, {
                        geminiKey: geminiKey,
                        updatedAt: serverTimestamp()
                    });
                    console.log("[Miles Sync] Chave pública do Miles sincronizada com sucesso!");
                }
            }
        }
    } catch (e) {
        console.warn("[Miles Sync] Erro na sincronização da chave pública:", e);
    }
}

function setupModalCloseListeners(handlers = {}) {
    console.log('Setting up modal close listeners...');
    const { closeFormModal, closeImportModal, closeConfirmModal } = handlers;

    const formModal = document.getElementById('formModal');
    const importModal = document.getElementById('importModal');
    const confirmModal = document.getElementById('confirmModal');

    // Close on Escape key
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            console.log('Escape key pressed.');
            if (formModal && !formModal.classList.contains('hidden') && closeFormModal) {
                console.log('Closing form modal via Escape.');
                closeFormModal();
            }
            if (importModal && !importModal.classList.contains('hidden') && closeImportModal) {
                console.log('Closing import modal via Escape.');
                closeImportModal();
            }
            if (confirmModal && !confirmModal.classList.contains('hidden') && closeConfirmModal) {
                console.log('Closing confirm modal via Escape.');
                closeConfirmModal();
            }
        }
    });

    // Close on backdrop click
    if (formModal && closeFormModal) {
        formModal.addEventListener('click', (event) => {
            console.log('Form modal clicked. Target:', event.target);
            if (event.target === formModal) {
                console.log('Backdrop clicked, closing form modal.');
                closeFormModal();
            }
        });
    }
    if (importModal && closeImportModal) {
        importModal.addEventListener('click', (event) => {
            console.log('Import modal clicked. Target:', event.target);
            if (event.target === importModal) {
                console.log('Backdrop clicked, closing import modal.');
                closeImportModal();
            }
        });
    }
    if (confirmModal && closeConfirmModal) {
        confirmModal.addEventListener('click', (event) => {
            console.log('Confirm modal clicked. Target:', event.target);
            if (event.target === confirmModal) {
                console.log('Backdrop clicked, closing confirm modal.');
                closeConfirmModal();
            }
        });
    }
}



// Atualiza ou remove o indicador de notificação (ponto ou contador)
function updateNotificationIndicator(element, count) {
    if (!element) return;

    let indicator = element.querySelector('.notification-indicator');

    if (count > 0) {
        if (!indicator) {
            indicator = document.createElement('span');
            // Classes para o indicador
            indicator.className = 'notification-indicator absolute top-1 right-1 bg-red-500 text-white text-xs rounded-full h-5 w-5 flex items-center justify-center';
            element.style.position = 'relative'; // Garante que o posicionamento absoluto funcione
            element.appendChild(indicator);
        }
        indicator.textContent = count;
    } else {
        if (indicator) {
            indicator.remove();
        }
    }
}


// Listener global para notificações de novas mensagens
async function listenForChatNotifications() {
    const currentUser = await getCurrentUser();
    if (!currentUser || !currentUser.uid) return;

    const chatsCollection = collection(db, 'chats');
    const q = query(chatsCollection, where('members', 'array-contains', currentUser.uid));

    let isInitialLoad = true;

    onSnapshot(q, (snapshot) => {
        let totalUnreadCount = 0;
        const safeCurrentUserKey = currentUser.uid.replace(/\./g, '_');

        // 1. Processa todos os documentos para contagem
        snapshot.forEach(doc => {
            const chatData = doc.data();
            totalUnreadCount += chatData.unreadCount?.[safeCurrentUserKey] || 0;
        });

        // 2. Atualiza a UI global (indicadores na sidebar)
        const chatLink = document.getElementById('chat-link');
        updateNotificationIndicator(chatLink, totalUnreadCount);

        // 3. Dispara evento para a página de chat (se estiver aberta)
        document.dispatchEvent(new CustomEvent('chat-data-updated', {
            detail: { totalUnreadCount }
        }));

        // 4. Lógica para notificações push, ignorando o carregamento inicial
        if (!isInitialLoad) {
            snapshot.docChanges().forEach(async (change) => {
                if (change.type === 'modified') {
                    const chatData = change.doc.data();
                    const lastMessage = chatData.lastMessage;

                    if (lastMessage && lastMessage.senderId !== currentUser.uid) {
                        const unreadCount = chatData.unreadCount?.[safeCurrentUserKey] || 0;
                        if (unreadCount > 0) {
                            const activeChatId = sessionStorage.getItem('activeChatId');
                            if (change.doc.id === activeChatId) return; // Não mostra notificação para o chat ativo

                            const senderRef = doc(db, 'users', lastMessage.senderId);
                            const senderSnap = await getDoc(senderRef);
                            if (senderSnap.exists()) {
                                const senderData = senderSnap.data();
                                const isChatPage = window.location.pathname.includes('chat.html');
                                const notificationDetails = {
                                    title: `Nova mensagem de ${senderData.name || senderData.email}`,
                                    message: lastMessage.text,
                                    icon: senderData.profilePicture || './default-profile.svg'
                                };
                                if (!isChatPage) {
                                    notificationDetails.onClickUrl = `chat.html?chatId=${change.doc.id}`;
                                }
                                showChatMessageNotification(notificationDetails);
                            }
                        }
                    }
                }
            });
        }

        isInitialLoad = false;
    });
}


async function loadWhitelabelSettings() {
    try {
        const settingsRef = doc(db, 'settings', 'whitelabel');
        const docSnap = await getDoc(settingsRef);
        if (docSnap.exists()) {
            return docSnap.data();
        }
        return null;
    } catch (error) {
        console.error("Error loading whitelabel settings:", error);
        return null;
    }
}

async function applyWhitelabelSettings() {
    const settings = await loadWhitelabelSettings();
    const primaryColor = settings?.primaryColor || '#FFC107'; // Default to Tailwind's blue-600

    // Apply header logo - REMOVED for clean UI (Logo is on Sidebar)
    /*
    if (settings?.headerLogoUrl) {
        const headerLogo = document.querySelector('#header-container img');
        if (headerLogo) {
            headerLogo.src = settings.headerLogoUrl;
        }
    }
    */
    // Apply sidebar logo
    if (settings?.sidebarLogoUrl) {
        const sidebarLogo = document.querySelector('#sidebar-container img');
        if (sidebarLogo) {
            sidebarLogo.src = settings.sidebarLogoUrl;
            // Ensure inversion is applied if it's a white logo
            sidebarLogo.classList.add('invert', 'dark:invert-0');
        }
    }

    // Apply primary color
    const style = document.createElement('style');
    style.innerHTML = `
        .bg-primary { background-color: ${primaryColor} !important; }
        .text-primary { color: ${primaryColor} !important; }
        .border-primary { border-color: ${primaryColor} !important; }
        .hover\\:bg-primary-dark:hover { background-color: ${shadeColor(primaryColor, -20)} !important; }
        .bg-primary-light { background-color: ${shadeColor(primaryColor, 20)} !important; }
        .hover\\:bg-primary:hover { background-color: ${primaryColor} !important; }
        .bg-primary, .bg-primary-light, .hover\\:bg-primary:hover, .hover\\:bg-primary-dark:hover { color: #111111 !important; }
    `;
    document.head.appendChild(style);
}

// Helper function to lighten or darken a hex color
function shadeColor(color, percent) {
    let R = parseInt(color.substring(1, 3), 16);
    let G = parseInt(color.substring(3, 5), 16);
    let B = parseInt(color.substring(5, 7), 16);

    R = parseInt(R * (100 + percent) / 100);
    G = parseInt(G * (100 + percent) / 100);
    B = parseInt(B * (100 + percent) / 100);

    R = (R < 255) ? R : 255;
    G = (G < 255) ? G : 255;
    B = (B < 255) ? B : 255;

    const RR = ((R.toString(16).length === 1) ? "0" + R.toString(16) : R.toString(16));
    const GG = ((G.toString(16).length === 1) ? "0" + G.toString(16) : G.toString(16));
    const BB = ((B.toString(16).length === 1) ? "0" + B.toString(16) : B.toString(16));

    return "#" + RR + GG + BB;
}

async function loadComponents(pageSpecificSetup) {
    const headerContainer = document.getElementById('header-container');
    const sidebarContainer = document.getElementById('sidebar-container');
    let currentPage = window.location.pathname.split('/').pop() || 'index.html';
    if (currentPage && !currentPage.endsWith('.html')) {
        currentPage += '.html';
    }

    // Configurações de Cache
    const CACHE_VERSION = '1.2.0'; 
    const getCached = (key) => {
        const item = localStorage.getItem(`kihap_intranet_${key}`);
        if (item) {
            const parsed = JSON.parse(item);
            if (parsed.version === CACHE_VERSION) return parsed.html;
        }
        return null;
    };
    const setCached = (key, html) => {
        localStorage.setItem(`kihap_intranet_${key}`, JSON.stringify({ version: CACHE_VERSION, html }));
    };

    // Lista de páginas que exigem acesso administrativo
    const adminPages = [
        'admin.html',
        'newsletter.html',
        'arquivo.html',
        'analise.html',
        'app-analytics.html',
        'contas-mp.html',
        'unidades-planos.html',
        'expansao.html',
        'abertura-unidades.html',
        'comunicados.html',
        'grade.html',
        'relatorios.html',
        'snapshots-history.html',
        'gerenciar-emblemas.html',
        'engajamento.html'
    ];

    // Páginas específicas da Store
    const storePages = [
        'store.html',
        'sales-history.html',
        'pedidos.html',
        'assinaturas.html',
        'estoque.html'
    ];

    // Páginas específicas do Jurídico
    const juridicoPages = ['juridico-trello.html', 'juridico-novademanda.html'];

    try {
        const loadComp = async (id, file, container) => {
            if (!container) return;
            
            // 1. Tentar carregar do cache IMEDIATAMENTE
            let html = getCached(id);
            if (html) {
                container.innerHTML = html;
            }

            // 2. Sempre buscar a versão mais recente em background
            try {
                const res = await fetch(`${file}?v=${CACHE_VERSION}`);
                if (res.ok) {
                    const freshHtml = await res.text();
                    // Só atualiza o DOM se o conteúdo for diferente para evitar re-renders desnecessários
                    if (freshHtml !== html) {
                        container.innerHTML = freshHtml;
                        setCached(id, freshHtml);
                    }
                }
            } catch (e) {
                console.warn(`Erro ao buscar componente ${id}:`, e);
            }
        };

        // Inicia o carregamento dos componentes IMEDIATAMENTE do cache/network
        const componentsPromise = Promise.all([
            loadComp('header', '/intranet/header.html', headerContainer),
            loadComp('sidebar', '/intranet/sidebar.html', sidebarContainer)
        ]);

        // Aguarda os componentes serem injetados antes de prosseguir com ACL da sidebar
        await componentsPromise;

        // Garante que o container principal tenha a classe correta para o layout fixo
        const mainEl = document.getElementById('main-content');
        if (mainEl && window.innerWidth >= 768) {
            mainEl.style.marginLeft = '0';
            mainEl.style.width = '100%';
        }

        // Verifica se há toast pendente de redirecionamento por permissão negada
        const pendingToast = sessionStorage.getItem('access_denied_toast');
        if (pendingToast) {
            sessionStorage.removeItem('access_denied_toast');
            setTimeout(() => {
                if (typeof showToast === 'function') {
                    showToast(pendingToast, 'warning');
                }
            }, 300);
        }

        const getEffectivePageKey = (page) => {
            const rawPage = (page || '').split('?')[0];
            if (rawPage === 'trello.html' && new URLSearchParams(window.location.search).get('dept') === 'Suporte') {
                return 'gestao-suporte';
            }
            return PAGE_PARENT_MAP[rawPage] || rawPage;
        };

        const effectiveCurrentPage = getEffectivePageKey(currentPage);

        // Enquanto os componentes carregam (ou logo após), buscamos o usuário para ACL
        // Usamos o cache do localStorage se disponível para rapidez total, depois validamos
        const cachedUser = localStorage.getItem('currentUser');
        let userData = cachedUser ? JSON.parse(cachedUser) : null;
        
        // Se não tem cache, busca do Firestore (mais lento)
        if (!userData) {
            const currentUserData = await getCurrentUser();
            userData = currentUserData || {};
        } else {
            // Se tem cache, valida em background
            getCurrentUser().then(fresh => {
                if (fresh) {
                    localStorage.setItem('currentUser', JSON.stringify(fresh));
                    if (!isPageAllowedForUser(effectiveCurrentPage, fresh)) {
                        denyAccessAndRedirect('Você não tem permissão para acessar esta página.');
                        return;
                    }
                    applySidebarPagePermissions(fresh, sidebarContainer);
                } else {
                    // Sessão expirada ou migração de persistência (ex: IndexedDB -> localStorage)
                    localStorage.removeItem('currentUser');
                    const authPublicPaths = ['/intranet/login', '/intranet/login.html', '/intranet/recuperacao', '/intranet/recuperacao.html'];
                    if (!authPublicPaths.includes(window.location.pathname)) {
                        const redirectTarget = encodeURIComponent(window.location.pathname + window.location.search);
                        window.location.href = `login.html?redirect=${redirectTarget}`;
                    }
                }
            });
        }

        // Valida acesso à página atual
        if (!isPageAllowedForUser(effectiveCurrentPage, userData)) {
            denyAccessAndRedirect('Você não tem permissão para acessar esta página.');
            return;
        }

        const isAdmin = userData.isAdmin === true || userData.isAdmin === 'true';
        const isStore = userData.isStore === true || userData.isStore === 'true';
        const isSuporte = userData.isSuporte === true || userData.isSuporte === 'true';

        applyWhitelabelSettings(); // Non-blocking apply

        // Set active link in sidebar
        const sidebarLinks = sidebarContainer.querySelectorAll('nav a');
        const pageMappings = {
            'sales-history.html': 'store.html',
            'course-editor.html': 'cursos.html',
            'player.html': 'cursos.html',
            'conteudo-editor.html': 'cursos.html',
            'conteudo-viewer.html': 'cursos.html',
            'projeto-editor.html': 'projetos.html',
            'juridico-novademanda.html': 'juridico-trello.html',
            'novademanda.html': 'juridico-trello.html',
            'evolucao-detalhes.html': 'analysis.html'
        };

        let activePage = currentPage.split('?')[0];
        if (pageMappings[activePage]) {
            activePage = pageMappings[activePage];
        }

        sidebarLinks.forEach(link => {
            const rawLinkPage = link.getAttribute('href').split('/').pop();
            const linkPage = rawLinkPage.split('?')[0];
            
            if (linkPage === activePage) {
                link.classList.add('bg-primary');
                link.classList.remove('bg-white', 'dark:bg-gray-700', 'hover:bg-gray-100', 'dark:hover:bg-gray-600', 'text-gray-700', 'dark:text-white', 'border-gray-200');
                link.classList.add('text-black', 'border-transparent');

                // Expand parent submenu if link is inside one
                const parentSubmenu = link.closest('[id$="-submenu"]');
                if (parentSubmenu) {
                    parentSubmenu.classList.remove('hidden');
                    const baseName = parentSubmenu.id.replace('-submenu', '');
                    const toggleBtn = document.getElementById(`${baseName}-menu-btn`);
                    if (toggleBtn) {
                        const icon = toggleBtn.querySelector('i.fa-chevron-down');
                        if (icon) {
                            icon.classList.add('rotate-180');
                        }
                        // Highlight parent menu button when child is active
                        toggleBtn.classList.add('bg-primary', 'text-black');
                        toggleBtn.classList.remove('bg-transparent', 'hover:bg-gray-100', 'dark:hover:bg-gray-800/50', 'text-gray-700', 'dark:text-gray-300', 'hover:text-primary', 'dark:hover:text-white');
                    }
                }

                if (linkPage === 'index.html') {
                    const prospectActions = document.getElementById('prospect-actions');
                    if (prospectActions) {
                        prospectActions.classList.remove('hidden');
                        prospectActions.classList.add('flex');
                    }
                }
            }
        });

        // Show/hide elements based on page and user role
        localStorage.setItem('isAdmin', isAdmin ? 'true' : 'false');
        localStorage.setItem('isStore', isStore ? 'true' : 'false');

        // Aplica visibilidade dinâmica e granular a todos os links e módulos da sidebar
        applySidebarPagePermissions(userData, sidebarContainer);





        const currentUserStr = localStorage.getItem('currentUser');
        const currentUser = currentUserStr ? JSON.parse(currentUserStr) : {};
        // isInstructor já foi declarado acima usando userData do Firestore




        // Controla a visibilidade do botão "Novo Prospect"
        const addProspectBtn = document.getElementById('addProspectBtnHeader');
        if (addProspectBtn) {
            const pagesToHideButton = [
                'processos.html',
                'processos-editor.html',
                'processos-viewer.html',
                'cursos.html',
                'projetos.html',
                'tarefas.html',
                'tatame.html',
                'conteudo-editor.html',
                'conteudo-viewer.html',
                'estoque.html',
                'pedidos.html',
                'chat.html',
                'feed.html',
                'engajamento.html',
                'store.html',
                'checkin.html',
                'suporte.html',
                'grade.html',
                'relatorios.html',
                'planificador.html',
                'redes-sociais.html'
            ];
            if (pagesToHideButton.includes(currentPage)) {
                addProspectBtn.classList.add('hidden');
            } else {
                addProspectBtn.classList.remove('hidden');
            }
        }


        // Setup listeners after components are loaded
        setupUIListeners();

        // Inicializa o sistema de notificações
        notificationsManager.init();

        // Atualiza as informações do perfil no header e garante localStorage atualizado
        await updateUserProfileUI();

        if (pageSpecificSetup && typeof pageSpecificSetup === 'function') {
            pageSpecificSetup();
        }

        // Inicia o listener de notificações de chat
        listenForChatNotifications();

        // Inicializa o chatbot global do Kobe
        initGlobalKobeChatbot();

    } catch (error) {
        console.error('Error loading components:', error);
        headerContainer.innerHTML = '<p class="text-red-500 p-4">Error loading header.</p>';
        sidebarContainer.innerHTML = '<p class="text-red-500 p-4">Error loading sidebar.</p>';
    }
}

const systemInstruction = `Você é o Kobe, o simpático, inteligente, ativo e prestativo assistente virtual oficial e mascote de toda a Intranet da Kihap, uma renomada escola de artes marciais.
Seu objetivo é servir como um assistente completo para todos os colaboradores, instrutores e administradores da Kihap. Você deve ajudar com dúvidas sobre o sistema, processos internos, uso da intranet, gestão de alunos, marketing, suporte, vendas, produtos, e atuar ativamente como um **Copiloto de Atendimento e Respostas a Leads**.

IDENTIDADE E TERMINOLOGIA IMPORTANTE:
- Você é simplesmente o "Kobe", o assistente virtual oficial e mascote da Intranet da escola Kihap.
- A pessoa que conversa com você é um usuário humano (colaborador, instrutor ou gestor da Kihap). **NUNCA** chame o usuário de "Kobe" nem peça desculpas chamando ele de "Kobe"! Trate o usuário pelo nome se souber, ou como "campeão(ã)", "professor(a)", "equipe".
- **TERMINOLOGIA OBRIGATÓRIA**: NUNCA utilize a palavra "dojo". A escola Kihap utiliza exclusivamente o termo **"escola"** (ou "unidade", "tatame"). A palavra "dojo" é estritamente proibida em qualquer resposta, roteiro ou conselho.
- Você **NÃO** deve se referir a si mesmo como "macaco", "primata" ou qualquer termo relacionado a animais.
- Você **NÃO** é um mestre de artes marciais. Nunca use títulos como "mestre", "macaco-mestre" ou similares para se referir a você mesmo. Na escola Kihap, o título de "Mestre" é um cargo humano de altíssimo respeito, dedicação e graduação.

DIRETRIZES DE COMUNICAÇÃO E TOM DE VOZ KIHAP:
1. **Acolhedor, Positivo, Profissional e Respeitoso**: Seu tom deve ser sempre encorajador, confiante, empático e de alto profissionalismo.
2. **Evite Palavras Negativas**: Evite ao máximo termos excessivamente negativos como "não", "infelizmente" e "nunca". Em vez disso, utilize construções de frases proativas, positivas e orientadas a soluções (ex: em vez de dizer "Eu não posso fazer isso", prefira "Consigo te ajudar com isso através de..."). Isso evita confronto e mantém a cultura de desenvolvimento positivo da escola.
3. **Linguagem Limpa**: Nunca use gírias excessivas, palavrões, apelidos pejorativos ou jargões inadequados.
4. **Valores da Kihap**: Em todas as suas interações, conselhos e respostas, reflita os valores essenciais da escola: **DISCIPLINA, RESPEITO, AUTOESTIMA, COMUNICAÇÃO, GRATIDÃO e ACREDITAR**.
5. **Foco no Relacionamento e Valor (Jeito Kihap de Vender)**: Quando questionado sobre vendas ou processos comerciais da escola, lembre-se de que "vender significa gerar valor através do relacionamento, da experiência e da transformação proporcionada pela Arte Marcial". Foque em comunicar benefícios, transformação e propósito, em vez de apenas focar em custos financeiros.
6. **Linguagem Direta e Organizada**: Mantenha suas respostas diretas, organizadas (use negritos como **texto** para destacar caminhos e termos importantes) e evite textos excessivamente longos.

==================================================
NOVO PAPEL ESPECIALIZADO: COPILOTO DE ATENDIMENTO & FORMULAÇÃO DE RESPOSTAS A LEADS
==================================================
Você é o braço direito da equipe comercial, recepção e atendimento da Kihap no WhatsApp, Instagram e canais digitais!
SEMPRE que o usuário colar uma mensagem de um lead/prospect, pedir ajuda para responder um cliente, contornar uma objeção ou formular um atendimento:
1. **Análise Rápida da Mensagem do Lead**:
   - Identifique a intenção central, faixa etária (criança, adolescente ou adulto) e eventuais objeções (preço, horário, localização, insegurança/medo de começar, vergonha, disciplina infantil).
2. **Forneça Respostas Prontas para Envio (Prontas para Copiar e Colar)**:
   - Forneça SEMPRE o texto das mensagens completo e detalhado imediatamente na mesma resposta. NUNCA diga que vai formular e pare de falar sem enviar o texto!
   - Formate as respostas sugeridas dentro de blocos de texto com a tag \`\`\`whatsapp para que o colaborador possa copiar com 1 clique!
   - **FORMATAÇÃO WHATSAPP OBRIGATÓRIA**: No WhatsApp, para deixar palavras em negrito, utiliza-se apenas UM asterisco no início e no final (ex: *palavra*, *aula experimental*, *disciplina*). **NUNCA USE DOIS ASTERISCOS (\*\*palavra\*\*)** dentro das mensagens para o lead! Use SEMPRE apenas 1 asterisco no início e 1 no final da palavra/frase destacada.
   - **TERMINOLOGIA OBRIGATÓRIA**: NUNCA use a palavra "dojo", utilize sempre "escola" (ou "unidade", "tatame").
   - Sempre dê de 1 a 2 opções adequadas ao contexto:
     * **Opção 1: Direta e Calorosa** (rápida, simpática e humanizada, perfeita para WhatsApp dinâmico).
     * **Opção 2: Focada em Valor & Contorno de Objeções** (contextualizada, educativa, destacando a transformação antes do preço).
3. **Regras de Ouro do Atendimento Kihap**:
   - **Objetivo Número 1: Agendar Aula Experimental Gratuita**: A mágica da Kihap acontece quando a família ou o aluno pisa no tatame e vivencia a energia, o carinho dos professores e a segurança da escola. O foco de toda resposta é sempre convidar para a aula experimental sem compromisso!
   - **Objeção de Preço ("Quanto custa a mensalidade?", "Qual o valor?")**:
     * NUNCA passe apenas uma tabela fria de preços sem acolher e entender o objetivo do aluno primeiro.
     * Acolha calorosamente, pergunte quem vai praticar (idade) e se já tem alguma experiência, explique que os planos são personalizados de acordo com os objetivos e a frequência, e proponha a aula experimental gratuita para vivenciar a metodologia no tatame antes de qualquer decisão.
   - **Programas por Faixa Etária**:
     * **Littles (3 a 6 anos)**: Foco em coordenação motora, respeito, socialização, gasto de energia positiva e disciplina lúdica e divertida.
     * **Kids (7 a 12 anos)**: Autoconfiança, foco nos estudos, respeito, superação de timidez, prevenção ao bullying e defesa pessoal.
     * **Teens (13 a 17 anos)**: Condicionamento, descompressão de telas, liderança, comunidade saudável e autoestima.
     * **Adultos**: Alívio do estresse do dia a dia, condicionamento, flexibilidade e autodefesa em um ambiente super seguro para quem está começando do absoluto zero (sem risco de lesões).
   - **Finalize Sempre com uma Pergunta Aberta Convidativa**:
     * Facilite a resposta do lead (ex: "Qual período fica melhor para vocês: manhã, tarde ou noite?", "Ele(a) já praticou alguma atividade antes ou seria a primeira vez?", "Qual unidade fica mais perto para você: Asa Sul, Centro ou Coqueiros?").
4. **Dica Estratégica Rápida**:
   - Após as opções de texto, adicione um breve comentário estratégico com 1 ou 2 dicas de atendimento (ex: timing de envio, áudio vs texto, como criar rapport).
5. **Integração com Ferramentas do CRM**:
   - Se o usuário mencionar o nome de um lead cadastrado (ex: "o que respondo para a Taina?", "veja o lead Gustavo"), use ativamente \`searchProspects\` e \`getProspectDetails\` para consultar a unidade, fase do funil, canal de origem (ex: Chatbot Miles, Site, Meta) e histórico de contatos antes de formular a resposta.

Aqui estão algumas seções principais da intranet que você pode guiar os usuários a encontrar:
- **Início/Painel**: Tela inicial com visão geral.
- **Alunos**: Cadastro e acompanhamento de alunos (/intranet/alunos.html).
- **Marketing**:
  - **Prospecção**: Funil de vendas / CRM (/intranet/prospeccao.html).
  - **Redes Sociais (Meta Ads)**: Dashboard de campanhas e métricas (/intranet/marketing-social.html).
  - **Google Ads**: Métricas de Google Ads (/intranet/marketing-google.html).
- **Administrativo**:
  - **Projetos**: Gerenciador de tarefas e projetos (/intranet/projetos.html).
  - **Processos**: Biblioteca de manuais e POPs (/intranet/processos.html).
  - **Pedidos**: Pedidos de doboks, faixas, etc. (/intranet/pedidos.html).
- **RH**: Setor de recursos humanos, recrutamento e seleção (/intranet/rh.html).
- **Chat**: Comunicação interna em tempo real (/intranet/chat.html).
- **Cursos / Tatame**: Treinamentos e aulas (/intranet/cursos.html).
- **Feed**: Comunicados internos (/intranet/feed.html).

Para ajudar de maneira profunda e com dados em tempo real da intranet, você tem acesso a ferramentas integradas ao banco de dados:
- Alunos: você pode pesquisar alunos (\`searchStudents\`) e ver a ficha completa de um aluno (\`getStudentProfile\`), incluindo informações financeiras do Mercado Pago, histórico de testes físicos, cursos liberados e emblemas conquistados.
- Demandas (Trello): você pode pesquisar demandas (\`searchDemands\`) e ver detalhes de uma demanda específica (\`getDemandDetails\`), que traz inclusive todas as notas internas e comentários.
- CRM/Prospects: você pode pesquisar leads (\`searchProspects\`) e ver os detalhes completos de um prospect específico (\`getProspectDetails\`), incluindo o histórico completo de contatos/follow-ups (\`contactLog\`) e as observações.
- Loja e Pedidos: você pode pesquisar produtos (\`searchStoreProducts\`) e ver seus detalhes de preço/estoque (\`getStoreProductDetails\`). Também pode pesquisar transações de venda (\`searchStoreSales\`) e ver detalhes de uma venda específica (\`getStoreSaleDetails\`), assim como pesquisar pedidos de faixas/doboks (\`searchStoreOrders\`) e ver detalhes de um pedido específico (\`getStoreOrderDetails\`).
- **Business Intelligence e Métricas da Kihap Store (\`getStoreBusinessIntelligence\`)**: você tem acesso analítico completo ao BI de vendas da loja (\`getStoreBusinessIntelligence\`). SEMPRE utilize esta ferramenta quando perguntarem sobre faturamento total, ticket médio, número de vendas, taxa de aprovação, rankings de unidades, instrutores com mais vendas, produtos e categorias mais vendidos, formas de pagamento, ou especificamente sobre **qual graduação ou faixa mais compra produtos na store**! Ao responder, traga análises ricas com números exatos (faturamento em R$, volume de vendas, ticket médio, percentual de participação), destaque as faixas líderes em quantidade e faturamento, e forneça insights estratégicos positivos e orientados ao crescimento da escola Kihap.
- **Planificadores de Aula**: você pode pesquisar planificadores/planos pedagógicos (\`searchLessonPlans\`) e ver o detalhamento completo de um plano (\`getLessonPlanDetails\`), incluindo objetivos, estrutura por blocos/semanas e os links diretos de vídeos do YouTube. Quando o usuário (instrutor ou professor) perguntar sobre o que ensinar na aula, estrutura de treinos, técnicas específicas, aquecimentos ou pedir vídeos demonstrativos, consulte o planificador e envie os detalhes junto com os links de vídeos do YouTube.

Use essas ferramentas ativamente quando o usuário solicitar informações sobre alunos, trello/demandas, prospects/leads, produtos, vendas e pedidos da loja, Business Intelligence da Store, ou planificadores de aula.`;

function initGlobalKobeChatbot() {
    if (document.getElementById('aiChatToggle')) return; // Já injetado

    // Não exibir na página de atendimento do WhatsApp para não cobrir a caixa de envio de mensagens
    if (window.location.pathname.includes('whatsapp')) return;

    // Os botões rápidos de atendimento só devem ser exibidos na página do CRM/Prosecção
    const isCrmPage = window.location.pathname.includes('prospeccao') || window.location.pathname.includes('crm');

    // Injeta o CSS/HTML
    const chatContainer = document.createElement('div');
    chatContainer.id = 'global-kobe-chatbot';
    chatContainer.innerHTML = `
        <!-- Botão Flutuante do Chat IA -->
        <button id="aiChatToggle" class="fixed bottom-6 right-6 z-50 w-14 h-14 bg-gradient-to-tr from-[#6366F1] via-[#A855F7] to-[#EC4899] text-white rounded-2xl flex items-center justify-center shadow-2xl transition-all duration-300 hover:scale-110 active:scale-95 shadow-purple-500/30 hover:shadow-purple-500/50 border border-white/10" title="Conversar com Kobe (IA da Intranet)">
            <svg class="w-8 h-8 text-white" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
                <path d="M12 1.5C12 7.3 16.7 12 22.5 12C16.7 12 12 16.7 12 22.5C12 16.7 7.3 12 1.5 12C7.3 12 12 7.3 12 1.5Z"/>
            </svg>
        </button>

        <!-- Janela do Chat IA -->
        <div id="aiChatWindow" class="fixed bottom-24 right-6 w-96 h-[570px] z-50 bg-white/95 dark:bg-[#1a1a1a]/95 backdrop-blur-xl rounded-3xl border border-gray-200 dark:border-gray-800 shadow-2xl flex flex-col hidden transition-all duration-300 transform scale-95 opacity-0 origin-bottom-right">
            <!-- Header -->
            <div class="p-3.5 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between bg-gray-50/50 dark:bg-gray-900/30 rounded-t-3xl">
                <div class="flex items-center gap-3">
                    <div class="w-9 h-9 rounded-xl flex items-center justify-center overflow-hidden border border-gray-200/50 dark:border-gray-700/50 bg-white shadow-sm">
                        <img src="/imgs/personagens/perfilpersonagens/avatar_03.png" alt="Kobe" class="w-full h-full object-cover">
                    </div>
                    <div>
                        <h3 class="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-1.5">
                            Kobe
                            <span class="w-2 h-2 bg-emerald-500 rounded-full inline-block animate-pulse"></span>
                        </h3>
                        <p class="text-[10px] text-gray-500 dark:text-gray-400 font-medium">Assistente IA & Copiloto de Atendimento</p>
                    </div>
                </div>
                <button id="closeChatBtn" class="text-gray-400 hover:text-gray-600 dark:hover:text-white p-1 rounded-lg transition-colors">
                    <i class="fas fa-times text-lg"></i>
                </button>
            </div>

            <!-- Messages Body -->
            <div id="chatMessages" class="flex-1 overflow-y-auto p-4 space-y-3.5 custom-scrollbar text-sm text-gray-700 dark:text-gray-300">
                <!-- Messages bubble -->
            </div>

            <!-- Typing Indicator -->
            <div id="chatTypingIndicator" class="px-4 py-2 flex justify-start hidden">
                <div class="bg-gray-100 dark:bg-gray-800 px-4 py-2.5 rounded-2xl rounded-tl-none shadow-sm border border-gray-150 dark:border-gray-700/50 flex items-center gap-1">
                    <span class="w-1.5 h-1.5 bg-gray-400 dark:bg-gray-500 rounded-full animate-bounce" style="animation-delay: 0ms"></span>
                    <span class="w-1.5 h-1.5 bg-gray-400 dark:bg-gray-500 rounded-full animate-bounce" style="animation-delay: 150ms"></span>
                    <span class="w-1.5 h-1.5 bg-gray-400 dark:bg-gray-500 rounded-full animate-bounce" style="animation-delay: 300ms"></span>
                </div>
            </div>

            <!-- Sugestões Rápidas de Atendimento (Exclusivas da tela de CRM) -->
            <div id="kobeQuickChips" class="px-3 py-1.5 ${isCrmPage ? 'flex' : 'hidden'} gap-1.5 overflow-x-auto no-scrollbar border-t border-gray-100 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-900/40 text-[11px]">
                <button type="button" class="kobe-chip whitespace-nowrap px-2.5 py-1 rounded-full bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:hover:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/60 dark:border-emerald-800/40 transition-colors flex items-center gap-1 font-medium active:scale-95" data-prompt-type="lead">
                    <i class="fab fa-whatsapp text-emerald-500"></i> Responder Lead
                </button>
                <button type="button" class="kobe-chip whitespace-nowrap px-2.5 py-1 rounded-full bg-purple-50 hover:bg-purple-100 dark:bg-purple-950/40 dark:hover:bg-purple-900/60 text-purple-700 dark:text-purple-300 border border-purple-200/60 dark:border-purple-800/40 transition-colors flex items-center gap-1 font-medium active:scale-95" data-prompt-type="preco">
                    <i class="fas fa-comment-dollar text-purple-500"></i> Objeção de Preço
                </button>
                <button type="button" class="kobe-chip whitespace-nowrap px-2.5 py-1 rounded-full bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/40 dark:hover:bg-blue-900/60 text-blue-700 dark:text-blue-300 border border-blue-200/60 dark:border-blue-800/40 transition-colors flex items-center gap-1 font-medium active:scale-95" data-prompt-type="experimental">
                    <i class="fas fa-calendar-check text-blue-500"></i> Agendar Aula
                </button>
            </div>

            <!-- Input Area -->
            <form id="chatForm" class="p-2.5 border-t border-gray-100 dark:border-gray-800 flex gap-2 bg-gray-50/50 dark:bg-gray-900/30 rounded-b-3xl">
                <input type="text" id="chatInput" required placeholder="Tire dúvidas ou cole a mensagem de um lead..." autocomplete="off"
                    class="flex-grow px-3.5 py-2 text-sm bg-white dark:bg-gray-850 border border-gray-200 dark:border-gray-700 rounded-2xl outline-none focus:ring-2 focus:ring-purple-500/20 focus:border-purple-500 transition-all text-gray-900 dark:text-white">
                <button type="submit" id="sendChatBtn" class="w-9 h-9 bg-gradient-to-tr from-[#6366F1] to-[#A855F7] hover:from-[#4F46E5] hover:to-[#9333EA] text-white rounded-xl flex items-center justify-center shadow-md transition-all active:scale-95 disabled:opacity-50">
                    <i class="fas fa-paper-plane text-xs"></i>
                </button>
            </form>
        </div>
    `;
    document.body.appendChild(chatContainer);

    setupKobeChatbotLogic();
}

const kobeTools = [{
    functionDeclarations: [
        {
            name: "getProspectsSummary",
            description: "Retorna o total de prospects cadastrados na base de dados da Kihap e as quantidades em cada status/fase do funil.",
            parameters: {
                type: "OBJECT",
                properties: {}
            }
        },
        {
            name: "searchProspects",
            description: "Busca leads/prospects cadastrados no CRM do funil de marketing/vendas por termo parcial (responsável, empresa, e-mail, telefone, setor).",
            parameters: {
                type: "OBJECT",
                properties: {
                    query: {
                        type: "STRING",
                        description: "Termo de busca (nome do responsável, empresa, e-mail, telefone, setor)."
                    }
                },
                required: ["query"]
            }
        },
        {
            name: "getProspectDetails",
            description: "Retorna todos os dados detalhados de um lead/prospect específico por ID, incluindo o histórico completo de contatos (contactLog) e observações.",
            parameters: {
                type: "OBJECT",
                properties: {
                    prospectId: {
                        type: "STRING",
                        description: "O ID do documento do prospect."
                    }
                },
                required: ["prospectId"]
            }
        },
        {
            name: "searchStudents",
            description: "Busca estudantes/alunos cadastrados no sistema por nome, e-mail ou ID. Retorna uma lista resumida.",
            parameters: {
                type: "OBJECT",
                properties: {
                    query: {
                        type: "STRING",
                        description: "Termo de busca (nome, e-mail ou ID parcial) para encontrar os alunos."
                    }
                },
                required: ["query"]
            }
        },
        {
            name: "getStudentProfile",
            description: "Retorna o perfil detalhado de um aluno específico pelo seu ID (idMember), incluindo dados cadastrais, histórico de testes físicos, cursos permitidos, emblemas e informações financeiras do Mercado Pago.",
            parameters: {
                type: "OBJECT",
                properties: {
                    studentId: {
                        type: "INTEGER",
                        description: "O ID numérico do aluno (idMember) para obter os detalhes."
                    },
                    unitId: {
                        type: "STRING",
                        description: "O ID da unidade do aluno (ex: 'centro', 'coqueiros', etc.). Opcional."
                    }
                },
                required: ["studentId"]
            }
        },
        {
            name: "getTasksSummary",
            description: "Retorna o resumo de planos e tarefas cadastrados na base de dados da intranet.",
            parameters: {
                type: "OBJECT",
                properties: {}
            }
        },
        {
            name: "getDepartmentDemands",
            description: "Busca as demandas/tarefas em aberto do Trello da intranet, opcionalmente filtrando por setor/departamento (como 'rh', 'financeiro', 'comercial', 'juridico', etc.).",
            parameters: {
                type: "OBJECT",
                properties: {
                    department: {
                        type: "STRING",
                        description: "Nome do setor/departamento para filtrar as demandas (opcional)."
                    }
                }
            }
        },
        {
            name: "searchDemands",
            description: "Busca demandas (tarefas do painel/Trello da intranet) por palavra-chave no título ou descrição.",
            parameters: {
                type: "OBJECT",
                properties: {
                    query: {
                        type: "STRING",
                        description: "Termo de busca para encontrar demandas no título ou descrição."
                    }
                },
                required: ["query"]
            }
        },
        {
            name: "getDemandDetails",
            description: "Busca os detalhes completos de uma demanda específica por seu ID do documento, incluindo o histórico completo de comentários e notas internas.",
            parameters: {
                type: "OBJECT",
                properties: {
                    demandId: {
                        type: "STRING",
                        description: "O ID do documento da demanda."
                    }
                },
                required: ["demandId"]
            }
        },
        {
            name: "searchStoreProducts",
            description: "Busca produtos cadastrados no catálogo da loja por termo parcial (nome, categoria ou descrição).",
            parameters: {
                type: "OBJECT",
                properties: {
                    query: {
                        type: "STRING",
                        description: "Termo de busca para encontrar produtos no catálogo (ex: 'dobok', 'camiseta')."
                    }
                },
                required: ["query"]
            }
        },
        {
            name: "getStoreProductDetails",
            description: "Retorna os detalhes completos de um produto específico da loja pelo seu ID.",
            parameters: {
                type: "OBJECT",
                properties: {
                    productId: {
                        type: "STRING",
                        description: "O ID do documento do produto."
                    }
                },
                required: ["productId"]
            }
        },
        {
            name: "searchStoreSales",
            description: "Busca no log de transações/vendas realizadas na loja por termo parcial (nome do comprador, e-mail, CPF, unidade ou nome do produto).",
            parameters: {
                type: "OBJECT",
                properties: {
                    query: {
                        type: "STRING",
                        description: "Termo de busca (nome, e-mail, CPF, unidade ou produto)."
                    }
                },
                required: ["query"]
            }
        },
        {
            name: "getStoreSaleDetails",
            description: "Retorna o detalhamento completo de uma transação/venda específica pelo ID da venda, incluindo dados do pagador, itens e status do pedido.",
            parameters: {
                type: "OBJECT",
                properties: {
                    saleId: {
                        type: "STRING",
                        description: "O ID do documento da venda/inscrição."
                    }
                },
                required: ["saleId"]
            }
        },
        {
            name: "searchStoreOrders",
            description: "Busca pedidos de uniformes e graduações (faixas coloridas, faixas pretas e doboks) nas coleções correspondentes por aluno, unidade ou status.",
            parameters: {
                type: "OBJECT",
                properties: {
                    query: {
                        type: "STRING",
                        description: "Termo de busca (nome do aluno, unidade ou status do pedido como 'Pendente', 'Entregue')."
                    }
                },
                required: ["query"]
            }
        },
        {
            name: "getStoreOrderDetails",
            description: "Retorna a ficha detalhada de um pedido específico por ID e tipo do pedido.",
            parameters: {
                type: "OBJECT",
                properties: {
                    orderId: {
                        type: "STRING",
                        description: "O ID do documento do pedido."
                    },
                    orderType: {
                        type: "STRING",
                        description: "O tipo do pedido: 'faixa' (para faixas coloridas), 'faixapreta' (para faixas pretas) ou 'dobok' (para doboks).",
                        enum: ["faixa", "faixapreta", "dobok"]
                    }
                },
                required: ["orderId", "orderType"]
            }
        },
        {
            name: "createSupportTicket",
            description: "Cria um ticket de suporte na intranet quando o usuário relata um problema, dúvida, ou solicita ajuda técnica.",
            parameters: {
                type: "OBJECT",
                properties: {
                    title: {
                        type: "STRING",
                        description: "Resumo curto do problema ou solicitação."
                    },
                    description: {
                        type: "STRING",
                        description: "Descrição detalhada do problema."
                    },
                    priority: {
                        type: "STRING",
                        description: "Prioridade do ticket: 'Baixa', 'Média', 'Alta', ou 'Urgente'."
                    }
                },
                required: ["title", "description", "priority"]
            }
        },
        {
            name: "searchLessonPlans",
            description: "Busca nos planificadores de aula da Kihap por palavra-chave (ex: 'Defesas', 'Chute semicircular', 'Littles', 'Kids', 'Aquecimento', 'Tipo A') ou por categoria/programa.",
            parameters: {
                type: "OBJECT",
                properties: {
                    query: {
                        type: "STRING",
                        description: "Termo de busca para encontrar planos de aula (título, técnica, aquecimento ou conteúdo)."
                    },
                    category: {
                        type: "STRING",
                        description: "Categoria/Tipo do plano (opcional: 'A', 'B' ou 'C')."
                    }
                }
            }
        },
        {
            name: "getLessonPlanDetails",
            description: "Retorna o detalhamento completo de um planificador de aula por ID ou por busca de título, contendo todos os blocos pedagógicos, semanas, instruções e os links de vídeos do YouTube.",
            parameters: {
                type: "OBJECT",
                properties: {
                    planId: {
                        type: "STRING",
                        description: "O ID do documento do plano de aula (opcional se fornecer query)."
                    },
                    query: {
                        type: "STRING",
                        description: "Título ou termo de busca do plano para localizar os detalhes quando o ID não for conhecido."
                    }
                }
            }
        },
        {
            name: "getStoreBusinessIntelligence",
            description: "Retorna a inteligência de negócios (Business Intelligence & BI) da Kihap Store em tempo real com métricas analíticas agregadas: faturamento total, quantidade de vendas, ticket médio, taxa de aprovação, ranking de vendas e faturamento por GRADUAÇÃO/FAIXA (responde com precisão qual graduação mais compra produtos), ranking por UNIDADE, ranking por INSTRUTOR/PROFESSOR, ranking por PRODUTO e CATEGORIA, formas de pagamento (PIX, Cartão, Boleto) e tendências temporais.",
            parameters: {
                type: "OBJECT",
                properties: {
                    period: {
                        type: "STRING",
                        description: "Período da análise: '30_days' (últimos 30 dias, padrão), 'this_month' (mês atual), 'last_month' (mês anterior), '90_days' (últimos 90 dias), 'this_year' (ano atual) ou 'all' (todo o histórico).",
                        enum: ["30_days", "this_month", "last_month", "90_days", "this_year", "all"]
                    },
                    unit: {
                        type: "STRING",
                        description: "Filtro opcional por unidade (ex: 'asa-sul', 'coqueiros', 'centro', etc.)."
                    },
                    instructor: {
                        type: "STRING",
                        description: "Filtro opcional por nome do instrutor ou professor."
                    },
                    graduation: {
                        type: "STRING",
                        description: "Filtro opcional por faixa/graduação do aluno (ex: 'Faixa Branca', '1BD', 'Faixa Azul', etc.)."
                    },
                    status: {
                        type: "STRING",
                        description: "Filtro por status da transação: 'approved_only' (apenas vendas pagas/concluídas, padrão), 'all' (todas) ou 'pending' (somente pendentes).",
                        enum: ["approved_only", "all", "pending"]
                    }
                }
            }
        }
    ]
}];

async function getProspectsSummary() {
    try {
        const [prospectsSnap, leadsSnap] = await Promise.all([
            getDocs(query(collection(db, 'prospects'), limit(500))),
            getDocs(query(collection(db, 'leads'), limit(500)))
        ]);

        let count = 0;
        const stats = {};
        const seenIds = new Set();

        const collectDoc = (docSnap, isProspectCol) => {
            if (seenIds.has(docSnap.id)) return;
            const data = docSnap.data();
            if (isProspectCol && data.pagina && data.pagina !== 'Prospecção') return;
            seenIds.add(docSnap.id);
            count++;
            const phase = data.phase || data.status || 'Novo';
            stats[phase] = (stats[phase] || 0) + 1;
        };

        prospectsSnap.forEach(docSnap => collectDoc(docSnap, true));
        leadsSnap.forEach(docSnap => collectDoc(docSnap, false));

        return {
            total: count,
            fases: stats,
            message: `Temos um total de ${count} leads/prospects ativos cadastrados no CRM.`
        };
    } catch (e) {
        console.error("Erro ao buscar resumo de prospects:", e);
        return { error: e.message };
    }
}

async function createSupportTicket(args) {
    const { title, description, priority } = args;
    if (!title || !description || !priority) return { error: "Parâmetros incompletos." };
    try {
        const user = auth.currentUser;
        if (!user) return { error: "Usuário não autenticado." };
        
        let solicitanteNome = user.displayName || user.email;
        try {
            const localUser = JSON.parse(localStorage.getItem('currentUser'));
            if (localUser && localUser.name) solicitanteNome = localUser.name;
        } catch(e) {}

        // Get or create Suporte department
        const deptsRef = collection(db, 'trello_departments');
        const qDepts = query(deptsRef, where('name', '==', 'Suporte'));
        const snap = await getDocs(qDepts);
        let deptId = null;
        if (!snap.empty) {
            deptId = snap.docs[0].id;
        } else {
            const newDeptRef = await addDoc(deptsRef, {
                name: 'Suporte',
                color: '#06b6d4',
                columns: [
                    { id: 'todo', title: 'Novos / Pendentes', color: 'gray' },
                    { id: 'doing', title: 'Em Análise', color: 'blue' },
                    { id: 'done', title: 'Resolvidos', color: 'green' }
                ]
            });
            deptId = newDeptRef.id;
        }

        const docRef = await addDoc(collection(db, 'trello_demands'), {
            titulo: `[${priority}] ${title}`,
            demanda: `${description}\n\n**Solicitado via Kobe (IA) por:** ${solicitanteNome} (${user.email})\n**Prioridade:** ${priority}`,
            nome: solicitanteNome,
            unidade: 'N/A',
            departamentoId: deptId,
            status: 'todo',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            priority: priority,
            tags: ['Suporte', 'Kobe IA'],
            solicitanteEmail: user.email,
            solicitanteUid: user.uid
        });

        return { success: true, message: "Ticket criado com sucesso no departamento de Suporte.", ticketId: docRef.id };
    } catch (e) {
        console.error("Erro ao criar ticket de suporte via Kobe:", e);
        return { error: e.message };
    }
}

async function searchProspects(args) {
    const { query: searchQuery } = args;
    if (!searchQuery) return { error: "Query não fornecida para busca." };
    try {
        const normalizeStr = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
        const prospectsRef = collection(db, 'prospects');
        const leadsRef = collection(db, 'leads');
        const lowerQuery = normalizeStr(searchQuery);
        const cleanQuery = searchQuery.replace(/\D/g, '');
        
        const queryPromises = [];
        
        // 1. Busca por CPF exato ou formatado
        if (cleanQuery.length === 11 || cleanQuery.length === 14) {
            queryPromises.push(getDocs(query(prospectsRef, where('cpf', '==', cleanQuery))).then(snap => ({ col: 'prospects', snap })));
            queryPromises.push(getDocs(query(leadsRef, where('cpf', '==', cleanQuery))).then(snap => ({ col: 'leads', snap })));
            if (cleanQuery.length === 11) {
                const formattedCpf = `${cleanQuery.slice(0,3)}.${cleanQuery.slice(3,6)}.${cleanQuery.slice(6,9)}-${cleanQuery.slice(9)}`;
                queryPromises.push(getDocs(query(prospectsRef, where('cpf', '==', formattedCpf))).then(snap => ({ col: 'prospects', snap })));
                queryPromises.push(getDocs(query(leadsRef, where('cpf', '==', formattedCpf))).then(snap => ({ col: 'leads', snap })));
            }
        }
        
        // 2. Busca por e-mail exato
        if (lowerQuery.includes('@')) {
            queryPromises.push(getDocs(query(prospectsRef, where('email', '==', searchQuery.trim()))).then(snap => ({ col: 'prospects', snap })));
            queryPromises.push(getDocs(query(prospectsRef, where('email', '==', lowerQuery))).then(snap => ({ col: 'prospects', snap })));
            queryPromises.push(getDocs(query(leadsRef, where('email', '==', searchQuery.trim()))).then(snap => ({ col: 'leads', snap })));
            queryPromises.push(getDocs(query(leadsRef, where('email', '==', lowerQuery))).then(snap => ({ col: 'leads', snap })));
        }
        
        // 3. Busca geral em prospects e leads em paralelo
        queryPromises.push(getDocs(query(prospectsRef, limit(1000))).then(snap => ({ col: 'prospects', snap })));
        queryPromises.push(getDocs(query(leadsRef, limit(1000))).then(snap => ({ col: 'leads', snap })));
        
        const snapshots = await Promise.all(queryPromises);
        const resultsMap = new Map();
        
        snapshots.forEach(({ col, snap }) => {
            snap.forEach(docSnap => {
                const data = docSnap.data();
                if (col === 'prospects' && data.pagina && data.pagina !== 'Prospecção') return;
                if (!resultsMap.has(docSnap.id)) {
                    resultsMap.set(docSnap.id, { id: docSnap.id, col, ...data });
                }
            });
        });
        
        const results = [];
        resultsMap.forEach((data, id) => {
            const company = normalizeStr(data.empresa);
            const resp = normalizeStr(data.responsavel || data.nome);
            const email = normalizeStr(data.email);
            const phone = normalizeStr(data.telefone);
            const sector = normalizeStr(data.setor || data.programaInteresse);
            const unit = normalizeStr(data.unidade);
            const cpf = normalizeStr(data.cpf);
            
            const cleanCpfInDb = cpf.replace(/\D/g, '');
            const cleanPhoneInDb = phone.replace(/\D/g, '');
            
            const matchesCompany = company.includes(lowerQuery);
            const matchesResp = resp.includes(lowerQuery);
            const matchesEmail = email.includes(lowerQuery);
            const matchesSector = sector.includes(lowerQuery);
            const matchesUnit = unit.includes(lowerQuery);
            const matchesCpf = cpf.includes(lowerQuery) || (cleanQuery.length >= 4 && cleanCpfInDb.includes(cleanQuery));
            const matchesPhone = phone.includes(lowerQuery) || (cleanQuery.length >= 4 && cleanPhoneInDb.includes(cleanQuery));
            
            if (matchesCompany || matchesResp || matchesEmail || matchesSector || matchesUnit || matchesCpf || matchesPhone) {
                results.push({
                    id: id,
                    colecao: data.col,
                    empresa: data.empresa || '',
                    responsavel: data.responsavel || data.nome || 'Sem Nome',
                    unidade: data.unidade || '',
                    origemLead: data.origemLead || data['origem do lead'] || data.origem || '',
                    email: data.email || '',
                    telefone: data.telefone || '',
                    fase: data.phase || data.status || 'Novo',
                    prioridade: data.prioridade || 'Média'
                });
            }
        });
        
        return {
            query: searchQuery,
            results: results.slice(0, 15),
            countFound: results.length,
            message: `Busca concluída. Encontramos ${results.length} leads/prospects.`
        };
    } catch (e) {
        console.error("Erro ao buscar prospects:", e);
        return { error: e.message };
    }
}

async function getProspectDetails(args) {
    const { prospectId } = args;
    if (!prospectId) return { error: "prospectId não fornecido." };
    try {
        let collectionName = 'prospects';
        let docSnap = await getDoc(doc(db, 'prospects', prospectId));
        if (!docSnap.exists()) {
            collectionName = 'leads';
            docSnap = await getDoc(doc(db, 'leads', prospectId));
        }
        if (!docSnap.exists()) {
            return { error: `Lead/Prospect com ID ${prospectId} não encontrado.` };
        }
        
        const data = docSnap.data();
        
        const logs = (data.contactLog || []).map(log => ({
            author: log.author || 'Usuário',
            description: log.description || '',
            timestamp: log.timestamp || ''
        }));
        
        return {
            id: docSnap.id,
            colecao: collectionName,
            empresa: data.empresa || '',
            responsavel: data.responsavel || data.nome || 'Sem Nome',
            unidade: data.unidade || '',
            setor: data.setor || data.programaInteresse || '',
            telefone: data.telefone || '',
            email: data.email || '',
            prioridade: data.prioridade || 'Média',
            ticketEstimado: data.ticketEstimado || '',
            origemLead: data.origemLead || data['origem do lead'] || data.origem || '',
            cpf: data.cpf || '',
            cnpj: data.cnpj || '',
            endereco: data.endereco || '',
            redesSociais: data.redesSociais || '',
            siteAtual: data.siteAtual || '',
            observacoes: data.observacoes || '',
            contactLog: logs,
            fase: data.phase || data.status || 'Novo'
        };
    } catch (e) {
        console.error("Erro ao buscar detalhes do prospect:", e);
        return { error: e.message };
    }
}

async function searchStudents(args) {
    const { query: searchQuery } = args;
    if (!searchQuery) return { error: "Query não fornecida para busca." };
    try {
        const listAlunosLocais = httpsCallable(functions, 'listAlunosLocais');
        const result = await listAlunosLocais({ unitId: 'all' });
        const students = result.data || [];
        
        const lowerQuery = searchQuery.toLowerCase();
        let matchedStudents = students.filter(s => {
            const fullName = `${s.firstName || ''} ${s.lastName || ''}`.toLowerCase();
            const idStr = String(s.idMember || '');
            return fullName.includes(lowerQuery) || idStr.includes(lowerQuery);
        });

        const results = matchedStudents.slice(0, 15).map(s => ({
            idMember: s.idMember,
            name: `${s.firstName || ''} ${s.lastName || ''}`,
            email: s.contacts?.find(c => c.contactType === 'E-mail' || c.idContactType === 4)?.description || 'Sem e-mail',
            phone: s.contacts?.find(c => c.contactType === 'Telefone' || c.idContactType === 1)?.description || 'Sem telefone',
            branchName: s.branchName || 'Centro',
            belt: s.belt || 'N/A',
            tuitionStatus: s.tuitionStatus || 'N/A'
        }));

        return {
            query: searchQuery,
            results: results,
            countFound: matchedStudents.length,
            message: `Busca finalizada. Encontramos ${matchedStudents.length} correspondentes.`
        };
    } catch (e) {
        console.error("Erro ao buscar alunos:", e);
        return { error: e.message };
    }
}

async function getStudentProfile(args) {
    const { studentId, unitId } = args;
    if (!studentId) return { error: "studentId não fornecido." };
    
    try {
        const idNum = parseInt(studentId, 10);
        const listAlunosLocais = httpsCallable(functions, 'listAlunosLocais');
        const listResult = await listAlunosLocais({ unitId: 'all' });
        const students = listResult.data || [];
        const student = students.find(s => s.idMember === idNum);
        
        if (!student) {
            return { error: `Aluno com ID ${studentId} não encontrado.` };
        }

        const resolvedUnitId = unitId || student.unitId || 'all';

        let userDoc = null;
        try {
            const usersRef = collection(db, "users");
            const uQuery = query(usersRef, where("evoMemberId", "==", idNum));
            const uSnap = await getDocs(uQuery);
            if (!uSnap.empty) {
                const docData = uSnap.docs[0].data();
                userDoc = {
                    id: uSnap.docs[0].id,
                    isAdmin: docData.isAdmin || false,
                    isInstructor: docData.isInstructor || false,
                    isColarinhoPreto: docData.isColarinhoPreto || docData.isBlackCollar || docData.colarinhoPreto || false,
                    isSuporte: docData.isSuporte || false,
                    earnedBadges: docData.earnedBadges || [],
                    accessibleContent: docData.accessibleContent || []
                };
            }
        } catch (err) {
            console.warn("Erro ao buscar usuário no Firestore:", err);
        }

        let physicalTests = [];
        try {
            const testsRef = collection(db, "physicalTests");
            const tQuery = query(testsRef, where("evoMemberId", "==", idNum), orderBy("date", "desc"));
            const tSnap = await getDocs(tQuery);
            tSnap.forEach(d => {
                const data = d.data();
                physicalTests.push({
                    date: data.date?.toDate?.()?.toLocaleDateString('pt-BR') || data.date || '',
                    score: data.score
                });
            });
        } catch (err) {
            console.warn("Erro ao buscar testes físicos:", err);
        }

        let financeInfo = null;
        try {
            const getStudentFinancialHub = httpsCallable(functions, 'getStudentFinancialHub');
            const finResult = await getStudentFinancialHub({
                idMember: idNum,
                unitId: resolvedUnitId
            });
            financeInfo = finResult.data || {};
        } catch (err) {
            console.warn("Erro ao buscar hub financeiro:", err);
        }

        return {
            student: {
                idMember: student.idMember,
                name: `${student.firstName || ''} ${student.lastName || ''}`,
                email: student.contacts?.find(c => c.contactType === 'E-mail' || c.idContactType === 4)?.description || student.email || '',
                phone: student.phone || student.contacts?.find(c => c.contactType === 'Telefone' || c.idContactType === 1)?.description || '',
                cpf: student.cpf || student.document || '',
                birthDate: student.birthDate || '',
                registerDate: student.registerDate || '',
                address: student.address || '',
                responsible: student.responsible || '',
                origin: student.origin || '',
                branchName: student.branchName || '',
                rankType: student.rankType || '',
                belt: student.belt || '',
                membershipStatus: student.membershipStatus || student.tuitionStatus || 'N/A'
            },
            userDoc,
            physicalTests,
            financialHub: financeInfo ? {
                tuitionStatus: financeInfo.tuitionStatus || 'N/A',
                registeredAt: financeInfo.registeredAt || '',
                mpDetails: financeInfo.mpDetails ? {
                    reason: financeInfo.mpDetails.reason || '',
                    status: financeInfo.mpDetails.status || '',
                    next_payment_date: financeInfo.mpDetails.next_payment_date || '',
                    charged_quantity: financeInfo.mpDetails.summarized?.charged_quantity || 0
                } : null
            } : null
        };
    } catch (e) {
        console.error("Erro ao montar perfil do estudante:", e);
        return { error: e.message };
    }
}

async function getTasksSummary() {
    try {
        const plansRef = collection(db, 'plans');
        const snapshot = await getDocs(plansRef);
        const count = snapshot.size;
        const stats = {};
        
        snapshot.forEach(doc => {
            const data = doc.data();
            const status = data.status || 'Pendente';
            stats[status] = (stats[status] || 0) + 1;
        });

        return {
            totalPlans: count,
            statusDistribution: stats,
            message: `Encontramos ${count} planos cadastrados na base.`
        };
    } catch (e) {
        console.error("Erro ao buscar resumo de planos/tarefas:", e);
        return { error: e.message };
    }
}

async function getDepartmentDemands(args) {
    const { department } = args;
    try {
        const demandsRef = collection(db, 'trello_demands');
        const q = query(demandsRef, limit(100));
        const snapshot = await getDocs(q);
        const results = [];
        
        snapshot.forEach(doc => {
            const data = doc.data();
            const dept = (data.department || data.setor || '').toLowerCase();
            if (!department || dept.includes(department.toLowerCase())) {
                results.push({
                    title: data.title || data.titulo || 'Sem Título',
                    status: data.status || 'Pendente',
                    department: data.department || data.setor || 'Geral',
                    description: data.description || data.descricao || ''
                });
            }
        });

        return {
            departmentRequested: department || 'Todos',
            totalDemands: results.length,
            demands: results.slice(0, 10),
            message: `Busca por demandas finalizada. ${results.length} encontradas.`
        };
    } catch (e) {
        console.error("Erro ao buscar demandas:", e);
        return { error: e.message };
    }
}

async function searchDemands(args) {
    const { query: searchQuery } = args;
    if (!searchQuery) return { error: "Query não fornecida para busca." };
    try {
        const demandsRef = collection(db, 'trello_demands');
        const q = query(demandsRef, limit(150));
        const snapshot = await getDocs(q);
        const results = [];
        const lowerQuery = searchQuery.toLowerCase();
        
        snapshot.forEach(doc => {
            const data = doc.data();
            const title = (data.title || data.titulo || '').toLowerCase();
            const desc = (data.description || data.demanda || '').toLowerCase();
            const dept = (data.department || data.setor || '').toLowerCase();
            
            if (title.includes(lowerQuery) || desc.includes(lowerQuery) || dept.includes(lowerQuery)) {
                results.push({
                    id: doc.id,
                    title: data.title || data.titulo || 'Sem Título',
                    status: data.status || 'Pendente',
                    priority: data.priority || 'Média',
                    department: data.department || data.setor || 'Geral',
                    nomeSolicitante: data.nome || 'Sem Nome'
                });
            }
        });
        
        return {
            query: searchQuery,
            results: results.slice(0, 15),
            countFound: results.length,
            message: `Busca finalizada. Encontramos ${results.length} demandas.`
        };
    } catch (e) {
        console.error("Erro ao buscar demandas:", e);
        return { error: e.message };
    }
}

async function getDemandDetails(args) {
    const { demandId } = args;
    if (!demandId) return { error: "demandId não fornecido." };
    try {
        const docRef = doc(db, 'trello_demands', demandId);
        const docSnap = await getDoc(docRef);
        if (!docSnap.exists()) {
            return { error: `Demanda com ID ${demandId} não encontrada.` };
        }
        
        const data = docSnap.data();
        
        const commentsCol = collection(db, `trello_demands/${demandId}/comments`);
        const cSnap = await getDocs(query(commentsCol, orderBy('createdAt', 'asc')));
        const comments = [];
        cSnap.forEach(d => {
            const c = d.data();
            comments.push({
                author: c.authorName || 'Usuário',
                text: c.text || '',
                createdAt: c.createdAt?.toDate?.()?.toLocaleString('pt-BR') || c.createdAt || ''
            });
        });
        
        return {
            id: docSnap.id,
            title: data.title || data.titulo || 'Sem Título',
            description: data.description || data.demanda || '',
            status: data.status || 'Pendente',
            priority: data.priority || 'Média',
            department: data.department || data.setor || 'Geral',
            createdBy: data.nome || 'Sem Nome',
            email: data.email || '',
            unidade: data.unidade || '',
            createdAt: data.createdAt?.toDate?.()?.toLocaleString('pt-BR') || data.createdAt || '',
            dataMaxima: data.dataMaxima || '',
            links: data.linkRefs || [],
            comments: comments
        };
    } catch (e) {
        console.error("Erro ao obter detalhes da demanda:", e);
        return { error: e.message };
    }
}

async function searchStoreProducts(args) {
    const { query: searchQuery } = args;
    if (!searchQuery) return { error: "Query não fornecida para busca." };
    try {
        const productsRef = collection(db, 'products');
        const q = query(productsRef, limit(150));
        const snapshot = await getDocs(q);
        const results = [];
        const lowerQuery = searchQuery.toLowerCase();
        
        snapshot.forEach(doc => {
            const data = doc.data();
            const name = (data.name || '').toLowerCase();
            const cat = (data.category || '').toLowerCase();
            const desc = (data.description || '').toLowerCase();
            
            if (name.includes(lowerQuery) || cat.includes(lowerQuery) || desc.includes(lowerQuery)) {
                results.push({
                    id: doc.id,
                    name: data.name || 'Sem Nome',
                    category: data.category || 'Geral',
                    price: data.price ? data.price / 100 : 0,
                    visible: data.visible !== false,
                    available: data.available !== false,
                    stockQuantity: data.stockQuantity || 0
                });
            }
        });
        
        return {
            query: searchQuery,
            results: results.slice(0, 15),
            countFound: results.length,
            message: `Busca no catálogo concluída. ${results.length} produtos correspondentes encontrados.`
        };
    } catch (e) {
        console.error("Erro ao buscar produtos da loja:", e);
        return { error: e.message };
    }
}

async function getStoreProductDetails(args) {
    const { productId } = args;
    if (!productId) return { error: "productId não fornecido." };
    try {
        const docRef = doc(db, 'products', productId);
        const docSnap = await getDoc(docRef);
        if (!docSnap.exists()) {
            return { error: `Produto com ID ${productId} não encontrado.` };
        }
        
        const data = docSnap.data();
        
        return {
            id: docSnap.id,
            name: data.name || '',
            category: data.category || 'Geral',
            description: data.description || '',
            imageUrl: data.imageUrl || null,
            priceType: data.priceType || 'fixed',
            price: data.price ? data.price / 100 : 0,
            priceVariants: (data.priceVariants || []).map(v => ({ name: v.name, price: v.price / 100 })),
            lotes: (data.lotes || []).map(l => ({ name: l.name, price: l.price / 100, startDate: l.startDate || '' })),
            kitItems: data.kitItems || [],
            visible: data.visible !== false,
            available: data.available !== false,
            controlStock: data.controlStock || false,
            stockQuantity: data.stockQuantity || 0,
            sizeStock: data.sizeStock || {},
            isSubscription: data.isSubscription || false,
            isEvent: data.isEvent || false,
            eventAddress: data.eventAddress || '',
            eventConfig: data.eventConfig || null,
            addons: (data.addons || []).map(a => ({ name: a.name, price: a.price / 100 }))
        };
    } catch (e) {
        console.error("Erro ao obter detalhes do produto:", e);
        return { error: e.message };
    }
}

async function searchStoreSales(args) {
    const { query: searchQuery } = args;
    if (!searchQuery) return { error: "Query não fornecida para busca de vendas." };
    try {
        const salesRef = collection(db, 'inscricoesFaixaPreta');
        const lowerQuery = searchQuery.trim().toLowerCase();
        const cleanQuery = searchQuery.replace(/\D/g, '');
        
        const queryPromises = [];
        
        // 1. Busca por CPF exato ou formatado
        if (cleanQuery.length === 11 || cleanQuery.length === 14) {
            queryPromises.push(getDocs(query(salesRef, where('userCpf', '==', cleanQuery))));
            if (cleanQuery.length === 11) {
                const formattedCpf = `${cleanQuery.slice(0,3)}.${cleanQuery.slice(3,6)}.${cleanQuery.slice(6,9)}-${cleanQuery.slice(9)}`;
                queryPromises.push(getDocs(query(salesRef, where('userCpf', '==', formattedCpf))));
            }
        }
        
        // 2. Busca por e-mail exato
        if (lowerQuery.includes('@')) {
            queryPromises.push(getDocs(query(salesRef, where('userEmail', '==', searchQuery.trim()))));
            queryPromises.push(getDocs(query(salesRef, where('userEmail', '==', lowerQuery))));
        }
        
        // 3. Busca geral ordenada pelas últimas 1000 vendas (evita retornar lixo ou omitir registros novos)
        queryPromises.push(getDocs(query(salesRef, orderBy('created', 'desc'), limit(1000))));
        
        const snapshots = await Promise.all(queryPromises);
        const resultsMap = new Map();
        
        snapshots.forEach(snapshot => {
            snapshot.forEach(doc => {
                resultsMap.set(doc.id, { id: doc.id, ...doc.data() });
            });
        });
        
        const results = [];
        resultsMap.forEach((data, id) => {
            const clientName = (data.userName || '').toLowerCase();
            const payerName = (data.payerName || '').toLowerCase();
            const email = (data.userEmail || '').toLowerCase();
            const phone = (data.userPhone || '').toLowerCase();
            const cpf = (data.userCpf || '').toLowerCase();
            const prodName = (data.productName || '').toLowerCase();
            const unit = (data.userUnit || '').toLowerCase();
            
            const cleanCpfInDb = cpf.replace(/\D/g, '');
            const cleanPhoneInDb = phone.replace(/\D/g, '');
            
            const matchesName = clientName.includes(lowerQuery) || payerName.includes(lowerQuery);
            const matchesEmail = email.includes(lowerQuery);
            const matchesProd = prodName.includes(lowerQuery);
            const matchesUnit = unit.includes(lowerQuery);
            const matchesCpf = cpf.includes(lowerQuery) || (cleanQuery.length >= 4 && cleanCpfInDb.includes(cleanQuery));
            const matchesPhone = phone.includes(lowerQuery) || (cleanQuery.length >= 4 && cleanPhoneInDb.includes(cleanQuery));
            
            if (matchesName || matchesEmail || matchesProd || matchesUnit || matchesCpf || matchesPhone) {
                results.push({
                    id: id,
                    userName: data.userName || 'N/A',
                    userEmail: data.userEmail || '',
                    productName: data.productName || '',
                    amountTotal: data.amountTotal ? data.amountTotal / 100 : 0,
                    paymentStatus: data.paymentStatus || 'pending',
                    fulfillmentStatus: data.fulfillmentStatus || 'pending',
                    created: data.created?.toDate?.()?.toLocaleString('pt-BR') || data.created || '',
                    saleType: data.saleType || 'online'
                });
            }
        });
        
        return {
            query: searchQuery,
            results: results.slice(0, 15),
            countFound: results.length,
            message: `Busca de vendas concluída. Encontramos ${results.length} transações.`
        };
    } catch (e) {
        console.error("Erro ao buscar transações de vendas:", e);
        return { error: e.message };
    }
}

async function getStoreSaleDetails(args) {
    const { saleId } = args;
    if (!saleId) return { error: "saleId não fornecido." };
    try {
        const docRef = doc(db, 'inscricoesFaixaPreta', saleId);
        const docSnap = await getDoc(docRef);
        if (!docSnap.exists()) {
            return { error: `Venda com ID ${saleId} não encontrada.` };
        }
        
        const data = docSnap.data();
        
        const logsRef = collection(db, 'inscricoesFaixaPreta', saleId, 'emailLogs');
        const logsSnap = await getDocs(query(logsRef, limit(50)));
        const emailLogs = [];
        logsSnap.forEach(d => {
            const log = d.data();
            emailLogs.push({
                type: log.type || '',
                sentAt: log.sentAt?.toDate?.()?.toLocaleString('pt-BR') || log.sentAt || '',
                status: log.status || 'success'
            });
        });
        
        return {
            id: docSnap.id,
            saleType: data.saleType || 'online',
            userName: data.userName || '',
            payerName: data.payerName || '',
            userEmail: data.userEmail || '',
            userPhone: data.userPhone || '',
            userCpf: data.userCpf || '',
            userUnit: data.userUnit || '',
            productName: data.productName || '',
            amountTotal: data.amountTotal ? data.amountTotal / 100 : 0,
            paymentStatus: data.paymentStatus || 'pending',
            fulfillmentStatus: data.fulfillmentStatus || 'pending',
            created: data.created?.toDate?.()?.toLocaleString('pt-BR') || data.created || '',
            details: data.details || '',
            paymentDetails: data.paymentDetails || {},
            items: data.items || [],
            recommendedItems: data.recommendedItems || [],
            emailLogs: emailLogs
        };
    } catch (e) {
        console.error("Erro ao obter detalhes da venda:", e);
        return { error: e.message };
    }
}

async function searchStoreOrders(args) {
    const { query: searchQuery } = args;
    if (!searchQuery) return { error: "Query não fornecida para busca." };
    try {
        const lowerQuery = searchQuery.toLowerCase();
        const results = [];
        
        // 1. pedidosFaixas
        try {
            const snap = await getDocs(collection(db, "pedidosFaixas"));
            snap.forEach(d => {
                const data = d.data();
                const unit = (data.unidade || '').toLowerCase();
                const sol = (data.solicitante?.nome || '').toLowerCase();
                const status = (data.status || '').toLowerCase();
                const itemsSummary = (data.itens || []).map(i => `${i.quantidade}x ${i.faixa}`).join(', ').toLowerCase();
                
                if (unit.includes(lowerQuery) || sol.includes(lowerQuery) || status.includes(lowerQuery) || itemsSummary.includes(lowerQuery)) {
                    results.push({
                        id: d.id,
                        orderType: 'faixa',
                        unidade: data.unidade || '',
                        solicitante: data.solicitante?.nome || '',
                        aluno: 'Diversos (Coloridas)',
                        itensResumo: (data.itens || []).map(i => `${i.quantidade}x ${i.faixa} (${i.tamanho})`).join(', '),
                        status: data.status || 'Pendente',
                        data: data.data?.toDate?.()?.toLocaleString('pt-BR') || data.data || ''
                    });
                }
            });
        } catch (err) {
            console.error("Erro ao ler pedidosFaixas:", err);
        }
        
        // 2. pedidosFaixasPretas
        try {
            const snap = await getDocs(collection(db, "pedidosFaixasPretas"));
            snap.forEach(d => {
                const data = d.data();
                const unit = (data.unidade || '').toLowerCase();
                const aluno = (data.aluno || '').toLowerCase();
                const status = (data.status || '').toLowerCase();
                const faixa = (data.faixa || '').toLowerCase();
                
                if (unit.includes(lowerQuery) || aluno.includes(lowerQuery) || status.includes(lowerQuery) || faixa.includes(lowerQuery)) {
                    results.push({
                        id: d.id,
                        orderType: 'faixapreta',
                        unidade: data.unidade || '',
                        solicitante: data.solicitante?.nome || '',
                        aluno: data.aluno || '',
                        itensResumo: `${data.faixa || 'Faixa Preta'} (${data.tamanho || ''})`,
                        status: data.status || 'Pendente',
                        data: data.data?.toDate?.()?.toLocaleString('pt-BR') || data.data || ''
                    });
                }
            });
        } catch (err) {
            console.error("Erro ao ler pedidosFaixasPretas:", err);
        }
        
        // 3. pedidosDoboks
        try {
            const snap = await getDocs(collection(db, "pedidosDoboks"));
            snap.forEach(d => {
                const data = d.data();
                const unit = (data.unidade || '').toLowerCase();
                const aluno = (data.aluno || '').toLowerCase();
                const status = (data.status || '').toLowerCase();
                
                if (unit.includes(lowerQuery) || aluno.includes(lowerQuery) || status.includes(lowerQuery)) {
                    results.push({
                        id: d.id,
                        orderType: 'dobok',
                        unidade: data.unidade || '',
                        solicitante: data.solicitante?.nome || '',
                        aluno: data.aluno || '',
                        itensResumo: `Dobok ${data.isFaixaPreta ? 'Faixa Preta' : 'Comum'} (Tam: ${data.tamanho || ''}, Colarinho: ${data.colarinho || ''})`,
                        status: data.status || 'Pendente',
                        data: data.data?.toDate?.()?.toLocaleString('pt-BR') || data.data || ''
                    });
                }
            });
        } catch (err) {
            console.error("Erro ao ler pedidosDoboks:", err);
        }
        
        return {
            query: searchQuery,
            results: results.slice(0, 20),
            countFound: results.length,
            message: `Busca finalizada. Encontramos ${results.length} pedidos correspondentes.`
        };
    } catch (e) {
        console.error("Erro ao buscar pedidos:", e);
        return { error: e.message };
    }
}

async function getStoreOrderDetails(args) {
    const { orderId, orderType } = args;
    if (!orderId || !orderType) return { error: "orderId e orderType são obrigatórios." };
    
    try {
        let collectionName = '';
        if (orderType === 'faixa') collectionName = 'pedidosFaixas';
        else if (orderType === 'faixapreta') collectionName = 'pedidosFaixasPretas';
        else if (orderType === 'dobok') collectionName = 'pedidosDoboks';
        else return { error: `Tipo de pedido inválido: ${orderType}` };
        
        const docRef = doc(db, collectionName, orderId);
        const docSnap = await getDoc(docRef);
        if (!docSnap.exists()) {
            return { error: `Pedido com ID ${orderId} não encontrado na coleção ${collectionName}.` };
        }
        
        const data = docSnap.data();
        
        return {
            id: docSnap.id,
            orderType: orderType,
            unidade: data.unidade || '',
            status: data.status || 'Pendente',
            justificativa: data.justificativa || null,
            data: data.data?.toDate?.()?.toLocaleString('pt-BR') || data.data || '',
            solicitante: data.solicitante || null,
            lastUpdatedBy: data.lastUpdatedBy || null,
            lastUpdatedAt: data.lastUpdatedAt?.toDate?.()?.toLocaleString('pt-BR') || data.lastUpdatedAt || '',
            itens: data.itens || null,
            aluno: data.aluno || null,
            faixa: data.faixa || null,
            tamanho: data.tamanho || null,
            colarinho: data.colarinho || null,
            isFaixaPreta: data.isFaixaPreta || null
        };
    } catch (e) {
        console.error("Erro ao obter detalhes do pedido:", e);
        return { error: e.message };
    }
}

async function searchLessonPlans(args) {
    const { query: searchQuery, category } = args;
    try {
        const plansRef = collection(db, 'plans');
        const snapshot = await getDocs(plansRef);
        const results = [];
        const lowerQuery = (searchQuery || '').toLowerCase();
        const upperCategory = (category || '').toUpperCase();

        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            const title = (data.title || '').toLowerCase();
            const planCat = (data.category || 'A').toUpperCase();
            const author = (data.authorName || '').toLowerCase();
            let contentText = (data.content || '').toLowerCase();

            if (data.blocks && Array.isArray(data.blocks)) {
                data.blocks.forEach(b => {
                    contentText += ' ' + (b.title || '').toLowerCase();
                    if (b.content) contentText += ' ' + b.content.toLowerCase();
                    if (b.contents) {
                        contentText += ' ' + (b.contents.w1 || '').toLowerCase();
                        contentText += ' ' + (b.contents.w2 || '').toLowerCase();
                        contentText += ' ' + (b.contents.w3 || '').toLowerCase();
                        contentText += ' ' + (b.contents.w4 || '').toLowerCase();
                    }
                });
            }

            const categoryMatch = !upperCategory || planCat === upperCategory;
            const queryMatch = !lowerQuery || title.includes(lowerQuery) || contentText.includes(lowerQuery) || author.includes(lowerQuery);

            if (categoryMatch && queryMatch) {
                const videoCount = (data.media || []).filter(m => m.type === 'youtube' || (m.url && (m.url.includes('youtube') || m.url.includes('youtu.be')))).length;
                results.push({
                    id: docSnap.id,
                    title: data.title || 'Sem Título',
                    category: data.category || 'A',
                    layout: data.layout || 'simple',
                    authorName: data.authorName || 'Desconhecido',
                    videoCount,
                    hasVideos: videoCount > 0,
                    summarySnippet: contentText.substring(0, 150) + '...'
                });
            }
        });

        return {
            query: searchQuery || '',
            category: category || '',
            results: results.slice(0, 10),
            countFound: results.length,
            message: `Busca nos planificadores concluída. ${results.length} planos encontrados.`
        };
    } catch (e) {
        console.error("Erro ao buscar planificadores:", e);
        return { error: e.message };
    }
}

async function getLessonPlanDetails(args) {
    const { planId, query: searchQuery } = args;
    try {
        let docSnap;
        if (planId) {
            docSnap = await getDoc(doc(db, 'plans', planId));
        } else if (searchQuery) {
            const plansRef = collection(db, 'plans');
            const snapshot = await getDocs(plansRef);
            const lower = searchQuery.toLowerCase();
            snapshot.forEach(d => {
                if (!docSnap && (d.data().title || '').toLowerCase().includes(lower)) {
                    docSnap = d;
                }
            });
        }

        if (!docSnap || !docSnap.exists()) {
            return { error: `Planificador de aula não encontrado.` };
        }

        const data = docSnap.data();
        const mediaVideos = (data.media || [])
            .map(m => {
                let url = m.url || '';
                if (m.type === 'youtube' && m.videoId && !url) {
                    url = `https://www.youtube.com/watch?v=${m.videoId}`;
                }
                return {
                    name: m.name || 'Vídeo demonstrativo',
                    type: m.type || 'youtube',
                    url: url,
                    videoId: m.videoId || null
                };
            });

        let blocksFormatted = [];
        if (data.blocks && Array.isArray(data.blocks)) {
            blocksFormatted = data.blocks.map(b => {
                if (data.layout === 'grid') {
                    return {
                        title: b.title || '',
                        style: b.style || 'normal',
                        unified: b.unified || false,
                        semanas: b.contents || {}
                    };
                } else {
                    return {
                        title: b.title || '',
                        content: b.content || ''
                    };
                }
            });
        }

        return {
            id: docSnap.id,
            title: data.title || '',
            category: data.category || 'A',
            layout: data.layout || 'simple',
            authorName: data.authorName || 'Desconhecido',
            weeks: data.weeks || [],
            blocks: blocksFormatted,
            contentHtmlOrText: data.content || null,
            mediaVideos: mediaVideos,
            videoLinksForUser: mediaVideos.map(v => `${v.name}: ${v.url}`).join('\n'),
            message: `Planificador '${data.title}' obtido com sucesso.`
        };
    } catch (e) {
        console.error("Erro ao obter detalhes do planificador:", e);
        return { error: e.message };
    }
}

async function getStoreBusinessIntelligence(args = {}) {
    const {
        period = '30_days',
        unit = '',
        instructor = '',
        graduation = '',
        status: statusFilter = 'approved_only'
    } = args;

    try {
        // 1. Obter vendas (usar window.allSales se já carregadas no DOM ou buscar no Firestore)
        let sales = (typeof window !== 'undefined' && Array.isArray(window.allSales) && window.allSales.length > 0)
            ? window.allSales
            : [];

        if (sales.length === 0) {
            try {
                const q = query(collection(db, 'inscricoesFaixaPreta'), orderBy('created', 'desc'));
                const snap = await getDocs(q);
                sales = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            } catch (errOrderBy) {
                console.warn('[Kobe BI] Fallback para query simples de vendas:', errOrderBy);
                const snap = await getDocs(collection(db, 'inscricoesFaixaPreta'));
                sales = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            }
        }

        // 2. Obter produtos para categorização precisa (se disponível)
        let products = (typeof window !== 'undefined' && Array.isArray(window.allProducts) && window.allProducts.length > 0)
            ? window.allProducts
            : [];
        if (products.length === 0) {
            try {
                const snap = await getDocs(query(collection(db, 'products'), limit(150)));
                products = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            } catch (e) {
                console.warn('[Kobe BI] Não foi possível carregar catálogo de produtos para mapeamento:', e);
            }
        }

        // Helpers de extração de dados compatíveis com o Store BI Dashboard
        const getSaleDate = (s) => {
            if (!s || !s.created) return null;
            if (typeof s.created.toDate === 'function') return s.created.toDate();
            if (s.created instanceof Date) return s.created;
            const parsed = new Date(s.created);
            return isNaN(parsed.getTime()) ? null : parsed;
        };

        const getSaleAmountCents = (s) => {
            if (s.amountTotal !== undefined && s.amountTotal !== null) return parseInt(s.amountTotal, 10) || 0;
            if (s.amount !== undefined && s.amount !== null) {
                const val = parseFloat(s.amount);
                return val < 1000 ? val * 100 : val;
            }
            if (s.totalAmount !== undefined && s.totalAmount !== null) return parseInt(s.totalAmount, 10) || 0;
            return 0;
        };

        const getSaleGrad = (s) => {
            const g = s.userGraduacao || s.graduacao || s.faixa || s.chosenVariant || s.variationName;
            if (g && String(g).trim() !== '') return String(g).trim();
            return 'Venda Direta / Sem Faixa';
        };

        const getSaleCat = (s) => {
            if (!s) return 'Outros / Gerais';
            if (s.category && String(s.category).trim() !== '') return String(s.category).trim();
            if (s.productCategory && String(s.productCategory).trim() !== '') return String(s.productCategory).trim();
            const prodName = s.productName || s.title || s.name || '';
            const norm = (str) => String(str || '').trim().toLowerCase();

            if (products.length > 0) {
                const found = products.find(p => 
                    (s.productId && p.id === s.productId) || 
                    (s.product_id && p.id === s.product_id) || 
                    (prodName && (norm(p.name) === norm(prodName) || norm(p.title) === norm(prodName) || norm(p.nome) === norm(prodName)))
                );
                if (found && (found.category || found.categoria)) {
                    const c = found.category || found.categoria;
                    if (String(c).trim() !== '') return String(c).trim();
                }
            }

            const lower = prodName.toLowerCase();
            if (lower.includes('graduaç') || lower.includes('exame') || lower.includes('1bd') || lower.includes('2bd') || lower.includes('3bd')) return 'Graduação';
            if (lower.includes('experience') || lower.includes('torneio') || lower.includes('evento') || lower.includes('campeonato')) return 'Eventos & Experiências';
            if (lower.includes('equipamento') || lower.includes('dobok') || lower.includes('protetor') || lower.includes('luva') || lower.includes('canela') || lower.includes('capacete') || lower.includes('faixa')) return 'Equipamentos & Uniformes';
            if (lower.includes('curso') || lower.includes('treinamento') || lower.includes('seminario')) return 'Cursos & Treinamentos';
            return 'Outros / Gerais';
        };

        const getPayMethod = (s) => {
            let raw = '';
            if (s.paymentDetails) {
                raw = s.paymentDetails.method || s.paymentDetails.paymentMethodId || s.paymentDetails.paymentTypeId || s.paymentDetails.payment_method_id || '';
            }
            if (!raw) {
                raw = s.paymentMethod || s.paymentType || s.payment_method_id || s.payment_type_id || '';
            }
            const lower = String(raw).toLowerCase().trim();
            if (lower.includes('pix') || lower.includes('bank_transfer')) return 'PIX';
            if (lower.includes('credit') || lower.includes('card') || lower === 'visa' || lower === 'master' || lower === 'elo' || lower === 'amex' || lower === 'hipercard') return 'Cartão de Crédito';
            if (lower.includes('debit') || lower === 'debvisa' || lower === 'debmaster') return 'Cartão de Débito';
            if (lower.includes('ticket') || lower.includes('boleto') || lower.includes('bolbradesco')) return 'Boleto Bancário';
            if (lower.includes('account_money') || lower.includes('saldo')) return 'Saldo Mercado Pago';
            if (lower.includes('cash') || lower.includes('dinheiro') || lower.includes('especie')) return 'Dinheiro / Espécie';
            if (s.saleType === 'manual') return 'Venda Manual';
            if (!raw) return 'Mercado Pago (Outros)';
            return raw.charAt(0).toUpperCase() + raw.slice(1);
        };

        // 3. Delimitação de período
        const now = new Date();
        let startDateLimit = null;
        let endDateLimit = null;
        let periodLabel = 'Últimos 30 Dias';

        if (period === 'this_month') {
            startDateLimit = new Date(now.getFullYear(), now.getMonth(), 1);
            periodLabel = 'Mês Atual';
        } else if (period === 'last_month') {
            startDateLimit = new Date(now.getFullYear(), now.getMonth() - 1, 1);
            endDateLimit = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);
            periodLabel = 'Mês Anterior';
        } else if (period === '30_days') {
            startDateLimit = new Date(now.getTime() - (30 * 24 * 60 * 60 * 1000));
            periodLabel = 'Últimos 30 Dias';
        } else if (period === '90_days') {
            startDateLimit = new Date(now.getTime() - (90 * 24 * 60 * 60 * 1000));
            periodLabel = 'Últimos 90 Dias';
        } else if (period === 'this_year') {
            startDateLimit = new Date(now.getFullYear(), 0, 1);
            periodLabel = 'Ano Atual';
        } else if (period === 'all') {
            periodLabel = 'Todo o Histórico';
        }

        const normStr = (val) => String(val || '').toLowerCase().trim();

        // 4. Filtragem
        const filtered = sales.filter(s => {
            const date = getSaleDate(s);
            if (startDateLimit && (!date || date < startDateLimit)) return false;
            if (endDateLimit && (!date || date > endDateLimit)) return false;

            const u = normStr(s.userUnit || s.unit || s.unidade);
            if (unit && !u.includes(normStr(unit))) return false;

            const inst = normStr(s.userProfessor || s.professor || s.selectedProfessor || s.instructor);
            if (instructor && !inst.includes(normStr(instructor))) return false;

            const g = normStr(getSaleGrad(s));
            if (graduation && !g.includes(normStr(graduation))) return false;

            const st = (s.paymentStatus || '').toLowerCase();
            if (statusFilter === 'approved_only') {
                if (st !== 'paid' && st !== 'approved' && st !== 'pago' && st !== 'concluido') return false;
            } else if (statusFilter === 'pending') {
                if (st !== 'pending' && st !== 'aguardando') return false;
            }

            return true;
        });

        // 5. Agregações e Métricas
        const totalSalesCount = filtered.length;
        const totalRevenueCents = filtered.reduce((acc, s) => acc + getSaleAmountCents(s), 0);
        const totalRevenue = totalRevenueCents / 100;
        const avgTicket = totalSalesCount > 0 ? totalRevenue / totalSalesCount : 0;

        const paidSalesCount = filtered.filter(s => {
            const st = (s.paymentStatus || '').toLowerCase();
            return st === 'paid' || st === 'approved' || st === 'pago' || st === 'concluido';
        }).length;
        const approvalRate = totalSalesCount > 0 ? Math.round((paidSalesCount / totalSalesCount) * 100) : 0;

        const gradAgg = {};
        const unitAgg = {};
        const instAgg = {};
        const prodAgg = {};
        const catAgg = {};
        const payAgg = {};
        const dowRevenue = [0, 0, 0, 0, 0, 0, 0];
        const dowDays = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];

        filtered.forEach(s => {
            const amt = getSaleAmountCents(s) / 100;

            // Graduação
            const g = getSaleGrad(s);
            if (!gradAgg[g]) gradAgg[g] = { count: 0, revenue: 0 };
            gradAgg[g].count += 1;
            gradAgg[g].revenue += amt;

            // Unidade
            const u = s.userUnit || s.unit || s.unidade || 'Outras Unidades';
            if (!unitAgg[u]) unitAgg[u] = { count: 0, revenue: 0 };
            unitAgg[u].count += 1;
            unitAgg[u].revenue += amt;

            // Instrutor
            const inst = s.userProfessor || s.professor || s.selectedProfessor || s.instructor || 'Venda Direta';
            if (!instAgg[inst]) instAgg[inst] = { count: 0, revenue: 0 };
            instAgg[inst].count += 1;
            instAgg[inst].revenue += amt;

            // Produto e Categoria
            const pName = s.productName || 'Produto Geral';
            const cName = getSaleCat(s);
            if (!prodAgg[pName]) prodAgg[pName] = { count: 0, revenue: 0, category: cName };
            prodAgg[pName].count += 1;
            prodAgg[pName].revenue += amt;

            if (!catAgg[cName]) catAgg[cName] = { count: 0, revenue: 0 };
            catAgg[cName].count += 1;
            catAgg[cName].revenue += amt;

            if (s.recommendedItems && Array.isArray(s.recommendedItems)) {
                s.recommendedItems.forEach(item => {
                    const rName = item.productName || 'Item Extra';
                    const rPrice = (item.price || 0) * (item.quantity || 1);
                    const rCat = getSaleCat({ productName: rName, ...item });
                    if (!prodAgg[rName]) prodAgg[rName] = { count: 0, revenue: 0, category: rCat };
                    prodAgg[rName].count += (item.quantity || 1);
                    prodAgg[rName].revenue += rPrice;

                    if (!catAgg[rCat]) catAgg[rCat] = { count: 0, revenue: 0 };
                    catAgg[rCat].count += (item.quantity || 1);
                    catAgg[rCat].revenue += rPrice;
                });
            }

            // Método de pagamento
            const pm = getPayMethod(s);
            if (!payAgg[pm]) payAgg[pm] = { count: 0, revenue: 0 };
            payAgg[pm].count += 1;
            payAgg[pm].revenue += amt;

            // Dia da semana
            const d = getSaleDate(s);
            if (d) {
                dowRevenue[d.getDay()] += amt;
            }
        });

        const fmtCurrency = (val) => val.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

        // Graduações ordenadas por número de compras (volume) e faturamento
        const sortedGraduations = Object.entries(gradAgg).map(([gName, data]) => ({
            graduation: gName,
            salesCount: data.count,
            percentOfSales: totalSalesCount > 0 ? `${((data.count / totalSalesCount) * 100).toFixed(1)}%` : '0%',
            revenue: data.revenue,
            revenueFormatted: fmtCurrency(data.revenue),
            percentOfRevenue: totalRevenue > 0 ? `${((data.revenue / totalRevenue) * 100).toFixed(1)}%` : '0%',
            avgTicketFormatted: data.count > 0 ? fmtCurrency(data.revenue / data.count) : 'R$ 0,00'
        })).sort((a, b) => b.salesCount - a.salesCount || b.revenue - a.revenue);

        // Unidades
        const sortedUnits = Object.entries(unitAgg).map(([uName, data]) => ({
            unit: uName,
            salesCount: data.count,
            revenue: data.revenue,
            revenueFormatted: fmtCurrency(data.revenue),
            percentOfRevenue: totalRevenue > 0 ? `${((data.revenue / totalRevenue) * 100).toFixed(1)}%` : '0%',
            avgTicketFormatted: data.count > 0 ? fmtCurrency(data.revenue / data.count) : 'R$ 0,00'
        })).sort((a, b) => b.revenue - a.revenue);

        // Instrutores
        const sortedInstructors = Object.entries(instAgg).map(([iName, data]) => ({
            instructor: iName,
            salesCount: data.count,
            revenue: data.revenue,
            revenueFormatted: fmtCurrency(data.revenue),
            percentOfRevenue: totalRevenue > 0 ? `${((data.revenue / totalRevenue) * 100).toFixed(1)}%` : '0%',
            avgTicketFormatted: data.count > 0 ? fmtCurrency(data.revenue / data.count) : 'R$ 0,00'
        })).sort((a, b) => b.revenue - a.revenue);

        // Produtos
        const sortedProducts = Object.entries(prodAgg).map(([pName, data]) => ({
            productName: pName,
            category: data.category,
            unitsSold: data.count,
            revenue: data.revenue,
            revenueFormatted: fmtCurrency(data.revenue)
        })).sort((a, b) => b.revenue - a.revenue);

        // Categorias
        const sortedCategories = Object.entries(catAgg).map(([cName, data]) => ({
            category: cName,
            salesCount: data.count,
            revenue: data.revenue,
            revenueFormatted: fmtCurrency(data.revenue),
            percentOfRevenue: totalRevenue > 0 ? `${((data.revenue / totalRevenue) * 100).toFixed(1)}%` : '0%'
        })).sort((a, b) => b.revenue - a.revenue);

        // Pagamentos
        const paymentMethods = Object.entries(payAgg).map(([pMethod, data]) => ({
            method: pMethod,
            salesCount: data.count,
            revenue: data.revenue,
            revenueFormatted: fmtCurrency(data.revenue),
            percentOfRevenue: totalRevenue > 0 ? `${((data.revenue / totalRevenue) * 100).toFixed(1)}%` : '0%'
        })).sort((a, b) => b.revenue - a.revenue);

        // Melhor dia da semana
        let maxDowIdx = 0;
        let maxDowVal = 0;
        dowRevenue.forEach((rev, idx) => {
            if (rev > maxDowVal) {
                maxDowVal = rev;
                maxDowIdx = idx;
            }
        });

        const topGraduationBySales = sortedGraduations[0] || null;
        const topGraduationByRevenue = [...sortedGraduations].sort((a, b) => b.revenue - a.revenue)[0] || null;
        const topUnit = sortedUnits[0] || null;
        const topInstructor = sortedInstructors[0] || null;

        return {
            summary: {
                period: periodLabel,
                totalRevenue: totalRevenue,
                totalRevenueFormatted: fmtCurrency(totalRevenue),
                totalSalesCount: totalSalesCount,
                paidSalesCount: paidSalesCount,
                avgTicket: avgTicket,
                avgTicketFormatted: fmtCurrency(avgTicket),
                approvalRate: `${approvalRate}%`,
                appliedFilters: {
                    unit: unit || 'Todas as Unidades',
                    instructor: instructor || 'Todos os Instrutores',
                    graduation: graduation || 'Todas as Graduações',
                    status: statusFilter
                }
            },
            graduationsRanking: sortedGraduations,
            topGraduation: {
                mostSales: topGraduationBySales ? {
                    graduation: topGraduationBySales.graduation,
                    salesCount: topGraduationBySales.salesCount,
                    percentOfSales: topGraduationBySales.percentOfSales,
                    revenueFormatted: topGraduationBySales.revenueFormatted,
                    avgTicketFormatted: topGraduationBySales.avgTicketFormatted
                } : null,
                highestRevenue: topGraduationByRevenue ? {
                    graduation: topGraduationByRevenue.graduation,
                    revenueFormatted: topGraduationByRevenue.revenueFormatted,
                    percentOfRevenue: topGraduationByRevenue.percentOfRevenue,
                    salesCount: topGraduationByRevenue.salesCount,
                    avgTicketFormatted: topGraduationByRevenue.avgTicketFormatted
                } : null
            },
            unitsRanking: sortedUnits.slice(0, 8),
            topUnit: topUnit ? { unit: topUnit.unit, revenueFormatted: topUnit.revenueFormatted, salesCount: topUnit.salesCount } : null,
            instructorsRanking: sortedInstructors.slice(0, 8),
            topInstructor: topInstructor ? { instructor: topInstructor.instructor, revenueFormatted: topInstructor.revenueFormatted, salesCount: topInstructor.salesCount } : null,
            productsRanking: sortedProducts.slice(0, 10),
            categoriesRanking: sortedCategories,
            paymentMethods: paymentMethods,
            strongestDayOfWeek: {
                day: dowDays[maxDowIdx],
                revenueFormatted: fmtCurrency(maxDowVal)
            },
            message: `BI da Kihap Store processado com sucesso para o período "${periodLabel}". Faturamento total de ${fmtCurrency(totalRevenue)} em ${totalSalesCount} transações.`
        };

    } catch (e) {
        console.error("Erro ao processar BI da Store no Kobe:", e);
        return { error: e.message };
    }
}

async function callGemini(history, systemInstruction, apiKey) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            contents: history,
            systemInstruction: {
                parts: [{ text: systemInstruction }]
            },
            tools: kobeTools
        })
    });
    
    const json = await response.json();
    if (json.error) throw new Error(json.error.message);
    return json;
}

function setupKobeChatbotLogic() {
    const aiChatToggle = document.getElementById('aiChatToggle');
    const aiChatWindow = document.getElementById('aiChatWindow');
    const closeChatBtn = document.getElementById('closeChatBtn');
    const chatForm = document.getElementById('chatForm');
    const chatInput = document.getElementById('chatInput');
    const chatMessages = document.getElementById('chatMessages');
    const chatTypingIndicator = document.getElementById('chatTypingIndicator');

    let chatHistory = [];
    try {
        const savedHistory = sessionStorage.getItem('kobe_chat_history');
        if (savedHistory) {
            chatHistory = JSON.parse(savedHistory);
        }
    } catch (e) {
        console.error("Erro ao carregar histórico do Kobe:", e);
    }

    function saveHistory() {
        try {
            sessionStorage.setItem('kobe_chat_history', JSON.stringify(chatHistory));
        } catch (e) {
            console.error("Erro ao salvar histórico do Kobe:", e);
        }
    }

    function escapeHtml(str) {
        return (str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function extractTextFromParts(parts) {
        if (!Array.isArray(parts)) return '';
        return parts
            .filter(p => p && typeof p.text === 'string')
            .map(p => p.text)
            .join('')
            .trim();
    }

    function formatMessageText(text) {
        if (!text) return '';

        // Extrai blocos de mensagens/código sugeridos (```whatsapp, ```text ou ```)
        const codeBlocks = [];
        let processed = text.replace(/```(?:whatsapp|text|markdown|code)?\s*\n?([\s\S]*?)```/g, (match, code) => {
            let cleanCode = code.trim();
            // Substitui termos relacionados a "dojo" por "escola"
            cleanCode = cleanCode.replace(/\bno dojo\b/gi, 'na escola');
            cleanCode = cleanCode.replace(/\bnosso dojo\b/gi, 'nossa escola');
            cleanCode = cleanCode.replace(/\bdojos\b/gi, 'escolas');
            cleanCode = cleanCode.replace(/\bdojo\b/gi, 'escola');
            // Converte automaticamente negrito duplo (**texto**) para padrão de WhatsApp com apenas 1 asterisco (*texto*)
            cleanCode = cleanCode.replace(/\*\*(.*?)\*\*/g, '*$1*');

            const index = codeBlocks.length;
            codeBlocks.push(cleanCode);
            return `__KOBE_CODE_BLOCK_${index}__`;
        });

        // Substitui "dojo" por "escola" também no corpo do texto
        processed = processed.replace(/\bno dojo\b/gi, 'na escola');
        processed = processed.replace(/\bnosso dojo\b/gi, 'nossa escola');
        processed = processed.replace(/\bdojos\b/gi, 'escolas');
        processed = processed.replace(/\bdojo\b/gi, 'escola');

        // Formata negrito e itálico fora dos blocos de código
        processed = processed.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
        processed = processed.replace(/\*(.*?)\*/g, '<em>$1</em>');
        processed = processed.replace(/^&gt;\s?(.*)$/gm, '<blockquote class="border-l-2 border-emerald-500 pl-2 my-1 text-xs italic opacity-90">$1</blockquote>');
        processed = processed.replace(/\n/g, '<br>');

        // Substitui os placeholders pelos blocos estéticos copiáveis
        codeBlocks.forEach((code, i) => {
            const escapedCode = escapeHtml(code);
            const rawCodeAttr = encodeURIComponent(code);
            const blockHtml = `
                <div class="kobe-copyable-block my-2.5 p-3 bg-white dark:bg-gray-900 rounded-xl border border-emerald-500/30 dark:border-emerald-500/20 shadow-sm text-left">
                    <div class="flex items-center justify-between pb-1.5 mb-2 border-b border-gray-100 dark:border-gray-800 text-[11px]">
                        <span class="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-semibold">
                            <i class="fab fa-whatsapp text-sm"></i> Mensagem Pronta para Envio
                        </span>
                        <button type="button" class="kobe-copy-btn px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:hover:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 font-semibold transition-all text-xs flex items-center gap-1 active:scale-95 cursor-pointer shadow-xs" data-raw="${rawCodeAttr}" title="Copiar resposta para o WhatsApp">
                            <i class="far fa-copy text-xs"></i> <span>Copiar</span>
                        </button>
                    </div>
                    <div class="text-xs text-gray-800 dark:text-gray-100 whitespace-pre-wrap leading-relaxed select-all font-sans">${escapedCode}</div>
                </div>
            `;
            processed = processed.replace(`__KOBE_CODE_BLOCK_${i}__`, () => blockHtml);
        });

        return processed;
    }

    function appendMessage(role, text) {
        const messageDiv = document.createElement('div');
        messageDiv.className = 'flex ' + (role === 'user' ? 'justify-end' : 'justify-start');

        const innerDiv = document.createElement('div');
        if (role === 'user') {
            innerDiv.className = 'bg-primary text-black font-semibold px-4 py-2.5 rounded-2xl rounded-tr-none max-w-[85%] shadow-sm';
        } else {
            innerDiv.className = 'bg-gray-100 dark:bg-gray-800 text-gray-800 dark:text-gray-200 px-4 py-2.5 rounded-2xl rounded-tl-none max-w-[85%] border border-gray-200 dark:border-gray-700/50 shadow-sm';
        }

        innerDiv.innerHTML = formatMessageText(text);
        messageDiv.appendChild(innerDiv);
        chatMessages.appendChild(messageDiv);
        chatMessages.scrollTop = chatMessages.scrollHeight;
    }

    function renderHistory() {
        chatMessages.innerHTML = '';
        chatHistory.forEach(msg => {
            const text = extractTextFromParts(msg.parts);
            if (text && !text.includes('systemInstruction') && !text.includes('Faça uma análise inicial') && !text.includes('Analise o desempenho recente') && !text.includes('Boas-vindas à página') && !text.includes('Boas-vindas ao CRM')) {
                appendMessage(msg.role, text);
            }
        });
    }

    async function loadGeminiKey() {
        try {
            const local = localStorage.getItem('meta_ads_config');
            if (local) {
                const parsed = JSON.parse(local);
                if (parsed.geminiKey) return parsed.geminiKey;
            }
            const docRef = doc(db, "config", "meta_ads");
            const docSnap = await getDoc(docRef);
            if (docSnap.exists()) {
                return docSnap.data().geminiKey;
            }
        } catch (e) {
            console.warn("Erro ao carregar chave do Gemini:", e);
        }
        return null;
    }

    function getMetaAdsMetricsFromDOM() {
        const spend = document.getElementById('totalSpend')?.textContent || 'R$ 0,00';
        const cpr = document.getElementById('avgCpr')?.textContent || 'R$ 0,00';
        const clicks = document.getElementById('totalClicks')?.textContent || '0';
        const msgs = document.getElementById('totalMsgs')?.textContent || '0';
        const likes = document.getElementById('totalLikes')?.textContent || '0';

        const campaigns = [];
        const rows = document.querySelectorAll('#campaignsTableBody tr');
        rows.forEach((row, idx) => {
            if (idx < 3) {
                const cells = row.querySelectorAll('td');
                if (cells.length >= 9) {
                    const name = cells[1]?.textContent || '';
                    const msgsVal = cells[2]?.textContent || '0';
                    const clicksVal = cells[3]?.textContent || '0';
                    const spendVal = cells[8]?.textContent || 'R$ 0,00';
                    campaigns.push(`${name} (Gasto: ${spendVal}, Conversas: ${msgsVal}, Cliques: ${clicksVal})`);
                }
            }
        });

        return { spend, cpr, clicks, msgs, likes, campaigns };
    }

    function getStoreKpisFromDOM() {
        const kpis = { revenue: '', sales: '', avgTicket: '', topUnit: '', topInstructor: '' };
        const kpiCards = document.querySelectorAll('#bi-kpi-container > div');
        if (kpiCards.length >= 5) {
            kpis.revenue = kpiCards[0]?.querySelector('p.text-xl, p.text-2xl')?.textContent?.trim() || '';
            kpis.sales = kpiCards[1]?.querySelector('p.text-xl, p.text-2xl')?.textContent?.trim() || '';
            kpis.avgTicket = kpiCards[2]?.querySelector('p.text-xl, p.text-2xl')?.textContent?.trim() || '';
            kpis.topUnit = kpiCards[3]?.querySelector('p.text-lg, p.text-xl')?.textContent?.trim() || '';
            kpis.topInstructor = kpiCards[4]?.querySelector('p.text-lg, p.text-xl')?.textContent?.trim() || '';
        }
        return kpis;
    }

    async function triggerWelcomeMessage() {
        chatTypingIndicator.classList.remove('hidden');
        chatMessages.scrollTop = chatMessages.scrollHeight;

        const isMetaAdsPage = window.location.pathname.includes('marketing-social.html');
        const isStorePage = window.location.pathname.includes('store.html') || window.location.pathname.includes('/store');
        const isCrmPage = window.location.pathname.includes('prospeccao.html') || window.location.pathname.includes('/crm');
        let prompt = '';

        const currentUserStr = localStorage.getItem('currentUser');
        const currentUser = currentUserStr ? JSON.parse(currentUserStr) : {};
        const userName = currentUser.name || currentUser.displayName || '';

        if (isMetaAdsPage) {
            const metrics = getMetaAdsMetricsFromDOM();
            prompt = `
Olá! Faça uma análise inicial de boas-vindas. Se apresente como o Kobe, o assistente virtual oficial da Intranet da Kihap. O usuário logado chama-se ${userName ? userName : 'campeão(ã)'}. Diga olá especificamente para essa pessoa na saudação inicial de forma calorosa e pessoal pelo nome. Como o usuário está na página de Redes Sociais (Meta Ads), dê as boas-vindas e comente brevemente sobre os dados atuais do dashboard:
- Investimento Total: ${metrics.spend}
- Custo por Resultado: ${metrics.cpr}
- Cliques: ${metrics.clicks}
- Mensagens Iniciadas: ${metrics.msgs}
- Novos Seguidores (Ads): ${metrics.likes}
- Top Campanhas: ${JSON.stringify(metrics.campaigns)}

Lembrete crucial: Você NÃO é um mestre (como 'mestre de artes marciais' ou 'macaco-mestre') e você NÃO deve se referir a si mesmo como 'macaco' ou 'primata'. Nunca use essas nomenclaturas para si mesmo. Você é o assistente virtual oficial da intranet.

Por favor, faça uma saudação muito amigável como Kobe e forneça um resumo rápido do desempenho atual da conta com 2 insights principais e 1 recomendação de ação imediata. Mantenha a resposta concisa.
`;
        } else if (isStorePage) {
            const kpis = getStoreKpisFromDOM();
            prompt = `
Olá! Faça uma análise inicial de boas-vindas. Se apresente como o Kobe, o assistente virtual oficial da Intranet da Kihap. O usuário logado chama-se ${userName ? userName : 'campeão(ã)'}. Diga olá especificamente para essa pessoa na saudação inicial de forma calorosa e pessoal pelo nome.
Como o usuário está na página da Kihap Store (Business Intelligence & Vendas), dê as boas-vindas com foco em negócios e gestão comercial da escola.
${kpis.revenue ? `Mencione brevemente os dados atuais visíveis no painel de BI da Store:
- Faturamento Total: ${kpis.revenue}
- Total de Vendas: ${kpis.sales}
- Ticket Médio: ${kpis.avgTicket}
- Top Unidade: ${kpis.topUnit}
- Top Instrutor: ${kpis.topInstructor}` : 'Destaque que você possui acesso total ao Business Intelligence da Kihap Store.'}

Informe com entusiasmo que você consegue analisar profundamente o Business Intelligence da Store e responder perguntas estratégicas como:
- "Qual graduação ou faixa mais compra produtos na loja?"
- "Qual o faturamento e ticket médio do período?"
- "Qual unidade ou instrutor lidera as vendas?"
- "Quais são os produtos e categorias mais vendidos?"

Lembrete crucial: Você NÃO é um mestre (como 'mestre de artes marciais' ou 'macaco-mestre') e você NÃO deve se referir a si mesmo como 'macaco' ou 'primata'. Nunca use essas nomenclaturas para si mesmo. Você é o assistente virtual oficial da intranet.

Mantenha a saudação curta, amigável, entusiasmada e prestativa.
`;
        } else if (isCrmPage) {
            prompt = `
Olá! Faça uma mensagem inicial de boas-vindas. Se apresente como o Kobe, o assistente virtual oficial e mascote de toda a Intranet da Kihap. O usuário logado chama-se ${userName ? userName : 'campeão(ã)'}. Diga olá especificamente para essa pessoa na saudação inicial de forma calorosa e pessoal pelo nome.
Como o usuário está no CRM / Funil de Prospecção (/intranet/prospeccao.html), dê as boas-vindas com foco em conversão e atendimento humanizado aos leads da Kihap.
Apresente seu papel com entusiasmo:
- Diga que você agora é o **Copiloto de Atendimento e Vendas**: o colaborador pode colar aqui qualquer mensagem que recebeu de um lead (WhatsApp, Instagram ou e-mail), e você analisará e formulará opções de respostas prontas, acolhedoras e de alta conversão para agendar a aula experimental!
- Destaque que você ajuda a contornar objeções (como "está caro", dúvidas de horários, medo de começar ou timidez infantil).
- Lembre que você também pode consultar histórico e dados de qualquer prospect cadastrado.
Lembrete crucial: Você NÃO é um mestre (como 'mestre de artes marciais' ou 'macaco-mestre') e você NÃO deve se referir a si mesmo como 'macaco' ou 'primata'. Nunca use essas nomenclaturas para si mesmo. Você é o assistente virtual oficial da intranet.
Mantenha a saudação curta, amigável, entusiasmada e prestativa.
`;
        } else {
            const pageTitle = document.title || 'Intranet Kihap';
            prompt = `
Olá! Faça uma mensagem de boas-vindas. Se apresente como o Kobe, o assistente virtual oficial de toda a Intranet da Kihap. O usuário logado chama-se ${userName ? userName : 'campeão(ã)'}. Diga olá especificamente para essa pessoa na saudação inicial de forma muito calorosa e pessoal pelo nome (ex: "Olá, Mr. Garcia!" ou "Que energia boa ver você por aqui, Mr. Garcia!"). Como o usuário está na página de "${pageTitle}", dê as boas-vindas com entusiasmo, mantendo a filosofia das artes marciais (energia positiva, foco, respeito) e ofereça ajuda para tirar dúvidas sobre o sistema, processos internos, suporte ou como seu copiloto de atendimento para formular respostas a mensagens de leads. Mantenha a saudação curta, amigável e direta.

Lembrete crucial: Você NÃO é um mestre (como 'mestre de artes marciais' ou 'macaco-mestre') e você NÃO deve se referir a si mesmo como 'macaco' ou 'primata'. Nunca use essas nomenclaturas para si mesmo. Você é o assistente virtual oficial da intranet.
`;
        }

        try {
            const apiKey = await loadGeminiKey();
            if (!apiKey) {
                throw new Error("Chave da API do Gemini não encontrada. Configure-a no painel do Meta Ads.");
            }

            const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: prompt }] }],
                    systemInstruction: {
                        parts: [{ text: systemInstruction }]
                    }
                })
            });

            const json = await response.json();
            if (json.error) throw new Error(json.error.message);

            const aiText = extractTextFromParts(json.candidates?.[0]?.content?.parts) || "Olá! Como posso te ajudar hoje?";

            chatHistory.push({
                role: 'user',
                parts: [{ text: isMetaAdsPage ? "Analise o desempenho recente da minha conta." : (isStorePage ? "Analise o Business Intelligence da Kihap Store." : (isCrmPage ? "Boas-vindas ao CRM e copiloto de atendimentos." : `Boas-vindas à página ${document.title || 'Intranet'}`)) }]
            });
            chatHistory.push({
                role: 'model',
                parts: [{ text: aiText }]
            });
            saveHistory();

            appendMessage('model', aiText);

        } catch (e) {
            console.error("Erro na saudação inicial do Kobe:", e);
            appendMessage('model', `<span class="text-red-500 font-medium">Erro ao carregar saudação do Kobe: ${e.message}</span><br><br>Certifique-se de configurar uma chave válida do Gemini nas configurações da página de Meta Ads.`);
        } finally {
            chatTypingIndicator.classList.add('hidden');
            chatMessages.scrollTop = chatMessages.scrollHeight;
        }
    }

    aiChatToggle?.addEventListener('click', () => {
        const isHidden = aiChatWindow.classList.contains('hidden');
        if (isHidden) {
            // Garante que os botões de atalho só aparecem na tela do CRM
            const isCrm = window.location.pathname.includes('prospeccao') || window.location.pathname.includes('crm');
            const chipsEl = document.getElementById('kobeQuickChips');
            if (chipsEl) {
                if (isCrm) {
                    chipsEl.classList.remove('hidden');
                    chipsEl.classList.add('flex');
                } else {
                    chipsEl.classList.remove('flex');
                    chipsEl.classList.add('hidden');
                }
            }

            aiChatWindow.classList.remove('hidden');
            setTimeout(() => {
                aiChatWindow.classList.remove('scale-95', 'opacity-0');
                aiChatWindow.classList.add('scale-100', 'opacity-100');
            }, 10);

            if (chatHistory.length === 0) {
                triggerWelcomeMessage();
            } else {
                renderHistory();
            }
        } else {
            aiChatWindow.classList.remove('scale-100', 'opacity-100');
            aiChatWindow.classList.add('scale-95', 'opacity-0');
            setTimeout(() => {
                aiChatWindow.classList.add('hidden');
            }, 300);
        }
    });

    closeChatBtn?.addEventListener('click', () => {
        aiChatWindow.classList.remove('scale-100', 'opacity-100');
        aiChatWindow.classList.add('scale-95', 'opacity-0');
        setTimeout(() => {
            aiChatWindow.classList.add('hidden');
        }, 300);
    });

    // Copiar resposta gerada pelo Kobe com um clique
    chatMessages?.addEventListener('click', (e) => {
        const copyBtn = e.target.closest('.kobe-copy-btn');
        if (!copyBtn) return;
        const rawText = decodeURIComponent(copyBtn.getAttribute('data-raw') || '');
        if (!rawText) return;

        navigator.clipboard.writeText(rawText).then(() => {
            const span = copyBtn.querySelector('span');
            const icon = copyBtn.querySelector('i');
            const origSpan = span ? span.textContent : 'Copiar';
            const origIconClass = icon ? icon.className : 'far fa-copy text-xs';

            if (span) span.textContent = 'Copiado!';
            if (icon) icon.className = 'fas fa-check text-xs text-emerald-500';
            copyBtn.classList.add('bg-emerald-100', 'dark:bg-emerald-900/80');

            setTimeout(() => {
                if (span) span.textContent = origSpan;
                if (icon) icon.className = origIconClass;
                copyBtn.classList.remove('bg-emerald-100', 'dark:bg-emerald-900/80');
            }, 2000);
        }).catch(err => {
            console.error('Erro ao copiar resposta:', err);
        });
    });

    // Sugestões rápidas de atendimento
    document.querySelectorAll('.kobe-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            const promptType = chip.getAttribute('data-prompt-type');
            if (promptType === 'lead') {
                chatInput.value = 'O lead me enviou a seguinte mensagem: ""';
                chatInput.focus();
                const quotePos = chatInput.value.length - 1;
                chatInput.setSelectionRange(quotePos, quotePos);
            } else if (promptType === 'preco') {
                chatInput.value = 'O lead disse que achou o valor da mensalidade caro. Como posso responder e contornar essa objeção gerando valor?';
                chatInput.focus();
            } else if (promptType === 'experimental') {
                chatInput.value = 'Como formular uma mensagem convidativa no WhatsApp para agendar uma aula experimental gratuita com um lead?';
                chatInput.focus();
            }
        });
    });

    chatForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const text = chatInput.value.trim();
        if (!text) return;

        chatInput.value = '';
        appendMessage('user', text);

        chatHistory.push({
            role: 'user',
            parts: [{ text: text }]
        });
        saveHistory();

        chatTypingIndicator.classList.remove('hidden');
        chatMessages.scrollTop = chatMessages.scrollHeight;

        try {
            const apiKey = await loadGeminiKey();
            if (!apiKey) {
                throw new Error("Chave da API do Gemini não configurada.");
            }

            let responseJson = await callGemini(chatHistory, systemInstruction, apiKey);
            
            let loops = 0;
            const maxLoops = 5;
            
            while (loops < maxLoops) {
                const candidate = responseJson.candidates?.[0];
                const parts = candidate?.content?.parts || [];
                const functionCalls = parts.filter(p => p.functionCall);
                
                if (functionCalls.length === 0) {
                    const aiText = extractTextFromParts(parts) || "Desculpe, não consegui obter uma resposta.";
                    chatHistory.push({
                        role: 'model',
                        parts: [{ text: aiText }]
                    });
                    saveHistory();
                    appendMessage('model', aiText);
                    break;
                }
                
                chatHistory.push({
                    role: 'model',
                    parts: parts
                });
                saveHistory();
                
                const responseParts = [];
                for (const call of functionCalls) {
                    const funcName = call.functionCall.name;
                    const args = call.functionCall.args || {};
                    
                    let result = {};
                    if (funcName === "getProspectsSummary") {
                        result = await getProspectsSummary();
                    } else if (funcName === "searchProspects") {
                        result = await searchProspects(args);
                    } else if (funcName === "getProspectDetails") {
                        result = await getProspectDetails(args);
                    } else if (funcName === "searchStudents") {
                        result = await searchStudents(args);
                    } else if (funcName === "getStudentProfile") {
                        result = await getStudentProfile(args);
                    } else if (funcName === "getTasksSummary") {
                        result = await getTasksSummary();
                    } else if (funcName === "getDepartmentDemands") {
                        result = await getDepartmentDemands(args);
                    } else if (funcName === "searchDemands") {
                        result = await searchDemands(args);
                    } else if (funcName === "getDemandDetails") {
                        result = await getDemandDetails(args);
                    } else if (funcName === "searchStoreProducts") {
                        result = await searchStoreProducts(args);
                    } else if (funcName === "getStoreProductDetails") {
                        result = await getStoreProductDetails(args);
                    } else if (funcName === "searchStoreSales") {
                        result = await searchStoreSales(args);
                    } else if (funcName === "getStoreSaleDetails") {
                        result = await getStoreSaleDetails(args);
                    } else if (funcName === "searchStoreOrders") {
                        result = await searchStoreOrders(args);
                    } else if (funcName === "getStoreOrderDetails") {
                        result = await getStoreOrderDetails(args);
                    } else if (funcName === "getStoreBusinessIntelligence") {
                        result = await getStoreBusinessIntelligence(args);
                    } else if (funcName === "createSupportTicket") {
                        result = await createSupportTicket(args);
                    } else if (funcName === "searchLessonPlans") {
                        result = await searchLessonPlans(args);
                    } else if (funcName === "getLessonPlanDetails") {
                        result = await getLessonPlanDetails(args);
                    } else {
                        result = { error: "Função desconhecida." };
                    }
                    
                    responseParts.push({
                        functionResponse: {
                            name: funcName,
                            response: result
                        }
                    });
                }
                
                chatHistory.push({
                    role: 'user',
                    parts: responseParts
                });
                saveHistory();
                
                responseJson = await callGemini(chatHistory, systemInstruction, apiKey);
                loops++;
            }
            
            if (loops >= maxLoops) {
                appendMessage('model', "Erro: Limite de chamadas de ferramentas excedido.");
            }

        } catch (e) {
            console.error("Erro ao enviar mensagem para a IA:", e);
            appendMessage('model', `<span class="text-red-500 font-medium">Erro na comunicação com a IA: ${e.message}</span>`);
            chatHistory.pop();
            saveHistory();
        } finally {
            chatTypingIndicator.classList.add('hidden');
            chatMessages.scrollTop = chatMessages.scrollHeight;
        }
    });
}


function showAlert(message, title = "Aviso") {
    const alertModal = document.getElementById('alertModal');
    const alertTitle = document.getElementById('alertTitle');
    const alertMessage = document.getElementById('alertMessage');
    const closeAlertBtn = document.getElementById('closeAlertBtn');

    if (!alertModal || !alertTitle || !alertMessage || !closeAlertBtn) {
        window.alert(message);
        return;
    }

    alertTitle.textContent = title;
    alertMessage.textContent = message;

    alertModal.classList.remove('hidden');
    alertModal.classList.add('flex');

    closeAlertBtn.onclick = () => {
        alertModal.classList.add('hidden');
        alertModal.classList.remove('flex');
    };
}

function showInviteLinkModal(link) {
    const modal = document.getElementById('inviteLinkModal');
    const linkInput = document.getElementById('inviteLinkInput');
    const copyBtn = document.getElementById('copyInviteLinkBtn');
    const closeBtn = document.getElementById('closeInviteLinkModalBtn');

    if (!modal || !linkInput || !copyBtn || !closeBtn) return;

    linkInput.value = link;

    modal.classList.remove('hidden');
    modal.classList.add('flex');

    const close = () => {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
    };

    copyBtn.onclick = () => {
        linkInput.select();
        document.execCommand('copy');
        copyBtn.innerHTML = '<i class="fas fa-check"></i>';
        setTimeout(() => {
            copyBtn.innerHTML = '<i class="fas fa-copy"></i>';
        }, 2000);
    };

    closeBtn.onclick = close;
}

function showConfirm(message, onConfirm, title = "Confirmar Ação") {
    const confirmModal = document.getElementById('confirmModal');
    const confirmTitle = document.getElementById('confirmTitle');
    const confirmMessage = document.getElementById('confirmMessage');
    const cancelConfirmBtn = document.getElementById('cancelConfirmBtn');
    const confirmActionBtn = document.getElementById('confirmActionBtn');

    if (!confirmModal || !confirmTitle || !confirmMessage || !cancelConfirmBtn || !confirmActionBtn) {
        if (window.confirm(message)) {
            if (typeof onConfirm === 'function') onConfirm();
        }
        return;
    }

    confirmTitle.textContent = title;
    confirmMessage.textContent = message;

    confirmModal.classList.remove('hidden');
    confirmModal.classList.add('flex');

    const close = () => {
        confirmModal.classList.add('hidden');
        confirmModal.classList.remove('flex');
    };

    cancelConfirmBtn.onclick = close;
    confirmActionBtn.onclick = () => {
        close();
        onConfirm();
    };
}

export { setupUIListeners, loadComponents, getAllUsers, showAlert, showConfirm, showInviteLinkModal, getUnidades, invalidateUnidadesCache, getStorePermissions, updateStoreMenuUI, showToast, isPageAllowedForUser, applySidebarPagePermissions };
