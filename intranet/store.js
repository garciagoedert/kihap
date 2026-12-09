import { db } from './firebase-config.js';
import {
    collection, getDocs, query, orderBy, where, limit,
    addDoc, doc, setDoc, updateDoc, deleteDoc, serverTimestamp, getDoc
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import {
    getStorage, ref, uploadBytes, getDownloadURL
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-storage.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";
import { getCurrentUser, checkAdminStatus } from './auth.js';

    // Global cache variables for performance
    let allSales = [];
    let isFullHistoryLoaded = false;
    let currentRenderedSalesCount = 60;
    const SALES_PAGE_SIZE = 60;
    let lastFilteredSalesList = [];

    let allProducts = [];
    let allBanners = [];
    let allCoupons = [];
    let allCheckins = [];
    let searchTimeout = null;
    const mpAccountsMap = new Map();
    const cieloAccountsMap = new Map();

    const resolveSalePaymentAccount = (sale) => {
        if (!sale || typeof sale !== 'object') {
            return { gatewayKey: 'other', gateway: 'Outros', account: 'Não identificado' };
        }
        const prod = sale.productId ? allProducts.find(p => p.id === sale.productId) : null;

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
    };

    const parseSaleCreatedTime = (val) => {
        if (!val) return 0;
        if (typeof val === 'number') return val;
        if (typeof val.toDate === 'function') return val.toDate().getTime();
        if (val.seconds) return val.seconds * 1000;
        const d = new Date(val);
        const t = d.getTime();
        return isNaN(t) ? 0 : t;
    };

    const normalizeSaleForSearch = (sale) => {
        const uName = (sale.userName || '').toLowerCase();
        const pName = (sale.payerName || '').toLowerCase();
        const uEmail = (sale.userEmail || '').toLowerCase();
        sale._searchStr = `${uName} ${pName} ${uEmail}`;
        sale._createdMs = parseSaleCreatedTime(sale.created);
        return sale;
    };

const debounce = (func, delay) => {
    return (...args) => {
        if (searchTimeout) clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => func.apply(null, args), delay);
    };
};

export async function setupStorePage() {
    const currentUser = await getCurrentUser();
    if (!currentUser) {
        localStorage.removeItem('currentUser');
        const redirectTarget = encodeURIComponent(window.location.pathname + window.location.search);
        window.location.href = `login.html?redirect=${redirectTarget}`;
        return;
    }

    const isAdmin = await checkAdminStatus(currentUser);
    const isStore = currentUser && (currentUser.isStore === true || currentUser.isStore === 'true');
    const hasExplicitSub = currentUser && (
        currentUser.isStoreLoja !== undefined ||
        currentUser.isStorePedidos !== undefined ||
        currentUser.isStoreAssinaturas !== undefined ||
        currentUser.isStoreEstoque !== undefined
    );
    const hasLojaAccess = isAdmin || (hasExplicitSub ? (currentUser.isStoreLoja === true || currentUser.isStoreLoja === 'true') : isStore);

    // Tab elements
    const tabDashboard = document.getElementById('tab-dashboard');
    const tabSalesLog = document.getElementById('tab-sales-log');
    const tabManageProducts = document.getElementById('tab-manage-products');
    const tabMarketing = document.getElementById('tab-marketing');
    const tabEvents = document.getElementById('tab-events');
    const contentDashboard = document.getElementById('content-dashboard');
    const contentSalesLog = document.getElementById('content-sales-log');
    const contentManageProducts = document.getElementById('content-manage-products');
    const contentMarketing = document.getElementById('content-marketing');
    const contentManageBanners = document.getElementById('content-manage-banners');
    const contentManageCoupons = document.getElementById('content-manage-coupons');
    const contentManagePayments = document.getElementById('content-manage-payments');
    const contentEvents = document.getElementById('content-events');

    // Marketing sub-tab elements
    const subtabBanners = document.getElementById('subtab-banners');
    const subtabCoupons = document.getElementById('subtab-coupons');
    const subtabPayments = document.getElementById('subtab-payments');
    const pixDiscountForm = document.getElementById('pix-discount-form');
    const pixDiscountEnabled = document.getElementById('pix-discount-enabled');
    const pixDiscountPercentage = document.getElementById('pix-discount-percentage');
    const pixDiscountSimulation = document.getElementById('pix-discount-simulation');
    const pixDiscountStatusMsg = document.getElementById('pix-discount-status-msg');
    const savePixDiscountBtn = document.getElementById('save-pix-discount-btn');

    if (!hasLojaAccess) {
        window.location.href = 'index.html';
        return;
    }

    // Events Tab elements
    const eventProductFilter = document.getElementById('event-product-filter');
    const eventRingFilter = document.getElementById('event-ring-filter');
    const eventUnitFilterBtn = document.getElementById('event-unit-filter-btn');
    const eventUnitFilterPopover = document.getElementById('event-unit-filter-popover');
    const eventUnitFilterLabel = document.getElementById('event-unit-filter-label');
    const eventUnitOptionsList = document.getElementById('event-unit-options-list');
    const eventUnitSelectAllBtn = document.getElementById('event-unit-select-all');
    const eventUnitClearAllBtn = document.getElementById('event-unit-clear-all');
    const eventUnitSearchInput = document.getElementById('event-unit-search-input');
    const eventSelectedUnitsChips = document.getElementById('event-selected-units-chips');
    const eventSearchInput = document.getElementById('event-search-input');
    const eventsTableBody = document.getElementById('events-table-body');
    const totalEventSubscribersElem = document.getElementById('total-event-subscribers');
    const totalEventSeatsElem = document.getElementById('total-event-seats');
    const totalEventCheckinsElem = document.getElementById('total-event-checkins');
    const eventCheckinsSubtitle = document.getElementById('event-checkins-subtitle');
    const kpiCardRegistrations = document.getElementById('kpi-card-registrations');
    const kpiCardSeats = document.getElementById('kpi-card-seats');
    const ringStatsList = document.getElementById('ring-stats-list');
    const eventLocationFilter = document.getElementById('event-location-filter');
    const exportEventXlsxBtn = document.getElementById('export-event-xlsx-btn');
    const exportEventCsvBtn = document.getElementById('export-event-csv-btn');
    const eventTypeTabButtons = document.querySelectorAll('.event-type-tab-btn');
    const eventTypeCountRegistrations = document.getElementById('event-type-count-registrations');
    const eventTypeCountSeats = document.getElementById('event-type-count-seats');
    const eventTypeCountAll = document.getElementById('event-type-count-all');
    const eventActiveSummary = document.getElementById('event-active-summary');
    let allCheckins = [];
    let selectedEventUnits = new Set();
    let eventUnitsCatalog = [];
    let currentEventRecordType = 'registrations';
    let currentFilteredEventSubscribers = [];
    let currentSelectedEventProduct = null;

    // Sales Log elements
    const salesTableBody = document.getElementById('sales-table-body');
    const searchInput = document.getElementById('search-input');
    const unitFilter = document.getElementById('filter-unit');
    const productFilter = document.getElementById('filter-product');
    const periodFilter = document.getElementById('filter-period');
    const customDateContainer = document.getElementById('filter-custom-date');
    const filterStartDate = document.getElementById('filter-start-date');
    const filterEndDate = document.getElementById('filter-end-date');
    const statusFilter = document.getElementById('filter-status');
    const fulfillmentFilter = document.getElementById('filter-fulfillment');
    const toggleFiltersBtn = document.getElementById('toggle-filters-btn');
    const filterGridContainer = document.getElementById('filter-grid-container');
    const exportBtn = document.getElementById('export-btn');
    const modal = document.getElementById('sale-details-modal');
    const closeModalBtn = document.getElementById('close-modal-btn');
    const modalContent = document.getElementById('modal-content');
    const deleteSaleBtnModal = document.getElementById('delete-sale-btn-modal');
    const resendEmailBtnModal = document.getElementById('resend-email-btn-modal');
    const recoverCartBtnModal = document.getElementById('recover-cart-btn-modal');
    const fulfillmentStatusSelect = document.getElementById('sale-fulfillment-status');

    const exportModal = document.getElementById('export-modal'); // Still needed if we want to avoid breaking script, but let's see if we can just remove all of them.

    // Product Management elements
    const productModal = document.getElementById('product-modal');
    const productsCatalogView = document.getElementById('products-catalog-view');
    const productEditorView = document.getElementById('product-editor-view');
    const closeProductEditorBtn = document.getElementById('close-product-editor-btn');
    const productPageTitle = document.getElementById('product-page-title');
    const deleteProductPageBtn = document.getElementById('delete-product-page-btn');
    const editorQrCodeBtn = document.getElementById('editor-qr-code-btn');
    const saveProductPageTrigger = document.getElementById('save-product-page-trigger');
    const productsSearchInput = document.getElementById('products-search-input') || document.getElementById('product-search-input');
    const productsCategoryFilter = document.getElementById('products-category-filter');
    const productsStatusFilter = document.getElementById('products-status-filter');
    const kpiTotalProducts = document.getElementById('kpi-store-total-products') || document.getElementById('kpi-total-products');
    const kpiActiveProducts = document.getElementById('kpi-store-active-products') || document.getElementById('kpi-active-products');
    const kpiTotalStockValue = document.getElementById('kpi-store-inventory-value') || document.getElementById('kpi-total-stock-value');
    const kpiTotalCategories = document.getElementById('kpi-store-categories-count') || document.getElementById('kpi-total-categories');

    const addProductBtn = document.getElementById('add-product-btn');
    const closeProductModalBtn = document.getElementById('close-product-modal-btn');
    const cancelProductModalBtn = document.getElementById('cancel-product-modal-btn');
    const deleteProductBtn = document.getElementById('delete-product-btn');
    const deleteConfirmationModal = document.getElementById('delete-confirmation-modal');
    const cancelDeleteBtn = document.getElementById('cancel-delete-btn');
    const confirmDeleteBtn = document.getElementById('confirm-delete-btn');
    const deleteConfirmationMessage = document.getElementById('delete-confirmation-message');
    const productSearchInput = document.getElementById('product-search-input');

    const productForm = document.getElementById('product-form');
    const productFormTitle = document.getElementById('product-form-title');
    const productIdInput = document.getElementById('product-id');
    const productNameInput = document.getElementById('product-name');
    const productOrderInput = document.getElementById('product-order');
    const reorderProductsBtn = document.getElementById('reorder-products-btn');
    const productPriceInput = document.getElementById('product-price');
    const productPixPriceInput = document.getElementById('product-pix-price');
    const productPromoPriceInput = document.getElementById('product-promo-price');
    const productCostPriceInput = document.getElementById('product-cost-price');
    const profitMarginBadge = document.getElementById('profit-margin-badge');
    const profitMarginValue = document.getElementById('profit-margin-value');
    const productVideoUrlInput = document.getElementById('product-video-url');
    const productSkuInput = document.getElementById('product-sku');
    const productBarcodeInput = document.getElementById('product-barcode');
    const productWeightInput = document.getElementById('product-weight');
    const productLengthInput = document.getElementById('product-length');
    const productWidthInput = document.getElementById('product-width');
    const productHeightInput = document.getElementById('product-height');
    const productFiscalTypeSelect = document.getElementById('product-fiscal-type');
    const productFiscalAccountSelect = document.getElementById('product-fiscal-account');
    const fiscalAccountWrapper = document.getElementById('fiscal-account-wrapper');
    const fiscalNfeFields = document.getElementById('fiscal-nfe-fields');
    const fiscalNfseFields = document.getElementById('fiscal-nfse-fields');
    const productNcmInput = document.getElementById('product-ncm');
    const productOrigemInput = document.getElementById('product-origem');
    const productUnitFiscalInput = document.getElementById('product-unit-fiscal');
    const productCestInput = document.getElementById('product-cest');
    const productNfeTaxClassInput = document.getElementById('product-nfe-tax-class');
    const productNfseServiceCodeInput = document.getElementById('product-nfse-service-code');
    const productNfseCnaeInput = document.getElementById('product-nfse-cnae');
    const productNfseIssRateInput = document.getElementById('product-nfse-iss-rate');
    const productNfseDescriptionInput = document.getElementById('product-nfse-description');
    const productSeoKeywordsInput = document.getElementById('product-seo-keywords');
    const productUrlSlugInput = document.getElementById('product-url-slug');
    const generateKobeDescBtn = document.getElementById('generate-kobe-desc-btn');
    const productCategoryInput = document.getElementById('product-category');
    const productDescriptionInput = document.getElementById('product-description');
    const productImageInput = document.getElementById('product-image');
    const priceTypeRadios = document.querySelectorAll('input[name="price-type"]');
    const fixedPriceContainer = document.getElementById('fixed-price-container');
    const variablePricesContainer = document.getElementById('variable-prices-container');
    const addPriceVariantBtn = document.getElementById('add-price-variant-btn');
    const priceVariantsList = document.getElementById('price-variants-list');
    const lotesContainer = document.getElementById('lotes-container');
    const addLoteBtn = document.getElementById('add-lote-btn');
    const lotesList = document.getElementById('lotes-list');
    const kitContainer = document.getElementById('kit-container');
    const kitBasePriceInput = document.getElementById('kit-base-price');
    const kitDiscountPercentInput = document.getElementById('kit-discount-percent');
    const kitPixPriceInput = document.getElementById('kit-pix-price');
    const kitCatalogSearchWrapper = document.getElementById('kit-catalog-search-wrapper');
    const kitCatalogSearchInput = document.getElementById('kit-catalog-search-input');
    const kitCatalogSearchClearBtn = document.getElementById('kit-catalog-search-clear-btn');
    const kitCatalogSearchResults = document.getElementById('kit-catalog-search-results');
    const kitSummaryOriginal = document.getElementById('kit-summary-original');
    const kitSummaryGifts = document.getElementById('kit-summary-gifts');
    const kitSummarySavings = document.getElementById('kit-summary-savings');
    const kitItemsList = document.getElementById('kit-items-list');
    let kitRowCounter = 0;

    // Differential pricing elements (Staff & Unit prices)
    const toggleDifferentialPricingBtn = document.getElementById('toggle-differential-pricing-btn');
    const differentialPricingContainer = document.getElementById('differential-pricing-container');
    const differentialPricingToggleText = document.getElementById('differential-pricing-toggle-text');
    const differentialPricingChevron = document.getElementById('differential-pricing-chevron');
    const productStaffPriceInput = document.getElementById('product-staff-price');
    const unitPricesGrid = document.getElementById('unit-prices-grid');

    const STORE_UNITS = [
        { id: 'asa-sul', name: 'Asa Sul' },
        { id: 'centro', name: 'Centro (Matriz)' },
        { id: 'coqueiros', name: 'Coqueiros' },
        { id: 'dourados', name: 'Dourados' },
        { id: 'jardim-botanico', name: 'Jardim Botânico' },
        { id: 'lago-sul', name: 'Lago Sul' },
        { id: 'noroeste', name: 'Noroeste' },
        { id: 'pontos-de-ensino', name: 'Pontos de Ensino' },
        { id: 'santa-monica', name: 'Santa Mônica' },
        { id: 'sudoeste', name: 'Sudoeste' },
        { id: 'atadf', name: 'ATADF' }
    ];

    const renderUnitPricesGrid = (unitPrices = {}) => {
        if (!unitPricesGrid) return;
        unitPricesGrid.innerHTML = STORE_UNITS.map(unit => {
            const rawVal = unitPrices ? unitPrices[unit.id] : undefined;
            const val = (rawVal !== undefined && rawVal !== null)
                ? (typeof rawVal === 'object' ? (rawVal.price || '') : rawVal)
                : '';
            return `
                <div class="p-3 bg-white dark:bg-gray-800/80 rounded-xl border border-gray-200 dark:border-gray-700/80 shadow-sm flex flex-col justify-between">
                    <label class="block text-xs font-bold text-gray-800 dark:text-gray-200 mb-1.5 truncate" title="${unit.name}">
                        ${unit.name}
                    </label>
                    <div class="relative">
                        <span class="absolute left-3 top-2 text-xs font-bold text-gray-400">R$</span>
                        <input type="number" 
                            data-unit-id="${unit.id}" 
                            value="${val}" 
                            placeholder="Padrão" 
                            class="unit-price-input w-full pl-9 pr-3 py-1.5 text-xs font-mono font-bold text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 transition-all">
                    </div>
                </div>
            `;
        }).join('');
    };

    let isDifferentialPricingOpen = false;
    const setDifferentialPricingOpen = (isOpen) => {
        isDifferentialPricingOpen = isOpen;
        if (!differentialPricingContainer) return;
        if (isOpen) {
            differentialPricingContainer.classList.remove('hidden');
            if (differentialPricingToggleText) differentialPricingToggleText.textContent = 'Ocultar';
            if (differentialPricingChevron) differentialPricingChevron.classList.add('rotate-180');
        } else {
            differentialPricingContainer.classList.add('hidden');
            if (differentialPricingToggleText) differentialPricingToggleText.textContent = 'Configurar';
            if (differentialPricingChevron) differentialPricingChevron.classList.remove('rotate-180');
        }
    };

    if (toggleDifferentialPricingBtn) {
        toggleDifferentialPricingBtn.addEventListener('click', () => {
            setDifferentialPricingOpen(!isDifferentialPricingOpen);
        });
    }

    renderUnitPricesGrid({});

    // --- Differential Pricing per Variation Management ---
    const diffPricingVariantSelectorContainer = document.getElementById('diff-pricing-variant-selector-container');
    const diffPricingVariantTabs = document.getElementById('diff-pricing-variant-tabs');
    const activeVariantBadgeLabel = document.getElementById('active-variant-badge-label');
    let activeDiffVariantIndex = 0;

    const saveActiveVariantDiffPricing = () => {
        const priceTypeRadio = document.querySelector('input[name="price-type"]:checked');
        if (!priceTypeRadio || priceTypeRadio.value !== 'variable') return;
        const variantItems = priceVariantsList ? priceVariantsList.querySelectorAll('.price-variant-item') : [];
        if (!variantItems[activeDiffVariantIndex]) return;

        const currentItem = variantItems[activeDiffVariantIndex];
        const staffPrice = (productStaffPriceInput && productStaffPriceInput.value.trim() !== '') 
            ? parseInt(productStaffPriceInput.value.trim(), 10) 
            : null;
        const unitPrices = {};
        if (unitPricesGrid) {
            unitPricesGrid.querySelectorAll('.unit-price-input').forEach(input => {
                const uid = input.dataset.unitId;
                const val = input.value.trim();
                if (val !== '' && !isNaN(parseInt(val, 10))) {
                    unitPrices[uid] = parseInt(val, 10);
                }
            });
        }
        currentItem._variantDiffPricing = { staffPrice, unitPrices };
    };

    const loadVariantDiffPricingToInputs = (index) => {
        const variantItems = priceVariantsList ? priceVariantsList.querySelectorAll('.price-variant-item') : [];
        if (!variantItems[index]) return;
        activeDiffVariantIndex = index;
        const item = variantItems[index];
        const diff = item._variantDiffPricing || { staffPrice: null, unitPrices: {} };

        if (productStaffPriceInput) {
            productStaffPriceInput.value = (diff.staffPrice !== undefined && diff.staffPrice !== null) ? diff.staffPrice : '';
        }
        renderUnitPricesGrid(diff.unitPrices || {});

        if (diffPricingVariantTabs) {
            diffPricingVariantTabs.querySelectorAll('.diff-variant-tab-btn').forEach((btn, idx) => {
                const isActive = idx === activeDiffVariantIndex;
                btn.className = `diff-variant-tab-btn px-3.5 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
                    isActive 
                        ? 'bg-blue-600 text-white shadow-md shadow-blue-500/20 ring-2 ring-blue-600 ring-offset-2 dark:ring-offset-gray-900' 
                        : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/60'
                }`;
            });
        }

        const nameInput = item.querySelector('input[name="variant-name"]');
        const activeName = nameInput && nameInput.value.trim() ? nameInput.value.trim() : `Variação ${index + 1}`;
        if (activeVariantBadgeLabel) {
            activeVariantBadgeLabel.textContent = `Variação Ativa: ${activeName}`;
        }
    };

    const refreshDiffPricingVariantTabs = () => {
        const priceTypeRadio = document.querySelector('input[name="price-type"]:checked');
        const isVariable = priceTypeRadio && priceTypeRadio.value === 'variable';
        if (!diffPricingVariantSelectorContainer) return;

        if (!isVariable) {
            diffPricingVariantSelectorContainer.classList.add('hidden');
            return;
        }
        diffPricingVariantSelectorContainer.classList.remove('hidden');

        const variantItems = priceVariantsList ? priceVariantsList.querySelectorAll('.price-variant-item') : [];
        if (variantItems.length === 0) {
            if (diffPricingVariantTabs) diffPricingVariantTabs.innerHTML = '<p class="text-xs text-gray-400 italic">Adicione variações de preço acima para configurar valores específicos por unidade.</p>';
            return;
        }

        if (activeDiffVariantIndex >= variantItems.length) {
            activeDiffVariantIndex = 0;
        }

        if (diffPricingVariantTabs) {
            diffPricingVariantTabs.innerHTML = Array.from(variantItems).map((item, idx) => {
                const nameInput = item.querySelector('input[name="variant-name"]');
                const priceInput = item.querySelector('input[name="variant-price"]');
                const name = nameInput && nameInput.value.trim() ? nameInput.value.trim() : `Variação ${idx + 1}`;
                const priceCentavos = priceInput && priceInput.value.trim() ? parseInt(priceInput.value.trim(), 10) : null;
                const formattedPrice = priceCentavos ? ` (R$ ${(priceCentavos / 100).toFixed(2).replace('.', ',')})` : '';
                const isActive = idx === activeDiffVariantIndex;
                const diff = item._variantDiffPricing || {};
                const hasOverrides = (diff.staffPrice !== null && diff.staffPrice !== undefined && diff.staffPrice !== '') ||
                                     (diff.unitPrices && Object.keys(diff.unitPrices).length > 0);
                const badgeDot = hasOverrides ? `<span class="w-2 h-2 rounded-full bg-emerald-500 inline-block shadow-sm"></span>` : '';
                return `
                    <button type="button" 
                        data-variant-tab-index="${idx}" 
                        class="diff-variant-tab-btn px-3.5 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
                            isActive 
                                ? 'bg-blue-600 text-white shadow-md shadow-blue-500/20 ring-2 ring-blue-600 ring-offset-2 dark:ring-offset-gray-900' 
                                : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/60'
                        }">
                        <span>${name}${formattedPrice}</span>
                        ${badgeDot}
                    </button>
                `;
            }).join('');

            diffPricingVariantTabs.querySelectorAll('.diff-variant-tab-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const targetIdx = parseInt(btn.dataset.variantTabIndex, 10);
                    if (targetIdx !== activeDiffVariantIndex) {
                        saveActiveVariantDiffPricing();
                        loadVariantDiffPricingToInputs(targetIdx);
                    }
                });
            });
        }

        const currentItem = variantItems[activeDiffVariantIndex];
        if (currentItem) {
            const nameInput = currentItem.querySelector('input[name="variant-name"]');
            const activeName = nameInput && nameInput.value.trim() ? nameInput.value.trim() : `Variação ${activeDiffVariantIndex + 1}`;
            if (activeVariantBadgeLabel) {
                activeVariantBadgeLabel.textContent = `Variação Ativa: ${activeName}`;
            }
        }
    };

    const addonsContainer = document.getElementById('addons-container');
    const addAddonBtn = document.getElementById('add-addon-btn');
    const addonsList = document.getElementById('addons-list');

    const productVisibleInput = document.getElementById('product-visible');
    const productAvailableInput = document.getElementById('product-available');
    const productPublicInput = document.getElementById('product-public');
    const productIsTicketInput = document.getElementById('product-is-ticket');
    const productIsSubscriptionInput = document.getElementById('product-is-subscription');
    const productAvailabilityDateInput = document.getElementById('product-availability-date');
    const productAskProfessorInput = document.getElementById('product-ask-professor');
    const availableProfessorsContainer = document.getElementById('available-professors-container');
    const availableProfessorsInput = document.getElementById('product-available-professors');
    const productAskAgeInput = document.getElementById('product-ask-age');
    const productControlStockInput = document.getElementById('product-control-stock');
    const stockContainer = document.getElementById('stock-container');
    const productStockQuantityInput = document.getElementById('product-stock-quantity');
    const productHasSizesInput = document.getElementById('product-has-sizes');
    const productSizesContainer = document.getElementById('product-sizes-container');
    const productSizesInput = document.getElementById('product-sizes');
    const productCustomUnitsInput = document.getElementById('product-custom-units');
    const productSizesLabelInput = document.getElementById('product-sizes-label');
    const productVariantsLabelInput = document.getElementById('product-variants-label');
    const recommendedProductsSelect = document.getElementById('recommended-products');
    const productPaymentProviderSelect = document.getElementById('product-payment-provider');
    const productMpAccountWrapper = document.getElementById('product-mp-account-wrapper');
    const productMpAccountSelect = document.getElementById('product-mp-account');
    const productCieloAccountWrapper = document.getElementById('product-cielo-account-wrapper');
    const productCieloAccountSelect = document.getElementById('product-cielo-account');
    const productMpSplitInput = document.getElementById('product-mp-split');

    const syncPaymentProviderUI = () => {
        const provider = productPaymentProviderSelect ? productPaymentProviderSelect.value : 'mercadopago';
        const isCielo = provider === 'cielo';
        if (productMpAccountWrapper) productMpAccountWrapper.classList.toggle('hidden', isCielo);
        if (productCieloAccountWrapper) productCieloAccountWrapper.classList.toggle('hidden', !isCielo);
    };

    if (productPaymentProviderSelect) {
        productPaymentProviderSelect.addEventListener('change', syncPaymentProviderUI);
    }

    const syncProductFiscalUI = () => {
        const fiscalType = productFiscalTypeSelect ? productFiscalTypeSelect.value : 'none';
        if (fiscalAccountWrapper) fiscalAccountWrapper.classList.toggle('hidden', fiscalType === 'none');
        if (fiscalNfeFields) fiscalNfeFields.classList.toggle('hidden', fiscalType !== 'nfe');
        if (fiscalNfseFields) fiscalNfseFields.classList.toggle('hidden', fiscalType !== 'nfse');
    };

    if (productFiscalTypeSelect) {
        productFiscalTypeSelect.addEventListener('change', syncProductFiscalUI);
    }
    const subscriptionFrequencyContainer = document.getElementById('subscription-frequency-container');
    const subscriptionFrequencyInput = document.getElementById('subscription-frequency');
    const saveProductBtn = document.getElementById('save-product-btn');
    const productsTableBody = document.getElementById('products-table-body');
    const sendBulkEmailsBtn = document.getElementById('send-bulk-emails-btn');
    const productIsEventInput = document.getElementById('product-is-event');
    const productEventAddressInput = document.getElementById('product-event-address');
    const eventConfigContainer = document.getElementById('event-config-container');
    const eventSlotsList = document.getElementById('event-slots-list');
    const addEventSlotBtn = document.getElementById('add-event-slot-btn');

    // Seat Map & Sessions Management elements
    const productHasSeatMapInput = document.getElementById('product-has-seat-map');
    const seatMapConfigContainer = document.getElementById('seat-map-config-container');
    const seatMapLayoutTypeInput = document.getElementById('seat-map-layout-type');
    const seatMapLayoutHint = document.getElementById('seat-map-layout-hint');
    const arena360Settings = document.getElementById('arena-360-settings');
    const seatMapTopRowsInput = document.getElementById('seat-map-top-rows');
    const seatMapSideColsInput = document.getElementById('seat-map-side-cols');
    const seatMapRowsInput = document.getElementById('seat-map-rows');
    const seatMapColsInput = document.getElementById('seat-map-cols');
    const seatMapStageLabelInput = document.getElementById('seat-map-stage-label');
    const eventSessionsContainer = document.getElementById('event-sessions-container');
    const btnAddEventSession = document.getElementById('btn-add-event-session');
    const intranetSeatMapSessionSelect = document.getElementById('intranet-seat-map-session-select');
    const btnRenderSeatGrid = document.getElementById('btn-render-seat-grid');
    const intranetSeatGridContainer = document.getElementById('intranet-seat-grid-container');
    const previewStageLabel = document.getElementById('preview-stage-label');
    let currentDisabledSeats = new Set();
    let currentProductSeatsState = {};

    // Multi-Location Management elements
    const productHasLocationsInput = document.getElementById('product-has-locations');
    const eventLocationsBar = document.getElementById('event-locations-bar');
    const btnAddEventLocation = document.getElementById('btn-add-event-location');
    const eventLocationsTabsContainer = document.getElementById('event-locations-tabs-container');
    const activeLocationNameInput = document.getElementById('active-location-name');
    const activeLocationVenueInput = document.getElementById('active-location-venue');
    const activeLocationAddressInput = document.getElementById('active-location-address');
    const activeLocationPriceInput = document.getElementById('active-location-price');
    const activeLocationExtraTicketPriceInput = document.getElementById('active-location-extra-ticket-price');
    const activeLocationHalfPriceInput = document.getElementById('active-location-half-price');
    const activeLocationSalesClosedInput = document.getElementById('active-location-sales-closed');
    const activeLocationRegistrationClosedInput = document.getElementById('active-location-registration-closed');
    const activeLocationSeatsClosedInput = document.getElementById('active-location-seats-closed');
    const singleLocationSalesControls = document.getElementById('single-location-sales-controls');
    const productRegistrationClosedInput = document.getElementById('product-registration-closed');
    const productSeatsClosedInput = document.getElementById('product-seats-closed');
    let currentLocationsList = [];
    let activeLocationIndex = 0;

    // Extra Ticket Pricing elements (Modo Graduação / Inscrição com Acompanhantes)
    const productHasExtraTicketPriceInput = document.getElementById('product-has-extra-ticket-price');
    const productMultiSessionSingleChargeInput = document.getElementById('product-multi-session-single-charge');
    const extraTicketPriceContainer = document.getElementById('extra-ticket-price-container');
    const productExtraTicketPriceInput = document.getElementById('product-extra-ticket-price');
    const productIncludedTicketsCountInput = document.getElementById('product-included-tickets-count');

    // Meia-Entrada elements (Ingressos & Espetáculos)
    const productHasHalfPriceInput = document.getElementById('product-has-half-price');
    const halfPriceContainer = document.getElementById('half-price-container');
    const productHalfPriceInput = document.getElementById('product-half-price');
    const productHalfPricePixInput = document.getElementById('product-half-price-pix');
    const productExtraTicketHalfPriceInput = document.getElementById('product-extra-ticket-half-price');
    const extraTicketHalfPriceBox = document.getElementById('extra-ticket-half-price-box');
    const btnCalcHalfPrice = document.getElementById('btn-calc-half-price');
    const btnCalcExtraHalfPrice = document.getElementById('btn-calc-extra-half-price');

    // Banner Management elements
    const bannerForm = document.getElementById('banner-form');
    const bannerFormTitle = document.getElementById('banner-form-title');
    const bannerIdInput = document.getElementById('banner-id');
    const bannerImageInput = document.getElementById('banner-image');
    const bannerTitleInput = document.getElementById('banner-title');
    const bannerPlacementSelect = document.getElementById('banner-placement');
    const bannerLinkInput = document.getElementById('banner-link');
    const bannerActiveInput = document.getElementById('banner-active');
    const saveBannerBtn = document.getElementById('save-banner-btn');
    const cancelBannerEditBtn = document.getElementById('cancel-banner-edit-btn');
    const bannersList = document.getElementById('banners-list');

    // Quick links for banner
    document.querySelectorAll('.banner-quick-link').forEach(btn => {
        btn.addEventListener('click', () => {
            if (bannerLinkInput) {
                bannerLinkInput.value = btn.dataset.link;
                bannerLinkInput.focus();
            }
        });
    });

    // Coupon Management elements
    const couponForm = document.getElementById('coupon-form');
    const couponFormTitle = document.getElementById('coupon-form-title');
    const couponIdInput = document.getElementById('coupon-id');
    const couponCodeInput = document.getElementById('coupon-code');
    const couponTypeInput = document.getElementById('coupon-type');
    const couponValueInput = document.getElementById('coupon-value');
    const couponExpiryInput = document.getElementById('coupon-expiry');
    const saveCouponBtn = document.getElementById('save-coupon-btn');
    const cancelCouponEditBtn = document.getElementById('cancel-coupon-edit-btn');
    const couponsTableBody = document.getElementById('coupons-table-body');

    // Manual Sale elements
    const addManualSaleBtn = document.getElementById('add-manual-sale-btn');
    const manualSaleModal = document.getElementById('manual-sale-modal');
    const manualSaleForm = document.getElementById('manual-sale-form');
    const closeManualSaleModalBtn = document.getElementById('close-manual-sale-modal-btn');
    const cancelManualSaleBtn = document.getElementById('cancel-manual-sale-btn');
    const manualSalePaymentMethod = document.getElementById('manual-sale-payment-method');
    const manualSaleCardDetails = document.getElementById('manual-sale-card-details');
    const manualSalePixDetails = document.getElementById('manual-sale-pix-details');
    const manualSaleCashDetails = document.getElementById('manual-sale-cash-details');
    const manualSaleProductsContainer = document.getElementById('manual-sale-products-container');
    const addManualSaleProductBtn = document.getElementById('add-manual-sale-product-btn');
    const manualSaleAmountInput = document.getElementById('manual-sale-amount');
    const manualSaleUnitSelect = document.getElementById('manual-sale-user-unit');


    let currentOpenSaleId = null;
    let currentTransferSale = null;
    let currentTransferProduct = null;
    let currentTransferSelectedSeatId = null;
    let currentTransferTargetSession = null;
    let currentTransferReservedSeats = {};

    // Transfer Seat Modal Elements
    const transferSeatBtnModal = document.getElementById('transfer-seat-btn-modal');
    const transferSeatDialog = document.getElementById('transfer-seat-dialog');
    const closeTransferSeatBtn = document.getElementById('close-transfer-seat-btn');
    const cancelTransferSeatBtn = document.getElementById('cancel-transfer-seat-btn');
    const confirmTransferSeatBtn = document.getElementById('confirm-transfer-seat-btn');
    const transferTargetSessionSelect = document.getElementById('transfer-target-session-select');
    const transferSeatGridContainer = document.getElementById('transfer-seat-grid-container');
    const transferSelectedSeatLabel = document.getElementById('transfer-selected-seat-label');
    const transferAutoResendEmail = document.getElementById('transfer-auto-resend-email');
    const transferModalStudentName = document.getElementById('transfer-modal-student-name');
    const transferModalStudentEmail = document.getElementById('transfer-modal-student-email');
    const transferModalCurrentInfo = document.getElementById('transfer-modal-current-info');
    const transferModalProductName = document.getElementById('transfer-modal-product-name');

    // --- Tab Switching Logic ---
    const storeTablist = document.getElementById('store-tablist');
    const orderedTabs = [
        { id: 'dashboard', el: tabDashboard },
        { id: 'sales', el: tabSalesLog },
        { id: 'products', el: tabManageProducts },
        { id: 'marketing', el: tabMarketing },
        { id: 'events', el: tabEvents }
    ];

    function switchTab(activeTab) {
        orderedTabs.forEach(tab => {
            if (!tab.el) return;
            const isSelected = tab.id === activeTab;
            tab.el.setAttribute('aria-selected', isSelected ? 'true' : 'false');
            tab.el.setAttribute('tabindex', isSelected ? '0' : '-1');
            if (isSelected) {
                tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
        });

        [contentDashboard, contentSalesLog, contentManageProducts, contentMarketing, contentEvents].forEach(content => {
            if (!content) return;
            content.classList.add('hidden');
            content.removeAttribute('tabindex');
        });

        if (activeTab === 'dashboard' && contentDashboard) {
            contentDashboard.classList.remove('hidden');
            if (allSales.length === 0 || !isFullHistoryLoaded) {
                fetchSales(true).then(() => {
                    populateBIFilters();
                    updateBIDashboard();
                });
            } else {
                populateBIFilters();
                updateBIDashboard();
            }
        } else if (activeTab === 'sales' && contentSalesLog) {
            contentSalesLog.classList.remove('hidden');
            if (allSales.length === 0) {
                fetchSales(false).then(() => applyFilters());
            } else {
                applyFilters();
            }
        } else if (activeTab === 'products' && contentManageProducts) {
            contentManageProducts.classList.remove('hidden');
            if (allProducts.length === 0) fetchProducts();
        } else if (activeTab === 'marketing' && contentMarketing) {
            contentMarketing.classList.remove('hidden');
            if (allBanners.length === 0) fetchBanners();
        } else if (activeTab === 'events' && contentEvents) {
            populateEventFilter();
            fetchEventSubscribers();
            contentEvents.classList.remove('hidden');
        }
    }

    // --- Marketing Sub-tab Switching Logic ---
    function switchMarketingSubTab(activeSubTab) {
        const subtabs = [
            { id: 'banners', el: subtabBanners },
            { id: 'coupons', el: subtabCoupons },
            { id: 'payments', el: subtabPayments }
        ];

        subtabs.forEach(tab => {
            if (!tab.el) return;
            if (tab.id === activeSubTab) {
                tab.el.classList.add('bg-white', 'dark:bg-gray-700', 'text-primary', 'shadow-sm');
                tab.el.classList.remove('text-gray-500', 'dark:text-gray-400', 'hover:text-gray-700', 'dark:hover:text-gray-200');
            } else {
                tab.el.classList.remove('bg-white', 'dark:bg-gray-700', 'text-primary', 'shadow-sm');
                tab.el.classList.add('text-gray-500', 'dark:text-gray-400', 'hover:text-gray-700', 'dark:hover:text-gray-200');
            }
        });

        [contentManageBanners, contentManageCoupons, contentManagePayments].forEach(content => {
            if (content) content.classList.add('hidden');
        });

        if (activeSubTab === 'banners' && contentManageBanners) {
            contentManageBanners.classList.remove('hidden');
            fetchBanners();
        } else if (activeSubTab === 'coupons' && contentManageCoupons) {
            contentManageCoupons.classList.remove('hidden');
            fetchCoupons();
        } else if (activeSubTab === 'payments' && contentManagePayments) {
            contentManagePayments.classList.remove('hidden');
            fetchPaymentSettings();
        }
    }

    if (tabDashboard) tabDashboard.addEventListener('click', () => {
        console.log('[Store] Switching to BI Dashboard');
        switchTab('dashboard');
    });
    if (tabSalesLog) tabSalesLog.addEventListener('click', () => {
        console.log('[Store] Switching to Sales Log');
        switchTab('sales');
        if (allSales.length === 0) fetchSales().then(() => applyFilters());
    });
    if (tabManageProducts) tabManageProducts.addEventListener('click', () => {
        console.log('[Store] Switching to Products');
        switchTab('products');
        if (allProducts.length === 0) fetchProducts();
    });
    if (tabMarketing) tabMarketing.addEventListener('click', () => {
        console.log('[Store] Switching to Marketing');
        switchTab('marketing');
        // Initial fetch for marketing if needed
    });
    if (tabEvents) tabEvents.addEventListener('click', () => {
        console.log('[Store] Switching to Events');
        switchTab('events');
        populateEventFilter();
        if (allCheckins.length === 0) fetchEventSubscribers();
    });

    if (storeTablist) {
        const tabButtons = orderedTabs.map(t => t.el).filter(Boolean);
        storeTablist.addEventListener('keydown', (e) => {
            const idx = tabButtons.indexOf(document.activeElement);
            if (idx === -1) return;
            let nextIdx = null;
            if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
            else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
            else if (e.key === 'Home') nextIdx = 0;
            else if (e.key === 'End') nextIdx = tabButtons.length - 1;
            if (nextIdx !== null) {
                e.preventDefault();
                tabButtons[nextIdx].focus();
                tabButtons[nextIdx].click();
            }
        });
    }

    if (subtabBanners) subtabBanners.addEventListener('click', () => switchMarketingSubTab('banners'));
    if (subtabCoupons) subtabCoupons.addEventListener('click', () => switchMarketingSubTab('coupons'));
    if (subtabPayments) subtabPayments.addEventListener('click', () => switchMarketingSubTab('payments'));
    




    // --- Filter Toggle Logic ---
    if (toggleFiltersBtn && filterGridContainer) {
        toggleFiltersBtn.addEventListener('click', () => {
            const isHidden = filterGridContainer.classList.toggle('hidden');
            const isExpanded = !isHidden;
            toggleFiltersBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
            toggleFiltersBtn.classList.toggle('!bg-[#111111]', isExpanded);
            toggleFiltersBtn.classList.toggle('!text-[#FACC15]', isExpanded);
            toggleFiltersBtn.classList.toggle('!border-[#111111]', isExpanded);
        });
    }

    // --- Manual Sale Modal Logic ---
    const updateManualSaleTotal = () => {
        let total = 0;
        const productRows = manualSaleProductsContainer.querySelectorAll('.manual-sale-product-row');
        productRows.forEach(row => {
            const priceInput = row.querySelector('.manual-sale-product-price');
            const price = parseInt(priceInput.value, 10) || 0;
            total += price;
        });
        manualSaleAmountInput.value = total;
    };

    const addManualSaleProductRow = () => {
        const row = document.createElement('div');
        row.className = 'manual-sale-product-row grid grid-cols-3 gap-2 items-center';

        const productSelect = document.createElement('select');
        productSelect.className = 'manual-sale-product-select col-span-2 w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500';
        productSelect.innerHTML = '<option value="">Selecione um produto</option>';
        allProducts.forEach(product => {
            const option = document.createElement('option');
            option.value = product.id;
            option.textContent = product.name;
            option.dataset.price = product.price;
            productSelect.appendChild(option);
        });

        const priceInput = document.createElement('input');
        priceInput.type = 'number';
        priceInput.className = 'manual-sale-product-price w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500';
        priceInput.placeholder = 'Preço';

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'remove-manual-sale-product-btn text-red-500 hover:text-red-400';
        removeBtn.innerHTML = '&times;';

        row.appendChild(productSelect);
        row.appendChild(priceInput);
        row.appendChild(removeBtn);
        manualSaleProductsContainer.appendChild(row);

        productSelect.addEventListener('change', () => {
            const selectedOption = productSelect.options[productSelect.selectedIndex];
            if (selectedOption.dataset.price) {
                priceInput.value = selectedOption.dataset.price;
            }
            updateManualSaleTotal();
        });

        priceInput.addEventListener('input', updateManualSaleTotal);

        removeBtn.addEventListener('click', () => {
            row.remove();
            updateManualSaleTotal();
        });
    };

    const openManualSaleModal = () => {
        manualSaleForm.reset();
        manualSaleProductsContainer.innerHTML = '';
        addManualSaleProductRow();
        updateManualSaleTotal();

        const units = [...new Set(allSales.map(sale => sale.userUnit).filter(Boolean))];
        manualSaleUnitSelect.innerHTML = '<option value="">Selecione uma unidade</option>';
        units.sort().forEach(unit => {
            const option = document.createElement('option');
            option.value = unit;
            option.textContent = unit.charAt(0).toUpperCase() + unit.slice(1).replace('-', ' ');
            manualSaleUnitSelect.appendChild(option);
        });

        manualSaleModal.classList.remove('hidden');
    };

    if (addManualSaleProductBtn) addManualSaleProductBtn.addEventListener('click', addManualSaleProductRow);

    const closeManualSaleModal = () => {
        manualSaleModal.classList.add('hidden');
    };

    if (addManualSaleBtn) addManualSaleBtn.addEventListener('click', openManualSaleModal);
    if (closeManualSaleModalBtn) closeManualSaleModalBtn.addEventListener('click', closeManualSaleModal);
    if (cancelManualSaleBtn) cancelManualSaleBtn.addEventListener('click', closeManualSaleModal);

    if (manualSalePaymentMethod) manualSalePaymentMethod.addEventListener('change', (e) => {
        manualSaleCardDetails.classList.add('hidden');
        manualSalePixDetails.classList.add('hidden');
        manualSaleCashDetails.classList.add('hidden');
        if (e.target.value === 'card') {
            manualSaleCardDetails.classList.remove('hidden');
        } else if (e.target.value === 'pix') {
            manualSalePixDetails.classList.remove('hidden');
        } else if (e.target.value === 'cash') {
            manualSaleCashDetails.classList.remove('hidden');
        }
    });

    if (manualSaleForm) manualSaleForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const saveBtn = document.getElementById('save-manual-sale-btn');
        saveBtn.disabled = true;
        saveBtn.textContent = 'Salvando...';

        try {
            const productRows = manualSaleProductsContainer.querySelectorAll('.manual-sale-product-row');
            const items = [];
            productRows.forEach(row => {
                const productSelect = row.querySelector('.manual-sale-product-select');
                const priceInput = row.querySelector('.manual-sale-product-price');
                const selectedOption = productSelect.options[productSelect.selectedIndex];
                if (selectedOption.value) {
                    items.push({
                        productId: selectedOption.value,
                        productName: selectedOption.textContent,
                        amount: parseInt(priceInput.value, 10) || 0
                    });
                }
            });

            if (items.length === 0) {
                alert('Adicione pelo menos um produto.');
                return;
            }

            const saleData = {
                saleType: 'manual',
                userName: document.getElementById('manual-sale-user-name').value,
                userEmail: document.getElementById('manual-sale-user-email').value,
                userPhone: document.getElementById('manual-sale-user-phone').value,
                userCpf: document.getElementById('manual-sale-user-cpf').value,
                userGraduacao: document.getElementById('manual-sale-user-graduacao').value,
                userUnit: document.getElementById('manual-sale-user-unit').value,
                userAge: document.getElementById('manual-sale-user-age').value || null,
                chosenVariant: document.getElementById('manual-sale-user-variant').value || null,
                items: items,
                productName: items.map(i => i.productName).join(', '),
                productId: items[0].productId,
                amountTotal: parseInt(manualSaleAmountInput.value, 10),
                paymentStatus: 'paid',
                created: serverTimestamp(),
                details: document.getElementById('manual-sale-details').value,
                paymentDetails: {
                    method: manualSalePaymentMethod.value,
                }
            };

            if (saleData.paymentDetails.method === 'credit') {
                saleData.amountTotal = 0;
            }

            if (saleData.paymentDetails.method === 'card') {
                saleData.paymentDetails.cardLast4 = document.getElementById('manual-sale-card-last4').value;
                saleData.paymentDetails.cardBrand = document.getElementById('manual-sale-card-brand').value;
                saleData.paymentDetails.authCode = document.getElementById('manual-sale-card-auth').value;
            }

            await addDoc(collection(db, 'inscricoesFaixaPreta'), saleData);

            alert('Venda manual adicionada com sucesso!');
            closeManualSaleModal();
            await fetchSales();
            applyFilters();

        } catch (error) {
            console.error('Error adding manual sale:', error);
            alert('Erro ao adicionar venda manual.');
        } finally {
            saveBtn.disabled = false;
            saveBtn.textContent = 'Salvar Venda';
        }
    });


    // --- Helper Functions ---
    const getFulfillmentStatusLabel = (status) => {
        switch (status) {
            case 'processing': return 'Em Preparação';
            case 'shipped': return 'Enviado';
            case 'delivered': return 'Entregue';
            case 'returned': return 'Devolvido';
            case 'canceled': return 'Cancelado';
            default: return 'Pendente';
        }
    };

    const renderFulfillmentStatusTag = (status) => {
        let badgeClass = 'kihap-badge-neutral';
        let iconClass = 'fa-clock';
        let text = 'Pendente';

        switch (status) {
            case 'processing':
                badgeClass = 'kihap-badge-info';
                iconClass = 'fa-box-open';
                text = 'Em Preparação';
                break;
            case 'shipped':
                badgeClass = 'kihap-badge-info';
                iconClass = 'fa-shipping-fast';
                text = 'Enviado';
                break;
            case 'delivered':
                badgeClass = 'kihap-badge-paid';
                iconClass = 'fa-check-double';
                text = 'Entregue';
                break;
            case 'returned':
                badgeClass = 'kihap-badge-pending';
                iconClass = 'fa-undo';
                text = 'Devolvido';
                break;
            case 'canceled':
                badgeClass = 'kihap-badge-canceled';
                iconClass = 'fa-times-circle';
                text = 'Cancelado';
                break;
            default:
                break;
        }

        return `<span class="kihap-badge ${badgeClass}"><i class="fas ${iconClass} text-[9px]" aria-hidden="true"></i><span>${text}</span></span>`;
    };

    const renderStatusTag = (status) => {
        if (!status) return 'N/A';

        const statusMap = {
            'paid': { text: 'Pago', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
            'approved': { text: 'Pago', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
            'active': { text: 'Ativa', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
            'authorized': { text: 'Ativa', cls: 'kihap-badge-paid', icon: 'fa-check-circle' },
            'cancelled': { text: 'Cancelado', cls: 'kihap-badge-canceled', icon: 'fa-ban' },
            'canceled': { text: 'Cancelado', cls: 'kihap-badge-canceled', icon: 'fa-ban' },
            'pending': { text: 'Pendente', cls: 'kihap-badge-pending', icon: 'fa-clock' }
        };
        const config = statusMap[status] || { text: 'Pendente', cls: 'kihap-badge-pending', icon: 'fa-clock' };

        return `<span class="kihap-badge ${config.cls}"><i class="fas ${config.icon} text-[9px]" aria-hidden="true"></i><span>${config.text}</span></span>`;
    };

    const escapeFiscalHtml = (val) => String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const renderFiscalStatusTag = (fiscal) => {
        if (!fiscal || !fiscal.status || fiscal.status === 'not_required') return '';

        const typeLabel = fiscal.type === 'nfse' ? 'NFS-e' : 'NF-e';
        const numLabel = fiscal.numero ? ` #${escapeFiscalHtml(fiscal.numero)}` : '';
        const map = {
            approved: { text: `${typeLabel}${numLabel}`, cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20', icon: 'fa-check-circle' },
            issued: { text: `${typeLabel}${numLabel}`, cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20', icon: 'fa-check-circle' },
            processing: { text: `${typeLabel} Processando`, cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border border-blue-500/20', icon: 'fa-spinner fa-spin' },
            pending: { text: `${typeLabel} Na Fila`, cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border border-blue-500/20', icon: 'fa-clock' },
            pending_manual: { text: `${typeLabel} Manual`, cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/20', icon: 'fa-hand-pointer' },
            awaiting_config: { text: 'Aguardando Webmania', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25', icon: 'fa-hourglass-half' },
            rejected: { text: `${typeLabel} Rejeitada`, cls: 'bg-red-500/15 text-red-600 dark:text-red-400 border border-red-500/20', icon: 'fa-times-circle' },
            error: { text: `Erro ${typeLabel}`, cls: 'bg-red-500/15 text-red-600 dark:text-red-400 border border-red-500/20', icon: 'fa-exclamation-triangle' },
            canceled: { text: `${typeLabel} Cancelada`, cls: 'bg-gray-500/15 text-gray-500 dark:text-gray-400 border border-gray-500/20', icon: 'fa-ban' }
        };
        const cfg = map[fiscal.status] || { text: escapeFiscalHtml(fiscal.status), cls: 'bg-gray-500/15 text-gray-400', icon: 'fa-file-invoice' };
        return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${cfg.cls}" title="Status Fiscal (Webmania)"><i class="fas ${cfg.icon} text-[9px]"></i>${cfg.text}</span>`;
    };

    // --- Sales Log Logic ---
    const fetchSales = async (loadAllHistory = false) => {
        if (isFullHistoryLoaded && !loadAllHistory) {
            return;
        }

        if (salesTableBody) {
            salesTableBody.innerHTML = '<tr><td colspan="8" class="text-center p-8 text-gray-500"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando vendas...</td></tr>';
        }
        try {
            let querySnapshot;
            try {
                if (loadAllHistory) {
                    const q = query(collection(db, 'inscricoesFaixaPreta'), orderBy('created', 'desc'));
                    querySnapshot = await getDocs(q);
                    isFullHistoryLoaded = true;
                } else {
                    // Fast initial load: last 350 sales (instantly fast and covers recent activity)
                    const q = query(collection(db, 'inscricoesFaixaPreta'), orderBy('created', 'desc'), limit(350));
                    querySnapshot = await getDocs(q);
                }
            } catch (errOrderBy) {
                console.warn('[Store] Fallback to simple query for sales:', errOrderBy);
                querySnapshot = await getDocs(collection(db, 'inscricoesFaixaPreta'));
                isFullHistoryLoaded = true;
            }

            allSales = querySnapshot.docs.map(doc => normalizeSaleForSearch({ id: doc.id, ...doc.data() }));
            window.allSales = allSales;
            allSales.sort((a, b) => (b._createdMs || 0) - (a._createdMs || 0));

            applyFilters();
        } catch (error) {
            console.error('Error fetching sales:', error);
            if (salesTableBody) {
                salesTableBody.innerHTML = '<tr><td colspan="8" class="text-center p-8 text-red-500">Erro ao carregar vendas. (' + (error.message || error) + ')</td></tr>';
            }
        }
    };

    const renderSalesRows = (salesToDisplay, limitCount) => {
        if (!salesTableBody) return;
        
        if (salesToDisplay.length === 0) {
            salesTableBody.innerHTML = '<tr><td colspan="8" class="text-center p-8 text-gray-500 italic">Nenhuma venda encontrada com os filtros atuais.</td></tr>';
            const loadMoreContainer = document.getElementById('sales-load-more-container');
            if (loadMoreContainer) loadMoreContainer.classList.add('hidden');
            return;
        }

        const visibleSales = salesToDisplay.slice(0, limitCount);
        const fragment = document.createDocumentFragment();

        visibleSales.forEach((sale, index) => {
            const row = document.createElement('tr');
            // Apply store-deferred-row to rows below initial fold (index >= 15) for smooth scrolling
            const deferredClass = index >= 15 ? 'store-deferred-row' : '';
            row.className = `border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/40 cursor-pointer transition-colors group ${deferredClass}`;
            row.dataset.saleId = sale.id;

            const date = sale._createdMs ? new Date(sale._createdMs).toLocaleString('pt-BR') : (sale.created ? (sale.created.toDate ? sale.created.toDate().toLocaleString('pt-BR') : new Date(sale.created).toLocaleString('pt-BR')) : 'N/A');
            const amount = ((sale.amountTotal || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: sale.currency || 'BRL' });

            let nameDisplay = `<div class="text-gray-900 dark:text-white font-bold">${sale.userName || 'N/A'}</div>`;
            if (sale.payerName && sale.payerName !== sale.userName) {
                nameDisplay += `<div class="text-[10px] text-gray-500 dark:text-gray-400 font-normal mt-0.5">Responsável: ${sale.payerName}</div>`;
            }
            if (sale.saleType === 'manual') {
                nameDisplay += `<div class="mt-1"><span class="px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-blue-600 bg-blue-50 dark:text-blue-400 dark:bg-blue-900/30 rounded-full border border-blue-100 dark:border-transparent">Manual</span></div>`;
            }

            let productDisplay = `<span class="font-bold text-gray-900 dark:text-white">${sale.productName || 'N/A'}</span>`;
            if (sale.isMatricula || sale.productId === 'matricula-online') {
                productDisplay += `<div class="mt-1 flex items-center gap-1.5">
                    <span class="px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-amber-700 bg-amber-100 dark:text-yellow-400 dark:bg-yellow-500/20 rounded-md border border-amber-300 dark:border-yellow-500/30">
                        <i class="fas fa-graduation-cap mr-1"></i> Matrícula • ${sale.userUnit || 'Geral'}
                    </span>
                </div>`;
            }
            if (sale.seatId) {
                productDisplay += `<div class="mt-1 flex flex-wrap items-center gap-1">
                    ${sale.sessionLabel ? `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 rounded">${sale.sessionLabel}</span>` : ''}
                    <span class="px-1.5 py-0.5 text-[9px] font-black bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 rounded"><i class="fas fa-chair mr-0.5"></i> Cadeira ${sale.seatId}</span>
                </div>`;
            }
            if (sale.recommendedItems && sale.recommendedItems.length > 0) {
                const recommendedNames = sale.recommendedItems.map(item => `${item.productName} (x${item.quantity})`).join(', ');
                productDisplay += `<div class="text-[10px] text-gray-400 mt-0.5">+ ${recommendedNames}</div>`;
            }

            row.innerHTML = `
                <td data-label="Nome do Cliente">
                    ${nameDisplay}
                </td>
                <td class="text-sm kihap-muted-text" data-label="Email">${sale.userEmail || 'N/A'}</td>
                <td data-label="Produto">${productDisplay}</td>
                <td class="font-bold kihap-tabular" data-label="Valor">${amount}</td>
                <td data-label="Status do Pagamento">
                    <div class="flex flex-col items-start gap-1">
                        ${renderStatusTag(sale.paymentStatus)}
                        ${renderFiscalStatusTag(sale.fiscal)}
                    </div>
                </td>
                <td data-label="Entrega">${renderFulfillmentStatusTag(sale.fulfillmentStatus)}</td>
                <td class="text-[11px] font-medium kihap-muted-text kihap-tabular" data-label="Data da Compra">${date}</td>
                <td class="text-center" data-label="Ações">
                    <button type="button" class="update-status-btn kihap-action-icon-btn"
                        data-sale-id="${sale.id}" title="Ver Detalhes" aria-label="Ver detalhes da venda de ${escapeFiscalHtml(sale.userName || 'cliente')}">
                        <i class="fas fa-eye text-xs" aria-hidden="true"></i>
                    </button>
                </td>
            `;
            fragment.appendChild(row);
        });

        salesTableBody.innerHTML = '';
        salesTableBody.appendChild(fragment);

        // Update load more button
        const loadMoreContainer = document.getElementById('sales-load-more-container');
        const loadedCountSpan = document.getElementById('sales-loaded-count');
        const totalCountSpan = document.getElementById('sales-total-count');

        if (loadMoreContainer && loadedCountSpan && totalCountSpan) {
            if (salesToDisplay.length > limitCount) {
                loadedCountSpan.textContent = limitCount;
                totalCountSpan.textContent = salesToDisplay.length;
                loadMoreContainer.classList.remove('hidden');
            } else {
                loadMoreContainer.classList.add('hidden');
            }
        }
    };

    const displaySales = (salesToDisplay) => {
        lastFilteredSalesList = salesToDisplay;
        currentRenderedSalesCount = SALES_PAGE_SIZE;
        renderSalesRows(lastFilteredSalesList, currentRenderedSalesCount);
    };

    const loadMoreSales = () => {
        currentRenderedSalesCount += SALES_PAGE_SIZE;
        renderSalesRows(lastFilteredSalesList, currentRenderedSalesCount);
    };

    const salesLoadMoreBtn = document.getElementById('sales-load-more-btn');
    if (salesLoadMoreBtn) {
        salesLoadMoreBtn.addEventListener('click', loadMoreSales);
    }

    const applyFilters = () => {
        const searchTerm = (searchInput ? searchInput.value.toLowerCase().trim() : '');
        const selectedUnit = unitFilter ? unitFilter.value : '';
        const selectedProduct = productFilter ? productFilter.value : '';
        const selectedPeriod = periodFilter ? periodFilter.value : 'all';
        const customStart = filterStartDate ? filterStartDate.value : '';
        const customEnd = filterEndDate ? filterEndDate.value : '';
        const selectedStatus = statusFilter ? statusFilter.value : '';
        const selectedFulfillment = fulfillmentFilter ? fulfillmentFilter.value : '';

        // If user wants full period or custom date beyond initial window, ensure full history is loaded
        if ((selectedPeriod === 'all' || selectedPeriod === 'custom' || selectedPeriod === '30' || selectedPeriod === 'month') && !isFullHistoryLoaded) {
            fetchSales(true);
            return;
        }

        const now = new Date();
        now.setHours(23, 59, 59, 999);
        const nowTime = now.getTime();
        let startTimeLimit = 0;
        let endTimeLimit = nowTime;

        if (selectedPeriod === 'custom') {
            if (customStart) {
                const startStr = customStart.split('-');
                const startObj = new Date(startStr[0], startStr[1]-1, startStr[2]);
                startObj.setHours(0,0,0,0);
                startTimeLimit = startObj.getTime();
            }
            if (customEnd) {
                const endStr = customEnd.split('-');
                const endObj = new Date(endStr[0], endStr[1]-1, endStr[2]);
                endObj.setHours(23,59,59,999);
                endTimeLimit = endObj.getTime();
            }
        } else if (selectedPeriod === '7' || selectedPeriod === '15' || selectedPeriod === '30' || selectedPeriod === 'month') {
            const startObj = new Date();
            startObj.setHours(0, 0, 0, 0);
            if (selectedPeriod === '7') {
                startObj.setDate(startObj.getDate() - 7);
            } else if (selectedPeriod === '15') {
                startObj.setDate(startObj.getDate() - 15);
            } else if (selectedPeriod === '30') {
                startObj.setDate(startObj.getDate() - 30);
            } else if (selectedPeriod === 'month') {
                startObj.setDate(1);
            }
            startTimeLimit = startObj.getTime();
        }

        let filteredSales = allSales.filter(sale => {
            if (searchTerm && sale._searchStr && !sale._searchStr.includes(searchTerm)) {
                return false;
            }
            if (selectedUnit && sale.userUnit !== selectedUnit) return false;
            if (selectedProduct) {
                const mainProductMatch = sale.productId === selectedProduct;
                const recProductMatch = sale.recommendedItems && sale.recommendedItems.some(i => i.productId === selectedProduct);
                if (!mainProductMatch && !recProductMatch) return false;
            }
            if (selectedStatus && sale.paymentStatus !== selectedStatus) return false;
            if (selectedFulfillment) {
                const matchFulfillment = sale.fulfillmentStatus === selectedFulfillment || (selectedFulfillment === 'pending' && !sale.fulfillmentStatus);
                if (!matchFulfillment) return false;
            }

            if (selectedPeriod !== 'all') {
                const sTime = sale._createdMs || 0;
                if (!sTime) return false;
                if (startTimeLimit && sTime < startTimeLimit) return false;
                if (endTimeLimit && sTime > endTimeLimit) return false;
            }

            return true;
        });

        const noFiltersApplied = !searchTerm && !selectedUnit && !selectedProduct && selectedPeriod === 'all' && !selectedStatus;
        if (noFiltersApplied) {
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
            sevenDaysAgo.setHours(0, 0, 0, 0);
            const sevenDaysAgoMs = sevenDaysAgo.getTime();

            filteredSales = filteredSales.filter(sale => (sale._createdMs || 0) >= sevenDaysAgoMs);
        }

        displaySales(filteredSales);
    };

    if (periodFilter) {
        periodFilter.addEventListener('change', () => {
            if (periodFilter.value === 'custom') {
                customDateContainer.classList.remove('hidden');
            } else {
                customDateContainer.classList.add('hidden');
            }
            applyFilters();
        });
    }

    // Optimizing filter listeners with debounce for keyup
    const debouncedSalesFilter = debounce(applyFilters, 300);
    
    [unitFilter, productFilter, filterStartDate, filterEndDate, statusFilter, fulfillmentFilter].forEach(el => {
        if (el) el.addEventListener('change', applyFilters);
    });

    if (searchInput) {
        searchInput.addEventListener('input', debouncedSalesFilter);
    }
    
    // Adding product search listener (it was missing or incomplete)
    if (productSearchInput) {
        productSearchInput.addEventListener('input', debounce(() => {
            const term = productSearchInput.value.toLowerCase();
            const filtered = allProducts.filter(p => 
                p.name.toLowerCase().includes(term) || 
                (p.category && p.category.toLowerCase().includes(term))
            );
            displayProducts(filtered);
        }, 300));
    }


    const fetchMpAccounts = async () => {
        try {
            const q = query(collection(db, 'mercadopagoAccounts'));
            const querySnapshot = await getDocs(q);
            mpAccountsMap.clear();

            if (productMpAccountSelect) {
                productMpAccountSelect.innerHTML = '<option value="default">STORE MP</option>';
            }

            querySnapshot.forEach((docSnap) => {
                const account = docSnap.data() || {};
                const label = account.label || account.name || docSnap.id;
                mpAccountsMap.set(docSnap.id, label);
                if (productMpAccountSelect) {
                    const option = document.createElement('option');
                    option.value = docSnap.id;
                    option.textContent = label;
                    productMpAccountSelect.appendChild(option);
                }
            });
        } catch (error) {
            console.error('Error fetching MP Accounts:', error);
        }
    };

    const fetchCieloAccounts = async () => {
        try {
            const q = query(collection(db, 'cieloAccounts'));
            const querySnapshot = await getDocs(q);
            cieloAccountsMap.clear();

            if (productCieloAccountSelect) {
                productCieloAccountSelect.innerHTML = '<option value="default">KIHAP STORE (Padrão)</option>';
            }

            querySnapshot.forEach((docSnap) => {
                const account = docSnap.data() || {};
                const label = account.label || account.fantasyName || docSnap.id;
                cieloAccountsMap.set(docSnap.id, label);
                if (account.active === false) return;
                if (productCieloAccountSelect) {
                    const option = document.createElement('option');
                    option.value = docSnap.id;
                    option.textContent = label;
                    productCieloAccountSelect.appendChild(option);
                }
            });
        } catch (error) {
            console.error('Error fetching Cielo Accounts:', error);
        }
    };

    const fetchFiscalAccounts = async () => {
        if (!productFiscalAccountSelect) return;
        try {
            const q = query(collection(db, 'fiscalAccounts'));
            const querySnapshot = await getDocs(q);

            productFiscalAccountSelect.innerHTML = '<option value="default">CNPJ Principal (Padrão)</option>';

            querySnapshot.forEach((docSnap) => {
                const account = docSnap.data() || {};
                if (account.active === false) return;
                const option = document.createElement('option');
                option.value = docSnap.id;
                const cnpjLabel = account.cnpj ? ` (${account.cnpj})` : '';
                const defaultTag = account.isDefault ? ' ★' : '';
                option.textContent = `${account.label || account.razaoSocial || docSnap.id}${cnpjLabel}${defaultTag}`;
                productFiscalAccountSelect.appendChild(option);
            });
        } catch (error) {
            console.error('Error fetching Fiscal Accounts:', error);
        }
    };

    // --- Product Management & Full-Page Editor Logic ---
    let allCDsMap = {};
    const fetchDistributionCenters = async () => {
        try {
            const querySnapshot = await getDocs(collection(db, 'distribution_centers'));
            allCDsMap = {};
            querySnapshot.forEach(docSnap => {
                const data = docSnap.data();
                allCDsMap[docSnap.id] = data.name || ('CD ' + docSnap.id.substring(0, 4));
            });
        } catch (err) {
            console.warn('Error loading distribution centers for store:', err);
        }
    };

    const sortProductsByOrder = (prods) => {
        if (!Array.isArray(prods)) return prods;
        return prods.sort((a, b) => {
            const orderA = (typeof a.order === 'number' && !isNaN(a.order)) ? a.order : 99999;
            const orderB = (typeof b.order === 'number' && !isNaN(b.order)) ? b.order : 99999;
            if (orderA !== orderB) return orderA - orderB;
            return (a.name || '').localeCompare(b.name || '');
        });
    };

    const fetchProducts = async () => {
        if (productsTableBody) productsTableBody.innerHTML = '<tr><td colspan="8" class="text-center p-8">Carregando produtos...</td></tr>';
        try {
            await fetchDistributionCenters();
            const q = query(collection(db, 'products'), orderBy('name', 'asc'));
            const querySnapshot = await getDocs(q);
            allProducts = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            window.allProducts = allProducts;
            sortProductsByOrder(allProducts);
            applyProductsFilter();
        } catch (error) {
            console.error('Error fetching products:', error);
            if (productsTableBody) productsTableBody.innerHTML = '<tr><td colspan="8" class="text-center p-8 text-red-500">Erro ao carregar produtos.</td></tr>';
        }
    };

    const renderCDStockBadges = (product) => {
        if (!product.controlStock) {
            return '<span class="text-xs text-gray-400 font-medium italic">Sem controle de estoque</span>';
        }
        if (!product.cdStock || Object.keys(product.cdStock).length === 0) {
            return `<span class="px-2.5 py-1 rounded-lg text-xs font-semibold bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-700">Total: ${product.stockQuantity || 0} un</span>`;
        }
        
        const badges = [];
        Object.entries(product.cdStock).forEach(([cdId, data]) => {
            const cdName = allCDsMap[cdId] || ('CD ' + cdId.substring(0, 4));
            const total = data.total || 0;
            let sizesStr = '';
            if (data.sizes && Object.keys(data.sizes).length > 0) {
                const activeSizes = Object.entries(data.sizes).filter(([, q]) => q > 0);
                if (activeSizes.length > 0) {
                    sizesStr = ` (${activeSizes.map(([sz, qty]) => `${sz}:${qty}`).join(', ')})`;
                }
            }
            badges.push(`
                <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/40">
                    <i class="fas fa-warehouse text-[9px] text-blue-500"></i> ${cdName}: <strong>${total}</strong>${sizesStr}
                </span>
            `);
        });
        return `<div class="flex flex-wrap gap-1.5">${badges.join('')}</div>`;
    };

    const isProductActive = (product) => {
        if (!product) return false;
        if (product.visible === false || product.active === false || product.status === 'inactive' || product.available === false) {
            return false;
        }
        return true;
    };

    const updateStoreKPIs = (products) => {
        if (!products) return;
        if (kpiTotalProducts) kpiTotalProducts.textContent = products.length;
        if (kpiActiveProducts) kpiActiveProducts.textContent = products.filter(isProductActive).length;
        
        let totalVal = 0;
        products.forEach(p => {
            if (p.controlStock) {
                let qty = p.stockQuantity || 0;
                if (!qty && p.cdStock) {
                    qty = Object.values(p.cdStock).reduce((sum, cd) => sum + (cd.total || 0), 0);
                }
                const price = p.price || (p.priceVariants && p.priceVariants.length > 0 ? p.priceVariants[0].price : 0);
                if (qty > 0 && price > 0) {
                    totalVal += (qty * (price / 100));
                }
            }
        });
        if (kpiTotalStockValue) kpiTotalStockValue.textContent = totalVal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        
        const categories = Array.from(new Set(products.map(p => p.category).filter(c => c && c.trim())));
        if (kpiTotalCategories) kpiTotalCategories.textContent = categories.length;

        // Populate category dropdown filter if empty
        if (productsCategoryFilter && productsCategoryFilter.options.length <= 1 && categories.length > 0) {
            categories.forEach(cat => {
                const opt = document.createElement('option');
                opt.value = cat;
                opt.textContent = cat;
                productsCategoryFilter.appendChild(opt);
            });
        }
    };

    const displayProducts = (productsToDisplay) => {
        if (!productsTableBody) return;
        updateStoreKPIs(allProducts);

        if (productsToDisplay.length === 0) {
            productsTableBody.innerHTML = '<tr><td colspan="8" class="text-center p-8 text-gray-500 italic">Nenhum produto encontrado.</td></tr>';
            return;
        }

        const fragment = document.createDocumentFragment();
        productsToDisplay.forEach(product => {
            const row = document.createElement('tr');
            row.className = 'border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50/80 dark:hover:bg-gray-800/40 transition-all duration-200 group';

            let price;
            if (product.priceType === 'variable' && product.priceVariants && product.priceVariants.length > 0) {
                const prices = product.priceVariants.map(v => v.price / 100);
                const minPrice = Math.min(...prices).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
                const maxPrice = Math.max(...prices).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
                price = `${minPrice} - ${maxPrice}`;
            } else {
                price = ((product.price || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
            }

            const imgHtml = product.imageUrl ? `
                <img src="${product.imageUrl}" alt="${product.name}" class="w-10 h-10 object-cover rounded-xl border border-gray-200 dark:border-gray-700 shadow-sm" onerror="this.classList.add('hidden'); this.nextElementSibling.classList.remove('hidden'); this.nextElementSibling.classList.add('flex');" />
                <div class="hidden w-10 h-10 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-400 border border-gray-200 dark:border-gray-700 items-center justify-center font-bold text-xs"><i class="fas fa-box"></i></div>
            ` : `
                <div class="w-10 h-10 rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-400 border border-gray-200 dark:border-gray-700 flex items-center justify-center font-bold text-xs"><i class="fas fa-box"></i></div>
            `;

            let badgesStr = '';
            if (product.priceType === 'kit') {
                const hasGift = Array.isArray(product.kitItems) && product.kitItems.some(i => i.isGift);
                badgesStr += `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 rounded border border-amber-200 dark:border-amber-800">Kit</span> `;
                if (hasGift) badgesStr += `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 rounded border border-emerald-200 dark:border-emerald-800">Brinde</span> `;
            }
            if (product.isTicket) badgesStr += `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-purple-100 dark:bg-purple-900/30 text-purple-600 dark:text-purple-300 rounded border border-purple-200 dark:border-purple-800">Ingresso</span> `;
            if (product.isSubscription) badgesStr += `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-300 rounded border border-green-200 dark:border-green-800">Assinatura</span> `;
            if (product.isEvent) badgesStr += `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-300 rounded border border-indigo-200 dark:border-indigo-800">Evento</span> `;

            const isActive = isProductActive(product);

            let priceDiffBadge = '';
            if (product.staffPrice || (product.unitPrices && Object.keys(product.unitPrices).length > 0)) {
                const countUnits = product.unitPrices ? Object.keys(product.unitPrices).length : 0;
                const details = [];
                if (product.staffPrice) details.push('Staff');
                if (countUnits > 0) details.push(`${countUnits} un`);
                priceDiffBadge = `<div class="text-[10px] text-purple-600 dark:text-purple-400 font-sans font-semibold flex items-center gap-1 mt-0.5"><i class="fas fa-tags text-[9px]"></i> ${details.join(' + ')}</div>`;
            }

            let cdStockCellHtml = renderCDStockBadges(product);
            let totalStockCellHtml = product.controlStock
                ? `<span class="px-2.5 py-1 rounded-full text-xs font-bold ${product.stockQuantity > 0 ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-800' : 'bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800'}">${product.stockQuantity || 0} un</span>`
                : `<span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 dark:bg-gray-800 text-gray-500 border border-gray-200 dark:border-gray-700">Sem Controle</span>`;

            if (product.priceType === 'kit' && Array.isArray(product.kitItems) && product.kitItems.length > 0) {
                const linkedEntries = product.kitItems.map(k => ({
                    item: k,
                    comp: k.productId ? allProducts.find(p => p.id === k.productId) : null
                })).filter(entry => entry.comp);

                if (linkedEntries.length > 0) {
                    const compBadges = linkedEntries.map(({ item, comp }) => {
                        const qtyNeeded = Math.max(1, parseInt(item.quantity, 10) || 1);
                        const qtyInfo = comp.controlStock ? `${comp.stockQuantity || 0} un` : 'Sem ctrl';
                        return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10px] font-semibold bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/40"><i class="fas fa-link text-[8px]"></i> ${qtyNeeded > 1 ? `${qtyNeeded}x ` : ''}${comp.name}: <strong>${qtyInfo}</strong></span>`;
                    }).join('');
                    cdStockCellHtml = `<div class="flex flex-wrap gap-1">${compBadges}</div>`;

                    const controlled = linkedEntries.filter(({ comp }) => comp.controlStock);
                    if (controlled.length > 0) {
                        const minKits = Math.min(...controlled.map(({ item, comp }) => {
                            const q = Math.max(1, parseInt(item.quantity, 10) || 1);
                            return Math.floor((comp.stockQuantity || 0) / q);
                        }));
                        totalStockCellHtml = `<span class="px-2.5 py-1 rounded-full text-xs font-bold ${minKits > 0 ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-800' : 'bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800'}" title="Calculado pelo menor estoque entre os produtos vinculados ao kit">${minKits} un (Kit)</span>`;
                    } else {
                        totalStockCellHtml = `<span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 dark:bg-gray-800 text-gray-500 border border-gray-200 dark:border-gray-700">Vinculado</span>`;
                    }
                }
            }

            row.innerHTML = `
                <td class="p-4 text-center whitespace-nowrap">
                    <div class="inline-flex items-center justify-center">
                        <input 
                            type="number" 
                            min="1"
                            class="product-order-input w-16 text-center py-1.5 px-1 text-xs font-black rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-blue-600 dark:text-blue-400 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 focus:outline-none transition-all shadow-sm"
                            value="${product.order !== undefined && product.order !== null ? product.order : ''}"
                            placeholder="-"
                            data-id="${product.id}"
                            title="Posição na vitrine. Digite o número e mude de campo ou dê Enter para salvar."
                        />
                    </div>
                </td>
                <td class="p-4">
                    <div class="flex items-center gap-3">
                        ${imgHtml}
                        <div>
                            <div class="font-bold text-gray-900 dark:text-white text-sm flex items-center gap-1.5">
                                ${product.name}
                                ${badgesStr}
                            </div>
                            <div class="text-[10px] text-gray-400 font-medium">ID: ${product.id}</div>
                        </div>
                    </div>
                </td>
                <td class="p-4">
                    <span class="px-2.5 py-1 bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 rounded-lg text-xs font-semibold border border-gray-200 dark:border-gray-700 whitespace-nowrap">
                        ${product.category || 'Geral'}
                    </span>
                </td>
                <td class="p-4 font-mono text-sm text-blue-600 dark:text-blue-400 font-bold whitespace-nowrap">
                    ${price}
                    ${priceDiffBadge}
                </td>
                <td class="p-4">${cdStockCellHtml}</td>
                <td class="p-4 text-center whitespace-nowrap">
                    ${totalStockCellHtml}
                </td>
                <td class="p-4 text-center whitespace-nowrap">
                    <span class="px-2.5 py-1 rounded-full text-xs font-bold ${isActive ? 'bg-emerald-50 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800' : 'bg-rose-50 dark:bg-rose-900/30 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-800'}">
                        ${isActive ? 'Ativo' : 'Inativo'}
                    </span>
                </td>
                <td class="p-4 text-right whitespace-nowrap">
                    <div class="flex items-center justify-end gap-2">
                        <button title="Gerar Plaqueta com QR Code para Vitrine / Prateleira" class="w-8 h-8 flex items-center justify-center rounded-xl bg-amber-50 dark:bg-amber-900/20 text-amber-600 dark:text-amber-400 hover:bg-amber-500 hover:text-black dark:hover:bg-amber-500 dark:hover:text-black transition-all qr-code-btn border border-amber-200 dark:border-amber-800/40 shadow-sm" data-id="${product.id}">
                            <i class="fas fa-qrcode text-xs"></i>
                        </button>
                        <button title="Copiar Link de Compra" class="w-8 h-8 flex items-center justify-center rounded-xl bg-gray-100 dark:bg-gray-800 text-gray-500 hover:text-blue-600 dark:hover:text-white hover:bg-blue-50 dark:hover:bg-gray-700 transition-all copy-link-btn border border-gray-200 dark:border-gray-700 shadow-sm" 
                            data-link="https://www.kihap.com.br/checkout?product=${product.id}">
                            <i class="fas fa-link text-xs"></i>
                        </button>
                        <button class="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-50 dark:bg-blue-900/20 text-blue-600 dark:text-blue-400 hover:bg-blue-600 hover:text-white dark:hover:bg-blue-600 dark:hover:text-white rounded-xl transition-all edit-btn font-bold text-xs shadow-sm border border-blue-200 dark:border-blue-800/40" data-id="${product.id}">
                            <i class="fas fa-edit text-xs"></i>
                            <span>Editar</span>
                        </button>
                    </div>
                </td>
            `;
            fragment.appendChild(row);
        });

        productsTableBody.innerHTML = '';
        productsTableBody.appendChild(fragment);
    };

    const applyProductsFilter = () => {
        if (!allProducts) return;
        const searchTerm = (productsSearchInput ? productsSearchInput.value : '').toLowerCase().trim();
        const selectedCat = productsCategoryFilter ? productsCategoryFilter.value : '';
        const selectedStatus = productsStatusFilter ? productsStatusFilter.value : '';

        const filtered = allProducts.filter(product => {
            const matchesSearch = !searchTerm || (
                (product.name && product.name.toLowerCase().includes(searchTerm)) ||
                (product.category && product.category.toLowerCase().includes(searchTerm)) ||
                (product.id && product.id.toLowerCase().includes(searchTerm))
            );
            const matchesCategory = !selectedCat || product.category === selectedCat;
            const matchesStatus = !selectedStatus || (
                selectedStatus === 'active' ? isProductActive(product) : !isProductActive(product)
            );

            return matchesSearch && matchesCategory && matchesStatus;
        });

        displayProducts(filtered);
    };

    if (productsSearchInput) productsSearchInput.addEventListener('input', debounce(applyProductsFilter, 250));
    if (productsCategoryFilter) productsCategoryFilter.addEventListener('change', applyProductsFilter);
    if (productsStatusFilter) productsStatusFilter.addEventListener('change', applyProductsFilter);

    const getEligibleKitCatalogProducts = () => {
        const currentProductId = productIdInput ? productIdInput.value : '';
        return [...allProducts]
            .filter(p => p.id !== currentProductId && p.priceType !== 'kit')
            .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));
    };

    const closeKitSearchResults = () => {
        if (kitCatalogSearchResults) kitCatalogSearchResults.classList.add('hidden');
    };

    const renderKitCatalogSearchResults = (queryStr = '') => {
        if (!kitCatalogSearchResults) return;
        const normalized = String(queryStr || '')
            .trim()
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '');

        const eligible = getEligibleKitCatalogProducts();
        const matches = normalized
            ? eligible.filter(p => {
                const hay = `${p.name || ''} ${p.category || ''} ${p.id || ''}`
                    .toLowerCase()
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '');
                return hay.includes(normalized);
            })
            : eligible;

        const limited = normalized ? matches : matches.slice(0, 20);
        kitCatalogSearchResults.innerHTML = '';

        if (limited.length === 0) {
            kitCatalogSearchResults.innerHTML = `
                <div class="p-4 text-center text-xs text-gray-500 dark:text-gray-400">
                    Nenhum produto encontrado para "${escapeKitAttr(queryStr)}".
                </div>
            `;
            kitCatalogSearchResults.classList.remove('hidden');
            return;
        }

        limited.forEach(product => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'kit-search-result-item w-full text-left px-3.5 py-2.5 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors flex items-center justify-between gap-3';
            btn.dataset.productId = product.id;

            const priceLabel = ((product.price || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
            const stockBadge = product.controlStock
                ? `<span class="text-[10px] font-bold ${(product.stockQuantity || 0) > 0 ? 'text-blue-600 dark:text-blue-400' : 'text-red-500'}">Estoque: ${product.stockQuantity || 0} un</span>`
                : `<span class="text-[10px] text-gray-400">Sem ctrl estoque</span>`;
            const sizesHint = (product.hasSizes && Array.isArray(product.sizes) && product.sizes.length > 0)
                ? ` • Tam: ${product.sizes.join(', ')}`
                : (product.priceType === 'variable' && Array.isArray(product.priceVariants) && product.priceVariants.length > 0)
                    ? ` • Var: ${product.priceVariants.map(v => v.name).join(', ')}`
                    : '';
            const thumb = product.imageUrl
                ? `<img src="${escapeKitAttr(product.imageUrl)}" alt="" class="w-9 h-9 rounded-lg object-cover border border-gray-200 dark:border-gray-700 shrink-0">`
                : `<div class="w-9 h-9 rounded-lg bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 flex items-center justify-center text-gray-400 shrink-0"><i class="fas fa-box text-xs"></i></div>`;

            btn.innerHTML = `
                <div class="flex items-center gap-3 min-w-0">
                    ${thumb}
                    <div class="min-w-0">
                        <p class="text-xs font-bold text-gray-900 dark:text-white truncate">${escapeKitAttr(product.name || '')}</p>
                        <p class="text-[11px] text-gray-500 dark:text-gray-400 truncate">${escapeKitAttr(product.category || 'Geral')} • ${priceLabel}${escapeKitAttr(sizesHint)}</p>
                    </div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                    ${stockBadge}
                    <span class="px-2.5 py-1 text-[11px] font-bold bg-blue-600 text-white rounded-lg">Incluir</span>
                </div>
            `;
            kitCatalogSearchResults.appendChild(btn);
        });

        if (!normalized && matches.length > 20) {
            const footer = document.createElement('div');
            footer.className = 'px-3.5 py-2 text-[11px] text-center text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-800/50';
            footer.textContent = `Mostrando 20 de ${matches.length} produtos. Digite para filtrar...`;
            kitCatalogSearchResults.appendChild(footer);
        }

        kitCatalogSearchResults.classList.remove('hidden');
    };

    const populateRecommendedProductsSelect = () => {
        if (!recommendedProductsSelect) return;
        const currentProductId = productIdInput.value;
        recommendedProductsSelect.innerHTML = '';
        allProducts.forEach(product => {
            if (product.id !== currentProductId) {
                const option = document.createElement('option');
                option.value = product.id;
                option.textContent = product.name;
                recommendedProductsSelect.appendChild(option);
            }
        });
    };

    // --- LÓGICA DO MAPA DE ASSENTOS & SESSÕES DO EVENTO ---
    const addEventSessionRow = (session = {}) => {
        if (!eventSessionsContainer) return;
        const rowId = 'sess_' + Date.now().toString(36) + Math.random().toString(36).substr(2, 4);
        const sid = session.id || rowId;
        const sname = session.name || '';
        const sdate = session.date || '';
        const stime = session.time || '';

        const row = document.createElement('div');
        row.className = 'session-row flex flex-col sm:flex-row items-center gap-3 p-3 bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 shadow-sm';
        row.dataset.sessionId = sid;
        row.innerHTML = `
            <div class="flex-1 w-full">
                <input type="text" name="session-name" value="${sname}" placeholder="Nome (Ex: Sessão 1 - Manhã)"
                    class="w-full px-3 py-2 text-xs font-bold text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500">
            </div>
            <div class="w-full sm:w-36">
                <input type="date" name="session-date" value="${sdate}"
                    class="w-full px-3 py-2 text-xs font-medium text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500">
            </div>
            <div class="w-full sm:w-28">
                <input type="time" name="session-time" value="${stime}"
                    class="w-full px-3 py-2 text-xs font-medium text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-900/40 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500">
            </div>
            <button type="button" class="btn-remove-session p-2 text-red-500 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg transition-all" title="Remover Sessão">
                <i class="fas fa-trash-alt text-xs"></i>
            </button>
        `;

        row.querySelector('.btn-remove-session').addEventListener('click', () => {
            row.remove();
            updateIntranetSessionSelectOptions();
        });

        row.querySelector('input[name="session-name"]').addEventListener('input', () => {
            updateIntranetSessionSelectOptions();
        });

        eventSessionsContainer.appendChild(row);
        updateIntranetSessionSelectOptions();
    };

    // --- LÓGICA DE MÚLTIPLOS LOCAIS / CIDADES DO EVENTO ---
    const syncActiveLocationFromUI = () => {
        if (!productHasLocationsInput || !productHasLocationsInput.checked) return;
        if (currentLocationsList.length === 0 || !currentLocationsList[activeLocationIndex]) return;

        const loc = currentLocationsList[activeLocationIndex];
        if (activeLocationNameInput) loc.name = activeLocationNameInput.value.trim() || `Local ${activeLocationIndex + 1}`;
        if (activeLocationVenueInput) loc.venue = activeLocationVenueInput.value.trim();
        if (activeLocationAddressInput) loc.address = activeLocationAddressInput.value.trim();
        if (activeLocationPriceInput) {
            const parsed = parseInt(activeLocationPriceInput.value, 10);
            loc.price = (!isNaN(parsed) && parsed > 0) ? parsed : null;
        }
        if (activeLocationExtraTicketPriceInput) {
            const parsed = parseInt(activeLocationExtraTicketPriceInput.value, 10);
            loc.extraTicketPrice = (!isNaN(parsed) && parsed > 0) ? parsed : null;
        }
        if (activeLocationHalfPriceInput) {
            const parsed = parseInt(activeLocationHalfPriceInput.value, 10);
            loc.halfPrice = (!isNaN(parsed) && parsed > 0) ? parsed : null;
        }
        const regClosed = Boolean(activeLocationRegistrationClosedInput && activeLocationRegistrationClosedInput.checked);
        const seatsClosed = Boolean(activeLocationSeatsClosedInput && activeLocationSeatsClosedInput.checked);
        const allClosed = Boolean(activeLocationSalesClosedInput && activeLocationSalesClosedInput.checked);
        loc.registrationClosed = allClosed || regClosed;
        loc.seatsClosed = allClosed || seatsClosed;
        loc.salesClosed = Boolean(allClosed || (loc.registrationClosed && loc.seatsClosed));
        loc.seatMapConfig = {
            layoutType: (seatMapLayoutTypeInput && seatMapLayoutTypeInput.value) || 'theater',
            rows: Math.min(26, Math.max(1, parseInt(seatMapRowsInput ? seatMapRowsInput.value : 8, 10) || 8)),
            cols: Math.min(50, Math.max(1, parseInt(seatMapColsInput ? seatMapColsInput.value : 16, 10) || 16)),
            seatsPerRow: Math.min(50, Math.max(1, parseInt(seatMapColsInput ? seatMapColsInput.value : 16, 10) || 16)),
            stageLabel: (seatMapStageLabelInput && seatMapStageLabelInput.value.trim()) ? seatMapStageLabelInput.value.trim() : 'PALCO / TATAME',
            topRows: parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2,
            bottomRows: parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2,
            sideCols: parseInt(seatMapSideColsInput ? seatMapSideColsInput.value : 4, 10) || 4,
            disabledSeats: Array.from(currentDisabledSeats)
        };
        loc.sessions = getEventSessionsData();
    };

    const loadLocationToUI = (index) => {
        if (index < 0 || index >= currentLocationsList.length) return;
        activeLocationIndex = index;
        const loc = currentLocationsList[index];

        if (activeLocationNameInput) activeLocationNameInput.value = loc.name || '';
        if (activeLocationVenueInput) activeLocationVenueInput.value = loc.venue || '';
        if (activeLocationAddressInput) activeLocationAddressInput.value = loc.address || '';
        if (activeLocationPriceInput) activeLocationPriceInput.value = (loc.price !== undefined && loc.price !== null) ? loc.price : '';
        if (activeLocationExtraTicketPriceInput) activeLocationExtraTicketPriceInput.value = (loc.extraTicketPrice !== undefined && loc.extraTicketPrice !== null) ? loc.extraTicketPrice : '';
        if (activeLocationHalfPriceInput) activeLocationHalfPriceInput.value = (loc.halfPrice !== undefined && loc.halfPrice !== null) ? loc.halfPrice : '';
        const regClosed = Boolean(loc.salesClosed || loc.registrationClosed);
        const seatsClosed = Boolean(loc.salesClosed || loc.seatsClosed);
        const allClosed = Boolean(loc.salesClosed || (regClosed && seatsClosed));
        if (activeLocationRegistrationClosedInput) activeLocationRegistrationClosedInput.checked = regClosed;
        if (activeLocationSeatsClosedInput) activeLocationSeatsClosedInput.checked = seatsClosed;
        if (activeLocationSalesClosedInput) activeLocationSalesClosedInput.checked = allClosed;

        const smConfig = loc.seatMapConfig || {};
        if (seatMapLayoutTypeInput) {
            const locLayout = smConfig.layoutType || 'theater';
            seatMapLayoutTypeInput.value = locLayout;
            if (arena360Settings) arena360Settings.classList.toggle('hidden', locLayout !== 'arena_4_sides' && locLayout !== 'arena_u_shape');
            const topRowsLabel = document.getElementById('arena-top-rows-label');
            const topRowsHint = document.getElementById('arena-top-rows-hint');
            if (locLayout === 'arena_u_shape') {
                if (topRowsLabel) topRowsLabel.textContent = 'Fileiras Setor Sul (Inferior)';
                if (topRowsHint) topRowsHint.textContent = 'Fileiras no bloco inferior (Sul)';
            } else {
                if (topRowsLabel) topRowsLabel.textContent = 'Fileiras Norte & Sul';
                if (topRowsHint) topRowsHint.textContent = 'Fileiras nos blocos superior e inferior';
            }
            if (seatMapLayoutHint) {
                if (locLayout === 'gym_sides') {
                    seatMapLayoutHint.textContent = 'Tatame no centro da quadra, com assentos divididos nas Alas Esquerda e Direita.';
                } else if (locLayout === 'arena_u_shape') {
                    seatMapLayoutHint.textContent = 'Formato em U: tatame central circundado por 3 setores (Oeste, Sul e Leste, aberto ao Norte).';
                } else if (locLayout === 'arena_4_sides') {
                    seatMapLayoutHint.textContent = 'Tatame central circundado por 4 setores (Norte, Sul, Leste e Oeste).';
                } else {
                    seatMapLayoutHint.textContent = 'Tatame no topo com público à frente em fileiras contínuas.';
                }
            }
        }
        if (seatMapTopRowsInput) seatMapTopRowsInput.value = smConfig.topRows || 2;
        if (seatMapSideColsInput) seatMapSideColsInput.value = smConfig.sideCols || 4;
        if (seatMapRowsInput) seatMapRowsInput.value = smConfig.rows || 8;
        if (seatMapColsInput) seatMapColsInput.value = smConfig.seatsPerRow || smConfig.cols || 16;
        if (seatMapStageLabelInput) seatMapStageLabelInput.value = smConfig.stageLabel || 'PALCO / TATAME';
        if (previewStageLabel) previewStageLabel.textContent = smConfig.stageLabel || 'PALCO / TATAME';
        currentDisabledSeats = new Set(smConfig.disabledSeats || []);

        if (eventSessionsContainer) {
            eventSessionsContainer.innerHTML = '';
            if (loc.sessions && loc.sessions.length > 0) {
                loc.sessions.forEach(sess => addEventSessionRow(sess));
            } else {
                addEventSessionRow({ name: 'Sessão 1', time: '10:00' });
            }
        }

        renderLocationTabs();
        renderIntranetSeatGrid();
    };

    const renderLocationTabs = () => {
        if (!eventLocationsTabsContainer) return;
        eventLocationsTabsContainer.innerHTML = '';

        currentLocationsList.forEach((loc, idx) => {
            const isActive = idx === activeLocationIndex;
            const tabBtn = document.createElement('div');
            tabBtn.className = `flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer shadow-sm ${
                isActive
                    ? 'bg-blue-600 text-white shadow-blue-500/20'
                    : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 border border-gray-200 dark:border-gray-700'
            }`;

            const hasCustomPrices = Boolean(loc.price || loc.extraTicketPrice || loc.halfPrice);
            const priceTagIndicator = hasCustomPrices
                ? `<span class="px-1.5 py-0.2 rounded-md ${isActive ? 'bg-white/20 text-white' : 'bg-emerald-500/20 text-emerald-500'} text-[10px]" title="Possui preço personalizado">R$</span>`
                : '';
            const regClosed = Boolean(loc.salesClosed || loc.registrationClosed);
            const seatsClosed = Boolean(loc.salesClosed || loc.seatsClosed);
            const allClosed = Boolean(loc.salesClosed || (regClosed && seatsClosed));
            const closedBadge = allClosed
                ? `<span class="px-1.5 py-0.5 rounded-md ${isActive ? 'bg-red-500 text-white' : 'bg-red-500/15 text-red-500 border border-red-500/30'} text-[9px] font-black uppercase tracking-wider">Encerrado</span>`
                : (regClosed && !seatsClosed
                    ? `<span class="px-1.5 py-0.5 rounded-md ${isActive ? 'bg-amber-400 text-black' : 'bg-amber-500/15 text-amber-500 border border-amber-500/30'} text-[9px] font-black uppercase tracking-wider">Só Assentos</span>`
                    : (!regClosed && seatsClosed
                        ? `<span class="px-1.5 py-0.5 rounded-md ${isActive ? 'bg-rose-500 text-white' : 'bg-rose-500/15 text-rose-500 border border-rose-500/30'} text-[9px] font-black uppercase tracking-wider">Só Inscrição</span>`
                        : ''));

            tabBtn.innerHTML = `
                <i class="fas fa-map-marker-alt text-[10px]"></i>
                <span>${loc.name || `Local ${idx + 1}`}</span>
                ${priceTagIndicator}
                ${closedBadge}
                ${currentLocationsList.length > 1 ? `
                <button type="button" class="btn-remove-location ml-1.5 text-gray-400 hover:text-red-500 transition-colors" title="Remover Local">
                    &times;
                </button>
                ` : ''}
            `;

            tabBtn.addEventListener('click', (e) => {
                if (e.target.classList.contains('btn-remove-location') || e.target.closest('.btn-remove-location')) return;
                if (activeLocationIndex === idx) return;
                syncActiveLocationFromUI();
                loadLocationToUI(idx);
            });

            const removeBtn = tabBtn.querySelector('.btn-remove-location');
            if (removeBtn) {
                removeBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (confirm(`Remover o local "${loc.name || `Local ${idx + 1}`}" e suas sessões?`)) {
                        currentLocationsList.splice(idx, 1);
                        const nextIdx = Math.max(0, idx - 1);
                        loadLocationToUI(nextIdx);
                    }
                });
            }

            eventLocationsTabsContainer.appendChild(tabBtn);
        });
    };

    const addNewLocation = () => {
        syncActiveLocationFromUI();
        const nextNum = currentLocationsList.length + 1;
        const newLoc = {
            id: 'loc_' + Date.now().toString(36) + Math.random().toString(36).substr(2, 4),
            name: `Local ${nextNum}`,
            venue: '',
            address: '',
            price: null,
            extraTicketPrice: null,
            salesClosed: false,
            registrationClosed: false,
            seatsClosed: false,
            seatMapConfig: {
                layoutType: (seatMapLayoutTypeInput && seatMapLayoutTypeInput.value) || 'theater',
                rows: 8,
                cols: 16,
                seatsPerRow: 16,
                stageLabel: 'PALCO / TATAME',
                topRows: 2,
                bottomRows: 2,
                sideCols: 4,
                disabledSeats: []
            },
            sessions: [
                { id: 'sess_' + Date.now().toString(36), name: 'Sessão 1', time: '10:00' }
            ]
        };
        currentLocationsList.push(newLoc);
        loadLocationToUI(currentLocationsList.length - 1);
    };

    if (btnAddEventLocation) {
        btnAddEventLocation.addEventListener('click', addNewLocation);
    }

    if (activeLocationNameInput) {
        activeLocationNameInput.addEventListener('input', () => {
            if (currentLocationsList[activeLocationIndex]) {
                currentLocationsList[activeLocationIndex].name = activeLocationNameInput.value.trim() || `Local ${activeLocationIndex + 1}`;
                renderLocationTabs();
            }
        });
    }

    if (activeLocationPriceInput) {
        activeLocationPriceInput.addEventListener('input', () => {
            if (currentLocationsList[activeLocationIndex]) {
                const parsed = parseInt(activeLocationPriceInput.value, 10);
                currentLocationsList[activeLocationIndex].price = (!isNaN(parsed) && parsed > 0) ? parsed : null;
                renderLocationTabs();
            }
        });
    }

    if (activeLocationExtraTicketPriceInput) {
        activeLocationExtraTicketPriceInput.addEventListener('input', () => {
            if (currentLocationsList[activeLocationIndex]) {
                const parsed = parseInt(activeLocationExtraTicketPriceInput.value, 10);
                currentLocationsList[activeLocationIndex].extraTicketPrice = (!isNaN(parsed) && parsed > 0) ? parsed : null;
                renderLocationTabs();
            }
        });
    }

    const syncLocationClosingCheckboxesFromTotal = () => {
        const loc = currentLocationsList[activeLocationIndex];
        if (!loc || !activeLocationSalesClosedInput) return;
        const checked = Boolean(activeLocationSalesClosedInput.checked);
        loc.salesClosed = checked;
        loc.registrationClosed = checked;
        loc.seatsClosed = checked;
        if (activeLocationRegistrationClosedInput) activeLocationRegistrationClosedInput.checked = checked;
        if (activeLocationSeatsClosedInput) activeLocationSeatsClosedInput.checked = checked;
        renderLocationTabs();
    };

    const syncLocationTotalCheckboxFromPartials = () => {
        const loc = currentLocationsList[activeLocationIndex];
        if (!loc) return;
        const regClosed = Boolean(activeLocationRegistrationClosedInput && activeLocationRegistrationClosedInput.checked);
        const seatsClosed = Boolean(activeLocationSeatsClosedInput && activeLocationSeatsClosedInput.checked);
        loc.registrationClosed = regClosed;
        loc.seatsClosed = seatsClosed;
        loc.salesClosed = Boolean(regClosed && seatsClosed);
        if (activeLocationSalesClosedInput) activeLocationSalesClosedInput.checked = loc.salesClosed;
        renderLocationTabs();
    };

    if (activeLocationSalesClosedInput) {
        activeLocationSalesClosedInput.addEventListener('change', syncLocationClosingCheckboxesFromTotal);
    }
    if (activeLocationRegistrationClosedInput) {
        activeLocationRegistrationClosedInput.addEventListener('change', syncLocationTotalCheckboxFromPartials);
    }
    if (activeLocationSeatsClosedInput) {
        activeLocationSeatsClosedInput.addEventListener('change', syncLocationTotalCheckboxFromPartials);
    }

    if (productHasLocationsInput) {
        productHasLocationsInput.addEventListener('change', () => {
            if (singleLocationSalesControls) {
                singleLocationSalesControls.classList.toggle('hidden', productHasLocationsInput.checked);
            }
            if (productHasLocationsInput.checked) {
                if (eventLocationsBar) eventLocationsBar.classList.remove('hidden');
                if (currentLocationsList.length === 0) {
                    currentLocationsList = [{
                        id: 'loc_' + Date.now().toString(36),
                        name: 'Brasília - DF',
                        venue: '',
                        address: '',
                        price: null,
                        extraTicketPrice: null,
                        salesClosed: false,
                        registrationClosed: false,
                        seatsClosed: false,
                        seatMapConfig: {
                            layoutType: (seatMapLayoutTypeInput && seatMapLayoutTypeInput.value) || 'theater',
                            rows: Math.min(26, Math.max(1, parseInt(seatMapRowsInput ? seatMapRowsInput.value : 8, 10) || 8)),
                            cols: Math.min(50, Math.max(1, parseInt(seatMapColsInput ? seatMapColsInput.value : 16, 10) || 16)),
                            seatsPerRow: Math.min(50, Math.max(1, parseInt(seatMapColsInput ? seatMapColsInput.value : 16, 10) || 16)),
                            stageLabel: (seatMapStageLabelInput && seatMapStageLabelInput.value.trim()) ? seatMapStageLabelInput.value.trim() : 'PALCO / TATAME',
                            topRows: parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2,
                            bottomRows: parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2,
                            sideCols: parseInt(seatMapSideColsInput ? seatMapSideColsInput.value : 4, 10) || 4,
                            disabledSeats: Array.from(currentDisabledSeats)
                        },
                        sessions: getEventSessionsData().length > 0 ? getEventSessionsData() : [{ name: 'Sessão 1', time: '10:00' }]
                    }];
                }
                loadLocationToUI(0);
            } else {
                if (eventLocationsBar) eventLocationsBar.classList.add('hidden');
            }
        });
    }

    const getEventSessionsData = () => {
        if (!eventSessionsContainer) return [];
        const rows = eventSessionsContainer.querySelectorAll('.session-row');
        const list = [];
        rows.forEach(r => {
            const sid = r.dataset.sessionId;
            const name = r.querySelector('input[name="session-name"]').value.trim();
            const date = r.querySelector('input[name="session-date"]').value;
            const time = r.querySelector('input[name="session-time"]').value;
            if (name) {
                let label = name;
                if (date && time) {
                    const [y, m, d] = date.split('-');
                    label = `${name} (${d}/${m} às ${time})`;
                } else if (time) {
                    label = `${name} (às ${time})`;
                }
                list.push({ id: sid, name, date, time, label });
            }
        });
        return list;
    };

    const updateIntranetSessionSelectOptions = () => {
        if (!intranetSeatMapSessionSelect) return;
        const currentVal = intranetSeatMapSessionSelect.value;
        const sessions = getEventSessionsData();
        intranetSeatMapSessionSelect.innerHTML = '';
        
        if (sessions.length === 0) {
            const opt = document.createElement('option');
            opt.value = 'default';
            opt.textContent = 'Sessão Padrão';
            intranetSeatMapSessionSelect.appendChild(opt);
        } else {
            sessions.forEach(s => {
                const opt = document.createElement('option');
                opt.value = s.id;
                opt.textContent = s.label;
                intranetSeatMapSessionSelect.appendChild(opt);
            });
        }
        if (sessions.some(s => s.id === currentVal)) {
            intranetSeatMapSessionSelect.value = currentVal;
        }
    };

    const fetchSessionSeatReservations = async (productId, sessionId) => {
        if (!productId) return {};
        try {
            const docId = `${productId}_${sessionId || 'default'}`;
            const snap = await getDoc(doc(db, 'productSeatReservations', docId));
            if (snap.exists()) {
                return snap.data().seats || {};
            }
        } catch (e) {
            console.warn('[fetchSessionSeatReservations] Erro ao buscar reservas:', e);
        }
        return {};
    };

    const renderIntranetSeatGrid = async () => {
        if (!intranetSeatGridContainer) return;
        const layoutType = (seatMapLayoutTypeInput && seatMapLayoutTypeInput.value) || 'theater';
        const numRows = Math.min(26, Math.max(1, parseInt(seatMapRowsInput ? seatMapRowsInput.value : 8, 10) || 8));
        const numCols = Math.min(50, Math.max(1, parseInt(seatMapColsInput ? seatMapColsInput.value : 16, 10) || 16));
        const stageLabel = (seatMapStageLabelInput && seatMapStageLabelInput.value.trim()) ? seatMapStageLabelInput.value.trim() : 'PALCO / TATAME';

        const productId = productIdInput ? productIdInput.value : null;
        const sessionId = intranetSeatMapSessionSelect ? intranetSeatMapSessionSelect.value : 'default';

        let reservations = {};
        if (productId) {
            reservations = await fetchSessionSeatReservations(productId, sessionId);
        }
        currentProductSeatsState = reservations;

        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        intranetSeatGridContainer.innerHTML = '';

        // Helper genérico para criar botões de cadeira
        const createSeatBtn = (seatId, c, sectorLabel = '') => {
            const seatBtn = document.createElement('button');
            seatBtn.type = 'button';
            seatBtn.dataset.seatId = seatId;
            seatBtn.className = 'w-7 h-7 sm:w-8 sm:h-8 rounded-lg text-[10px] font-bold flex items-center justify-center transition-all cursor-pointer relative group';

            const reservation = reservations[seatId];
            const isDisabledByConfig = currentDisabledSeats.has(seatId);
            const sectorSuffix = sectorLabel ? ` (${sectorLabel})` : '';

            if (reservation && reservation.status === 'booked') {
                seatBtn.className += ' bg-red-600 text-white border border-red-700 shadow-sm';
                seatBtn.innerHTML = `<span>${c}</span>`;
                seatBtn.title = `${seatId}${sectorSuffix} - Vendido para: ${reservation.buyerName || 'Cliente'}`;
                seatBtn.addEventListener('click', () => {
                    if (confirm(`Cadeira ${seatId}${sectorSuffix} vendida para: ${reservation.buyerName || 'Cliente'}\n\nDeseja liberar esta cadeira manualmente?`)) {
                        adminFreeSeat(productId, sessionId, seatId);
                    }
                });
            } else if (reservation && reservation.status === 'locked' && reservation.lockedUntil > Date.now()) {
                seatBtn.className += ' bg-amber-500 text-black border border-amber-600 animate-pulse';
                seatBtn.innerHTML = `<span>${c}</span>`;
                seatBtn.title = `${seatId}${sectorSuffix} - Em checkout (bloqueio 15m)`;
            } else if (isDisabledByConfig || (reservation && (reservation.status === 'disabled' || reservation.status === 'blocked_admin'))) {
                seatBtn.className += ' bg-gray-200 dark:bg-gray-800 text-gray-400 border border-gray-300 dark:border-gray-700 opacity-50';
                seatBtn.innerHTML = `<i class="fas fa-times text-[9px]"></i>`;
                seatBtn.title = `${seatId}${sectorSuffix} - Desativado/Corredor. Clique para ativar.`;
                seatBtn.addEventListener('click', () => {
                    currentDisabledSeats.delete(seatId);
                    renderIntranetSeatGrid();
                });
            } else {
                seatBtn.className += ' bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 hover:bg-emerald-500 hover:text-white';
                seatBtn.innerHTML = `<span>${c}</span>`;
                seatBtn.title = `${seatId}${sectorSuffix} - Disponível. Clique para desativar (espaço vazio).`;
                seatBtn.addEventListener('click', () => {
                    currentDisabledSeats.add(seatId);
                    renderIntranetSeatGrid();
                });
            }
            return seatBtn;
        };

        if (layoutType === 'theater') {
            // Layout 1: Teatro / Auditório Frontal (Tatame no topo)
            if (previewStageLabel) {
                previewStageLabel.classList.remove('hidden');
                previewStageLabel.textContent = stageLabel || 'PALCO / TATAME';
            }

            for (let r = 0; r < numRows; r++) {
                const rowLetter = alphabet[r];
                const rowDiv = document.createElement('div');
                rowDiv.className = 'flex items-center gap-1.5 justify-center';

                const labelLeft = document.createElement('span');
                labelLeft.className = 'w-6 text-center text-xs font-black text-gray-500 select-none';
                labelLeft.textContent = rowLetter;
                rowDiv.appendChild(labelLeft);

                for (let c = 1; c <= numCols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rowDiv.appendChild(createSeatBtn(seatId, c));
                }

                const labelRight = document.createElement('span');
                labelRight.className = 'w-6 text-center text-xs font-black text-gray-500 select-none';
                labelRight.textContent = rowLetter;
                rowDiv.appendChild(labelRight);

                intranetSeatGridContainer.appendChild(rowDiv);
            }
        } else if (layoutType === 'gym_sides') {
            // Layout 2: Ginásio com 2 Laterais (Tatame no meio)
            if (previewStageLabel) previewStageLabel.classList.add('hidden');

            const leftCols = Math.floor(numCols / 2);
            const rightCols = numCols - leftCols;

            const gymWrapper = document.createElement('div');
            gymWrapper.className = 'flex flex-col md:flex-row items-center justify-center gap-6 sm:gap-8 p-2 w-full';

            // 1. Ala Esquerda
            const leftWingDiv = document.createElement('div');
            leftWingDiv.className = 'flex flex-col items-center';
            leftWingDiv.innerHTML = `
                <div class="px-3 py-1 mb-2.5 bg-amber-500/10 border border-amber-500/30 rounded-lg text-xs font-black text-amber-600 dark:text-amber-400 uppercase tracking-wider flex items-center gap-1.5">
                    <i class="fas fa-arrow-left text-[10px]"></i> Ala Esquerda (Cadeiras 1 a ${leftCols})
                </div>
            `;
            const leftRowsDiv = document.createElement('div');
            leftRowsDiv.className = 'space-y-1.5';
            for (let r = 0; r < numRows; r++) {
                const rowLetter = alphabet[r];
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1.5 justify-end';

                const lbl = document.createElement('span');
                lbl.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lbl.textContent = rowLetter;
                rDiv.appendChild(lbl);

                for (let c = 1; c <= leftCols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createSeatBtn(seatId, c, 'Ala Esquerda'));
                }
                leftRowsDiv.appendChild(rDiv);
            }
            leftWingDiv.appendChild(leftRowsDiv);

            // 2. Tatame Central no Meio
            const centerTatameDiv = document.createElement('div');
            centerTatameDiv.className = 'flex flex-col items-center justify-center my-2 md:my-0 px-8 py-14 bg-gradient-to-b from-amber-500/15 via-amber-500/25 to-amber-500/15 border-2 border-dashed border-amber-500/50 rounded-3xl min-w-[170px] shadow-sm select-none text-center';
            centerTatameDiv.innerHTML = `
                <span class="text-xs font-black text-amber-700 dark:text-amber-300 uppercase tracking-widest">${stageLabel || 'TATAME CENTRAL'}</span>
            `;

            // 3. Ala Direita
            const rightWingDiv = document.createElement('div');
            rightWingDiv.className = 'flex flex-col items-center';
            rightWingDiv.innerHTML = `
                <div class="px-3 py-1 mb-2.5 bg-blue-500/10 border border-blue-500/30 rounded-lg text-xs font-black text-blue-600 dark:text-blue-400 uppercase tracking-wider flex items-center gap-1.5">
                    Ala Direita (Cadeiras ${leftCols + 1} a ${numCols}) <i class="fas fa-arrow-right text-[10px]"></i>
                </div>
            `;
            const rightRowsDiv = document.createElement('div');
            rightRowsDiv.className = 'space-y-1.5';
            for (let r = 0; r < numRows; r++) {
                const rowLetter = alphabet[r];
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1.5 justify-start';

                for (let c = leftCols + 1; c <= numCols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createSeatBtn(seatId, c, 'Ala Direita'));
                }

                const lbl = document.createElement('span');
                lbl.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lbl.textContent = rowLetter;
                rDiv.appendChild(lbl);

                rightRowsDiv.appendChild(rDiv);
            }
            rightWingDiv.appendChild(rightRowsDiv);

            gymWrapper.appendChild(leftWingDiv);
            gymWrapper.appendChild(centerTatameDiv);
            gymWrapper.appendChild(rightWingDiv);

            intranetSeatGridContainer.appendChild(gymWrapper);
        } else if (layoutType === 'arena_4_sides' || layoutType === 'arena_u_shape') {
            // Layout 3 & 4: Arena 360° (4 Lados) e Formato em U (Sem Setor Norte)
            if (previewStageLabel) previewStageLabel.classList.add('hidden');

            const isUShape = (layoutType === 'arena_u_shape');
            const topRows = isUShape ? 0 : Math.min(Math.max(1, parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2), Math.max(1, Math.floor((numRows - 1) / 2)));
            const bottomRows = Math.min(Math.max(1, parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2), Math.max(1, isUShape ? numRows - 1 : Math.floor((numRows - 1) / 2)));
            const sideCols = Math.min(Math.max(1, parseInt(seatMapSideColsInput ? seatMapSideColsInput.value : 4, 10) || 4), Math.max(1, Math.floor((numCols - 2) / 2)));

            const arenaWrapper = document.createElement('div');
            arenaWrapper.className = 'flex flex-col items-center gap-5 p-2 w-full';

            // 1. Setor Superior (Norte) - Somente na Arena 4 Lados
            if (!isUShape && topRows > 0) {
                const topSectorDiv = document.createElement('div');
                topSectorDiv.className = 'flex flex-col items-center';
                topSectorDiv.innerHTML = `
                    <div class="px-3 py-1 mb-2 bg-indigo-500/10 border border-indigo-500/30 rounded-lg text-xs font-black text-indigo-600 dark:text-indigo-400 uppercase tracking-wider flex items-center gap-1.5">
                        <i class="fas fa-arrow-up text-[10px]"></i> Setor Superior / Norte
                    </div>
                `;
                const topRowsDiv = document.createElement('div');
                topRowsDiv.className = 'space-y-1.5';
                for (let r = 0; r < topRows; r++) {
                    const rowLetter = alphabet[r];
                    const rDiv = document.createElement('div');
                    rDiv.className = 'flex items-center gap-1.5 justify-center';

                    const lblLeft = document.createElement('span');
                    lblLeft.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                    lblLeft.textContent = rowLetter;
                    rDiv.appendChild(lblLeft);

                    for (let c = 1; c <= numCols; c++) {
                        const seatId = `${rowLetter}-${c}`;
                        rDiv.appendChild(createSeatBtn(seatId, c, 'Setor Superior'));
                    }

                    const lblRight = document.createElement('span');
                    lblRight.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                    lblRight.textContent = rowLetter;
                    rDiv.appendChild(lblRight);

                    topRowsDiv.appendChild(rDiv);
                }
                topSectorDiv.appendChild(topRowsDiv);
                arenaWrapper.appendChild(topSectorDiv);
            }

            // 2. Meio: Setor Oeste + Tatame Central + Setor Leste
            const midRowDiv = document.createElement('div');
            midRowDiv.className = 'flex flex-row items-stretch justify-center gap-3 sm:gap-6 w-full';

            // 2a. Setor Oeste (Esquerda)
            const leftSectorDiv = document.createElement('div');
            leftSectorDiv.className = 'flex flex-col items-center';
            leftSectorDiv.innerHTML = `
                <div class="px-2.5 py-1 mb-2 bg-amber-500/10 border border-amber-500/30 rounded-lg text-[11px] font-black text-amber-600 dark:text-amber-400 uppercase tracking-wider flex items-center gap-1 shadow-sm">
                    <i class="fas fa-arrow-left text-[9px]"></i> Setor Oeste (Lateral)
                </div>
            `;
            const leftRowsDiv = document.createElement('div');
            leftRowsDiv.className = 'space-y-1.5';
            for (let r = topRows; r < numRows - bottomRows; r++) {
                const rowLetter = alphabet[r];
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1.5 justify-end';

                const lbl = document.createElement('span');
                lbl.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lbl.textContent = rowLetter;
                rDiv.appendChild(lbl);

                for (let c = 1; c <= sideCols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createSeatBtn(seatId, c, 'Setor Oeste'));
                }
                leftRowsDiv.appendChild(rDiv);
            }
            leftSectorDiv.appendChild(leftRowsDiv);
            midRowDiv.appendChild(leftSectorDiv);

            // 2b. Tatame Central (Acompanha toda a extensão das fileiras laterais para visão frontal contínua)
            const arenaCenterTatame = document.createElement('div');
            arenaCenterTatame.className = 'flex-1 self-stretch min-w-[160px] sm:min-w-[240px] max-w-md flex flex-col items-center justify-center p-4 bg-gradient-to-b from-amber-500/15 via-yellow-500/10 to-amber-500/15 border-2 border-dashed border-amber-500/60 rounded-3xl shadow-sm text-center select-none relative';
            arenaCenterTatame.innerHTML = `
                <span class="font-black text-xs sm:text-sm text-amber-700 dark:text-amber-300 tracking-widest uppercase">
                    ${stageLabel || 'TATAME'}
                </span>
            `;
            midRowDiv.appendChild(arenaCenterTatame);

            // 2c. Setor Leste (Direita)
            const rightSectorDiv = document.createElement('div');
            rightSectorDiv.className = 'flex flex-col items-center';
            rightSectorDiv.innerHTML = `
                <div class="px-2.5 py-1 mb-2 bg-blue-500/10 border border-blue-500/30 rounded-lg text-[11px] font-black text-blue-600 dark:text-blue-400 uppercase tracking-wider flex items-center gap-1 shadow-sm">
                    Setor Leste (Lateral) <i class="fas fa-arrow-right text-[9px]"></i>
                </div>
            `;
            const rightRowsDiv = document.createElement('div');
            rightRowsDiv.className = 'space-y-1.5';
            for (let r = topRows; r < numRows - bottomRows; r++) {
                const rowLetter = alphabet[r];
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1.5 justify-start';

                for (let c = numCols - sideCols + 1; c <= numCols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createSeatBtn(seatId, c, 'Setor Leste'));
                }

                const lbl = document.createElement('span');
                lbl.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lbl.textContent = rowLetter;
                rDiv.appendChild(lbl);

                rightRowsDiv.appendChild(rDiv);
            }
            rightSectorDiv.appendChild(rightRowsDiv);
            midRowDiv.appendChild(rightSectorDiv);

            arenaWrapper.appendChild(midRowDiv);

            // 3. Setor Inferior (Sul)
            const bottomSectorDiv = document.createElement('div');
            bottomSectorDiv.className = 'flex flex-col items-center';
            bottomSectorDiv.innerHTML = `
                <div class="px-3 py-1 mb-2 bg-emerald-500/10 border border-emerald-500/30 rounded-lg text-xs font-black text-emerald-600 dark:text-emerald-400 uppercase tracking-wider flex items-center gap-1.5 shadow-sm">
                    <i class="fas fa-arrow-down text-[10px]"></i> Setor Sul (Frontal)
                </div>
            `;
            const bottomRowsDiv = document.createElement('div');
            bottomRowsDiv.className = 'space-y-1.5';
            for (let r = numRows - bottomRows; r < numRows; r++) {
                const rowLetter = alphabet[r];
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1.5 justify-center';

                const lblLeft = document.createElement('span');
                lblLeft.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lblLeft.textContent = rowLetter;
                rDiv.appendChild(lblLeft);

                for (let c = 1; c <= numCols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createSeatBtn(seatId, c, 'Setor Inferior'));
                }

                const lblRight = document.createElement('span');
                lblRight.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lblRight.textContent = rowLetter;
                rDiv.appendChild(lblRight);

                bottomRowsDiv.appendChild(rDiv);
            }
            bottomSectorDiv.appendChild(bottomRowsDiv);
            arenaWrapper.appendChild(bottomSectorDiv);

            intranetSeatGridContainer.appendChild(arenaWrapper);
        }
    };

    const adminFreeSeat = async (productId, sessionId, seatId) => {
        try {
            const docId = `${productId}_${sessionId || 'default'}`;
            const docRef = doc(db, 'productSeatReservations', docId);
            const snap = await getDoc(docRef);
            if (snap.exists()) {
                const seats = snap.data().seats || {};
                delete seats[seatId];
                await updateDoc(docRef, { seats });
                alert(`Cadeira ${seatId} liberada com sucesso!`);
                renderIntranetSeatGrid();
            }
        } catch (e) {
            console.error('Erro ao liberar cadeira:', e);
            alert('Erro ao liberar cadeira.');
        }
    };

    if (productHasSeatMapInput) {
        productHasSeatMapInput.addEventListener('change', () => {
            if (seatMapConfigContainer) {
                seatMapConfigContainer.classList.toggle('hidden', !productHasSeatMapInput.checked);
            }
            if (productHasSeatMapInput.checked) {
                if (getEventSessionsData().length === 0) {
                    addEventSessionRow({ name: 'Sessão 1', time: '10:00' });
                }
                renderIntranetSeatGrid();
            }
        });
    }

    if (productHasExtraTicketPriceInput && extraTicketPriceContainer) {
        productHasExtraTicketPriceInput.addEventListener('change', () => {
            extraTicketPriceContainer.classList.toggle('hidden', !productHasExtraTicketPriceInput.checked);
            if (extraTicketHalfPriceBox) {
                extraTicketHalfPriceBox.classList.toggle('hidden', !(productHasExtraTicketPriceInput.checked && productHasHalfPriceInput && productHasHalfPriceInput.checked));
            }
        });
    }

    if (productHasHalfPriceInput && halfPriceContainer) {
        productHasHalfPriceInput.addEventListener('change', () => {
            const isChecked = productHasHalfPriceInput.checked;
            halfPriceContainer.classList.toggle('hidden', !isChecked);
            if (extraTicketHalfPriceBox) {
                extraTicketHalfPriceBox.classList.toggle('hidden', !(isChecked && productHasExtraTicketPriceInput && productHasExtraTicketPriceInput.checked));
            }
            if (isChecked && (!productHalfPriceInput.value || productHalfPriceInput.value === '0')) {
                const baseP = parseInt(productPriceInput ? productPriceInput.value : 0, 10) || 0;
                if (baseP > 0) {
                    productHalfPriceInput.value = Math.round(baseP / 2);
                }
            }
        });
    }

    if (btnCalcHalfPrice && productHalfPriceInput && productPriceInput) {
        btnCalcHalfPrice.addEventListener('click', () => {
            const baseP = parseInt(productPriceInput.value, 10) || 0;
            if (baseP > 0) {
                productHalfPriceInput.value = Math.round(baseP / 2);
            }
        });
    }

    if (btnCalcExtraHalfPrice && productExtraTicketHalfPriceInput && productExtraTicketPriceInput) {
        btnCalcExtraHalfPrice.addEventListener('click', () => {
            const extraP = parseInt(productExtraTicketPriceInput.value, 10) || 0;
            if (extraP > 0) {
                productExtraTicketHalfPriceInput.value = Math.round(extraP / 2);
            }
        });
    }

    if (btnAddEventSession) {
        btnAddEventSession.addEventListener('click', () => {
            const count = getEventSessionsData().length + 1;
            addEventSessionRow({ name: `Sessão ${count}` });
        });
    }

    if (seatMapLayoutTypeInput) {
        seatMapLayoutTypeInput.addEventListener('change', () => {
            const val = seatMapLayoutTypeInput.value;
            const isArenaOrU = (val === 'arena_4_sides' || val === 'arena_u_shape');
            if (arena360Settings) arena360Settings.classList.toggle('hidden', !isArenaOrU);

            const topRowsLabel = document.getElementById('arena-top-rows-label');
            const topRowsHint = document.getElementById('arena-top-rows-hint');
            if (val === 'arena_u_shape') {
                if (topRowsLabel) topRowsLabel.textContent = 'Fileiras Setor Sul (Inferior)';
                if (topRowsHint) topRowsHint.textContent = 'Fileiras no bloco inferior (Sul)';
            } else {
                if (topRowsLabel) topRowsLabel.textContent = 'Fileiras Norte & Sul';
                if (topRowsHint) topRowsHint.textContent = 'Fileiras nos blocos superior e inferior';
            }

            if (seatMapLayoutHint) {
                if (val === 'gym_sides') {
                    seatMapLayoutHint.textContent = 'Tatame no centro da quadra, com assentos divididos nas Alas Esquerda e Direita.';
                } else if (val === 'arena_u_shape') {
                    seatMapLayoutHint.textContent = 'Formato em U: tatame central circundado por 3 setores (Oeste, Sul e Leste, aberto ao Norte).';
                } else if (val === 'arena_4_sides') {
                    seatMapLayoutHint.textContent = 'Tatame central circundado por 4 setores (Norte, Sul, Leste e Oeste).';
                } else {
                    seatMapLayoutHint.textContent = 'Tatame no topo com público à frente em fileiras contínuas.';
                }
            }
            renderIntranetSeatGrid();
        });
    }

    if (seatMapTopRowsInput) seatMapTopRowsInput.addEventListener('change', renderIntranetSeatGrid);
    if (seatMapSideColsInput) seatMapSideColsInput.addEventListener('change', renderIntranetSeatGrid);
    if (seatMapRowsInput) seatMapRowsInput.addEventListener('change', renderIntranetSeatGrid);
    if (seatMapColsInput) seatMapColsInput.addEventListener('change', renderIntranetSeatGrid);
    if (seatMapStageLabelInput) seatMapStageLabelInput.addEventListener('input', () => {
        if (previewStageLabel) previewStageLabel.textContent = seatMapStageLabelInput.value || 'PALCO / TATAME';
        renderIntranetSeatGrid();
    });
    if (intranetSeatMapSessionSelect) intranetSeatMapSessionSelect.addEventListener('change', renderIntranetSeatGrid);
    if (btnRenderSeatGrid) btnRenderSeatGrid.addEventListener('click', renderIntranetSeatGrid);

    const openProductEditor = (productId = null) => {
        if (productsCatalogView) productsCatalogView.classList.add('hidden');
        if (productEditorView) productEditorView.classList.remove('hidden');

        if (productId) {
            const product = allProducts.find(p => p.id === productId);
            if (product && productPageTitle) productPageTitle.textContent = `Editar Produto: ${product.name}`;
            if (deleteProductPageBtn) deleteProductPageBtn.classList.remove('hidden');
            if (editorQrCodeBtn) {
                editorQrCodeBtn.classList.remove('hidden');
                editorQrCodeBtn.dataset.id = productId;
            }
        } else {
            if (productPageTitle) productPageTitle.textContent = 'Cadastrar Novo Produto';
            if (deleteProductPageBtn) deleteProductPageBtn.classList.add('hidden');
            if (editorQrCodeBtn) editorQrCodeBtn.classList.add('hidden');
        }

        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const closeProductEditor = () => {
        if (productEditorView) productEditorView.classList.add('hidden');
        if (productsCatalogView) productsCatalogView.classList.remove('hidden');
        if (productForm) productForm.reset();
        if (productStaffPriceInput) productStaffPriceInput.value = '';
        renderUnitPricesGrid({});
        setDifferentialPricingOpen(false);
        activeDiffVariantIndex = 0;
        if (diffPricingVariantSelectorContainer) diffPricingVariantSelectorContainer.classList.add('hidden');
        if (diffPricingVariantTabs) diffPricingVariantTabs.innerHTML = '';
        if (eventConfigContainer) eventConfigContainer.classList.add('hidden');
        if (eventSlotsList) eventSlotsList.innerHTML = '';
        if (deleteProductBtn) deleteProductBtn.classList.add('hidden');
        if (deleteProductPageBtn) deleteProductPageBtn.classList.add('hidden');
        if (editorQrCodeBtn) editorQrCodeBtn.classList.add('hidden');

        // Reset seat map fields
        if (productHasSeatMapInput) productHasSeatMapInput.checked = false;
        if (productHasLocationsInput) productHasLocationsInput.checked = false;
        if (singleLocationSalesControls) singleLocationSalesControls.classList.remove('hidden');
        if (productRegistrationClosedInput) productRegistrationClosedInput.checked = false;
        if (productSeatsClosedInput) productSeatsClosedInput.checked = false;
        if (activeLocationSalesClosedInput) activeLocationSalesClosedInput.checked = false;
        if (activeLocationRegistrationClosedInput) activeLocationRegistrationClosedInput.checked = false;
        if (activeLocationSeatsClosedInput) activeLocationSeatsClosedInput.checked = false;
        if (eventLocationsBar) eventLocationsBar.classList.add('hidden');
        if (productHasExtraTicketPriceInput) productHasExtraTicketPriceInput.checked = false;
        if (productMultiSessionSingleChargeInput) productMultiSessionSingleChargeInput.checked = false;
        if (extraTicketPriceContainer) extraTicketPriceContainer.classList.add('hidden');
        if (productExtraTicketPriceInput) productExtraTicketPriceInput.value = '';
        if (productIncludedTicketsCountInput) productIncludedTicketsCountInput.value = '0';
        if (activeLocationPriceInput) activeLocationPriceInput.value = '';
        if (activeLocationExtraTicketPriceInput) activeLocationExtraTicketPriceInput.value = '';
        currentLocationsList = [];
        if (seatMapConfigContainer) seatMapConfigContainer.classList.add('hidden');
        if (eventSessionsContainer) eventSessionsContainer.innerHTML = '';
        if (intranetSeatGridContainer) intranetSeatGridContainer.innerHTML = '';
        currentDisabledSeats.clear();

        // Reset meia-entrada fields
        if (productHasHalfPriceInput) productHasHalfPriceInput.checked = false;
        if (halfPriceContainer) halfPriceContainer.classList.add('hidden');
        if (productHalfPriceInput) productHalfPriceInput.value = '';
        if (productHalfPricePixInput) productHalfPricePixInput.value = '';
        if (productExtraTicketHalfPriceInput) productExtraTicketHalfPriceInput.value = '';
        if (extraTicketHalfPriceBox) extraTicketHalfPriceBox.classList.add('hidden');

        // Reset Kit fields
        if (kitBasePriceInput) {
            kitBasePriceInput.value = '';
            kitBasePriceInput.dataset.manualOverride = '';
        }
        if (kitDiscountPercentInput) kitDiscountPercentInput.value = '';
        if (kitPixPriceInput) kitPixPriceInput.value = '';
        if (kitCatalogSearchInput) kitCatalogSearchInput.value = '';
        if (kitCatalogSearchClearBtn) kitCatalogSearchClearBtn.classList.add('hidden');
        closeKitSearchResults();
        if (kitItemsList) kitItemsList.innerHTML = '';
        syncKitRequiredFields();
        recalculateKitSummary(false);
    };

    // Alias old modal functions for full backwards compatibility
    const openProductModal = (id) => openProductEditor(id);
    const closeProductModal = () => closeProductEditor();

    if (addProductBtn) {
        addProductBtn.addEventListener('click', () => {
            if (productFormTitle) productFormTitle.textContent = 'Adicionar Produto';
            productIdInput.value = '';
            if (productOrderInput) productOrderInput.value = '';
            if (deleteProductBtn) deleteProductBtn.classList.add('hidden');
            populateRecommendedProductsSelect();
            currentDisabledSeats.clear();
            if (kitBasePriceInput) {
                kitBasePriceInput.value = '';
                kitBasePriceInput.dataset.manualOverride = '';
            }
            if (kitDiscountPercentInput) kitDiscountPercentInput.value = '';
            if (kitPixPriceInput) kitPixPriceInput.value = '';
            if (kitCatalogSearchInput) kitCatalogSearchInput.value = '';
            if (kitCatalogSearchClearBtn) kitCatalogSearchClearBtn.classList.add('hidden');
            closeKitSearchResults();
            if (kitItemsList) kitItemsList.innerHTML = '';
            syncKitRequiredFields();
            recalculateKitSummary(false);
            if (productHasSeatMapInput) productHasSeatMapInput.checked = false;
            if (productHasLocationsInput) productHasLocationsInput.checked = false;
            if (singleLocationSalesControls) singleLocationSalesControls.classList.remove('hidden');
            if (productRegistrationClosedInput) productRegistrationClosedInput.checked = false;
            if (productSeatsClosedInput) productSeatsClosedInput.checked = false;
            if (activeLocationSalesClosedInput) activeLocationSalesClosedInput.checked = false;
            if (activeLocationRegistrationClosedInput) activeLocationRegistrationClosedInput.checked = false;
            if (activeLocationSeatsClosedInput) activeLocationSeatsClosedInput.checked = false;
            if (eventLocationsBar) eventLocationsBar.classList.add('hidden');
            if (productHasExtraTicketPriceInput) productHasExtraTicketPriceInput.checked = false;
            if (productMultiSessionSingleChargeInput) productMultiSessionSingleChargeInput.checked = false;
            if (extraTicketPriceContainer) extraTicketPriceContainer.classList.add('hidden');
            if (productExtraTicketPriceInput) productExtraTicketPriceInput.value = '';
            if (productIncludedTicketsCountInput) productIncludedTicketsCountInput.value = '0';

            // Reset meia-entrada fields
            if (productHasHalfPriceInput) productHasHalfPriceInput.checked = false;
            if (halfPriceContainer) halfPriceContainer.classList.add('hidden');
            if (productHalfPriceInput) productHalfPriceInput.value = '';
            if (productHalfPricePixInput) productHalfPricePixInput.value = '';
            if (productExtraTicketHalfPriceInput) productExtraTicketHalfPriceInput.value = '';
            if (extraTicketHalfPriceBox) extraTicketHalfPriceBox.classList.add('hidden');
            if (seatMapLayoutTypeInput) seatMapLayoutTypeInput.value = 'theater';
            if (arena360Settings) arena360Settings.classList.add('hidden');
            if (seatMapLayoutHint) seatMapLayoutHint.textContent = 'Tatame no topo com público à frente em fileiras contínuas.';
            if (seatMapRowsInput) seatMapRowsInput.value = '8';
            if (seatMapColsInput) seatMapColsInput.value = '16';
            if (seatMapStageLabelInput) seatMapStageLabelInput.value = 'PALCO / TATAME';
            if (seatMapTopRowsInput) seatMapTopRowsInput.value = '2';
            if (seatMapSideColsInput) seatMapSideColsInput.value = '4';
            currentLocationsList = [];
            if (seatMapConfigContainer) seatMapConfigContainer.classList.add('hidden');
            if (eventSessionsContainer) eventSessionsContainer.innerHTML = '';
            if (intranetSeatGridContainer) intranetSeatGridContainer.innerHTML = '';
            if (productPaymentProviderSelect) productPaymentProviderSelect.value = 'mercadopago';
            if (productMpAccountSelect) productMpAccountSelect.value = 'default';
            if (productCieloAccountSelect) productCieloAccountSelect.value = 'default';
            syncPaymentProviderUI();
            if (productFiscalTypeSelect) productFiscalTypeSelect.value = 'none';
            if (productFiscalAccountSelect) productFiscalAccountSelect.value = 'default';
            if (productNcmInput) productNcmInput.value = '';
            if (productOrigemInput) productOrigemInput.value = '0';
            if (productUnitFiscalInput) productUnitFiscalInput.value = 'UN';
            if (productCestInput) productCestInput.value = '';
            if (productNfeTaxClassInput) productNfeTaxClassInput.value = '';
            if (productNfseServiceCodeInput) productNfseServiceCodeInput.value = '';
            if (productNfseCnaeInput) productNfseCnaeInput.value = '';
            if (productNfseIssRateInput) productNfseIssRateInput.value = '';
            if (productNfseDescriptionInput) productNfseDescriptionInput.value = '';
            syncProductFiscalUI();
            openProductEditor();
        });
    }
    if (closeProductEditorBtn) closeProductEditorBtn.addEventListener('click', closeProductEditor);
    if (closeProductModalBtn) closeProductModalBtn.addEventListener('click', closeProductEditor);
    if (cancelProductModalBtn) cancelProductModalBtn.addEventListener('click', closeProductEditor);

    if (saveProductPageTrigger && saveProductBtn) {
        saveProductPageTrigger.addEventListener('click', () => {
            if (productForm) productForm.requestSubmit();
        });
    }

    if (deleteProductPageBtn && deleteProductBtn) {
        deleteProductPageBtn.addEventListener('click', () => {
            deleteProductBtn.click();
        });
    }

    // Real-time Profit Margin Calculation & Kobe IA Generator
    const updateProfitMarginCalculation = () => {
        if (!productPriceInput || !productCostPriceInput || !profitMarginBadge) return;
        const price = parseInt(productPriceInput.value, 10) || 0;
        const cost = parseInt(productCostPriceInput.value, 10) || 0;

        if (price > 0 && cost > 0) {
            const margin = (((price - cost) / price) * 100).toFixed(1);
            if (profitMarginValue) profitMarginValue.textContent = `${margin}%`;
            profitMarginBadge.classList.remove('hidden');
            profitMarginBadge.classList.add('inline-flex');
        } else {
            profitMarginBadge.classList.add('hidden');
            profitMarginBadge.classList.remove('inline-flex');
        }
    };

    if (productPriceInput) productPriceInput.addEventListener('input', updateProfitMarginCalculation);
    if (productCostPriceInput) productCostPriceInput.addEventListener('input', updateProfitMarginCalculation);

    const generateKobeProductDescription = async (name, category, price, promoPrice) => {
        let apiKey = null;
        try {
            const localConfig = localStorage.getItem('meta_ads_config');
            if (localConfig) {
                const parsed = JSON.parse(localConfig);
                if (parsed && parsed.geminiKey) apiKey = parsed.geminiKey;
            }
            if (!apiKey && typeof db !== 'undefined') {
                const docRef = doc(db, "config", "meta_ads");
                const docSnap = await getDoc(docRef);
                if (docSnap.exists() && docSnap.data().geminiKey) {
                    apiKey = docSnap.data().geminiKey;
                }
            }
        } catch (err) {
            console.warn("Could not load Gemini API key from config:", err);
        }

        const promptText = `Escreva uma descrição de vendas profissional, persuasiva e atraente em português para o produto da loja Kihap Martial Arts (Taekwondo / Artes Marciais).
Nome do produto: "${name}"
Categoria: "${category || 'Geral'}"
${price ? `Preço: R$ ${(price / 100).toFixed(2)}` : ''}
${promoPrice ? `Preço Promocional: R$ ${(promoPrice / 100).toFixed(2)}` : ''}

Requisitos:
- Título impactante com emojis.
- Apresentação inspiradora ressaltando os benefícios para treinos, exames ou dia a dia.
- Bullet points com principais características e diferenciais.
- Chamada para ação motivadora no final (Garanta o seu na Loja Oficial Kihap).
- Responda apenas com o texto da descrição prontas para exibição na loja (sem prefixos como 'Aqui está').`;

        if (apiKey) {
            try {
                const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ role: 'user', parts: [{ text: promptText }] }]
                    })
                });
                const data = await response.json();
                if (data.candidates && data.candidates[0]?.content?.parts?.[0]?.text) {
                    return data.candidates[0].content.parts[0].text.trim();
                }
            } catch (apiErr) {
                console.error("Gemini API call failed, using dynamic template fallback:", apiErr);
            }
        }

        // High-quality dynamic fallback based on category/name
        const searchStr = `${category} ${name}`.toLowerCase();
        const isUniform = searchStr.includes('dobok') || searchStr.includes('uniforme') || searchStr.includes('faixa') || searchStr.includes('calça') || searchStr.includes('camisa');
        const isEquip = searchStr.includes('equipamento') || searchStr.includes('protetor') || searchStr.includes('luva') || searchStr.includes('caneleira') || searchStr.includes('capacete') || searchStr.includes('colete');
        const isEvent = searchStr.includes('evento') || searchStr.includes('seminário') || searchStr.includes('campeonato') || searchStr.includes('exame') || searchStr.includes('ingresso');

        if (isUniform) {
            return `✨ ${name.toUpperCase()}\n\nElevando o seu nível no tatame com a qualidade e tradição oficial Kihap! O ${name} foi projetado especificamente para praticantes e atletas exigentes que buscam máximo conforto, leveza e durabilidade durante os treinos e graduações.\n\n🔥 Destaques & Especificações:\n• Tecido premium de alta resistência e costuras reforçadas.\n• Modelagem ergonômica que permite amplitude total de movimentos para chutes e bases.\n• Acabamento de primeira linha com aprovação dos mestres Kihap.\n• Tecido respirável de rápida secagem e alta durabilidade.\n\n🥋 Indispensável para treinos diários, exames de faixa e campeonatos oficiais. Garanta já o seu na Loja Oficial Kihap!`;
        } else if (isEquip) {
            return `🛡️ ${name.toUpperCase()}\n\nSua segurança e máxima performance em cada combate! O ${name} oferece proteção superior contra impactos mantendo a leveza e a mobilidade total.\n\n💪 Diferenciais do Produto:\n• Absorção de impacto de alta densidade para proteção do atleta.\n• Encaixe perfeito e ergonômico que proporciona estabilidade e conforto.\n• Material sintético premium de alta resistência e fácil higienização.\n• Fechamento ajustável reforçado para treino seguro.\n\n⚡ Essencial para sparring, treinos táticos e campeonatos. Adquira agora o seu equipamento oficial Kihap!`;
        } else if (isEvent) {
            return `🎟️ ${name.toUpperCase()}\n\nGaranta a sua vaga e participe deste momento marcante na trajetória Kihap! Uma experiência inesquecível de aprendizado, superação e celebração do Taekwondo.\n\n📌 O que está incluído:\n• Acesso completo à programação oficial do evento.\n• Acompanhamento por mestres e instrutores credenciados.\n• Certificação e momentos exclusivos para fotos e integração.\n\n⚠️ Vagas limitadas! Garanta já a sua inscrição antecipada na Loja Kihap.`;
        } else {
            return `✨ ${name.toUpperCase()}\n\nProduto exclusivo da Loja Oficial Kihap! Confeccionado com padrões de qualidade internacional para acompanhar você em todos os momentos da sua jornada artes marciais.\n\n🚀 Por que escolher o ${name}:\n• Design exclusivo com a marca de excelência Kihap.\n• Confeccionado com materiais selecionados para máxima durabilidade.\n• Garantia de satisfação e teste de qualidade aprovado pelos mestres.\n\n🛒 Adicione ao seu carrinho e garanta já o seu!`;
        }
    };

    if (generateKobeDescBtn) {
        generateKobeDescBtn.addEventListener('click', async () => {
            const name = productNameInput ? productNameInput.value.trim() : '';
            const category = productCategoryInput ? productCategoryInput.value.trim() : '';
            const price = productPriceInput ? (parseInt(productPriceInput.value, 10) || 0) : 0;
            const promoPrice = productPromoPriceInput ? (parseInt(productPromoPriceInput.value, 10) || 0) : 0;

            if (!name) {
                alert('Por favor, preencha o Nome do Produto antes de gerar a descrição com o Kobe IA.');
                return;
            }

            generateKobeDescBtn.disabled = true;
            generateKobeDescBtn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1.5"></i> Kobe IA Criando...';

            try {
                const generated = await generateKobeProductDescription(name, category, price, promoPrice);
                if (productDescriptionInput) {
                    productDescriptionInput.value = generated;
                    productDescriptionInput.dispatchEvent(new Event('input', { bubbles: true }));
                }
            } catch (err) {
                console.error('Error generating description:', err);
                alert('Erro ao gerar descrição com Kobe IA. Tente novamente.');
            } finally {
                generateKobeDescBtn.disabled = false;
                generateKobeDescBtn.innerHTML = '<i class="fas fa-sparkles text-yellow-300"></i> Kobe IA - Gerar Descrição';
            }
        });
    }

    if (productForm) {
        productForm.addEventListener('submit', async (e) => {
            e.preventDefault();

            const saveProductBtn = document.getElementById('save-product-btn');
            saveProductBtn.disabled = true;
            saveProductBtn.textContent = 'Salvando...';

            const id = productIdInput.value;
            const imageFile = productImageInput.files[0];
            let imageUrl = productImageInput.dataset.existingImageUrl || null;

            try {
                if (imageFile) {
                    const storage = getStorage();
                    const storageRef = ref(storage, `product_images/${Date.now()}_${imageFile.name}`);
                    const snapshot = await uploadBytes(storageRef, imageFile);
                    imageUrl = await getDownloadURL(snapshot.ref);
                }

                const eventConfigData = getEventConfigFromUI();
                const priceType = document.querySelector('input[name="price-type"]:checked').value;

                const productData = {
                    name: productNameInput.value,
                    category: productCategoryInput.value || '',
                    order: (productOrderInput && productOrderInput.value.trim() !== '') ? parseInt(productOrderInput.value.trim(), 10) : null,
                    description: productDescriptionInput.value,
                    imageUrl: imageUrl,
                    priceType: priceType,
                    promoPrice: productPromoPriceInput ? (parseInt(productPromoPriceInput.value, 10) || null) : null,
                    costPrice: productCostPriceInput ? (parseInt(productCostPriceInput.value, 10) || null) : null,
                    videoUrl: productVideoUrlInput ? productVideoUrlInput.value.trim() : '',
                    sku: productSkuInput ? productSkuInput.value.trim() : '',
                    barcode: productBarcodeInput ? productBarcodeInput.value.trim() : '',
                    weight: productWeightInput ? (parseFloat(productWeightInput.value) || null) : null,
                    dimensions: {
                        length: productLengthInput ? (parseInt(productLengthInput.value, 10) || null) : null,
                        width: productWidthInput ? (parseInt(productWidthInput.value, 10) || null) : null,
                        height: productHeightInput ? (parseInt(productHeightInput.value, 10) || null) : null
                    },
                    fiscalType: productFiscalTypeSelect ? productFiscalTypeSelect.value : 'none',
                    fiscalAccountId: productFiscalAccountSelect ? productFiscalAccountSelect.value : 'default',
                    emitNfe: (productFiscalTypeSelect ? productFiscalTypeSelect.value : 'none') !== 'none',
                    ncm: productNcmInput ? productNcmInput.value.trim().replace(/\D/g, '') : '',
                    origem: productOrigemInput ? productOrigemInput.value : '0',
                    unidadeFiscal: productUnitFiscalInput ? productUnitFiscalInput.value : 'UN',
                    cest: productCestInput ? productCestInput.value.trim().replace(/\D/g, '') : '',
                    nfeTaxClass: productNfeTaxClassInput ? productNfeTaxClassInput.value.trim() : '',
                    nfseServiceCode: productNfseServiceCodeInput ? productNfseServiceCodeInput.value.trim() : '',
                    nfseCnae: productNfseCnaeInput ? productNfseCnaeInput.value.trim().replace(/\D/g, '') : '',
                    nfseIssRate: (productNfseIssRateInput && productNfseIssRateInput.value !== '') ? parseFloat(productNfseIssRateInput.value) : null,
                    nfseDescription: productNfseDescriptionInput ? productNfseDescriptionInput.value.trim() : '',
                    seoKeywords: productSeoKeywordsInput ? productSeoKeywordsInput.value.trim() : '',
                    urlSlug: productUrlSlugInput ? productUrlSlugInput.value.trim() : '',
                    visible: productVisibleInput.checked,
                    available: productAvailableInput.checked,
                    acessoPublico: productPublicInput.checked,
                    isTicket: productIsTicketInput.checked,
                    availabilityDate: productAvailabilityDateInput.value || null,
                    hasSizes: productHasSizesInput.checked,
                    sizes: productHasSizesInput.checked ? productSizesInput.value.split(',').map(s => s.trim()).filter(s => s) : [],
                    askProfessor: productAskProfessorInput.checked,
                    availableProfessors: productAskProfessorInput.checked && availableProfessorsInput.value ? availableProfessorsInput.value.split(',').map(p => p.trim()).filter(p => p) : [],
                    askAge: productAskAgeInput.checked,
                    controlStock: productControlStockInput.checked,
                    customUnits: productCustomUnitsInput.value ? productCustomUnitsInput.value.split(/,|\n/).map(u => u.trim()).filter(u => u) : [],
                    recommendedProducts: Array.from(recommendedProductsSelect.selectedOptions).map(option => option.value),
                    paymentProvider: productPaymentProviderSelect ? productPaymentProviderSelect.value : 'mercadopago',
                    mpAccountId: productMpAccountSelect ? productMpAccountSelect.value : 'default',
                    cieloAccountId: productCieloAccountSelect ? productCieloAccountSelect.value : 'default',
                    mpSplitPercentage: productMpSplitInput ? (parseFloat(productMpSplitInput.value) || 0) : 0,
                    sizesLabel: productSizesLabelInput ? productSizesLabelInput.value : '',
                    variantsLabel: productVariantsLabelInput ? productVariantsLabelInput.value : '',
                    isEvent: eventConfigData.isEvent,
                    eventAddress: eventConfigData.eventAddress,
                    eventConfig: eventConfigData.eventConfig,
                    hasSeatMap: productHasSeatMapInput ? productHasSeatMapInput.checked : false,
                    hasHalfPrice: Boolean(productHasHalfPriceInput && productHasHalfPriceInput.checked),
                    halfPrice: (productHasHalfPriceInput && productHasHalfPriceInput.checked && productHalfPriceInput.value)
                        ? (parseInt(productHalfPriceInput.value, 10) || null)
                        : null,
                    halfPricePix: (productHasHalfPriceInput && productHasHalfPriceInput.checked && productHalfPricePixInput && productHalfPricePixInput.value)
                        ? (parseInt(productHalfPricePixInput.value, 10) || null)
                        : null,
                    extraTicketHalfPrice: (productExtraTicketHalfPriceInput && productExtraTicketHalfPriceInput.value.trim() !== '')
                        ? (parseInt(productExtraTicketHalfPriceInput.value, 10) || null)
                        : null,
                    hasLocations: (productHasSeatMapInput && productHasSeatMapInput.checked && productHasLocationsInput && productHasLocationsInput.checked),
                    registrationClosed: Boolean(productHasSeatMapInput && productHasSeatMapInput.checked && !(productHasLocationsInput && productHasLocationsInput.checked) && productRegistrationClosedInput && productRegistrationClosedInput.checked),
                    seatsClosed: Boolean(productHasSeatMapInput && productHasSeatMapInput.checked && !(productHasLocationsInput && productHasLocationsInput.checked) && productSeatsClosedInput && productSeatsClosedInput.checked),
                    hasExtraTicketPrice: Boolean(productHasSeatMapInput && productHasSeatMapInput.checked && productHasExtraTicketPriceInput && productHasExtraTicketPriceInput.checked),
                    multiSessionSingleCharge: Boolean(productHasSeatMapInput && productHasSeatMapInput.checked && productMultiSessionSingleChargeInput && productMultiSessionSingleChargeInput.checked),
                    extraTicketPrice: (productHasSeatMapInput && productHasSeatMapInput.checked && productHasExtraTicketPriceInput && productHasExtraTicketPriceInput.checked)
                        ? (parseInt(productExtraTicketPriceInput.value, 10) || 0)
                        : 0,
                    includedTicketsCount: (productHasSeatMapInput && productHasSeatMapInput.checked && productHasExtraTicketPriceInput && productHasExtraTicketPriceInput.checked)
                        ? (!isNaN(parseInt(productIncludedTicketsCountInput.value, 10)) ? parseInt(productIncludedTicketsCountInput.value, 10) : 0)
                        : 0,
                    locations: (() => {
                        if (productHasSeatMapInput && productHasSeatMapInput.checked && productHasLocationsInput && productHasLocationsInput.checked) {
                            syncActiveLocationFromUI();
                            return currentLocationsList;
                        }
                        return [];
                    })(),
                    seatMapConfig: (productHasSeatMapInput && productHasSeatMapInput.checked) ? {
                        layoutType: (seatMapLayoutTypeInput && seatMapLayoutTypeInput.value) || 'theater',
                        rows: Math.min(26, Math.max(1, parseInt(seatMapRowsInput ? seatMapRowsInput.value : 8, 10) || 8)),
                        seatsPerRow: Math.min(50, Math.max(1, parseInt(seatMapColsInput ? seatMapColsInput.value : 16, 10) || 16)),
                        cols: Math.min(50, Math.max(1, parseInt(seatMapColsInput ? seatMapColsInput.value : 16, 10) || 16)),
                        stageLabel: (seatMapStageLabelInput && seatMapStageLabelInput.value.trim()) ? seatMapStageLabelInput.value.trim() : 'PALCO / TATAME',
                        topRows: parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2,
                        bottomRows: parseInt(seatMapTopRowsInput ? seatMapTopRowsInput.value : 2, 10) || 2,
                        sideCols: parseInt(seatMapSideColsInput ? seatMapSideColsInput.value : 4, 10) || 4,
                        disabledSeats: Array.from(currentDisabledSeats)
                    } : null,
                    sessions: (() => {
                        if (!productHasSeatMapInput || !productHasSeatMapInput.checked) return [];
                        if (productHasLocationsInput && productHasLocationsInput.checked && currentLocationsList.length > 0) {
                            syncActiveLocationFromUI();
                            return currentLocationsList.flatMap(l => (l.sessions || []).map(s => ({ ...s, locationId: l.id, locationName: l.name })));
                        }
                        return getEventSessionsData();
                    })(),
                    staffPrice: (productStaffPriceInput && productStaffPriceInput.value.trim() !== '') ? parseInt(productStaffPriceInput.value.trim(), 10) : null,
                    unitPrices: (() => {
                        const prices = {};
                        if (unitPricesGrid) {
                            unitPricesGrid.querySelectorAll('.unit-price-input').forEach(input => {
                                const uid = input.dataset.unitId;
                                const val = input.value.trim();
                                if (val !== '' && !isNaN(parseInt(val, 10))) {
                                    prices[uid] = parseInt(val, 10);
                                }
                            });
                        }
                        return Object.keys(prices).length > 0 ? prices : null;
                    })()
                };

                // Handle stock fields
                if (productControlStockInput.checked) {
                    const hasSizes = productHasSizesInput.checked;
                    if (hasSizes && stockPerSizeInputs) {
                        const sizeInputEls = stockPerSizeInputs.querySelectorAll('[data-stock-size-input]');
                        const sizeStock = {};
                        let allZero = true;
                        sizeInputEls.forEach(el => {
                            const qty = parseInt(el.value) || 0;
                            sizeStock[el.dataset.size] = qty;
                            if (qty > 0) allZero = false;
                        });
                        productData.sizeStock = sizeStock;
                        productData.stockQuantity = Object.values(sizeStock).reduce((a, b) => a + b, 0);
                        if (allZero && sizeInputEls.length > 0) {
                            productData.available = false;
                        }
                    } else {
                        productData.stockQuantity = parseInt(productStockQuantityInput.value) || 0;
                        if (productData.stockQuantity <= 0) {
                            productData.available = false;
                        }
                    }
                } else {
                    productData.stockQuantity = 0;
                    productData.sizeStock = {};
                }

                // Handle Subscription toggle regardless of priceType
                if (productIsSubscriptionInput && productIsSubscriptionInput.checked) {
                    productData.isSubscription = true;
                    const parts = subscriptionFrequencyInput.value.split('_');
                    productData.subscriptionFrequency = parseInt(parts[0], 10);
                    productData.subscriptionPeriod = parts[1]; // months, years
                    productData.subscriptionFrequencyInput = subscriptionFrequencyInput.value;
                } else {
                    productData.isSubscription = false;
                }

                if (priceType === 'fixed') {
                    productData.price = parseInt(productPriceInput.value, 10) || 0;
                    productData.pixPrice = (productPixPriceInput && productPixPriceInput.value) ? parseInt(productPixPriceInput.value, 10) : null;
                } else if (priceType === 'variable') {
                    saveActiveVariantDiffPricing();
                    const variants = [];
                    const variantElements = priceVariantsList.querySelectorAll('.price-variant-item');
                    variantElements.forEach(item => {
                        const name = item.querySelector('input[name="variant-name"]').value;
                        const price = parseInt(item.querySelector('input[name="variant-price"]').value, 10);
                        const pixPriceInput = item.querySelector('input[name="variant-pix-price"]');
                        const pixPrice = (pixPriceInput && pixPriceInput.value) ? parseInt(pixPriceInput.value, 10) : null;
                        const diffPricing = item._variantDiffPricing || { staffPrice: null, unitPrices: {} };
                        if (name && !isNaN(price)) {
                            const vData = { name, price };
                            if (pixPrice !== null && !isNaN(pixPrice) && pixPrice > 0) {
                                vData.pixPrice = pixPrice;
                            }
                            if (diffPricing.staffPrice !== undefined && diffPricing.staffPrice !== null && diffPricing.staffPrice !== '') {
                                vData.staffPrice = parseInt(diffPricing.staffPrice, 10);
                            }
                            if (diffPricing.unitPrices && Object.keys(diffPricing.unitPrices).length > 0) {
                                vData.unitPrices = diffPricing.unitPrices;
                            }
                            variants.push(vData);
                        }
                    });
                    productData.priceVariants = variants;
                    productData.price = variants.length > 0 ? Math.min(...variants.map(v => v.price)) : 0;

                    // Para produtos variáveis, os preços específicos ficam nas próprias variações,
                    // mantendo o root limpo para não travar nem sobrepor as variações.
                    productData.staffPrice = null;
                    productData.unitPrices = null;
                } else if (priceType === 'lotes') {
                    const lotes = [];
                    const loteElements = lotesList.querySelectorAll('.lote-item');
                    loteElements.forEach(item => {
                        const name = item.querySelector('input[name="lote-name"]').value;
                        const price = parseInt(item.querySelector('input[name="lote-price"]').value, 10);
                        const startDate = item.querySelector('input[name="lote-start-date"]').value;
                        if (name && !isNaN(price)) {
                            lotes.push({ name, price, startDate: startDate || null });
                        }
                    });
                    productData.lotes = lotes;
                    productData.price = lotes.length > 0 ? lotes[0].price : 0;
                } else if (priceType === 'kit') {
                    productData.kitBasePrice = parseInt(kitBasePriceInput.value, 10) || 0;
                    productData.price = productData.kitBasePrice;
                    const kitPixVal = (kitPixPriceInput && kitPixPriceInput.value !== '') ? parseInt(kitPixPriceInput.value, 10) : null;
                    productData.pixPrice = (kitPixVal !== null && !isNaN(kitPixVal) && kitPixVal > 0) ? kitPixVal : null;
                    const kitDiscountVal = (kitDiscountPercentInput && kitDiscountPercentInput.value !== '') ? parseFloat(kitDiscountPercentInput.value) : null;
                    productData.kitDiscountPercent = (kitDiscountVal !== null && !isNaN(kitDiscountVal)) ? kitDiscountVal : null;

                    const kitItems = [];
                    let kitOriginalPrice = 0;
                    const itemElements = kitItemsList.querySelectorAll('.kit-item-row');
                    for (const item of itemElements) {
                        const productIdInputEl = item.querySelector('input[name="kit-item-product-id"]');
                        const productId = productIdInputEl ? productIdInputEl.value.trim() : '';
                        const imageUrl = item.querySelector('input[name="kit-item-image-url"]')?.value?.trim() || '';
                        const name = item.querySelector('input[name="kit-item-name"]')?.value?.trim() || '';
                        const quantity = Math.max(1, parseInt(item.querySelector('input[name="kit-item-qty"]')?.value, 10) || 1);
                        const originalPrice = Math.max(0, parseInt(item.querySelector('input[name="kit-item-price"]')?.value, 10) || 0);
                        const isGift = Boolean(item.querySelector('input[name="kit-item-is-gift"]')?.checked);
                        const optionsStr = item.querySelector('input[name="kit-item-options"]')?.value || '';

                        if (!productId) {
                            alert('Todos os itens do kit devem estar vinculados a um produto existente da Store.');
                            return;
                        }
                        if (name) {
                            const options = optionsStr.split(',').map(o => o.trim()).filter(o => o);
                            kitItems.push({
                                productId,
                                name,
                                imageUrl,
                                originalPrice,
                                quantity,
                                isGift,
                                options
                            });
                            kitOriginalPrice += originalPrice * quantity;
                        }
                    }

                    if (kitItems.length === 0) {
                        alert('Adicione pelo menos um produto existente da Store ao Kit.');
                        return;
                    }

                    productData.kitItems = kitItems;
                    productData.kitOriginalPrice = kitOriginalPrice;
                }

                // Handle Addons
                const addons = [];
                if (addonsList) {
                    const addonElements = addonsList.querySelectorAll('.addon-item');
                    addonElements.forEach(item => {
                        const name = item.querySelector('input[name="addon-name"]').value;
                        const price = parseInt(item.querySelector('input[name="addon-price"]').value, 10);
                        if (name && !isNaN(price)) {
                            addons.push({ name, price });
                        }
                    });
                }
                productData.addons = addons;

                if (id) {
                    const productRef = doc(db, 'products', id);
                    await updateDoc(productRef, productData);
                    alert('Produto atualizado com sucesso!');
                } else {
                    await addDoc(collection(db, 'products'), productData);
                    alert('Produto adicionado com sucesso!');
                }

                closeProductModal();
                fetchProducts();
            } catch (error) {
                console.error('Error saving product:', error);
                alert('Erro ao salvar produto.');
            } finally {
                saveProductBtn.disabled = false;
                saveProductBtn.textContent = 'Salvar Produto';
            }
        });
    }

    if (reorderProductsBtn) {
        reorderProductsBtn.addEventListener('click', () => {
            sortProductsByOrder(allProducts);
            applyProductsFilter();
        });
    }

    if (productsTableBody) {
        productsTableBody.addEventListener('change', async (e) => {
            const input = e.target.closest('.product-order-input');
            if (!input) return;
            const productId = input.dataset.id;
            const rawVal = input.value.trim();
            const orderVal = rawVal === '' ? null : parseInt(rawVal, 10);

            input.classList.remove('border-gray-200', 'dark:border-gray-700');
            input.classList.add('border-yellow-500', 'bg-yellow-50', 'dark:bg-yellow-900/30');

            try {
                await updateDoc(doc(db, 'products', productId), { order: orderVal });
                const prod = allProducts.find(p => p.id === productId);
                if (prod) prod.order = orderVal;

                input.classList.remove('border-yellow-500', 'bg-yellow-50', 'dark:bg-yellow-900/30');
                input.classList.add('border-green-500', 'bg-green-50', 'dark:bg-green-900/30');
                setTimeout(() => {
                    input.classList.remove('border-green-500', 'bg-green-50', 'dark:bg-green-900/30');
                    input.classList.add('border-gray-200', 'dark:border-gray-700');
                }, 1200);
            } catch (err) {
                console.error('Error updating product order:', err);
                input.classList.remove('border-yellow-500', 'bg-yellow-50', 'dark:bg-yellow-900/30');
                input.classList.add('border-red-500', 'bg-red-50');
                alert('Erro ao atualizar a ordem do produto.');
            }
        });

        productsTableBody.addEventListener('keydown', (e) => {
            const input = e.target.closest('.product-order-input');
            if (input && e.key === 'Enter') {
                e.preventDefault();
                input.blur();
            }
        });
    }

    if (productsTableBody) productsTableBody.addEventListener('click', (e) => {
        const editBtn = e.target.closest('.edit-btn');
        const deleteBtn = e.target.closest('.delete-btn');
        const copyLinkBtn = e.target.closest('.copy-link-btn');
        const qrCodeBtn = e.target.closest('.qr-code-btn');

        if (qrCodeBtn) {
            const id = qrCodeBtn.dataset.id;
            const product = allProducts.find(p => p.id === id);
            if (product) {
                openProductQrModal(product);
            }
            return;
        }

        if (copyLinkBtn) {
            const link = copyLinkBtn.dataset.link;
            navigator.clipboard.writeText(link).then(() => {
                alert('Link copiado para a área de transferência!');
            }, (err) => {
                console.error('Could not copy text: ', err);
                alert('Não foi possível copiar o link.');
            });
        }

        if (editBtn) {
            const id = editBtn.dataset.id;
            const product = allProducts.find(p => p.id === id);
            if (product) {
                if (productFormTitle) productFormTitle.textContent = 'Editar Produto';
                productIdInput.value = product.id;
                populateRecommendedProductsSelect(); // Repopulate to exclude current product
                productNameInput.value = product.name;
                if (productCategoryInput) productCategoryInput.value = product.category || '';
                if (productOrderInput) productOrderInput.value = (product.order !== undefined && product.order !== null) ? product.order : '';
                productDescriptionInput.value = product.description;
                if (productImageInput) productImageInput.dataset.existingImageUrl = product.imageUrl || '';
                if (deleteProductBtn) deleteProductBtn.classList.remove('hidden');

                // Populate new Nuvemshop fields
                if (productPromoPriceInput) productPromoPriceInput.value = product.promoPrice || '';
                if (productCostPriceInput) productCostPriceInput.value = product.costPrice || '';
                if (productVideoUrlInput) productVideoUrlInput.value = product.videoUrl || '';
                if (productSkuInput) productSkuInput.value = product.sku || '';
                if (productBarcodeInput) productBarcodeInput.value = product.barcode || '';
                if (productWeightInput) productWeightInput.value = product.weight || '';
                if (productLengthInput) productLengthInput.value = product.dimensions?.length || '';
                if (productWidthInput) productWidthInput.value = product.dimensions?.width || '';
                if (productHeightInput) productHeightInput.value = product.dimensions?.height || '';
                const cleanNcm = String(product.ncm || '').replace(/\D/g, '');
                let resolvedFiscalType = product.fiscalType;
                if (!resolvedFiscalType) {
                    resolvedFiscalType = (product.emitNfe !== false && cleanNcm.length === 8) ? 'nfe' : 'none';
                }
                if (productFiscalTypeSelect) productFiscalTypeSelect.value = resolvedFiscalType;
                if (productFiscalAccountSelect) productFiscalAccountSelect.value = product.fiscalAccountId || 'default';
                if (productNcmInput) productNcmInput.value = product.ncm || '';
                if (productOrigemInput) productOrigemInput.value = product.origem !== undefined ? String(product.origem) : '0';
                if (productUnitFiscalInput) productUnitFiscalInput.value = product.unidadeFiscal || 'UN';
                if (productCestInput) productCestInput.value = product.cest || '';
                if (productNfeTaxClassInput) productNfeTaxClassInput.value = product.nfeTaxClass || '';
                if (productNfseServiceCodeInput) productNfseServiceCodeInput.value = product.nfseServiceCode || '';
                if (productNfseCnaeInput) productNfseCnaeInput.value = product.nfseCnae || '';
                if (productNfseIssRateInput) productNfseIssRateInput.value = (product.nfseIssRate !== null && product.nfseIssRate !== undefined) ? String(product.nfseIssRate) : '';
                if (productNfseDescriptionInput) productNfseDescriptionInput.value = product.nfseDescription || '';
                syncProductFiscalUI();
                if (productSeoKeywordsInput) productSeoKeywordsInput.value = product.seoKeywords || '';
                if (productUrlSlugInput) productUrlSlugInput.value = product.urlSlug || '';
                
                // Populate differential prices
                if (productStaffPriceInput) {
                    productStaffPriceInput.value = (product.staffPrice !== undefined && product.staffPrice !== null) ? product.staffPrice : '';
                }
                renderUnitPricesGrid(product.unitPrices || {});
                const hasDiffPricing = (product.staffPrice !== undefined && product.staffPrice !== null) ||
                                       (product.unitPrices && Object.keys(product.unitPrices).length > 0);
                setDifferentialPricingOpen(Boolean(hasDiffPricing));

                updateProfitMarginCalculation();

                openProductEditor(product.id);

                if (product.priceType === 'variable' && product.priceVariants) {
                    document.querySelector('input[name="price-type"][value="variable"]').checked = true;
                    fixedPriceContainer.classList.add('hidden');
                    variablePricesContainer.classList.remove('hidden');
                    lotesContainer.classList.add('hidden');
                    kitContainer.classList.add('hidden');
                    priceVariantsList.innerHTML = '';
                    if (productVariantsLabelInput) productVariantsLabelInput.value = product.variantsLabel || '';
                    product.priceVariants.forEach(variant => {
                        const vStaff = (variant.staffPrice !== undefined && variant.staffPrice !== null) 
                            ? variant.staffPrice 
                            : null;
                        const vUnits = (variant.unitPrices && typeof variant.unitPrices === 'object') 
                            ? variant.unitPrices 
                            : {};
                        addPriceVariant(variant.name, variant.price, vStaff, vUnits, variant.pixPrice);
                    });
                    activeDiffVariantIndex = 0;
                    refreshDiffPricingVariantTabs();
                    loadVariantDiffPricingToInputs(0);
                    const hasAnyDiffPricing = product.priceVariants.some(v => (v.staffPrice || (v.unitPrices && Object.keys(v.unitPrices).length > 0)));
                    setDifferentialPricingOpen(Boolean(hasAnyDiffPricing));
                } else if (product.priceType === 'lotes' && product.lotes) {
                    document.querySelector('input[name="price-type"][value="lotes"]').checked = true;
                    fixedPriceContainer.classList.add('hidden');
                    variablePricesContainer.classList.add('hidden');
                    lotesContainer.classList.remove('hidden');
                    kitContainer.classList.add('hidden');
                    lotesList.innerHTML = '';
                    product.lotes.forEach(lote => addLote(lote.name, lote.price, lote.startDate));
                } else if (product.priceType === 'kit') {
                    document.querySelector('input[name="price-type"][value="kit"]').checked = true;
                    fixedPriceContainer.classList.add('hidden');
                    variablePricesContainer.classList.add('hidden');
                    lotesContainer.classList.add('hidden');
                    kitContainer.classList.remove('hidden');
                    kitBasePriceInput.value = product.kitBasePrice !== undefined ? product.kitBasePrice : (product.price || 0);
                    kitBasePriceInput.dataset.manualOverride = 'true';
                    if (kitDiscountPercentInput) {
                        kitDiscountPercentInput.value = (product.kitDiscountPercent !== undefined && product.kitDiscountPercent !== null) ? product.kitDiscountPercent : '';
                    }
                    if (kitPixPriceInput) {
                        kitPixPriceInput.value = (product.pixPrice !== undefined && product.pixPrice !== null) ? product.pixPrice : '';
                    }
                    if (kitCatalogSearchInput) kitCatalogSearchInput.value = '';
                    if (kitCatalogSearchClearBtn) kitCatalogSearchClearBtn.classList.add('hidden');
                    closeKitSearchResults();
                    kitItemsList.innerHTML = '';
                    const kitItemsToLoad = Array.isArray(product.kitItems) ? product.kitItems : [];
                    if (kitItemsToLoad.length > 0) {
                        kitItemsToLoad.forEach(item => addKitItemRow(item));
                    } else {
                        renderKitEmptyState();
                    }
                    syncKitRequiredFields();
                    recalculateKitSummary(false);
                } else {
                    // Legacy subscription may have had 'subscription' priceType
                    // Fallback to 'fixed' if so.
                    document.querySelector('input[name="price-type"][value="fixed"]').checked = true;
                    fixedPriceContainer.classList.remove('hidden');
                    variablePricesContainer.classList.add('hidden');
                    lotesContainer.classList.add('hidden');
                    kitContainer.classList.add('hidden');
                    productPriceInput.value = product.price;
                    if (productPixPriceInput) productPixPriceInput.value = product.pixPrice || '';
                }
                syncKitRequiredFields();

                // Handle Addons load
                if (addonsList) {
                    addonsList.innerHTML = '';
                    if (product.addons && product.addons.length > 0) {
                        product.addons.forEach(addon => addAddon(addon.name, addon.price));
                    }
                }

                // Handle Subscription toggle
                if (product.isSubscription || product.priceType === 'subscription') {
                    if (productIsSubscriptionInput) productIsSubscriptionInput.checked = true;
                    if (subscriptionFrequencyContainer) subscriptionFrequencyContainer.classList.remove('hidden');
                    if (product.subscriptionFrequencyInput && subscriptionFrequencyInput) {
                        subscriptionFrequencyInput.value = product.subscriptionFrequencyInput;
                    }
                } else {
                    if (productIsSubscriptionInput) productIsSubscriptionInput.checked = false;
                    if (subscriptionFrequencyContainer) subscriptionFrequencyContainer.classList.add('hidden');
                    if (subscriptionFrequencyInput) subscriptionFrequencyInput.value = '1_months';
                }

                productVisibleInput.checked = product.visible || false;
                productAvailableInput.checked = product.available !== false; // Default to true if undefined
                productPublicInput.checked = product.acessoPublico || false;
                productIsTicketInput.checked = product.isTicket || false;
                productAvailabilityDateInput.value = product.availabilityDate || '';
                productHasSizesInput.checked = product.hasSizes || false;
                if (product.hasSizes) {
                    productSizesContainer.classList.remove('hidden');
                    productSizesInput.value = product.sizes ? product.sizes.join(', ') : '';
                    if (productSizesLabelInput) productSizesLabelInput.value = product.sizesLabel || '';
                } else {
                    productSizesContainer.classList.add('hidden');
                    productSizesInput.value = '';
                }
                productAskProfessorInput.checked = product.askProfessor || false;
                if (product.askProfessor) {
                    availableProfessorsContainer.classList.remove('hidden');
                    availableProfessorsInput.value = product.availableProfessors ? product.availableProfessors.join(', ') : '';
                } else {
                    availableProfessorsContainer.classList.add('hidden');
                    availableProfessorsInput.value = '';
                }
                productAskAgeInput.checked = product.askAge || false;
                productControlStockInput.checked = product.controlStock || false;
                if (product.controlStock) {
                    stockContainer.classList.remove('hidden');
                    if (product.hasSizes && product.sizeStock) {
                        // Use the existing sizeStock map
                        renderSizeStockInputs(product.sizeStock || {});
                    } else {
                        // Simple qty
                        renderSizeStockInputs({});
                        productStockQuantityInput.value = product.stockQuantity || 0;
                    }
                } else {
                    stockContainer.classList.add('hidden');
                    productStockQuantityInput.value = '';
                }
                productCustomUnitsInput.value = product.customUnits ? product.customUnits.join('\n') : '';
                
                if (productPaymentProviderSelect) productPaymentProviderSelect.value = product.paymentProvider || 'mercadopago';
                if (productMpAccountSelect) productMpAccountSelect.value = product.mpAccountId || 'default';
                if (productCieloAccountSelect) productCieloAccountSelect.value = product.cieloAccountId || 'default';
                syncPaymentProviderUI();
                if (productMpSplitInput) productMpSplitInput.value = product.mpSplitPercentage || '';

                if (product.isTicket) {
                    sendBulkEmailsBtn.classList.remove('hidden');
                } else {
                    sendBulkEmailsBtn.classList.add('hidden');
                }

                if (product.recommendedProducts) {
                    Array.from(recommendedProductsSelect.options).forEach(option => {
                        if (product.recommendedProducts.includes(option.value)) {
                            option.selected = true;
                        }
                    });
                }

                // Handle Event Config load
                if (productIsEventInput) {
                    productIsEventInput.checked = product.isEvent || false;
                    eventConfigContainer.classList.toggle('hidden', !productIsEventInput.checked);
                    
                    if (productEventAddressInput) {
                        productEventAddressInput.value = product.eventAddress || '';
                    }

                    if (eventSlotsList) {
                        eventSlotsList.innerHTML = '';
                        if (product.eventConfig && product.eventConfig.scheduleSlots) {
                            product.eventConfig.scheduleSlots.forEach(slot => {
                                // variationNames is the new array field, variationName is the fallback
                                const belts = slot.variationNames || (slot.variationName ? [slot.variationName] : []);
                                addEventSlotRow(belts, slot.day, slot.time, slot.ring, slot.minAge, slot.maxAge, slot.programId || 'tradicional');
                            });
                        }
                    }
                }

                // Handle Seat Map & Sessions load
                if (productHasSeatMapInput) {
                    productHasSeatMapInput.checked = Boolean(product.hasSeatMap);
                    if (seatMapConfigContainer) {
                        seatMapConfigContainer.classList.toggle('hidden', !productHasSeatMapInput.checked);
                    }
                    currentDisabledSeats.clear();

                    if (product.hasLocations && product.locations && Array.isArray(product.locations) && product.locations.length > 0) {
                        if (productHasLocationsInput) productHasLocationsInput.checked = true;
                        if (singleLocationSalesControls) singleLocationSalesControls.classList.add('hidden');
                        if (productRegistrationClosedInput) productRegistrationClosedInput.checked = false;
                        if (productSeatsClosedInput) productSeatsClosedInput.checked = false;
                        if (eventLocationsBar) eventLocationsBar.classList.remove('hidden');
                        currentLocationsList = JSON.parse(JSON.stringify(product.locations));
                        loadLocationToUI(0);
                    } else {
                        if (productHasLocationsInput) productHasLocationsInput.checked = false;
                        if (singleLocationSalesControls) singleLocationSalesControls.classList.remove('hidden');
                        if (productRegistrationClosedInput) productRegistrationClosedInput.checked = Boolean(product.registrationClosed);
                        if (productSeatsClosedInput) productSeatsClosedInput.checked = Boolean(product.seatsClosed);
                        if (eventLocationsBar) eventLocationsBar.classList.add('hidden');
                        currentLocationsList = [];

                        if (product.seatMapConfig) {
                            if (seatMapLayoutTypeInput) {
                                const prodLayout = product.seatMapConfig.layoutType || 'theater';
                                seatMapLayoutTypeInput.value = prodLayout;
                                if (arena360Settings) arena360Settings.classList.toggle('hidden', prodLayout !== 'arena_4_sides' && prodLayout !== 'arena_u_shape');
                                const topRowsLabel = document.getElementById('arena-top-rows-label');
                                const topRowsHint = document.getElementById('arena-top-rows-hint');
                                if (prodLayout === 'arena_u_shape') {
                                    if (topRowsLabel) topRowsLabel.textContent = 'Fileiras Setor Sul (Inferior)';
                                    if (topRowsHint) topRowsHint.textContent = 'Fileiras no bloco inferior (Sul)';
                                } else {
                                    if (topRowsLabel) topRowsLabel.textContent = 'Fileiras Norte & Sul';
                                    if (topRowsHint) topRowsHint.textContent = 'Fileiras nos blocos superior e inferior';
                                }
                                if (seatMapLayoutHint) {
                                    if (prodLayout === 'gym_sides') {
                                        seatMapLayoutHint.textContent = 'Tatame no centro da quadra, com assentos divididos nas Alas Esquerda e Direita.';
                                    } else if (prodLayout === 'arena_u_shape') {
                                        seatMapLayoutHint.textContent = 'Formato em U: tatame central circundado por 3 setores (Oeste, Sul e Leste, aberto ao Norte).';
                                    } else if (prodLayout === 'arena_4_sides') {
                                        seatMapLayoutHint.textContent = 'Tatame central circundado por 4 setores (Norte, Sul, Leste e Oeste).';
                                    } else {
                                        seatMapLayoutHint.textContent = 'Tatame no topo com público à frente em fileiras contínuas.';
                                    }
                                }
                            }
                            if (seatMapTopRowsInput) seatMapTopRowsInput.value = product.seatMapConfig.topRows || 2;
                            if (seatMapSideColsInput) seatMapSideColsInput.value = product.seatMapConfig.sideCols || 4;
                            if (seatMapRowsInput) seatMapRowsInput.value = product.seatMapConfig.rows || 8;
                            if (seatMapColsInput) seatMapColsInput.value = product.seatMapConfig.seatsPerRow || product.seatMapConfig.cols || 16;
                            if (seatMapStageLabelInput) seatMapStageLabelInput.value = product.seatMapConfig.stageLabel || 'PALCO / TATAME';
                            if (previewStageLabel) previewStageLabel.textContent = product.seatMapConfig.stageLabel || 'PALCO / TATAME';
                            if (product.seatMapConfig.disabledSeats && Array.isArray(product.seatMapConfig.disabledSeats)) {
                                product.seatMapConfig.disabledSeats.forEach(s => currentDisabledSeats.add(s));
                            }
                        }
                        if (eventSessionsContainer) {
                            eventSessionsContainer.innerHTML = '';
                            if (product.sessions && Array.isArray(product.sessions) && product.sessions.length > 0) {
                                product.sessions.forEach(sess => addEventSessionRow(sess));
                            }
                        }
                        updateIntranetSessionSelectOptions();
                        if (product.hasSeatMap) {
                            renderIntranetSeatGrid();
                        }
                    }

                    // Extra ticket price loading
                    const hasExtraTicket = Boolean(product.hasExtraTicketPrice || (product.extraTicketPrice && product.extraTicketPrice > 0));
                    if (productHasExtraTicketPriceInput) {
                        productHasExtraTicketPriceInput.checked = hasExtraTicket;
                    }
                    if (extraTicketPriceContainer) {
                        extraTicketPriceContainer.classList.toggle('hidden', !hasExtraTicket);
                    }
                    if (productExtraTicketPriceInput) {
                        productExtraTicketPriceInput.value = product.extraTicketPrice || '';
                    }
                    if (productExtraTicketHalfPriceInput) {
                        productExtraTicketHalfPriceInput.value = (product.extraTicketHalfPrice !== undefined && product.extraTicketHalfPrice !== null) ? product.extraTicketHalfPrice : '';
                    }
                    if (productIncludedTicketsCountInput) {
                        productIncludedTicketsCountInput.value = (product.includedTicketsCount !== undefined && product.includedTicketsCount !== null) ? product.includedTicketsCount : 0;
                    }
                    if (productMultiSessionSingleChargeInput) {
                        productMultiSessionSingleChargeInput.checked = Boolean(product.multiSessionSingleCharge);
                    }

                    // Meia-Entrada loading
                    const hasHalfPrice = Boolean(product.hasHalfPrice);
                    if (productHasHalfPriceInput) {
                        productHasHalfPriceInput.checked = hasHalfPrice;
                    }
                    if (halfPriceContainer) {
                        halfPriceContainer.classList.toggle('hidden', !hasHalfPrice);
                    }
                    if (productHalfPriceInput) {
                        productHalfPriceInput.value = product.halfPrice || '';
                    }
                    if (productHalfPricePixInput) {
                        productHalfPricePixInput.value = product.halfPricePix || '';
                    }
                    if (extraTicketHalfPriceBox) {
                        extraTicketHalfPriceBox.classList.toggle('hidden', !(hasHalfPrice && hasExtraTicket));
                    }
                }

                saveProductBtn.textContent = 'Atualizar Produto';
            }
        }

        if (deleteBtn) {
            const id = deleteBtn.dataset.id;
            if (confirm('Tem certeza que deseja excluir este produto?')) {
                deleteProduct(id);
            }
        }
    });

    if (sendBulkEmailsBtn) sendBulkEmailsBtn.addEventListener('click', async () => {
        const productId = productIdInput.value;
        if (!productId) {
            alert('Nenhum produto selecionado.');
            return;
        }

        if (!confirm('Tem certeza que deseja enviar os ingressos para todos os compradores deste produto que ainda não receberam o e-mail?')) {
            return;
        }

        sendBulkEmailsBtn.disabled = true;
        sendBulkEmailsBtn.innerHTML = '<i class="fas fa-sync-alt fa-spin mr-2"></i>Enviando...';

        try {
            const functions = getFunctions();
            const sendBulkTicketEmails = httpsCallable(functions, 'sendBulkTicketEmails');
            const result = await sendBulkTicketEmails({ productId: productId });
            alert(result.data.message);
        } catch (error) {
            console.error('Erro ao enviar e-mails em massa:', error);
            alert(`Erro: ${error.message}`);
        } finally {
            sendBulkEmailsBtn.disabled = false;
            sendBulkEmailsBtn.innerHTML = '<i class="fas fa-envelope mr-2"></i>Enviar Ingressos em Massa';
        }
    });

    const deleteProduct = async (id) => {
        try {
            await deleteDoc(doc(db, 'products', id));
            alert('Produto excluído com sucesso!');
            closeProductModal();
            fetchProducts(); // Refresh the list
        } catch (error) {
            console.error('Error deleting product:', error);
            alert('Erro ao excluir produto.');
        }
    };

    if (deleteProductBtn) deleteProductBtn.addEventListener('click', () => {
        const id = productIdInput.value;
        const name = productNameInput.value;
        if (id) {
            if (deleteConfirmationMessage) {
                deleteConfirmationMessage.textContent = `Tem certeza que deseja excluir o produto "${name}"? Esta ação não pode ser desfeita.`;
            }
            if (deleteConfirmationModal) {
                deleteConfirmationModal.classList.remove('hidden');
            }
        }
    });

    if (cancelDeleteBtn) cancelDeleteBtn.addEventListener('click', () => {
        if (deleteConfirmationModal) {
            deleteConfirmationModal.classList.add('hidden');
        }
    });

    if (confirmDeleteBtn) confirmDeleteBtn.addEventListener('click', () => {
        const id = productIdInput.value;
        if (id) {
            deleteProduct(id);
            if (deleteConfirmationModal) {
                deleteConfirmationModal.classList.add('hidden');
            }
        }
    });

    // ==========================================
    // MÓDULO: Plaqueta de Vitrine com QR Code
    // ==========================================
    let currentQrProduct = null;
    let currentQrFormat = 'display'; // 'display' (10x15cm) ou 'label' (7x5cm)

    const productQrModal = document.getElementById('product-qr-modal');
    const closeProductQrModalBtn = document.getElementById('close-product-qr-modal-btn');
    const qrFormatDisplayBtn = document.getElementById('qr-format-display-btn');
    const qrFormatLabelBtn = document.getElementById('qr-format-label-btn');
    const qrDestinationSelect = document.getElementById('qr-destination-select');
    const qrEncodedUrlInput = document.getElementById('qr-encoded-url-input');
    const copyQrUrlBtn = document.getElementById('copy-qr-url-btn');
    const printPlacardBtn = document.getElementById('print-placard-btn');
    const downloadPlacardImgBtn = document.getElementById('download-placard-img-btn');

    const getQrCodeUrl = (productId, destinationType) => {
        if (destinationType === 'native') {
            return `native://store/${productId}`;
        }
        if (destinationType === 'web') {
            return `https://kihap.com.br/produto.html?id=${productId}`;
        }
        // smart (default): abre no app com fallback web automático
        return `https://kihap.com.br/produto.html?id=${productId}&app=1`;
    };

    const updateQrCodePreview = () => {
        if (!currentQrProduct) return;
        const destType = qrDestinationSelect ? qrDestinationSelect.value : 'smart';
        const targetUrl = getQrCodeUrl(currentQrProduct.id, destType);

        if (qrEncodedUrlInput) qrEncodedUrlInput.value = targetUrl;

        const qrImg = document.getElementById('placard-qrcode-img');
        if (qrImg) {
            qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=600x600&data=${encodeURIComponent(targetUrl)}&margin=8&format=png`;
        }
    };

    const updatePlacardFormatUI = () => {
        const placardArea = document.getElementById('printable-placard-area');
        const imgContainer = document.getElementById('placard-product-image-container');

        if (!placardArea) return;

        if (currentQrFormat === 'display') {
            // Display de Mesa (10x15cm)
            placardArea.className = 'w-[280px] bg-white text-gray-900 rounded-2xl border-2 border-gray-900 shadow-xl p-5 flex flex-col items-center text-center transition-all';
            if (imgContainer && currentQrProduct?.imageUrl) {
                imgContainer.classList.remove('hidden');
            }

            if (qrFormatDisplayBtn) {
                qrFormatDisplayBtn.className = 'px-3 py-2.5 rounded-xl border-2 border-amber-500 bg-amber-50/50 dark:bg-amber-900/20 text-gray-900 dark:text-white font-bold text-xs flex flex-col items-center gap-1 transition-all';
            }
            if (qrFormatLabelBtn) {
                qrFormatLabelBtn.className = 'px-3 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 text-gray-600 dark:text-gray-400 font-bold text-xs flex flex-col items-center gap-1 hover:border-gray-300 transition-all';
            }
        } else {
            // Etiqueta de Arara (7x5cm compacto)
            placardArea.className = 'w-[240px] bg-white text-gray-900 rounded-xl border-2 border-dashed border-gray-900 shadow-xl p-3 flex flex-col items-center text-center transition-all';
            if (imgContainer) {
                imgContainer.classList.add('hidden');
            }

            if (qrFormatLabelBtn) {
                qrFormatLabelBtn.className = 'px-3 py-2.5 rounded-xl border-2 border-amber-500 bg-amber-50/50 dark:bg-amber-900/20 text-gray-900 dark:text-white font-bold text-xs flex flex-col items-center gap-1 transition-all';
            }
            if (qrFormatDisplayBtn) {
                qrFormatDisplayBtn.className = 'px-3 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 text-gray-600 dark:text-gray-400 font-bold text-xs flex flex-col items-center gap-1 hover:border-gray-300 transition-all';
            }
        }
    };

    const openProductQrModal = (product) => {
        if (!product || !productQrModal) return;
        currentQrProduct = product;

        const nameEl = document.getElementById('placard-product-name');
        const categoryEl = document.getElementById('placard-product-category');
        const priceEl = document.getElementById('placard-product-price');
        const imgEl = document.getElementById('placard-product-image');
        const imgContainer = document.getElementById('placard-product-image-container');

        if (nameEl) nameEl.textContent = product.name || 'Produto Sem Nome';
        if (categoryEl) categoryEl.textContent = (product.category || 'Geral').toUpperCase();

        // Calcular Preço
        let formattedPrice = 'Consulte';
        if (product.priceType === 'variable' && product.priceVariants && product.priceVariants.length > 0) {
            const lowestPrice = Math.min(...product.priceVariants.map(v => v.price || 0));
            formattedPrice = (lowestPrice / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        } else if (product.price) {
            formattedPrice = (product.price / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        }
        if (priceEl) priceEl.textContent = formattedPrice;

        // Imagem do Produto
        if (imgEl && imgContainer) {
            if (product.imageUrl) {
                imgEl.src = product.imageUrl;
                imgContainer.classList.remove('hidden');
            } else {
                imgContainer.classList.add('hidden');
            }
        }

        if (qrDestinationSelect) qrDestinationSelect.value = 'smart';
        currentQrFormat = 'display';
        updatePlacardFormatUI();
        updateQrCodePreview();

        productQrModal.classList.remove('hidden');
    };

    const closeProductQrModal = () => {
        if (productQrModal) productQrModal.classList.add('hidden');
        currentQrProduct = null;
    };

    if (closeProductQrModalBtn) closeProductQrModalBtn.addEventListener('click', closeProductQrModal);
    if (productQrModal) {
        const backdrop = productQrModal.querySelector('.modal-backdrop');
        if (backdrop) backdrop.addEventListener('click', closeProductQrModal);
    }

    if (qrFormatDisplayBtn) {
        qrFormatDisplayBtn.addEventListener('click', () => {
            currentQrFormat = 'display';
            updatePlacardFormatUI();
        });
    }

    if (qrFormatLabelBtn) {
        qrFormatLabelBtn.addEventListener('click', () => {
            currentQrFormat = 'label';
            updatePlacardFormatUI();
        });
    }

    if (qrDestinationSelect) {
        qrDestinationSelect.addEventListener('change', updateQrCodePreview);
    }

    if (copyQrUrlBtn) {
        copyQrUrlBtn.addEventListener('click', () => {
            if (qrEncodedUrlInput && qrEncodedUrlInput.value) {
                navigator.clipboard.writeText(qrEncodedUrlInput.value).then(() => {
                    alert('Link do QR Code copiado para a área de transferência!');
                }).catch(() => {
                    alert('Não foi possível copiar o link.');
                });
            }
        });
    }

    if (printPlacardBtn) {
        printPlacardBtn.addEventListener('click', () => {
            window.print();
        });
    }

    if (downloadPlacardImgBtn) {
        downloadPlacardImgBtn.addEventListener('click', async () => {
            if (!currentQrProduct) return;
            const qrImg = document.getElementById('placard-qrcode-img');
            if (!qrImg || !qrImg.src) return;

            try {
                const response = await fetch(qrImg.src);
                const blob = await response.blob();
                const blobUrl = window.URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = blobUrl;
                const safeName = (currentQrProduct.name || 'produto')
                    .toLowerCase()
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .replace(/[^a-z0-9]/g, '-');
                a.download = `qrcode-${safeName}.png`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                window.URL.revokeObjectURL(blobUrl);
            } catch (err) {
                console.error('Erro ao baixar imagem:', err);
                window.open(qrImg.src, '_blank');
            }
        });
    }

    if (editorQrCodeBtn) {
        editorQrCodeBtn.addEventListener('click', () => {
            const id = editorQrCodeBtn.dataset.id;
            const product = allProducts.find(p => p.id === id);
            if (product) openProductQrModal(product);
        });
    }

    // --- Price Type Switching Logic ---
    priceTypeRadios.forEach(radio => {
        radio.addEventListener('change', () => {
            fixedPriceContainer.classList.add('hidden');
            variablePricesContainer.classList.add('hidden');
            lotesContainer.classList.add('hidden');
            kitContainer.classList.add('hidden');

            if (radio.value === 'fixed') {
                fixedPriceContainer.classList.remove('hidden');
                refreshDiffPricingVariantTabs();
            } else if (radio.value === 'variable') {
                variablePricesContainer.classList.remove('hidden');
                if (priceVariantsList.children.length === 0) {
                    addPriceVariant(); // Add one by default
                }
                refreshDiffPricingVariantTabs();
                loadVariantDiffPricingToInputs(activeDiffVariantIndex);
            } else if (radio.value === 'lotes') {
                lotesContainer.classList.remove('hidden');
                refreshDiffPricingVariantTabs();
                if (lotesList.children.length === 0) {
                    addLote(); // Add one by default
                }
            } else if (radio.value === 'kit') {
                kitContainer.classList.remove('hidden');
                if (kitCatalogSearchInput) kitCatalogSearchInput.value = '';
                if (kitCatalogSearchClearBtn) kitCatalogSearchClearBtn.classList.add('hidden');
                closeKitSearchResults();
                refreshDiffPricingVariantTabs();
                if (kitItemsList.querySelectorAll('.kit-item-row').length === 0) {
                    renderKitEmptyState();
                }
                recalculateKitSummary(false);
            }
            syncKitRequiredFields();
            // Addons estão sempre visíveis para Assinatura e Fixo pois são úteis
            if (addonsContainer) addonsContainer.classList.remove('hidden');
        });
    });

    if (productIsSubscriptionInput) {
        productIsSubscriptionInput.addEventListener('change', () => {
            if (productIsSubscriptionInput.checked) {
                if (subscriptionFrequencyContainer) subscriptionFrequencyContainer.classList.remove('hidden');
            } else {
                if (subscriptionFrequencyContainer) subscriptionFrequencyContainer.classList.add('hidden');
            }
        });
    }

    if (productAskProfessorInput) {
        productAskProfessorInput.addEventListener('change', () => {
            if (productAskProfessorInput.checked) {
                availableProfessorsContainer.classList.remove('hidden');
            } else {
                availableProfessorsContainer.classList.add('hidden');
            }
        });
    }

    // --- Stock per-size helper ---
    const stockSimpleDiv = document.getElementById('stock-simple');
    const stockPerSizeDiv = document.getElementById('stock-per-size');
    const stockPerSizeInputs = document.getElementById('stock-per-size-inputs');

    const renderSizeStockInputs = (existingSizeStock = {}) => {
        if (!stockPerSizeInputs) return;
        const hasSizes = productHasSizesInput && productHasSizesInput.checked;
        const controlStock = productControlStockInput && productControlStockInput.checked;

        if (controlStock && hasSizes) {
            // Show per-size inputs, hide simple input
            if (stockSimpleDiv) stockSimpleDiv.classList.add('hidden');
            if (stockPerSizeDiv) stockPerSizeDiv.classList.remove('hidden');

            const sizes = productSizesInput.value.split(',').map(s => s.trim()).filter(s => s);
            stockPerSizeInputs.innerHTML = '';
            sizes.forEach(size => {
                const qty = existingSizeStock[size] !== undefined ? existingSizeStock[size] : '';
                const row = document.createElement('div');
                row.className = 'flex items-center gap-3';
                row.innerHTML = `
                <span class="text-sm font-medium text-gray-700 dark:text-gray-200 w-16 flex-shrink-0">${size}</span>
                <input type="number" data-size="${size}" data-stock-size-input 
                    class="flex-1 px-3 py-1.5 text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="Qtd" min="0" value="${qty}" />
                `;
                stockPerSizeInputs.appendChild(row);
            });
        } else if (controlStock && !hasSizes) {
            // Show simple input, hide per-size
            if (stockSimpleDiv) stockSimpleDiv.classList.remove('hidden');
            if (stockPerSizeDiv) stockPerSizeDiv.classList.add('hidden');
        }
    };

    if (productHasSizesInput) productHasSizesInput.addEventListener('change', () => {
        productSizesContainer.classList.toggle('hidden', !productHasSizesInput.checked);
        renderSizeStockInputs();
    });

    // Re-render size stock inputs when sizes text changes
    if (productSizesInput) productSizesInput.addEventListener('input', () => {
        if (productControlStockInput && productControlStockInput.checked && productHasSizesInput && productHasSizesInput.checked) {
            renderSizeStockInputs();
        }
    });

    if (productControlStockInput) productControlStockInput.addEventListener('change', () => {
        stockContainer.classList.toggle('hidden', !productControlStockInput.checked);
        renderSizeStockInputs();
    });

    const addPriceVariant = (name = '', price = '', staffPrice = null, unitPrices = {}, pixPrice = null) => {
        const variantId = Date.now();
        const variantItem = document.createElement('div');
        variantItem.className = 'price-variant-item grid grid-cols-1 sm:grid-cols-[1.5fr,1fr,1fr,auto] gap-2 items-center p-2 rounded-xl bg-gray-50 dark:bg-gray-800/40 border border-gray-100 dark:border-gray-700/50';
        const isVariablePrice = document.querySelector('input[name="price-type"]:checked').value === 'variable';

        variantItem._variantDiffPricing = {
            staffPrice: (staffPrice !== undefined && staffPrice !== null && staffPrice !== '') ? parseInt(staffPrice, 10) : null,
            unitPrices: (unitPrices && typeof unitPrices === 'object') ? { ...unitPrices } : {}
        };

        variantItem.innerHTML = `
            <input type="text" name="variant-name" placeholder="Nome (Ex: 3º Dan)" value="${name}" class="px-3 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" ${isVariablePrice ? 'required' : ''}>
            <div class="relative">
                <input type="number" name="variant-price" placeholder="Preço Cartão" value="${price}" class="w-full pl-3 pr-2 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" ${isVariablePrice ? 'required' : ''}>
                <span class="text-[9px] font-bold text-gray-400 absolute right-2 top-2 pointer-events-none">💳 Cartão</span>
            </div>
            <div class="relative">
                <input type="number" name="variant-pix-price" placeholder="⚡ Pix (opcional)" value="${pixPrice !== undefined && pixPrice !== null ? pixPrice : ''}" class="w-full pl-3 pr-2 py-2 text-sm text-emerald-600 dark:text-emerald-400 font-bold bg-white dark:bg-gray-800 border border-emerald-300 dark:border-emerald-700/60 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500">
                <span class="text-[9px] font-bold text-emerald-500 absolute right-2 top-2 pointer-events-none">⚡ Pix</span>
            </div>
            <div class="flex items-center gap-1 justify-end">
                <button type="button" class="move-variant-up-btn text-gray-400 hover:text-blue-600 dark:hover:text-blue-400 p-2 rounded-lg hover:bg-gray-200/60 dark:hover:bg-gray-700/60 transition" title="Mover para cima">
                    <i class="fas fa-arrow-up text-xs pointer-events-none"></i>
                </button>
                <button type="button" class="move-variant-down-btn text-gray-400 hover:text-blue-600 dark:hover:text-blue-400 p-2 rounded-lg hover:bg-gray-200/60 dark:hover:bg-gray-700/60 transition" title="Mover para baixo">
                    <i class="fas fa-arrow-down text-xs pointer-events-none"></i>
                </button>
                <button type="button" class="remove-price-variant-btn text-red-500 hover:text-red-400 p-2 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 transition" title="Remover variação">
                    <i class="fas fa-trash-alt text-xs pointer-events-none"></i>
                </button>
            </div>
        `;
        priceVariantsList.appendChild(variantItem);
        refreshDiffPricingVariantTabs();
    };

    if (addPriceVariantBtn) addPriceVariantBtn.addEventListener('click', () => addPriceVariant());

    if (priceVariantsList) priceVariantsList.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('.remove-price-variant-btn');
        if (removeBtn) {
            removeBtn.closest('.price-variant-item').remove();
            setTimeout(() => {
                const remaining = priceVariantsList.querySelectorAll('.price-variant-item');
                if (activeDiffVariantIndex >= remaining.length) {
                    activeDiffVariantIndex = Math.max(0, remaining.length - 1);
                }
                refreshDiffPricingVariantTabs();
                if (remaining.length > 0) {
                    loadVariantDiffPricingToInputs(activeDiffVariantIndex);
                }
                refreshAllEventSlotDropdowns();
            }, 50);
            return;
        }

        const moveUpBtn = e.target.closest('.move-variant-up-btn');
        if (moveUpBtn) {
            const item = moveUpBtn.closest('.price-variant-item');
            const prev = item.previousElementSibling;
            if (prev && prev.classList.contains('price-variant-item')) {
                saveActiveVariantDiffPricing();
                item.parentNode.insertBefore(item, prev);
                const allItems = Array.from(priceVariantsList.querySelectorAll('.price-variant-item'));
                activeDiffVariantIndex = allItems.indexOf(item);
                refreshDiffPricingVariantTabs();
                loadVariantDiffPricingToInputs(activeDiffVariantIndex);
                refreshAllEventSlotDropdowns();
            }
            return;
        }

        const moveDownBtn = e.target.closest('.move-variant-down-btn');
        if (moveDownBtn) {
            const item = moveDownBtn.closest('.price-variant-item');
            const next = item.nextElementSibling;
            if (next && next.classList.contains('price-variant-item')) {
                saveActiveVariantDiffPricing();
                item.parentNode.insertBefore(next, item);
                const allItems = Array.from(priceVariantsList.querySelectorAll('.price-variant-item'));
                activeDiffVariantIndex = allItems.indexOf(item);
                refreshDiffPricingVariantTabs();
                loadVariantDiffPricingToInputs(activeDiffVariantIndex);
                refreshAllEventSlotDropdowns();
            }
            return;
        }
    });

    const addLote = (name = '', price = '', startDate = '') => {
        const loteId = Date.now();
        const loteItem = document.createElement('div');
        loteItem.className = 'lote-item grid grid-cols-3 gap-2 items-center';
        const isLotePrice = document.querySelector('input[name="price-type"]:checked').value === 'lotes';

        loteItem.innerHTML = `
            <input type="text" name="lote-name" placeholder="Nome do Lote" value="${name}" class="w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500" ${isLotePrice ? 'required' : ''}>
            <input type="number" name="lote-price" placeholder="Preço (centavos)" value="${price}" class="w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500" ${isLotePrice ? 'required' : ''}>
            <input type="date" name="lote-start-date" value="${startDate}" class="w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500">
            <div class="col-span-3 flex items-center justify-end gap-1.5 mt-1">
                <button type="button" class="move-lote-up-btn text-gray-400 hover:text-blue-500 p-1 text-xs rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition" title="Mover para cima"><i class="fas fa-arrow-up pointer-events-none"></i></button>
                <button type="button" class="move-lote-down-btn text-gray-400 hover:text-blue-500 p-1 text-xs rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition" title="Mover para baixo"><i class="fas fa-arrow-down pointer-events-none"></i></button>
                <button type="button" class="remove-lote-btn text-red-500 hover:text-red-400 text-xs font-bold uppercase flex items-center gap-1 p-1 rounded hover:bg-red-50 dark:hover:bg-red-900/20 transition"><i class="fas fa-trash-alt"></i> Remover</button>
            </div>
        `;
        lotesList.appendChild(loteItem);
    };

    if (addLoteBtn) addLoteBtn.addEventListener('click', () => addLote());

    if (lotesList) lotesList.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('.remove-lote-btn');
        if (removeBtn) {
            removeBtn.closest('.lote-item').remove();
            setTimeout(refreshAllEventSlotDropdowns, 50);
            return;
        }
        const moveUpBtn = e.target.closest('.move-lote-up-btn');
        if (moveUpBtn) {
            const item = moveUpBtn.closest('.lote-item');
            const prev = item.previousElementSibling;
            if (prev && prev.classList.contains('lote-item')) {
                item.parentNode.insertBefore(item, prev);
                refreshAllEventSlotDropdowns();
            }
            return;
        }
        const moveDownBtn = e.target.closest('.move-lote-down-btn');
        if (moveDownBtn) {
            const item = moveDownBtn.closest('.lote-item');
            const next = item.nextElementSibling;
            if (next && next.classList.contains('lote-item')) {
                item.parentNode.insertBefore(next, item);
                refreshAllEventSlotDropdowns();
            }
            return;
        }
    });

    const escapeKitAttr = (val) => String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    const formatKitBRL = (cents) => ((cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

    function syncKitRequiredFields() {
        const checkedRadio = document.querySelector('input[name="price-type"]:checked');
        const isKitPrice = checkedRadio && checkedRadio.value === 'kit';
        if (kitBasePriceInput) kitBasePriceInput.required = Boolean(isKitPrice);
        if (kitItemsList) {
            kitItemsList.querySelectorAll('input[name="kit-item-name"]').forEach(inp => {
                inp.required = Boolean(isKitPrice);
            });
        }
    }

    function renderKitEmptyState() {
        if (!kitItemsList) return;
        if (kitItemsList.querySelectorAll('.kit-item-row').length > 0) return;
        kitItemsList.innerHTML = `
            <div class="kit-empty-state p-5 text-center rounded-xl border border-dashed border-gray-300 dark:border-gray-700 bg-white/50 dark:bg-gray-900/30">
                <i class="fas fa-boxes-stacked text-gray-400 text-lg mb-2"></i>
                <p class="text-xs font-semibold text-gray-600 dark:text-gray-300">Nenhum produto vinculado ao kit ainda.</p>
                <p class="text-[11px] text-gray-500 dark:text-gray-400 mt-1">Selecione um produto cadastrado da Store acima e clique em "Incluir Produto".</p>
            </div>
        `;
    }

    const buildKitStockBadgeHtml = (prod) => {
        if (!prod) {
            return `<span class="kit-item-stock-badge px-2 py-0.5 text-[10px] font-bold bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 rounded-md">Selecione um produto</span>`;
        }
        if (prod.controlStock) {
            const qty = prod.stockQuantity || 0;
            const colorCls = qty > 0
                ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300'
                : 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300';
            return `<span class="kit-item-stock-badge px-2 py-0.5 text-[10px] font-bold ${colorCls} rounded-md">Baixa automática: ${qty} un em estoque</span>`;
        }
        return `<span class="kit-item-stock-badge px-2 py-0.5 text-[10px] font-bold bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 rounded-md">Vinculado (sem ctrl de estoque)</span>`;
    };

    const resolveCatalogProductDefaults = (prod) => {
        let defaultOptions = [];
        if (prod.hasSizes && Array.isArray(prod.sizes) && prod.sizes.length > 0) {
            defaultOptions = prod.sizes;
        } else if (prod.priceType === 'variable' && Array.isArray(prod.priceVariants) && prod.priceVariants.length > 0) {
            defaultOptions = prod.priceVariants.map(v => v.name).filter(Boolean);
        }
        return {
            name: prod.name || '',
            imageUrl: prod.imageUrl || '',
            originalPrice: typeof prod.price === 'number' ? prod.price : 0,
            options: defaultOptions
        };
    };

    function recalculateKitSummary(applyAutoPrice = false) {
        if (!kitItemsList) return;
        let originalSum = 0;
        let giftsSum = 0;
        let paidItemsSum = 0;

        kitItemsList.querySelectorAll('.kit-item-row').forEach(row => {
            const qty = Math.max(1, parseInt(row.querySelector('input[name="kit-item-qty"]')?.value, 10) || 1);
            const unitPrice = Math.max(0, parseInt(row.querySelector('input[name="kit-item-price"]')?.value, 10) || 0);
            const isGift = Boolean(row.querySelector('input[name="kit-item-is-gift"]')?.checked);
            const lineTotal = unitPrice * qty;
            originalSum += lineTotal;
            if (isGift) {
                giftsSum += lineTotal;
            } else {
                paidItemsSum += lineTotal;
            }
        });

        const pctRaw = kitDiscountPercentInput ? parseFloat(kitDiscountPercentInput.value) : NaN;
        const pct = (!isNaN(pctRaw) && pctRaw >= 0 && pctRaw <= 100) ? pctRaw : 0;

        if (applyAutoPrice && kitBasePriceInput) {
            const computed = Math.max(0, Math.round(paidItemsSum * (1 - pct / 100)));
            kitBasePriceInput.value = computed;
        }

        const finalPrice = kitBasePriceInput ? (parseInt(kitBasePriceInput.value, 10) || 0) : 0;
        const savings = Math.max(0, originalSum - finalPrice);
        const savingsPct = originalSum > 0 ? Math.round((savings / originalSum) * 100) : 0;

        if (kitSummaryOriginal) kitSummaryOriginal.textContent = formatKitBRL(originalSum);
        if (kitSummaryGifts) kitSummaryGifts.textContent = formatKitBRL(giftsSum);
        if (kitSummarySavings) kitSummarySavings.textContent = `${formatKitBRL(savings)} (${savingsPct}%)`;
    }

    const addKitItemRow = (itemOrName = '', legacyOptions = '') => {
        if (!kitItemsList) return;
        const emptyEl = kitItemsList.querySelector('.kit-empty-state');
        if (emptyEl) emptyEl.remove();

        const item = (itemOrName && typeof itemOrName === 'object')
            ? itemOrName
            : {
                productId: '',
                name: itemOrName || '',
                imageUrl: '',
                originalPrice: 0,
                quantity: 1,
                isGift: false,
                options: legacyOptions ? String(legacyOptions).split(',').map(o => o.trim()).filter(Boolean) : []
            };

        let matchedProd = item.productId ? allProducts.find(p => p.id === item.productId) : null;
        if (!matchedProd && item.name) {
            const norm = item.name.trim().toLowerCase();
            matchedProd = allProducts.find(p => p.priceType !== 'kit' && (p.name || '').trim().toLowerCase() === norm) || null;
        }

        const rowIdx = ++kitRowCounter;
        const itemRow = document.createElement('div');
        const isGift = Boolean(item.isGift);
        itemRow.className = `kit-item-row p-3.5 rounded-xl border transition-all space-y-3 ${isGift ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-300 dark:border-emerald-700/60' : 'bg-white dark:bg-gray-900/60 border-gray-200 dark:border-gray-700'}`;

        const optionsStr = Array.isArray(item.options) ? item.options.join(', ') : (item.options || '');
        const qtyVal = Math.max(1, parseInt(item.quantity, 10) || 1);
        const origPriceVal = (item.originalPrice !== undefined && item.originalPrice !== null)
            ? (parseInt(item.originalPrice, 10) || (matchedProd ? (matchedProd.price || 0) : 0))
            : (matchedProd ? (matchedProd.price || 0) : 0);
        const productIdVal = matchedProd ? matchedProd.id : (item.productId || '');
        const imageUrlVal = item.imageUrl || (matchedProd ? (matchedProd.imageUrl || '') : '');
        const itemNameVal = item.name || (matchedProd ? (matchedProd.name || '') : '');
        const checkedRadio = document.querySelector('input[name="price-type"]:checked');
        const isKitPrice = checkedRadio && checkedRadio.value === 'kit';

        const thumbHtml = imageUrlVal
            ? `<img src="${escapeKitAttr(imageUrlVal)}" alt="" class="kit-item-thumb w-10 h-10 rounded-lg object-cover border border-gray-200 dark:border-gray-700 shrink-0">`
            : `<div class="kit-item-thumb w-10 h-10 rounded-lg bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 flex items-center justify-center text-gray-400 shrink-0"><i class="fas fa-box text-xs"></i></div>`;

        const linkedTitle = matchedProd
            ? `${matchedProd.name}`
            : (productIdVal ? `ID: ${productIdVal}` : 'Produto não vinculado');
        const linkedSub = matchedProd
            ? `ID: ${matchedProd.id}`
            : 'Remova e adicione novamente pela busca acima';

        itemRow.innerHTML = `
            <input type="hidden" name="kit-item-product-id" value="${escapeKitAttr(productIdVal)}">
            <input type="hidden" name="kit-item-image-url" value="${escapeKitAttr(imageUrlVal)}">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 flex-wrap">
                    <div class="kit-item-thumb-wrap">${thumbHtml}</div>
                    <div class="flex items-center gap-2 flex-wrap">
                        ${buildKitStockBadgeHtml(matchedProd)}
                        <label for="kit-item-gift-${rowIdx}" class="inline-flex items-center gap-1.5 cursor-pointer px-2.5 py-1 rounded-lg text-xs font-bold border transition-colors ${isGift ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-700 dark:text-emerald-300' : 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'}">
                            <input type="checkbox" id="kit-item-gift-${rowIdx}" name="kit-item-is-gift" class="kit-item-gift-checkbox rounded text-emerald-600 focus:ring-emerald-500" ${isGift ? 'checked' : ''}>
                            <span>Brinde (Grátis)</span>
                        </label>
                    </div>
                </div>
                <div class="flex items-center gap-1 justify-end">
                    <button type="button" class="move-kit-up-btn text-gray-400 hover:text-blue-500 p-1.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition" title="Mover para cima"><i class="fas fa-arrow-up text-xs pointer-events-none"></i></button>
                    <button type="button" class="move-kit-down-btn text-gray-400 hover:text-blue-500 p-1.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition" title="Mover para baixo"><i class="fas fa-arrow-down text-xs pointer-events-none"></i></button>
                    <button type="button" class="remove-kit-item-btn text-red-500 hover:text-red-400 p-1.5 rounded hover:bg-red-50 dark:hover:bg-red-900/20 transition" title="Remover"><i class="fas fa-times pointer-events-none"></i></button>
                </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <div class="sm:col-span-6">
                    <span class="block text-[10px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1">Produto da Store Vinculado</span>
                    <div class="px-3 py-2 text-xs bg-gray-50 dark:bg-gray-800/70 border border-gray-200 dark:border-gray-700 rounded-lg">
                        <p class="font-bold text-gray-900 dark:text-white truncate">${escapeKitAttr(linkedTitle)}</p>
                        <p class="text-[10px] text-gray-400 truncate">${escapeKitAttr(linkedSub)}</p>
                    </div>
                </div>
                <div class="sm:col-span-6">
                    <label for="kit-item-name-${rowIdx}" class="block text-[10px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1">Nome Exibido no Kit</label>
                    <input type="text" id="kit-item-name-${rowIdx}" name="kit-item-name" placeholder="Nome do produto no kit" value="${escapeKitAttr(itemNameVal)}" class="w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" ${isKitPrice ? 'required' : ''}>
                </div>
                <div class="sm:col-span-3">
                    <label for="kit-item-qty-${rowIdx}" class="block text-[10px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1">Qtd</label>
                    <input type="number" id="kit-item-qty-${rowIdx}" name="kit-item-qty" min="1" value="${qtyVal}" class="w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500">
                </div>
                <div class="sm:col-span-3">
                    <label for="kit-item-price-${rowIdx}" class="block text-[10px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1">Valor Un. (cents)</label>
                    <input type="number" id="kit-item-price-${rowIdx}" name="kit-item-price" min="0" value="${origPriceVal}" class="w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500">
                </div>
                <div class="sm:col-span-6">
                    <label for="kit-item-options-${rowIdx}" class="block text-[10px] font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1">Tamanhos/Opções (opc.)</label>
                    <input type="text" id="kit-item-options-${rowIdx}" name="kit-item-options" placeholder="Vazio se tamanho único" value="${escapeKitAttr(optionsStr)}" class="w-full px-3 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500">
                </div>
            </div>
        `;

        kitItemsList.appendChild(itemRow);
    };

    if (kitCatalogSearchInput) {
        kitCatalogSearchInput.addEventListener('focus', () => {
            renderKitCatalogSearchResults(kitCatalogSearchInput.value);
        });

        kitCatalogSearchInput.addEventListener('input', () => {
            const val = kitCatalogSearchInput.value;
            if (kitCatalogSearchClearBtn) {
                kitCatalogSearchClearBtn.classList.toggle('hidden', !val);
            }
            renderKitCatalogSearchResults(val);
        });

        kitCatalogSearchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const firstMatch = kitCatalogSearchResults ? kitCatalogSearchResults.querySelector('.kit-search-result-item') : null;
                if (firstMatch) firstMatch.click();
            } else if (e.key === 'Escape') {
                closeKitSearchResults();
                kitCatalogSearchInput.blur();
            }
        });
    }

    if (kitCatalogSearchClearBtn) {
        kitCatalogSearchClearBtn.addEventListener('click', () => {
            if (kitCatalogSearchInput) {
                kitCatalogSearchInput.value = '';
                kitCatalogSearchInput.focus();
            }
            kitCatalogSearchClearBtn.classList.add('hidden');
            renderKitCatalogSearchResults('');
        });
    }

    if (kitCatalogSearchResults) {
        kitCatalogSearchResults.addEventListener('click', (e) => {
            const resultBtn = e.target.closest('.kit-search-result-item');
            if (!resultBtn) return;
            const selectedId = resultBtn.dataset.productId;
            const prod = allProducts.find(p => p.id === selectedId);
            if (!prod) return;

            const defaults = resolveCatalogProductDefaults(prod);
            addKitItemRow({
                productId: prod.id,
                name: defaults.name,
                imageUrl: defaults.imageUrl,
                originalPrice: defaults.originalPrice,
                quantity: 1,
                isGift: false,
                options: defaults.options
            });
            if (kitCatalogSearchInput) kitCatalogSearchInput.value = '';
            if (kitCatalogSearchClearBtn) kitCatalogSearchClearBtn.classList.add('hidden');
            closeKitSearchResults();
            recalculateKitSummary(kitBasePriceInput && kitBasePriceInput.dataset.manualOverride !== 'true');
        });
    }

    document.addEventListener('click', (e) => {
        if (kitCatalogSearchWrapper && !kitCatalogSearchWrapper.contains(e.target)) {
            closeKitSearchResults();
        }
    });

    if (kitDiscountPercentInput) {
        kitDiscountPercentInput.addEventListener('input', () => {
            if (kitBasePriceInput) kitBasePriceInput.dataset.manualOverride = '';
            recalculateKitSummary(true);
        });
    }

    if (kitBasePriceInput) {
        kitBasePriceInput.addEventListener('input', () => {
            kitBasePriceInput.dataset.manualOverride = 'true';
            recalculateKitSummary(false);
        });
    }

    if (kitItemsList) {
        kitItemsList.addEventListener('input', (e) => {
            if (e.target.matches('input[name="kit-item-qty"], input[name="kit-item-price"]')) {
                const shouldAuto = kitBasePriceInput && (kitBasePriceInput.dataset.manualOverride !== 'true' || kitBasePriceInput.value === '');
                recalculateKitSummary(shouldAuto);
            }
        });

        kitItemsList.addEventListener('change', (e) => {
            const giftCheckbox = e.target.closest('input[name="kit-item-is-gift"]');
            if (giftCheckbox) {
                const row = giftCheckbox.closest('.kit-item-row');
                if (row) {
                    if (giftCheckbox.checked) {
                        row.classList.remove('bg-white', 'dark:bg-gray-900/60', 'border-gray-200', 'dark:border-gray-700');
                        row.classList.add('bg-emerald-50/60', 'dark:bg-emerald-950/20', 'border-emerald-300', 'dark:border-emerald-700/60');
                    } else {
                        row.classList.add('bg-white', 'dark:bg-gray-900/60', 'border-gray-200', 'dark:border-gray-700');
                        row.classList.remove('bg-emerald-50/60', 'dark:bg-emerald-950/20', 'border-emerald-300', 'dark:border-emerald-700/60');
                    }
                    const badgeLabel = giftCheckbox.closest('label');
                    if (badgeLabel) {
                        if (giftCheckbox.checked) {
                            badgeLabel.className = 'inline-flex items-center gap-1.5 cursor-pointer px-2.5 py-1 rounded-lg text-xs font-bold border transition-colors bg-emerald-500/15 border-emerald-500/40 text-emerald-700 dark:text-emerald-300';
                        } else {
                            badgeLabel.className = 'inline-flex items-center gap-1.5 cursor-pointer px-2.5 py-1 rounded-lg text-xs font-bold border transition-colors bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300';
                        }
                    }
                }
                const shouldAuto = kitBasePriceInput && (kitBasePriceInput.dataset.manualOverride !== 'true' || kitBasePriceInput.value === '');
                recalculateKitSummary(shouldAuto);
            }
        });

        kitItemsList.addEventListener('click', (e) => {
            const removeBtn = e.target.closest('.remove-kit-item-btn');
            if (removeBtn) {
                removeBtn.closest('.kit-item-row').remove();
                if (kitItemsList.querySelectorAll('.kit-item-row').length === 0) {
                    renderKitEmptyState();
                }
                const shouldAuto = kitBasePriceInput && (kitBasePriceInput.dataset.manualOverride !== 'true' || kitBasePriceInput.value === '');
                recalculateKitSummary(shouldAuto);
                return;
            }
            const moveUpBtn = e.target.closest('.move-kit-up-btn');
            if (moveUpBtn) {
                const item = moveUpBtn.closest('.kit-item-row');
                const prev = item.previousElementSibling;
                if (prev && prev.classList.contains('kit-item-row')) {
                    item.parentNode.insertBefore(item, prev);
                }
                return;
            }
            const moveDownBtn = e.target.closest('.move-kit-down-btn');
            if (moveDownBtn) {
                const item = moveDownBtn.closest('.kit-item-row');
                const next = item.nextElementSibling;
                if (next && next.classList.contains('kit-item-row')) {
                    item.parentNode.insertBefore(next, item);
                }
                return;
            }
        });
    }

    const addAddon = (name = '', price = '') => {
        if (!addonsList) return;
        const addonItem = document.createElement('div');
        addonItem.className = 'addon-item flex items-center space-x-2 mb-2';
        addonItem.innerHTML = `
            <input type="text" name="addon-name" placeholder="Nome do Addon" value="${name}" class="w-1/2 px-3 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500">
            <input type="number" name="addon-price" placeholder="Preço (centavos)" value="${price}" class="w-1/2 px-3 py-2 text-sm text-gray-900 dark:text-white bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500">
            <div class="flex items-center gap-1 justify-end">
                <button type="button" class="move-addon-up-btn text-gray-400 hover:text-blue-500 p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition" title="Mover para cima"><i class="fas fa-arrow-up text-xs pointer-events-none"></i></button>
                <button type="button" class="move-addon-down-btn text-gray-400 hover:text-blue-500 p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition" title="Mover para baixo"><i class="fas fa-arrow-down text-xs pointer-events-none"></i></button>
                <button type="button" class="remove-addon-btn text-red-500 hover:text-red-400 p-1 rounded hover:bg-red-50 dark:hover:bg-red-900/20 transition" title="Remover"><i class="fas fa-times pointer-events-none"></i></button>
            </div>
        `;
        addonsList.appendChild(addonItem);
    };

    if (addAddonBtn) addAddonBtn.addEventListener('click', () => addAddon());

    if (addonsList) addonsList.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('.remove-addon-btn');
        if (removeBtn) {
            removeBtn.closest('.addon-item').remove();
            return;
        }
        const moveUpBtn = e.target.closest('.move-addon-up-btn');
        if (moveUpBtn) {
            const item = moveUpBtn.closest('.addon-item');
            const prev = item.previousElementSibling;
            if (prev && prev.classList.contains('addon-item')) {
                item.parentNode.insertBefore(item, prev);
            }
            return;
        }
        const moveDownBtn = e.target.closest('.move-addon-down-btn');
        if (moveDownBtn) {
            const item = moveDownBtn.closest('.addon-item');
            const next = item.nextElementSibling;
            if (next && next.classList.contains('addon-item')) {
                item.parentNode.insertBefore(next, item);
            }
            return;
        }
    });

    // --- EVENT CONFIGURATION LOGIC ---
    const refreshAllEventSlotDropdowns = () => {
        if (!eventSlotsList) return;
        const variants = getCurrentProductVariants();
        const slots = eventSlotsList.querySelectorAll('.event-slot-row');
        slots.forEach(slot => {
            const select = slot.querySelector('[name="event-slot-category"]');
            if (select) {
                const currentValue = select.value;
                let optionsHtml = variants.map(v => `<option value="${v}" ${v === currentValue ? 'selected' : ''}>${v}</option>`).join('');
                if (currentValue && !variants.includes(currentValue)) {
                    optionsHtml = `<option value="${currentValue}" selected>${currentValue} (Variação Antiga / Não Definida)</option>` + optionsHtml;
                }
                select.innerHTML = optionsHtml;
            }
        });
    };

    // Listeners for real-time sync with price variations
    if (priceVariantsList) {
        priceVariantsList.addEventListener('input', (e) => {
            if (e.target.name === 'variant-name' || e.target.name === 'variant-price') {
                refreshDiffPricingVariantTabs();
            }
            if (e.target.name === 'variant-name') refreshAllEventSlotDropdowns();
        });
        priceVariantsList.addEventListener('click', (e) => {
            if (e.target.classList.contains('remove-price-variant-btn') || e.target.closest('.remove-price-variant-btn')) {
                setTimeout(refreshAllEventSlotDropdowns, 50);
            }
        });
    }
    if (lotesList) {
        lotesList.addEventListener('input', (e) => {
            if (e.target.name === 'lote-name') refreshAllEventSlotDropdowns();
        });
        lotesList.addEventListener('click', (e) => {
            if (e.target.classList.contains('remove-lote-btn')) {
                setTimeout(refreshAllEventSlotDropdowns, 50);
            }
        });
    }
    if (addPriceVariantBtn) addPriceVariantBtn.addEventListener('click', () => setTimeout(refreshAllEventSlotDropdowns, 50));
    if (addLoteBtn) addLoteBtn.addEventListener('click', () => setTimeout(refreshAllEventSlotDropdowns, 50));

    if (productNameInput) {
        productNameInput.addEventListener('input', () => refreshAllEventSlotDropdowns());
    }

    document.querySelectorAll('input[name="price-type"]').forEach(radio => {
        radio.addEventListener('change', () => {
            setTimeout(refreshAllEventSlotDropdowns, 50);
        });
    });

    if (productIsEventInput) {
        productIsEventInput.addEventListener('change', () => {
            const isEvent = productIsEventInput.checked;
            eventConfigContainer.classList.toggle('hidden', !isEvent);
            if (isEvent) {
                refreshAllEventSlotDropdowns();
                // Força o campo de idade se for evento, para garantir a precisão dos ringues
                if (productAskAgeInput) productAskAgeInput.checked = true;
            }
        });
    }

    const kiHapPrograms = {
        tradicional: {
            label: 'Tradicional',
            belts: ['Branca', 'Laranja recomendada', 'Laranja decidida', 'Amarela recomendada', 'Amarela decidida', 'Camuflada recomendada', 'Camuflada decidida', 'Verde recomendada', 'Verde decidida', 'Roxa recomendada', 'Roxa decidida', 'Azul recomendada', 'Azul decidida', 'Marrom recomendada', 'Marrom decidida', 'Vermelha recomendada', 'Vermelha decidida', 'Vermelha e preta', 'Preta', 'Preta 1º Dan', 'Preta 2º Dan', 'Preta 3º Dan', 'Preta 4º Dan', 'Preta 5º Dan', 'Preta 6º Dan', 'Preta 7º Dan', 'Preta 8º Dan', 'Preta 9º Dan']
        },
        littles: {
            label: 'Littles',
            belts: ['Littles Branca', 'Littles Panda', 'Littles Leão', 'Littles Girafa', 'Littles Borboleta', 'Littles Jacaré', 'Littles Coruja', 'Littles Arara', 'Littles Macaco', 'Littles Fênix']
        },
        baby_littles: {
            label: 'Baby Littles',
            belts: ['Baby Littles Branco', 'Baby Littles Amarelo', 'Baby Littles Laranja', 'Baby Littles Verde']
        }
    };

    const addEventSlotRow = (variationName = '', day = '', time = '', ring = '', minAge = '', maxAge = '', programId = 'tradicional') => {
        const slotRow = document.createElement('div');
        slotRow.className = 'event-slot-row bg-purple-50 dark:bg-purple-900/10 p-5 rounded-2xl border border-purple-100 dark:border-purple-600/20 mb-4 transition-all hover:bg-white dark:hover:bg-purple-900/20 shadow-sm';
        
        // Handle variations (can be string or array)
        let selectedBelts = [];
        if (Array.isArray(variationName)) {
            selectedBelts = variationName;
        } else if (variationName) {
            selectedBelts = [variationName];
        }

        // Handle legacy data where variationName might be the belt
        // If variationName exists but programId is default, try to detect program
        if (selectedBelts.length > 0 && programId === 'tradicional') {
            for (const [id, data] of Object.entries(kiHapPrograms)) {
                if (data.belts.includes(selectedBelts[0])) {
                    programId = id;
                    break;
                }
            }
        }

        const programOptions = Object.entries(kiHapPrograms).map(([id, data]) => 
            `<option value="${id}" ${id === programId ? 'selected' : ''}>${data.label}</option>`
        ).join('');

        const updateBeltsForSlot = (dropdownEl, textEl, selectedProgram, currentBelts) => {
            const belts = kiHapPrograms[selectedProgram]?.belts || [];
            dropdownEl.innerHTML = belts.map(b => `
                <label class="flex items-center gap-3 p-2 hover:bg-white/5 rounded-lg cursor-pointer transition-colors">
                    <input type="checkbox" name="event-slot-belt" value="${b}" ${currentBelts.includes(b) ? 'checked' : ''} 
                        class="w-4 h-4 rounded border-gray-600 bg-gray-700 text-purple-600 focus:ring-purple-500">
                    <span class="text-sm text-gray-200">${b}</span>
                </label>
            `).join('');
            
            const updateText = () => {
                const checked = Array.from(dropdownEl.querySelectorAll('input:checked')).map(i => i.value);
                if (checked.length === 0) {
                    textEl.textContent = 'Selecionar Faixas...';
                    textEl.classList.add('text-gray-500');
                } else if (checked.length === 1) {
                    textEl.textContent = checked[0];
                    textEl.classList.remove('text-gray-500');
                } else {
                    textEl.textContent = `${checked.length} Faixas selecionadas`;
                    textEl.classList.remove('text-gray-500');
                }
            };

            dropdownEl.querySelectorAll('input').forEach(i => i.addEventListener('change', updateText));
            updateText();
        };

        slotRow.innerHTML = `
            <div class="space-y-4">
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label class="text-[10px] text-purple-400 font-bold uppercase mb-1.5 block tracking-wider">Programa</label>
                        <select name="event-slot-program" 
                            class="w-full px-4 py-2.5 text-sm text-white bg-gray-900/80 border border-gray-700/50 rounded-xl focus:outline-none focus:border-purple-500 shadow-inner">
                            ${programOptions}
                        </select>
                    </div>
                    <div>
                        <label class="text-[10px] text-purple-400 font-bold uppercase mb-1.5 block tracking-wider">Graduações (Multi-seleção)</label>
                        <div class="relative event-belts-container">
                            <button type="button" class="select-belts-btn w-full px-4 py-2.5 text-sm text-left text-gray-900 dark:text-white bg-white dark:bg-gray-900/80 border border-gray-200 dark:border-gray-700/50 rounded-xl focus:outline-none focus:border-purple-500 shadow-sm flex justify-between items-center transition-all">
                                <span class="selected-belts-text truncate">Selecionar Faixas...</span>
                                <i class="fas fa-chevron-down text-[10px] text-gray-400 transition-transform"></i>
                            </button>
                            <div class="belts-dropdown hidden absolute z-20 mt-1 w-full max-h-64 overflow-y-auto bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700/50 rounded-xl shadow-2xl p-2 space-y-1 backdrop-blur-md">
                                <!-- Populated by JS -->
                            </div>
                        </div>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label class="text-[10px] text-purple-400 font-bold uppercase mb-1.5 block tracking-wider">Dia do Evento</label>
                        <input type="text" name="event-slot-day" value="${day}" placeholder="Ex: Sábado" 
                            class="w-full px-4 py-2.5 text-sm text-white bg-gray-900/80 border border-gray-700/50 rounded-xl focus:outline-none focus:border-purple-500 shadow-inner">
                    </div>
                    <div class="grid grid-cols-2 gap-4 items-end">
                        <div>
                            <label class="text-[10px] text-purple-400 font-bold uppercase mb-1.5 block tracking-wider">Hora</label>
                            <input type="text" name="event-slot-time" value="${time}" placeholder="09:00" 
                                class="w-full px-4 py-2.5 text-sm text-white bg-gray-900/80 border border-gray-700/50 rounded-xl focus:outline-none focus:border-purple-500 text-center shadow-inner">
                        </div>
                        <div>
                            <label class="text-[10px] text-purple-400 font-bold uppercase mb-1.5 block tracking-wider">Ringue</label>
                            <input type="number" name="event-slot-ring" value="${ring}" placeholder="1" 
                                class="w-full px-4 py-2.5 text-sm text-white bg-gray-900/80 border border-gray-700/50 rounded-xl focus:outline-none focus:border-purple-500 text-center shadow-inner font-bold">
                        </div>
                    </div>
                </div>

                 <div class="grid grid-cols-2 gap-4 pt-2">
                    <div>
                        <label class="text-[10px] text-purple-400 font-bold uppercase mb-1.5 block tracking-wider">Idade Mín.</label>
                        <input type="number" name="event-slot-min-age" value="${minAge}" placeholder="0" 
                            class="w-full px-4 py-2.5 text-sm text-white bg-gray-900/80 border border-gray-700/50 rounded-xl focus:outline-none focus:border-purple-500 text-center shadow-inner">
                    </div>
                    <div>
                        <label class="text-[10px] text-purple-400 font-bold uppercase mb-1.5 block tracking-wider">Idade Máx.</label>
                        <input type="number" name="event-slot-max-age" value="${maxAge}" placeholder="99" 
                            class="w-full px-4 py-2.5 text-sm text-white bg-gray-900/80 border border-gray-700/50 rounded-xl focus:outline-none focus:border-purple-500 text-center shadow-inner">
                    </div>
                </div>

                <div class="flex justify-end pt-2 border-t border-purple-600/10">
                    <button type="button" class="remove-event-slot-btn text-red-400 hover:text-red-300 px-4 py-2 text-xs font-bold uppercase flex items-center gap-2 bg-red-500/5 rounded-lg border border-red-500/10 transition-all hover:bg-red-500/10">
                        <i class="fas fa-trash-alt text-[10px]"></i> Remover Slot
                    </button>
                </div>
            </div>
        `;

        const programSelect = slotRow.querySelector('[name="event-slot-program"]');
        const beltBtn = slotRow.querySelector('.select-belts-btn');
        const beltDropdown = slotRow.querySelector('.belts-dropdown');
        const beltText = slotRow.querySelector('.selected-belts-text');

        // Toggle dropdown
        beltBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            beltDropdown.classList.toggle('hidden');
            beltBtn.querySelector('i').classList.toggle('rotate-180');
        });

        // Close dropdown when clicking outside
        document.addEventListener('click', (e) => {
            if (!beltBtn.contains(e.target) && !beltDropdown.contains(e.target)) {
                beltDropdown.classList.add('hidden');
                beltBtn.querySelector('i').classList.remove('rotate-180');
            }
        });

        programSelect.addEventListener('change', () => {
            updateBeltsForSlot(beltDropdown, beltText, programSelect.value, []);
        });

        // Initial population
        updateBeltsForSlot(beltDropdown, beltText, programId, selectedBelts);

        eventSlotsList.appendChild(slotRow);
    };

    if (addEventSlotBtn) {
        addEventSlotBtn.addEventListener('click', () => addEventSlotRow());
    }

    if (eventSlotsList) {
        eventSlotsList.addEventListener('click', (e) => {
            const btn = e.target.closest('.remove-event-slot-btn');
            if (btn) btn.closest('.event-slot-row').remove();
        });
    }

    const getEventConfigFromUI = () => {
        const slots = [];
        const rows = eventSlotsList.querySelectorAll('.event-slot-row');
        rows.forEach(row => {
            const programSelect = row.querySelector('[name="event-slot-program"]');
            const programId = programSelect ? programSelect.value : 'tradicional';
            
            // Get all checked belts
            const checkedBelts = Array.from(row.querySelectorAll('input[name="event-slot-belt"]:checked')).map(i => i.value);
            
            const day = row.querySelector('[name="event-slot-day"]').value.trim();
            const time = row.querySelector('[name="event-slot-time"]').value.trim();
            const ring = parseInt(row.querySelector('[name="event-slot-ring"]').value) || 0;
            const minAge = parseInt(row.querySelector('[name="event-slot-min-age"]').value) || null;
            const maxAge = parseInt(row.querySelector('[name="event-slot-max-age"]').value) || null;
            
            if (checkedBelts.length > 0) {
                slots.push({ 
                    variationNames: checkedBelts, // Storing as array
                    variationName: checkedBelts[0], // Backward compatibility
                    programId: programId,
                    day, 
                    time, 
                    ring, 
                    minAge, 
                    maxAge 
                });
            }
        });
        return {
            isEvent: productIsEventInput.checked,
            eventAddress: productEventAddressInput ? productEventAddressInput.value.trim() : '',
            eventConfig: {
                scheduleSlots: slots
            }
        };
    };

    // --- Modal Logic ---
    const escapeModalHtml = (str) => String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const fetchLinkedEventCandidates = async (sale) => {
        if (!sale) return [];
        const byId = new Map();
        const addCandidate = (docData) => {
            if (!docData || !docData.id || docData.id === sale.id) return;
            if (sale.productId && docData.productId && docData.productId !== sale.productId) return;
            byId.set(docData.id, docData);
        };

        allCheckins.forEach(addCandidate);
        allSales.forEach(addCandidate);

        const queries = [];
        const colRef = collection(db, 'inscricoesFaixaPreta');
        if (sale.mercadoPagoPreferenceId) {
            queries.push(getDocs(query(colRef, where('mercadoPagoPreferenceId', '==', sale.mercadoPagoPreferenceId))));
        }
        if (sale.mercadoPagoPaymentId) {
            queries.push(getDocs(query(colRef, where('mercadoPagoPaymentId', '==', sale.mercadoPagoPaymentId))));
        }
        if (sale.pagarmeOrderId) {
            queries.push(getDocs(query(colRef, where('pagarmeOrderId', '==', sale.pagarmeOrderId))));
        }
        if (sale.userId) {
            queries.push(getDocs(query(colRef, where('userId', '==', sale.userId))));
        }
        const trimmedEmail = sale.userEmail ? String(sale.userEmail).trim() : '';
        if (trimmedEmail) {
            queries.push(getDocs(query(colRef, where('userEmail', '==', trimmedEmail))));
            if (trimmedEmail.toLowerCase() !== trimmedEmail) {
                queries.push(getDocs(query(colRef, where('userEmail', '==', trimmedEmail.toLowerCase()))));
            }
        }
        const rawCpf = sale.userCpf || sale.userCPF;
        if (rawCpf && String(rawCpf).trim()) {
            queries.push(getDocs(query(colRef, where('userCpf', '==', String(rawCpf).trim()))));
        }

        if (queries.length > 0) {
            const results = await Promise.allSettled(queries);
            results.forEach((res) => {
                if (res.status === 'fulfilled' && res.value) {
                    res.value.docs.forEach((d) => addCandidate({ id: d.id, ...d.data() }));
                }
            });
        }
        return Array.from(byId.values());
    };

    const renderLinkedSeatsModalSectionHtml = (sale, productData, linkedResult, isLoading = false) => {
        const isThisExtraSeat = isEventExtraSeatRecord(sale, productData);
        const ownSeatLabel = getEventSeatLabel(sale, productData);
        const ownSessionLabel = getEventSessionLabel(sale);
        const linkedSeats = (linkedResult && Array.isArray(linkedResult.linkedSeats)) ? linkedResult.linkedSeats : [];
        const linkedRegistrations = (linkedResult && Array.isArray(linkedResult.linkedRegistrations)) ? linkedResult.linkedRegistrations : [];

        let summaryBadgeHtml = '';
        if (isLoading) {
            summaryBadgeHtml = `<span class="px-2.5 py-1 rounded-full text-[10px] font-bold bg-gray-200/80 dark:bg-gray-700 text-gray-600 dark:text-gray-300">Verificando vínculos...</span>`;
        } else if (ownSeatLabel && linkedSeats.length > 0) {
            summaryBadgeHtml = `<span class="px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider bg-amber-500/15 text-amber-600 dark:text-amber-300 border border-amber-500/30">Cadeira ${escapeModalHtml(ownSeatLabel)} + ${linkedSeats.length} outro(s)</span>`;
        } else if (ownSeatLabel) {
            summaryBadgeHtml = `<span class="px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider bg-amber-500/15 text-amber-600 dark:text-amber-300 border border-amber-500/30">Cadeira ${escapeModalHtml(ownSeatLabel)}</span>`;
        } else if (linkedSeats.length > 0) {
            summaryBadgeHtml = `<span class="px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30">${linkedSeats.length} assento(s) vinculado(s)</span>`;
        } else {
            summaryBadgeHtml = `<span class="px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider bg-gray-500/10 text-gray-500 dark:text-gray-400 border border-gray-500/20">Sem assento vinculado</span>`;
        }

        const ownTypeBadge = isThisExtraSeat
            ? `<span class="px-2 py-0.5 rounded text-[10px] font-black uppercase bg-amber-500/15 text-amber-600 dark:text-amber-300 border border-amber-500/30">Assento Extra</span>`
            : `<span class="px-2 py-0.5 rounded text-[10px] font-black uppercase bg-blue-500/15 text-blue-600 dark:text-blue-300 border border-blue-500/30">Inscrição (Graduação)</span>`;

        const multiBadge = sale.isMultiSessionFree
            ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">Multi-Sessão</span>`
            : '';

        const renderOriginBadge = (linkType) => linkType === 'same_order'
            ? `<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/25">Na mesma compra</span>`
            : `<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-blue-500/15 text-blue-600 dark:text-blue-300 border border-blue-500/25">Outra compra (mesmo responsável)</span>`;

        let linkedSeatsHtml = '';
        if (linkedSeats.length > 0) {
            linkedSeatsHtml = `
                <div class="space-y-1.5">
                    <p class="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">Assento(s) vinculado(s) encontrado(s)</p>
                    <div class="space-y-1.5">
                        ${linkedSeats.map((item) => `
                            <button type="button" data-open-linked-sale-id="${escapeModalHtml(item.id)}"
                                class="w-full text-left p-2.5 rounded-xl bg-white dark:bg-gray-900/70 border border-gray-200 dark:border-gray-700 hover:border-amber-500/50 transition-all flex flex-wrap items-center justify-between gap-2 group cursor-pointer">
                                <div class="min-w-0 flex-1 space-y-1">
                                    <div class="flex flex-wrap items-center gap-1.5">
                                        <span class="px-2 py-0.5 rounded text-[10px] font-black bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                                            <i class="fas fa-chair mr-1"></i>${item._seatLabel ? `Cadeira ${escapeModalHtml(item._seatLabel)}` : 'Assento Extra'}
                                        </span>
                                        <span class="text-xs font-bold text-gray-900 dark:text-white truncate">${escapeModalHtml(item.userName || 'N/A')}</span>
                                        ${item._sessionLabel ? `<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">${escapeModalHtml(item._sessionLabel)}</span>` : ''}
                                    </div>
                                    <div class="flex flex-wrap items-center gap-1.5">
                                        ${renderOriginBadge(item._linkType)}
                                        ${renderStatusTag(item.paymentStatus)}
                                    </div>
                                </div>
                                <span class="text-[11px] font-bold text-amber-600 dark:text-amber-400 group-hover:underline shrink-0">Ver <i class="fas fa-arrow-up-right-from-square text-[9px] ml-0.5"></i></span>
                            </button>
                        `).join('')}
                    </div>
                </div>
            `;
        } else if (!isLoading && !ownSeatLabel) {
            const rawSeatsMsg = (Array.isArray(sale.selectedSeats) && sale.selectedSeats.length > 0)
                ? `Cadeira(s) registrada(s) no pedido: <strong>${escapeModalHtml(sale.selectedSeats.join(', '))}</strong> (sem documento separado localizado).`
                : 'Nenhum assento/cadeira extra vinculado a esta inscrição ou a este responsável neste evento.';
            linkedSeatsHtml = `<p class="text-xs text-gray-500 dark:text-gray-400 italic">${rawSeatsMsg}</p>`;
        }

        const linkedRegsHtml = linkedRegistrations.length > 0 ? `
            <div class="space-y-1.5 pt-2 border-t border-amber-500/15">
                <p class="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">Inscrição(ões) de Graduação Vinculada(s)</p>
                <div class="space-y-1.5">
                    ${linkedRegistrations.map((item) => {
                        const gradText = `${item.userGraduacao || 'N/A'}${item.userPrograma ? ` (${item.userPrograma})` : ''}`;
                        return `
                            <button type="button" data-open-linked-sale-id="${escapeModalHtml(item.id)}"
                                class="w-full text-left p-2.5 rounded-xl bg-white dark:bg-gray-900/70 border border-gray-200 dark:border-gray-700 hover:border-blue-500/50 transition-all flex flex-wrap items-center justify-between gap-2 group cursor-pointer">
                                <div class="min-w-0 flex-1 space-y-1">
                                    <div class="flex flex-wrap items-center gap-1.5">
                                        <span class="px-2 py-0.5 rounded text-[10px] font-black bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">Graduação</span>
                                        <span class="text-xs font-bold text-gray-900 dark:text-white truncate">${escapeModalHtml(item.userName || 'N/A')}</span>
                                        <span class="text-[11px] text-gray-500 dark:text-gray-400">• ${escapeModalHtml(gradText)}</span>
                                    </div>
                                    <div class="flex flex-wrap items-center gap-1.5">
                                        ${item._sessionLabel ? `<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300">${escapeModalHtml(item._sessionLabel)}</span>` : ''}
                                        ${renderOriginBadge(item._linkType)}
                                        ${renderStatusTag(item.paymentStatus)}
                                    </div>
                                </div>
                                <span class="text-[11px] font-bold text-blue-600 dark:text-blue-400 group-hover:underline shrink-0">Ver <i class="fas fa-arrow-up-right-from-square text-[9px] ml-0.5"></i></span>
                            </button>
                        `;
                    }).join('')}
                </div>
            </div>
        ` : '';

        return `
            <div class="bg-amber-500/5 dark:bg-amber-500/10 p-4 rounded-xl border border-amber-500/25 space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <h4 class="text-amber-600 dark:text-amber-400 font-bold text-sm flex items-center gap-2">
                        <span>🪑</span> Assentos &amp; Vínculos no Evento
                    </h4>
                    ${summaryBadgeHtml}
                </div>
                <div class="flex flex-wrap items-center gap-2 text-xs">
                    ${ownTypeBadge}
                    ${multiBadge}
                    ${sale.locationName ? `<span class="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 font-semibold"><i class="fas fa-map-marker-alt mr-1 text-amber-500"></i>${escapeModalHtml(sale.locationName)}</span>` : ''}
                    ${ownSessionLabel ? `<span class="px-2 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-300 font-semibold">${escapeModalHtml(ownSessionLabel)}</span>` : ''}
                    ${ownSeatLabel ? `<span class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-700 dark:text-amber-300 font-black"><i class="fas fa-chair mr-1"></i>Cadeira ${escapeModalHtml(ownSeatLabel)}</span>` : ''}
                </div>
                ${linkedSeatsHtml}
                ${linkedRegsHtml}
            </div>
        `;
    };

    const openModalWithSaleDetails = async (saleId) => {
        let sale = allSales.find(s => s.id === saleId) || allCheckins.find(s => s.id === saleId);
        if (!sale) {
            try {
                const saleSnap = await getDoc(doc(db, 'inscricoesFaixaPreta', saleId));
                if (saleSnap.exists()) {
                    sale = { id: saleSnap.id, ...saleSnap.data() };
                }
            } catch (err) {
                console.error('Erro ao buscar venda por ID:', err);
            }
        }
        if (!sale) return;

        currentOpenSaleId = saleId;

        // Get product to determine if it's a ticket and capture event metadata
        let isTicket = false;
        let productData = (sale.productId && allProducts.find(p => p.id === sale.productId)) || null;
        try {
            if (!productData && sale.productId) {
                const productRef = doc(db, 'products', sale.productId);
                const productSnap = await getDoc(productRef);
                if (productSnap.exists()) {
                    productData = { id: productSnap.id, ...productSnap.data() };
                }
            }
            if (productData) {
                isTicket = productData.isTicket || false;
            }
        } catch (error) {
            console.error('Error fetching product:', error);
        }

        // Update resend button text based on product type
        const resendEmailText = document.getElementById('resend-email-text');
        if (isTicket) {
            resendEmailText.innerHTML = '🎫 Reenviar Ingresso';
        } else {
            resendEmailText.innerHTML = '📧 Reenviar Recibo';
        }

        let studentInfoHtml = '';
        if (sale.userId) {
            try {
                const userRef = doc(db, 'users', sale.userId);
                const userSnap = await getDoc(userRef);
                if (userSnap.exists()) {
                    const studentData = userSnap.data();
                    const studentName = studentData.name || 'Nome não encontrado';
                    const searchUrl = `alunos.html?search=${encodeURIComponent(studentName)}`;
                    studentInfoHtml = `<p><strong>Aluno Vinculado:</strong> <a href="${searchUrl}" target="_blank" class="text-blue-400 hover:underline">${studentName}</a></p>`;
                } else {
                    studentInfoHtml = `<p><strong>Aluno Vinculado:</strong> ID ${sale.userId} (não encontrado no banco de dados)</p>`;
                }
            } catch (error) {
                console.error("Erro ao buscar dados do aluno:", error);
                studentInfoHtml = `<p><strong>Aluno Vinculado:</strong> Erro ao buscar dados</p>`;
            }
        }

        let productDetailsHtml = `<p><strong>Produto:</strong> ${sale.productName || 'N/A'}</p>`;
        if (sale.recommendedItems && sale.recommendedItems.length > 0) {
            const recommendedItemsHtml = sale.recommendedItems.map(item =>
                `<li>${item.productName} (x${item.quantity}) - ${(item.amount / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</li>`
            ).join('');
            productDetailsHtml += `
                <div class="mt-2">
                    <strong class="text-sm text-gray-400">Comprado Junto:</strong>
                    <ul class="list-disc list-inside text-sm text-gray-300">
                        ${recommendedItemsHtml}
                    </ul>
                </div>
                </div>
            `;
        }

        if ((sale.kitItemsSnapshot && Array.isArray(sale.kitItemsSnapshot) && sale.kitItemsSnapshot.length > 0) || (sale.kitSelections && Object.keys(sale.kitSelections).length > 0)) {
            let kitDetailsListHtml = '';
            if (sale.kitItemsSnapshot && Array.isArray(sale.kitItemsSnapshot) && sale.kitItemsSnapshot.length > 0) {
                kitDetailsListHtml = sale.kitItemsSnapshot.map(item => {
                    const selectedOpt = sale.kitSelections ? sale.kitSelections[item.name] : null;
                    const qtyLabel = (item.quantity && item.quantity > 1) ? `${item.quantity}x ` : '';
                    const optLabel = selectedOpt ? `: <span class="text-white font-semibold">${selectedOpt}</span>` : '';
                    const giftBadge = item.isGift ? ` <span class="ml-1 px-1.5 py-0.5 text-[10px] font-bold bg-emerald-500/20 text-emerald-300 rounded">BRINDE</span>` : '';
                    return `<li>${qtyLabel}${item.name}${optLabel}${giftBadge}</li>`;
                }).join('');
            } else {
                kitDetailsListHtml = Object.entries(sale.kitSelections).map(([itemName, option]) =>
                    `<li>${itemName}: <span class="text-white font-semibold">${option}</span></li>`
                ).join('');
            }
            productDetailsHtml += `
                <div class="mt-2">
                    <strong class="text-sm border-b border-gray-600 pb-1 text-gray-400 block mb-1">Itens / Opções do Kit:</strong>
                    <ul class="list-disc list-inside text-sm text-yellow-300 pl-2">
                        ${kitDetailsListHtml}
                    </ul>
                </div>
            `;
        }

        let paymentDetailsHtml = '';
        if (sale.paymentDetails) {
            const details = sale.paymentDetails;
            let method = details.method || 'N/A';
            
            // Map common Mercado Pago and manual payment methods to Portuguese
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
            method = methodMap[method] || method;

            paymentDetailsHtml = `<div class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700/50">
                <h4 class="text-sm font-bold text-gray-500 dark:text-gray-400 mb-2 uppercase tracking-wider">Origem do Pagamento</h4>
                <p><span class="text-gray-500 dark:text-gray-400">Método:</span> <span class="text-gray-900 dark:text-white font-bold">${method}</span></p>`;

            if (details.cardLast4) {
                paymentDetailsHtml += `<p><span class="text-gray-500 dark:text-gray-400">Cartão:</span> <span class="text-gray-900 dark:text-white font-medium">**** **** **** ${details.cardLast4}</span></p>`;
            }
            if (details.cardBrand || details.paymentMethodId) {
                paymentDetailsHtml += `<p><span class="text-gray-500 dark:text-gray-400">Bandeira/Rede:</span> <span class="text-gray-900 dark:text-white uppercase font-bold">${details.cardBrand || details.paymentMethodId}</span></p>`;
            }
            if (details.installments && details.installments > 1) {
                paymentDetailsHtml += `<p><span class="text-gray-500 dark:text-gray-400">Parcelas:</span> <span class="text-gray-900 dark:text-white font-medium">${details.installments}x</span></p>`;
            }
            if (details.authCode) {
                paymentDetailsHtml += `<p><span class="text-gray-500 dark:text-gray-400">Cód. Autorização:</span> <span class="text-gray-900 dark:text-white font-medium">${details.authCode}</span></p>`;
            }
            if (details.updatedBy) {
                paymentDetailsHtml += `<p><span class="text-gray-500 dark:text-gray-400">Atualizado por:</span> <span class="text-gray-900 dark:text-white font-medium">${details.updatedBy}</span></p>`;
            }
            paymentDetailsHtml += `</div>`;

        }

        const shouldShowSeatLinksCard = Boolean(
            (productData && (productData.hasSeatMap || productData.isEvent || productData.isTicket)) ||
            sale.seatId ||
            (Array.isArray(sale.selectedSeats) && sale.selectedSeats.length > 0) ||
            sale.isExtraTicket === true
        );
        const initialLinkedPreview = shouldShowSeatLinksCard
            ? classifyLinkedEventRecords(sale, [...allCheckins, ...allSales], productData)
            : { linkedSeats: [], linkedRegistrations: [] };
        const linkedSeatsSectionHtml = shouldShowSeatLinksCard
            ? `<div id="modal-linked-seats-section">${renderLinkedSeatsModalSectionHtml(sale, productData, initialLinkedPreview, true)}</div>`
            : `<div id="modal-linked-seats-section" class="hidden"></div>`;

        modalContent.innerHTML = `
            <div class="space-y-6">
                <!-- ID e Info Básica -->
                <div class="bg-gray-50 dark:bg-gray-800/50 p-4 rounded-xl border border-gray-100 dark:border-gray-700">
                    <p class="text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1 font-bold">ID da Venda</p>
                    <p class="text-sm font-mono text-blue-600 dark:text-blue-400 break-all">${sale.id}</p>
                    ${sale.studentId ? `
                        <div class="mt-2 pt-2 border-t border-gray-100 dark:border-gray-700/50">
                            <p class="text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1 font-bold">ID do Aluno</p>
                            <p class="text-sm font-mono text-gray-600 dark:text-gray-300 break-all">${sale.studentId}</p>
                        </div>
                    ` : ''}
                </div>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <!-- Coluna 1: Cliente -->
                    <div class="bg-gray-50/50 dark:bg-gray-800/30 p-4 rounded-xl border border-gray-100 dark:border-gray-700/50">
                        <h4 class="text-blue-600 dark:text-blue-400 font-bold mb-3 flex items-center gap-2">
                            <span>👤</span> Dados do Cliente
                        </h4>
                        <div class="space-y-2 text-sm">
                            ${sale.payerName && sale.payerName !== sale.userName ? `
                                <p><span class="text-gray-500 dark:text-gray-400">Inscrito/Aluno:</span> <span class="text-gray-900 dark:text-white font-bold">${sale.userName || 'N/A'}</span></p>
                                <p><span class="text-gray-500 dark:text-gray-400">Responsável/Pagador:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.payerName}</span></p>
                            ` : `
                                <p><span class="text-gray-500 dark:text-gray-400">Nome:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userName || 'N/A'}</span></p>
                            `}
                            <p><span class="text-gray-500 dark:text-gray-400">Email:</span> <span class="text-gray-900 dark:text-white break-all font-medium">${sale.userEmail || 'N/A'}</span></p>
                            <p><span class="text-gray-500 dark:text-gray-400">Telefone:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userPhone || 'N/A'}</span></p>
                            <p><span class="text-gray-500 dark:text-gray-400">CPF:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userCpf || 'N/A'}</span></p>
                            ${sale.userAddress && (sale.userAddress.cep || sale.userAddress.logradouro) ? `
                                <p class="pt-1 border-t border-gray-200/60 dark:border-gray-700/40 text-xs">
                                    <span class="text-gray-500 dark:text-gray-400 block mb-0.5">Endereço Fiscal / Entrega:</span>
                                    <span class="text-gray-900 dark:text-white font-medium">${escapeFiscalHtml(
                                        [
                                            [sale.userAddress.logradouro, sale.userAddress.numero].filter(Boolean).join(', '),
                                            sale.userAddress.complemento,
                                            sale.userAddress.bairro,
                                            [sale.userAddress.cidade, sale.userAddress.estado].filter(Boolean).join('/'),
                                            sale.userAddress.cep ? `CEP ${sale.userAddress.cep}` : ''
                                        ].filter(Boolean).join(' — ')
                                    )}</span>
                                </p>
                            ` : ''}
                            ${sale.userAge ? `<p><span class="text-gray-500 dark:text-gray-400">Idade:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userAge}</span></p>` : ''}
                            <p><span class="text-gray-500 dark:text-gray-400">Unidade:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userUnit || 'N/A'}</span></p>
                            <p><span class="text-gray-500 dark:text-gray-400">Programa:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userPrograma || 'N/A'}</span></p>
                            <p><span class="text-gray-500 dark:text-gray-400">Graduação:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.userGraduacao || 'N/A'}</span></p>
                            ${sale.userProfessor ? `<p><span class="text-gray-500 dark:text-gray-400">Professor:</span> <span class="text-gray-900 dark:text-white font-bold">${sale.userProfessor}</span></p>` : ''}
                        </div>
                    </div>

                    <!-- Coluna 2: Produto e Pagamento -->
                    <div class="space-y-4">
                        <!-- Card Produto -->
                        <div class="bg-gray-50/50 dark:bg-gray-800/30 p-4 rounded-xl border border-gray-100 dark:border-gray-700/50 h-full">
                            <h4 class="text-purple-600 dark:text-purple-400 font-bold mb-3 flex items-center gap-2">
                                <span>🛍️</span> Produto
                            </h4>
                            <div class="space-y-2 text-sm">
                                <p><span class="text-gray-500 dark:text-gray-400">Item:</span> <span class="text-gray-900 dark:text-white font-bold">${sale.productName || 'N/A'}</span></p>
                                ${sale.userSize ? `<p><span class="text-gray-500 dark:text-gray-400">Tamanho:</span> <span class="px-2 py-0.5 bg-yellow-500/10 dark:bg-yellow-500/20 text-yellow-600 dark:text-yellow-500 rounded font-bold">${sale.userSize}</span></p>` : ''}
                                <div class="mt-2 text-gray-700 dark:text-gray-300">
                                    ${productDetailsHtml}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                ${linkedSeatsSectionHtml}

                <!-- Info Pagamento -->
                <div class="bg-gray-50/50 dark:bg-gray-800/30 p-4 rounded-xl border border-gray-100 dark:border-gray-700/50">
                    <h4 class="text-green-600 dark:text-green-400 font-bold mb-3 flex items-center gap-2">
                        <span>💳</span> Detalhes Financeiros
                    </h4>
                    <div class="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
                        <div class="space-y-2">
                            <p><span class="text-gray-500 dark:text-gray-400">Valor Total:</span> <span class="text-green-600 dark:text-green-400 font-bold text-lg">${(sale.amountTotal / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</span></p>
                            <p><span class="text-gray-500 dark:text-gray-400">Status:</span> ${renderStatusTag(sale.paymentStatus)}</p>
                            <p><span class="text-gray-500 dark:text-gray-400">Data:</span> <span class="text-gray-900 dark:text-white font-medium">${sale.created ? new Date(sale.created.toDate()).toLocaleString('pt-BR') : 'N/A'}</span></p>
                        </div>
                        <div class="border-l border-gray-200 dark:border-gray-700/50 pl-4">
                            ${paymentDetailsHtml}
                        </div>
                    </div>
                </div>

                <!-- Card Fiscal (Webmania NF-e / NFS-e) -->
                ${(() => {
                    const fiscal = sale.fiscal || null;
                    const isPaid = sale.paymentStatus === 'paid' || sale.paymentStatus === 'approved';
                    const canManageFiscal = Boolean(currentUser && (currentUser.isAdmin || currentUser.isStore));
                    const isIssued = fiscal?.status === 'approved' || fiscal?.status === 'issued';
                    const hasInvoiceId = Boolean(fiscal?.invoiceId);
                    const isAwaiting = fiscal?.status === 'awaiting_config';
                    const isError = fiscal?.status === 'error' || fiscal?.status === 'rejected';

                    return `
                        <div id="sale-fiscal-card" class="bg-gray-50/60 dark:bg-gray-800/40 p-4 rounded-xl border border-gray-200 dark:border-gray-700/60 space-y-3">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                                <h4 class="text-emerald-600 dark:text-emerald-400 font-bold flex items-center gap-2">
                                    <span>🧾</span> Nota Fiscal (Webmania)
                                </h4>
                                <div class="flex items-center gap-2">
                                    ${fiscal ? renderFiscalStatusTag(fiscal) : '<span class="text-xs text-gray-400">Sem nota emitida</span>'}
                                </div>
                            </div>

                            ${fiscal ? `
                                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                                    ${fiscal.type ? `<p><span class="text-gray-500 dark:text-gray-400">Modelo:</span> <span class="font-bold text-gray-900 dark:text-white">${fiscal.type === 'nfse' ? 'NFS-e (Serviço)' : 'NF-e (Mod. 55)'}</span></p>` : ''}
                                    ${fiscal.numero ? `<p><span class="text-gray-500 dark:text-gray-400">Número / Série:</span> <span class="font-mono font-bold text-gray-900 dark:text-white">${escapeFiscalHtml(fiscal.numero)}${fiscal.serie ? ` / ${escapeFiscalHtml(fiscal.serie)}` : ''}</span></p>` : ''}
                                    ${fiscal.chave ? `<p class="sm:col-span-2"><span class="text-gray-500 dark:text-gray-400">Chave de Acesso / Protocolo:</span> <span class="font-mono text-gray-900 dark:text-white break-all">${escapeFiscalHtml(fiscal.chave)}</span></p>` : ''}
                                    ${fiscal.accountLabel ? `<p><span class="text-gray-500 dark:text-gray-400">Emissor:</span> <span class="text-gray-900 dark:text-white font-medium">${escapeFiscalHtml(fiscal.accountLabel)}</span></p>` : ''}
                                </div>
                            ` : '<p class="text-xs text-gray-500 dark:text-gray-400">Nenhuma emissão fiscal registrada para esta venda até o momento.</p>'}

                            ${isAwaiting ? `
                                <div class="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-700 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2">
                                    <span><strong>Modo Standby:</strong> ${escapeFiscalHtml(fiscal?.errorMessage || 'Credenciais Webmania ainda não configuradas para esta conta.')}</span>
                                    <a href="contas-mp.html?tab=webmania" target="_blank" class="font-bold underline hover:opacity-80">Configurar Webmania</a>
                                </div>
                            ` : ''}

                            ${isError && fiscal?.errorMessage ? `
                                <div class="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-600 dark:text-red-400">
                                    <strong>Motivo do erro:</strong> ${escapeFiscalHtml(fiscal.errorMessage)}
                                </div>
                            ` : ''}

                            <div class="flex flex-wrap items-center gap-2 pt-1">
                                ${fiscal?.danfeUrl ? `
                                    <a href="${escapeFiscalHtml(fiscal.danfeUrl)}" target="_blank" rel="noopener noreferrer"
                                        class="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition-all inline-flex items-center gap-1.5">
                                        <i class="fas fa-file-pdf"></i> Abrir DANFE / PDF
                                    </a>
                                ` : ''}
                                ${fiscal?.xmlUrl ? `
                                    <a href="${escapeFiscalHtml(fiscal.xmlUrl)}" target="_blank" rel="noopener noreferrer"
                                        class="px-3 py-1.5 rounded-lg text-xs font-bold bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-800 dark:text-white transition-all inline-flex items-center gap-1.5">
                                        <i class="fas fa-code"></i> Baixar XML
                                    </a>
                                ` : ''}
                                ${canManageFiscal && isPaid && !isIssued ? `
                                    <button type="button" id="fiscal-emit-btn"
                                        class="px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white transition-all inline-flex items-center gap-1.5">
                                        <i class="fas fa-paper-plane"></i> ${fiscal ? 'Reemitir Nota Fiscal' : 'Emitir Nota Fiscal'}
                                    </button>
                                ` : ''}
                                ${canManageFiscal && hasInvoiceId ? `
                                    <button type="button" id="fiscal-consult-btn"
                                        class="px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white transition-all inline-flex items-center gap-1.5">
                                        <i class="fas fa-sync-alt"></i> Consultar Status
                                    </button>
                                ` : ''}
                                ${canManageFiscal && hasInvoiceId && isIssued ? `
                                    <button type="button" id="fiscal-cancel-btn"
                                        class="px-3 py-1.5 rounded-lg text-xs font-bold bg-red-600/90 hover:bg-red-500 text-white transition-all inline-flex items-center gap-1.5">
                                        <i class="fas fa-ban"></i> Cancelar Nota
                                    </button>
                                ` : ''}
                            </div>
                        </div>
                    `;
                })()}
            </div>
        `;

        // Bind Fiscal Webmania actions inside modal
        const refreshSaleAfterFiscalAction = async () => {
            try {
                const refreshedSnap = await getDoc(doc(db, 'inscricoesFaixaPreta', saleId));
                if (refreshedSnap.exists()) {
                    const freshData = refreshedSnap.data();
                    sale.fiscal = freshData.fiscal || null;
                    const idx = allSales.findIndex(s => s.id === saleId);
                    if (idx !== -1) allSales[idx].fiscal = sale.fiscal;
                    const fIdx = lastFilteredSalesList.findIndex(s => s.id === saleId);
                    if (fIdx !== -1) lastFilteredSalesList[fIdx].fiscal = sale.fiscal;
                    renderSalesRows(lastFilteredSalesList, currentRenderedSalesCount);
                }
            } catch (refreshErr) {
                console.warn('Falha ao atualizar venda após ação fiscal:', refreshErr);
            }
            await openModalWithSaleDetails(saleId);
        };

        const fiscalEmitBtn = document.getElementById('fiscal-emit-btn');
        if (fiscalEmitBtn) {
            fiscalEmitBtn.addEventListener('click', async () => {
                const orig = fiscalEmitBtn.innerHTML;
                fiscalEmitBtn.disabled = true;
                fiscalEmitBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Processando...';
                try {
                    const functions = getFunctions();
                    const emitManual = httpsCallable(functions, 'emitSaleFiscalManual');
                    const res = await emitManual({ saleId });
                    const data = res.data || {};
                    if (data.skipped) {
                        alert(`Emissão ignorada: ${data.reason || 'Produto configurado para não emitir nota fiscal.'}`);
                    } else {
                        const firstRes = (data.results && data.results[0]) || {};
                        if (firstRes.status === 'awaiting_config') {
                            alert('Modo Standby: A venda foi registrada como Aguardando Webmania. Configure as credenciais em Financeiro > Contas.');
                        } else if (firstRes.status === 'error') {
                            alert(`Webmania retornou erro: ${firstRes.errorMessage || 'Verifique os logs fiscais.'}`);
                        } else {
                            alert(`Solicitação fiscal enviada! Status: ${firstRes.status || 'processado'}.`);
                        }
                    }
                    await refreshSaleAfterFiscalAction();
                } catch (err) {
                    console.error('Erro ao emitir nota fiscal manual:', err);
                    alert('Erro ao emitir nota fiscal: ' + (err?.message || 'Erro desconhecido.'));
                } finally {
                    fiscalEmitBtn.disabled = false;
                    fiscalEmitBtn.innerHTML = orig;
                }
            });
        }

        const fiscalConsultBtn = document.getElementById('fiscal-consult-btn');
        if (fiscalConsultBtn && sale.fiscal?.invoiceId) {
            fiscalConsultBtn.addEventListener('click', async () => {
                const orig = fiscalConsultBtn.innerHTML;
                fiscalConsultBtn.disabled = true;
                fiscalConsultBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Consultando...';
                try {
                    const functions = getFunctions();
                    const consultFn = httpsCallable(functions, 'consultSaleFiscal');
                    const res = await consultFn({ invoiceId: sale.fiscal.invoiceId });
                    const data = res.data || {};
                    alert(`Status na Webmania: ${data.status || 'atualizado'}${data.numero ? ` (Nº ${data.numero})` : ''}`);
                    await refreshSaleAfterFiscalAction();
                } catch (err) {
                    console.error('Erro ao consultar nota fiscal:', err);
                    alert('Erro ao consultar nota fiscal: ' + (err?.message || 'Erro desconhecido.'));
                } finally {
                    fiscalConsultBtn.disabled = false;
                    fiscalConsultBtn.innerHTML = orig;
                }
            });
        }

        const fiscalCancelBtn = document.getElementById('fiscal-cancel-btn');
        if (fiscalCancelBtn && sale.fiscal?.invoiceId) {
            fiscalCancelBtn.addEventListener('click', async () => {
                const motivo = prompt('Informe a justificativa do cancelamento fiscal (mínimo de 15 caracteres):');
                if (motivo === null) return;
                const cleanMotivo = motivo.trim();
                if (cleanMotivo.length < 15) {
                    alert('A justificativa deve ter pelo menos 15 caracteres (exigência SEFAZ/Prefeitura).');
                    return;
                }
                const orig = fiscalCancelBtn.innerHTML;
                fiscalCancelBtn.disabled = true;
                fiscalCancelBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Cancelando...';
                try {
                    const functions = getFunctions();
                    const cancelFn = httpsCallable(functions, 'cancelSaleFiscal');
                    await cancelFn({ invoiceId: sale.fiscal.invoiceId, motivo: cleanMotivo });
                    alert('Nota fiscal cancelada com sucesso!');
                    await refreshSaleAfterFiscalAction();
                } catch (err) {
                    console.error('Erro ao cancelar nota fiscal:', err);
                    alert('Erro ao cancelar nota fiscal: ' + (err?.message || 'Erro desconhecido.'));
                } finally {
                    fiscalCancelBtn.disabled = false;
                    fiscalCancelBtn.innerHTML = orig;
                }
            });
        }


        // Load email logs
        await loadEmailLogs(saleId);

        modal.classList.remove('hidden');

        // Recover Cart button logic
        if (sale.paymentStatus === 'pending') {
            recoverCartBtnModal.classList.remove('hidden');
            recoverCartBtnModal.disabled = false;
            recoverCartBtnModal.onclick = async () => {
                let link = sale.checkoutUrl || null;

                if (sale.paymentProvider === 'cielo' || sale.cieloOrderNumber) {
                    const origText = recoverCartBtnModal.innerHTML;
                    recoverCartBtnModal.disabled = true;
                    recoverCartBtnModal.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> Gerando novo link Cielo...';
                    try {
                        const functions = getFunctions();
                        const regenerateCieloCheckoutLink = httpsCallable(functions, 'regenerateCieloCheckoutLink');
                        const result = await regenerateCieloCheckoutLink({ saleId });
                        const resData = result.data || {};
                        if (!resData.checkoutUrl) {
                            throw new Error('Link Cielo não retornado pelo servidor.');
                        }
                        link = resData.checkoutUrl;
                        sale.checkoutUrl = resData.checkoutUrl;
                        if (resData.orderNumber) sale.cieloOrderNumber = resData.orderNumber;
                    } catch (err) {
                        console.error('Erro ao gerar novo link Cielo:', err);
                        alert('Não foi possível gerar um novo link Cielo: ' + (err?.message || 'Erro desconhecido.'));
                        return;
                    } finally {
                        recoverCartBtnModal.disabled = false;
                        recoverCartBtnModal.innerHTML = origText;
                    }
                } else {
                    if (!sale.mercadoPagoPreferenceId && !sale.checkoutUrl) {
                        alert('Não foi possível encontrar o ID do Mercado Pago (Preferência) salvo para esta venda.\n\nVendas criadas antes desta atualização podem não possuir este dado salvo.');
                        return;
                    }
                    // Prefere o checkoutUrl salvo (init_point original). Fallback: reconstrói a URL
                    if (!link) {
                        const isSub = sale.isSubscription || false;
                        link = isSub
                            ? `https://www.mercadopago.com.br/preapproval/client/signin?preapproval_id=${sale.mercadoPagoPreferenceId}`
                            : `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${sale.mercadoPagoPreferenceId}`;
                    }
                }

                navigator.clipboard.writeText(link).then(() => {
                    const prefixMsg = (sale.paymentProvider === 'cielo' || sale.cieloOrderNumber)
                        ? 'Novo link Cielo gerado e copiado para a área de transferência!'
                        : 'Link de pagamento copiado para a área de transferência com sucesso!';
                    alert(`${prefixMsg}\n\nVocê já pode colar (Ctrl+V) no WhatsApp para o cliente.\n\nLink: ${link}`);
                }).catch(() => {
                    prompt('Não foi possível copiar automaticamente. Selecione e copie o link abaixo:', link);
                });
            };
        } else {
            recoverCartBtnModal.classList.add('hidden');
            recoverCartBtnModal.onclick = null;
        }

        if (currentUser && (currentUser.isAdmin || currentUser.isStore)) {
            deleteSaleBtnModal.style.display = 'inline-block';
        } else {
            deleteSaleBtnModal.style.display = 'none';
        }

        // Fulfillment status logic
        if (fulfillmentStatusSelect) {
            fulfillmentStatusSelect.value = sale.fulfillmentStatus || 'pending';
            fulfillmentStatusSelect.onchange = async () => {
                const newStatus = fulfillmentStatusSelect.value;
                try {
                    const saleRef = doc(db, 'inscricoesFaixaPreta', saleId);
                    await updateDoc(saleRef, {
                        fulfillmentStatus: newStatus,
                        lastModifiedAt: serverTimestamp()
                    });
                    
                    // Update local state
                    sale.fulfillmentStatus = newStatus;
                    
                    alert('Status de entrega atualizado com sucesso!');
                } catch (error) {
                    console.error("Erro ao atualizar status de entrega:", error);
                    alert('Erro ao atualizar status de entrega. Verifique o console.');
                    // Revert UI if it failed
                    fulfillmentStatusSelect.value = sale.fulfillmentStatus || 'pending';
                }
            };
        }

        // Transfer Seat button logic (Espetáculo / Ingressos com cadeira)
        if (transferSeatBtnModal) {
            const hasSeat = Boolean(getEventSeatLabel(sale, productData));
            if (hasSeat && (isAdmin || isStore)) {
                transferSeatBtnModal.classList.remove('hidden');
                transferSeatBtnModal.onclick = () => openTransferSeatDialog(sale);
            } else {
                transferSeatBtnModal.classList.add('hidden');
                transferSeatBtnModal.onclick = null;
            }
        }

        if (shouldShowSeatLinksCard) {
            fetchLinkedEventCandidates(sale).then((candidates) => {
                if (currentOpenSaleId !== saleId) return;
                const sectionEl = document.getElementById('modal-linked-seats-section');
                if (!sectionEl) return;
                const fullLinked = classifyLinkedEventRecords(sale, candidates, productData);
                sectionEl.innerHTML = renderLinkedSeatsModalSectionHtml(sale, productData, fullLinked, false);
            }).catch((err) => {
                console.warn('Erro ao buscar vínculos do evento:', err);
                if (currentOpenSaleId !== saleId) return;
                const sectionEl = document.getElementById('modal-linked-seats-section');
                if (sectionEl) {
                    sectionEl.innerHTML = renderLinkedSeatsModalSectionHtml(sale, productData, initialLinkedPreview, false);
                }
            });
        }
    };

    // --- Email Logs Logic ---
    const loadEmailLogs = async (saleId) => {
        try {
            const emailLogsRef = collection(db, 'inscricoesFaixaPreta', saleId, 'emailLogs');
            const q = query(emailLogsRef, orderBy('sentAt', 'desc'));
            const querySnapshot = await getDocs(q);

            const emailLogsSection = document.getElementById('email-logs-section');
            const emailLogsList = document.getElementById('email-logs-list');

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
                logItem.className = 'bg-gray-50 dark:bg-[#2a2a2a] p-3 rounded-lg text-sm border border-gray-100 dark:border-gray-800/50';
                logItem.innerHTML = `
                    <div class="flex items-center justify-between">
                        <span class="font-bold text-gray-900 dark:text-white">${typeIcon} ${log.type === 'ticket' ? 'Ingresso' : 'Recibo'} ${statusIcon}</span>
                        <span class="text-gray-500 dark:text-gray-400 text-xs font-medium">${dateStr}</span>
                    </div>
                    ${log.error ? `<p class="text-red-600 dark:text-red-400 text-xs mt-1">Erro: ${log.error}</p>` : ''}
                `;
                emailLogsList.appendChild(logItem);

            });
        } catch (error) {
            console.error('Error loading email logs:', error);
        }
    };

    const closeModal = () => {
        modal.classList.add('hidden');
    };

    if (salesTableBody) salesTableBody.addEventListener('click', (e) => {
        const btn = e.target.closest('.update-status-btn');
        if (btn) {
            openModalWithSaleDetails(btn.dataset.saleId);
            return;
        }
        
        const row = e.target.closest('tr');
        if (row && row.dataset.saleId) {
            openModalWithSaleDetails(row.dataset.saleId);
        }
    });

    if (deleteSaleBtnModal) deleteSaleBtnModal.addEventListener('click', () => {
        if (currentOpenSaleId && confirm('Tem certeza que deseja excluir este log de venda?')) {
            deleteSaleLog(currentOpenSaleId);
        }
    });

    if (resendEmailBtnModal) resendEmailBtnModal.addEventListener('click', async () => {
        if (currentOpenSaleId) {
            resendEmailBtnModal.disabled = true;
            const originalContent = resendEmailBtnModal.innerHTML;
            resendEmailBtnModal.innerHTML = '<i class="fas fa-sync-alt fa-spin mr-2"></i>Reenviando...';
            try {
                const functions = getFunctions();
                const resendEmail = httpsCallable(functions, 'resendEmail');
                const result = await resendEmail({ saleId: currentOpenSaleId });
                alert(result.data.message);
                // Reload email logs after sending
                await loadEmailLogs(currentOpenSaleId);
            } catch (error) {
                console.error('Erro ao reenviar email:', error);
                alert(`Erro: ${error.message}`);
            } finally {
                resendEmailBtnModal.disabled = false;
                resendEmailBtnModal.innerHTML = originalContent;
            }
        }
    });

    const deleteSaleLog = async (saleId) => {
        const currentUser = await getCurrentUser();
        if (!currentUser || (!currentUser.isAdmin && !currentUser.isStore)) {
            alert('Você não tem permissão para executar esta ação.');
            return;
        }

        try {
            await deleteDoc(doc(db, 'inscricoesFaixaPreta', saleId));
            alert('Log de venda excluído com sucesso!');
            closeModal();
            fetchSales(); // Refresh the list
        } catch (error) {
            console.error('Error deleting sale log:', error);
            alert('Erro ao excluir o log de venda.');
        }
    };

    if (closeModalBtn) closeModalBtn.addEventListener('click', closeModal);
    if (modalContent) {
        modalContent.addEventListener('click', (e) => {
            const linkedBtn = e.target.closest('[data-open-linked-sale-id]');
            if (linkedBtn && linkedBtn.dataset.openLinkedSaleId) {
                openModalWithSaleDetails(linkedBtn.dataset.openLinkedSaleId);
            }
        });
    }
    if (modal) modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            closeModal();
        }
    });

    // --- Transferência de Sessão e Cadeira (Lógica Completa) ---
    const closeTransferSeatDialog = () => {
        if (!transferSeatDialog) return;
        if (typeof transferSeatDialog.close === 'function') {
            transferSeatDialog.close();
        } else {
            transferSeatDialog.removeAttribute('open');
        }
        currentTransferSale = null;
        currentTransferProduct = null;
        currentTransferSelectedSeatId = null;
        currentTransferTargetSession = null;
        currentTransferReservedSeats = {};
    };

    if (closeTransferSeatBtn) closeTransferSeatBtn.addEventListener('click', closeTransferSeatDialog);
    if (cancelTransferSeatBtn) cancelTransferSeatBtn.addEventListener('click', closeTransferSeatDialog);

    const openTransferSeatDialog = async (sale) => {
        if (!transferSeatDialog) return;
        currentTransferSale = sale;
        currentTransferSelectedSeatId = null;
        currentTransferTargetSession = null;
        currentTransferReservedSeats = {};

        // 1. Preenche dados do aluno e assento atual
        if (transferModalStudentName) transferModalStudentName.textContent = sale.userName || sale.payerName || 'Aluno';
        if (transferModalStudentEmail) transferModalStudentEmail.textContent = sale.userEmail || 'Email não informado';
        if (transferModalProductName) transferModalProductName.textContent = sale.productName || 'Ingresso / Espetáculo';

        const currSeat = sale.seatId || (Array.isArray(sale.selectedSeats) ? sale.selectedSeats.join(', ') : 'N/A');
        const currSess = sale.sessionLabel || sale.sessionId || 'Sessão Padrão';
        if (transferModalCurrentInfo) {
            transferModalCurrentInfo.innerHTML = `Sessão: <strong>${currSess}</strong> | Cadeira: <span class="px-2 py-0.5 bg-amber-200 dark:bg-amber-900/60 rounded text-amber-900 dark:text-amber-200 font-black">${currSeat}</span>`;
        }

        if (transferSelectedSeatLabel) {
            transferSelectedSeatLabel.textContent = 'Nenhuma cadeira selecionada';
        }
        if (confirmTransferSeatBtn) {
            confirmTransferSeatBtn.disabled = true;
        }

        // 2. Abre o <dialog> nativamente
        if (typeof transferSeatDialog.showModal === 'function') {
            transferSeatDialog.showModal();
        } else {
            transferSeatDialog.setAttribute('open', '');
        }

        // 3. Busca o produto completo para obter configurações do mapa e sessões
        try {
            if (transferTargetSessionSelect) {
                transferTargetSessionSelect.innerHTML = '<option value="">Carregando produto e sessões...</option>';
            }
            if (transferSeatGridContainer) {
                transferSeatGridContainer.innerHTML = '<div class="p-6 text-center text-xs text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando configurações de assentos...</div>';
            }

            const pRef = doc(db, 'products', sale.productId);
            const pSnap = await getDoc(pRef);
            if (!pSnap.exists()) {
                alert('Produto vinculado à venda não foi encontrado.');
                closeTransferSeatDialog();
                return;
            }

            currentTransferProduct = { id: pSnap.id, ...pSnap.data() };

            // Extrai sessões do produto
            let sessions = [];
            if (currentTransferProduct.hasLocations && Array.isArray(currentTransferProduct.locations)) {
                // Se o produto tiver múltiplos locais, busca as sessões de cada local mapeando suas respectivas configs de mapa
                currentTransferProduct.locations.forEach(loc => {
                    const locSessions = loc.sessions || [];
                    const locConfig = loc.seatMapConfig || currentTransferProduct.seatMapConfig || {};
                    locSessions.forEach(s => {
                        sessions.push({
                            ...s,
                            locationId: loc.id,
                            locationName: loc.name,
                            locationSeatMapConfig: locConfig,
                            id: s.id || `${loc.name}_${s.name}`,
                            label: `${loc.name ? `[${loc.name}] ` : ''}${s.name || 'Sessão'} ${s.date ? `(${s.date} ${s.time || ''})` : (s.time || '')}`.trim()
                        });
                    });
                });
            }

            if (sessions.length === 0 && Array.isArray(currentTransferProduct.eventSessions)) {
                sessions = currentTransferProduct.eventSessions.map(s => ({
                    ...s,
                    locationSeatMapConfig: currentTransferProduct.seatMapConfig,
                    label: `${s.name || 'Sessão'} ${s.date ? `(${s.date} ${s.time || ''})` : (s.time || '')}`.trim()
                }));
            }

            if (sessions.length === 0 && Array.isArray(currentTransferProduct.sessions)) {
                sessions = currentTransferProduct.sessions.map(s => ({
                    ...s,
                    locationSeatMapConfig: currentTransferProduct.seatMapConfig,
                    label: `${s.name || 'Sessão'} ${s.date ? `(${s.date} ${s.time || ''})` : (s.time || '')}`.trim()
                }));
            }

            if (sessions.length === 0) {
                sessions = [{ id: 'default', name: 'Sessão Única / Padrão', label: 'Sessão Única / Padrão', locationSeatMapConfig: currentTransferProduct.seatMapConfig }];
            }

            // Popula o select de sessões de destino
            if (transferTargetSessionSelect) {
                transferTargetSessionSelect.innerHTML = sessions.map(sess => {
                    const isCurrent = (sess.id === sale.sessionId) || (sess.label === sale.sessionLabel);
                    return `<option value="${sess.id}" ${isCurrent ? 'selected' : ''}>${sess.label}${isCurrent ? ' (Sessão Atual)' : ''}</option>`;
                }).join('');

                transferTargetSessionSelect.onchange = () => {
                    const selectedId = transferTargetSessionSelect.value;
                    currentTransferTargetSession = sessions.find(s => s.id === selectedId) || { id: selectedId, label: selectedId };
                    currentTransferSelectedSeatId = null;
                    if (transferSelectedSeatLabel) transferSelectedSeatLabel.textContent = 'Nenhuma cadeira selecionada';
                    if (confirmTransferSeatBtn) confirmTransferSeatBtn.disabled = true;
                    loadTransferTargetSeatMap(currentTransferProduct, currentTransferTargetSession.id);
                };

                const initialSessId = transferTargetSessionSelect.value;
                currentTransferTargetSession = sessions.find(s => s.id === initialSessId) || sessions[0];
                await loadTransferTargetSeatMap(currentTransferProduct, currentTransferTargetSession.id);
            }

        } catch (err) {
            console.error('Erro ao carregar produto para transferência:', err);
            alert('Erro ao carregar dados do mapa de assentos: ' + (err.message || err));
            closeTransferSeatDialog();
        }
    };

    const loadTransferTargetSeatMap = async (product, sessionId) => {
        if (!transferSeatGridContainer) return;
        transferSeatGridContainer.innerHTML = '<div class="p-6 text-center text-xs text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando mapa da sessão...</div>';

        try {
            const docId = `${product.id}_${sessionId || 'default'}`;
            const snap = await getDoc(doc(db, 'productSeatReservations', docId));
            currentTransferReservedSeats = snap.exists() ? (snap.data().seats || {}) : {};

            renderTransferSeatGrid(product, sessionId);
        } catch (e) {
            console.error('Erro ao carregar reservas da sessão:', e);
            transferSeatGridContainer.innerHTML = '<div class="p-6 text-center text-xs text-red-500">Erro ao carregar assentos reservados desta sessão.</div>';
        }
    };

    const renderTransferSeatGrid = (product, sessionId) => {
        if (!transferSeatGridContainer) return;
        transferSeatGridContainer.innerHTML = '';

        const activeConfig = (currentTransferTargetSession && currentTransferTargetSession.locationSeatMapConfig)
            ? currentTransferTargetSession.locationSeatMapConfig
            : (product.seatMapConfig || {});

        const layoutType = activeConfig.layoutType || 'theater';
        const rows = Math.min(26, Math.max(1, parseInt(activeConfig.rows || 8, 10)));
        const cols = Math.min(50, Math.max(1, parseInt(activeConfig.cols || activeConfig.seatsPerRow || 16, 10)));
        const disabledSeatsSet = new Set(activeConfig.disabledSeats || []);
        const stageLabel = (activeConfig.stageLabel || 'PALCO / TATAME').toUpperCase();

        const createTransferSeatBtn = (seatId, c, sectorName) => {
            const reservation = currentTransferReservedSeats[seatId];
            const isDisabled = disabledSeatsSet.has(seatId) || (reservation && (reservation.status === 'disabled' || reservation.status === 'blocked_admin'));
            
            // Se for a mesma cadeira do aluno na sessão de origem, consideramos que ela ficará livre
            const isCurrentSaleSeat = (currentTransferSale && currentTransferSale.seatId === seatId && currentTransferSale.sessionId === sessionId);
            const isBooked = !isCurrentSaleSeat && reservation && (reservation.status === 'booked' || (reservation.status === 'locked' && reservation.lockedUntil > Date.now()));
            const isSelected = (currentTransferSelectedSeatId === seatId);

            const seatBtn = document.createElement('button');
            seatBtn.type = 'button';
            seatBtn.dataset.seatId = seatId;

            let btnClass = 'w-7 h-7 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center text-[10px] sm:text-xs font-bold transition-all ';

            if (isSelected) {
                btnClass += 'bg-amber-400 text-black border-2 border-amber-500 font-black shadow-lg scale-110 ring-2 ring-amber-400/50';
                seatBtn.title = `Cadeira ${seatId}${sectorName ? ` (${sectorName})` : ''} - Selecionada para transferência`;
            } else if (isCurrentSaleSeat) {
                btnClass += 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 border border-blue-400 font-black cursor-pointer';
                seatBtn.title = `Cadeira ${seatId}${sectorName ? ` (${sectorName})` : ''} - Assento atual deste aluno`;
            } else if (isBooked) {
                btnClass += 'bg-red-500/10 text-red-500 border border-red-500/30 cursor-not-allowed opacity-60';
                seatBtn.disabled = true;
                seatBtn.title = `Cadeira ${seatId}${sectorName ? ` (${sectorName})` : ''} - Já ocupada por: ${reservation.buyerName || 'Outro cliente'}`;
            } else if (isDisabled) {
                btnClass += 'bg-gray-100 dark:bg-gray-800 text-gray-300 dark:text-gray-600 border border-dashed border-gray-200 dark:border-gray-800 cursor-not-allowed opacity-30';
                seatBtn.disabled = true;
                seatBtn.title = `Cadeira ${seatId}${sectorName ? ` (${sectorName})` : ''} - Desativada / Corredor`;
            } else {
                btnClass += 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border border-gray-200 dark:border-gray-700 hover:border-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/20 cursor-pointer shadow-sm';
                seatBtn.title = `Cadeira ${seatId}${sectorName ? ` (${sectorName})` : ''} - Disponível para escolha`;
            }

            seatBtn.className = btnClass;
            seatBtn.innerHTML = `<span>${c}</span>`;

            if (!isBooked && !isDisabled) {
                seatBtn.addEventListener('click', () => {
                    currentTransferSelectedSeatId = seatId;
                    if (transferSelectedSeatLabel) {
                        const sessName = currentTransferTargetSession?.label || currentTransferTargetSession?.name || 'Sessão Selecionada';
                        transferSelectedSeatLabel.innerHTML = `<span class="text-amber-600 dark:text-amber-400 font-black">${seatId}</span> na sessão <span class="font-bold text-gray-900 dark:text-white">${sessName}</span>`;
                    }
                    if (confirmTransferSeatBtn) confirmTransferSeatBtn.disabled = false;
                    renderTransferSeatGrid(product, sessionId);
                });
            }

            return seatBtn;
        };

        if (layoutType === 'arena_4_sides' || layoutType === 'arena_u_shape') {
            const isUShape = (layoutType === 'arena_u_shape');
            const topRows = isUShape ? 0 : Math.min(Math.max(1, parseInt(activeConfig.topRows || 2, 10) || 2), Math.max(1, Math.floor((rows - 1) / 2)));
            const bottomRows = Math.min(Math.max(1, parseInt(activeConfig.bottomRows || activeConfig.topRows || 2, 10) || 2), Math.max(1, isUShape ? rows - 1 : Math.floor((rows - 1) / 2)));
            const sideCols = Math.min(Math.max(1, parseInt(activeConfig.sideCols || 4, 10) || 4), Math.max(1, Math.floor((cols - 2) / 2)));

            const arenaWrapper = document.createElement('div');
            arenaWrapper.className = 'flex flex-col items-center gap-4 p-2 w-full';

            // 1. Setor Superior (Norte) - Se não for em U
            if (!isUShape && topRows > 0) {
                const topSectorDiv = document.createElement('div');
                topSectorDiv.className = 'flex flex-col items-center';
                topSectorDiv.innerHTML = `
                    <div class="px-2.5 py-0.5 mb-1.5 bg-indigo-500/10 border border-indigo-500/30 rounded-lg text-[10px] font-black text-indigo-500 dark:text-indigo-400 uppercase tracking-wider flex items-center gap-1">
                        <i class="fas fa-arrow-up text-[8px]"></i> Setor Superior / Norte
                    </div>
                `;
                const topRowsDiv = document.createElement('div');
                topRowsDiv.className = 'space-y-1';
                for (let r = 0; r < topRows; r++) {
                    const rowLetter = String.fromCharCode(65 + r);
                    const rDiv = document.createElement('div');
                    rDiv.className = 'flex items-center gap-1 justify-center';

                    const lblLeft = document.createElement('span');
                    lblLeft.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                    lblLeft.textContent = rowLetter;
                    rDiv.appendChild(lblLeft);

                    for (let c = 1; c <= cols; c++) {
                        const seatId = `${rowLetter}-${c}`;
                        rDiv.appendChild(createTransferSeatBtn(seatId, c, 'Setor Superior'));
                    }

                    const lblRight = document.createElement('span');
                    lblRight.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                    lblRight.textContent = rowLetter;
                    rDiv.appendChild(lblRight);

                    topRowsDiv.appendChild(rDiv);
                }
                topSectorDiv.appendChild(topRowsDiv);
                arenaWrapper.appendChild(topSectorDiv);
            }

            // 2. Miolo: Setor Oeste + Tatame Central + Setor Leste
            const midRowDiv = document.createElement('div');
            midRowDiv.className = 'flex flex-row items-stretch justify-center gap-3 sm:gap-5 w-full';

            // 2a. Setor Oeste (Esquerda)
            const leftSectorDiv = document.createElement('div');
            leftSectorDiv.className = 'flex flex-col items-center';
            leftSectorDiv.innerHTML = `
                <div class="px-2 py-0.5 mb-1.5 bg-amber-500/10 border border-amber-500/30 rounded-lg text-[10px] font-black text-amber-600 dark:text-amber-400 uppercase tracking-wider flex items-center gap-1 shadow-sm">
                    <i class="fas fa-arrow-left text-[8px]"></i> Setor Oeste (Lateral)
                </div>
            `;
            const leftRowsDiv = document.createElement('div');
            leftRowsDiv.className = 'space-y-1';
            for (let r = topRows; r < rows - bottomRows; r++) {
                const rowLetter = String.fromCharCode(65 + r);
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1 justify-end';

                const lbl = document.createElement('span');
                lbl.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lbl.textContent = rowLetter;
                rDiv.appendChild(lbl);

                for (let c = 1; c <= sideCols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createTransferSeatBtn(seatId, c, 'Setor Oeste'));
                }
                leftRowsDiv.appendChild(rDiv);
            }
            leftSectorDiv.appendChild(leftRowsDiv);
            midRowDiv.appendChild(leftSectorDiv);

            // 2b. Tatame Central
            const arenaCenterTatame = document.createElement('div');
            arenaCenterTatame.className = 'flex-1 self-stretch min-w-[140px] sm:min-w-[200px] max-w-sm flex flex-col items-center justify-center p-4 bg-gradient-to-b from-amber-500/15 via-yellow-500/10 to-amber-500/15 border-2 border-dashed border-amber-500/60 rounded-3xl shadow-inner text-center select-none relative';
            arenaCenterTatame.innerHTML = `
                <span class="font-black text-xs sm:text-sm text-amber-600 dark:text-amber-300 tracking-widest uppercase">
                    ${stageLabel}
                </span>
            `;
            midRowDiv.appendChild(arenaCenterTatame);

            // 2c. Setor Leste (Direita)
            const rightSectorDiv = document.createElement('div');
            rightSectorDiv.className = 'flex flex-col items-center';
            rightSectorDiv.innerHTML = `
                <div class="px-2 py-0.5 mb-1.5 bg-blue-500/10 border border-blue-500/30 rounded-lg text-[10px] font-black text-blue-600 dark:text-blue-400 uppercase tracking-wider flex items-center gap-1 shadow-sm">
                    Setor Leste (Lateral) <i class="fas fa-arrow-right text-[8px]"></i>
                </div>
            `;
            const rightRowsDiv = document.createElement('div');
            rightRowsDiv.className = 'space-y-1';
            for (let r = topRows; r < rows - bottomRows; r++) {
                const rowLetter = String.fromCharCode(65 + r);
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1 justify-start';

                for (let c = cols - sideCols + 1; c <= cols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createTransferSeatBtn(seatId, c, 'Setor Leste'));
                }

                const lbl = document.createElement('span');
                lbl.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lbl.textContent = rowLetter;
                rDiv.appendChild(lbl);

                rightRowsDiv.appendChild(rDiv);
            }
            rightSectorDiv.appendChild(rightRowsDiv);
            midRowDiv.appendChild(rightSectorDiv);

            arenaWrapper.appendChild(midRowDiv);

            // 3. Setor Inferior (Sul)
            const bottomSectorDiv = document.createElement('div');
            bottomSectorDiv.className = 'flex flex-col items-center';
            bottomSectorDiv.innerHTML = `
                <div class="px-2.5 py-0.5 mb-1.5 bg-emerald-500/10 border border-emerald-500/30 rounded-lg text-[10px] font-black text-emerald-600 dark:text-emerald-400 uppercase tracking-wider flex items-center gap-1 shadow-sm">
                    <i class="fas fa-arrow-down text-[8px]"></i> Setor Sul (Frontal)
                </div>
            `;
            const bottomRowsDiv = document.createElement('div');
            bottomRowsDiv.className = 'space-y-1';
            for (let r = rows - bottomRows; r < rows; r++) {
                const rowLetter = String.fromCharCode(65 + r);
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1 justify-center';

                const lblLeft = document.createElement('span');
                lblLeft.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lblLeft.textContent = rowLetter;
                rDiv.appendChild(lblLeft);

                for (let c = 1; c <= cols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createTransferSeatBtn(seatId, c, 'Setor Sul'));
                }

                const lblRight = document.createElement('span');
                lblRight.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lblRight.textContent = rowLetter;
                rDiv.appendChild(lblRight);

                bottomRowsDiv.appendChild(rDiv);
            }
            bottomSectorDiv.appendChild(bottomRowsDiv);
            arenaWrapper.appendChild(bottomSectorDiv);

            transferSeatGridContainer.appendChild(arenaWrapper);

        } else {
            // Layout Teatro / Convencional (ex: Florianópolis)
            const wrapper = document.createElement('div');
            wrapper.className = 'flex flex-col items-center gap-3 w-full';

            const stageDiv = document.createElement('div');
            stageDiv.className = 'py-1.5 px-6 bg-amber-500/10 border border-dashed border-amber-500/30 text-amber-600 dark:text-amber-400 text-[10px] font-black uppercase tracking-widest rounded-xl text-center max-w-xs';
            stageDiv.textContent = stageLabel;
            wrapper.appendChild(stageDiv);

            const rowsContainer = document.createElement('div');
            rowsContainer.className = 'space-y-1.5 p-2';

            for (let r = 0; r < rows; r++) {
                const rowLetter = String.fromCharCode(65 + r);
                const rDiv = document.createElement('div');
                rDiv.className = 'flex items-center gap-1.5 justify-center';

                const lblLeft = document.createElement('span');
                lblLeft.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lblLeft.textContent = rowLetter;
                rDiv.appendChild(lblLeft);

                for (let c = 1; c <= cols; c++) {
                    const seatId = `${rowLetter}-${c}`;
                    rDiv.appendChild(createTransferSeatBtn(seatId, c, ''));
                }

                const lblRight = document.createElement('span');
                lblRight.className = 'w-5 text-center text-xs font-black text-gray-400 select-none';
                lblRight.textContent = rowLetter;
                rDiv.appendChild(lblRight);

                rowsContainer.appendChild(rDiv);
            }

            wrapper.appendChild(rowsContainer);
            transferSeatGridContainer.appendChild(wrapper);
        }
    };

    if (confirmTransferSeatBtn) {
        confirmTransferSeatBtn.addEventListener('click', async () => {
            if (!currentTransferSale || !currentTransferProduct || !currentTransferSelectedSeatId || !currentTransferTargetSession) {
                alert('Selecione uma cadeira disponível no mapa para transferir.');
                return;
            }

            const oldSessionId = currentTransferSale.sessionId || 'default';
            const oldSeatId = currentTransferSale.seatId;
            const newSessionId = currentTransferTargetSession.id;
            const newSessionLabel = currentTransferTargetSession.label || currentTransferTargetSession.name || 'Sessão';
            const newSeatId = currentTransferSelectedSeatId;
            const saleId = currentTransferSale.id;

            if (oldSessionId === newSessionId && oldSeatId === newSeatId) {
                alert('A cadeira e sessão selecionadas são as mesmas da venda atual.');
                return;
            }

            const confirmMsg = `Confirmar transferência do ingresso?\n\n` +
                `Aluno: ${currentTransferSale.userName || currentTransferSale.payerName}\n` +
                `DE: Sessão ${currentTransferSale.sessionLabel || oldSessionId} (Cadeira ${oldSeatId})\n` +
                `PARA: ${newSessionLabel} (Cadeira ${newSeatId})\n\n` +
                `A cadeira antiga será liberada imediatamente no mapa.`;

            if (!confirm(confirmMsg)) return;

            confirmTransferSeatBtn.disabled = true;
            const originalBtnHtml = confirmTransferSeatBtn.innerHTML;
            confirmTransferSeatBtn.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>Transferindo...';

            try {
                // 1. Libera o assento antigo na coleção productSeatReservations da sessão de origem
                if (oldSeatId) {
                    const oldDocId = `${currentTransferProduct.id}_${oldSessionId}`;
                    const oldDocRef = doc(db, 'productSeatReservations', oldDocId);
                    const oldSnap = await getDoc(oldDocRef);
                    if (oldSnap.exists()) {
                        const oldSeats = oldSnap.data().seats || {};
                        delete oldSeats[oldSeatId];
                        await updateDoc(oldDocRef, { seats: oldSeats });
                    }
                }

                // 2. Reserva o novo assento na coleção productSeatReservations da nova sessão
                const newDocId = `${currentTransferProduct.id}_${newSessionId}`;
                const newDocRef = doc(db, 'productSeatReservations', newDocId);
                const newSnap = await getDoc(newDocRef);
                const newSeats = newSnap.exists() ? (newSnap.data().seats || {}) : {};

                newSeats[newSeatId] = {
                    status: 'booked',
                    buyerName: currentTransferSale.userName || currentTransferSale.payerName || 'Cliente Kihap',
                    buyerEmail: currentTransferSale.userEmail || null,
                    buyerPhone: currentTransferSale.userPhone || null,
                    saleId: saleId,
                    bookedAt: Date.now(),
                    transferredAt: Date.now(),
                    previousSeat: oldSeatId || null,
                    previousSession: oldSessionId || null
                };

                await setDoc(newDocRef, {
                    productId: currentTransferProduct.id,
                    sessionId: newSessionId,
                    seats: newSeats,
                    lastUpdated: serverTimestamp()
                }, { merge: true });

                // 3. Atualiza o documento da venda em inscricoesFaixaPreta
                const saleRef = doc(db, 'inscricoesFaixaPreta', saleId);
                const existingHistory = Array.isArray(currentTransferSale.transferHistory) ? [...currentTransferSale.transferHistory] : [];
                existingHistory.push({
                    transferredAt: new Date().toISOString(),
                    fromSession: oldSessionId,
                    fromSessionLabel: currentTransferSale.sessionLabel || null,
                    fromSeat: oldSeatId || null,
                    toSession: newSessionId,
                    toSessionLabel: newSessionLabel,
                    toSeat: newSeatId
                });

                const updateSaleData = {
                    sessionId: newSessionId,
                    sessionLabel: newSessionLabel,
                    seatId: newSeatId,
                    selectedSeats: [newSeatId],
                    lastModifiedAt: serverTimestamp(),
                    transferHistory: existingHistory
                };

                if (currentTransferTargetSession.locationId) {
                    updateSaleData.locationId = currentTransferTargetSession.locationId;
                }
                if (currentTransferTargetSession.locationName) {
                    updateSaleData.locationName = currentTransferTargetSession.locationName;
                }

                await updateDoc(saleRef, updateSaleData);

                // Atualiza o objeto da venda em memória
                currentTransferSale.sessionId = newSessionId;
                currentTransferSale.sessionLabel = newSessionLabel;
                currentTransferSale.seatId = newSeatId;
                currentTransferSale.selectedSeats = [newSeatId];
                currentTransferSale.transferHistory = existingHistory;
                if (currentTransferTargetSession.locationId) currentTransferSale.locationId = currentTransferTargetSession.locationId;
                if (currentTransferTargetSession.locationName) currentTransferSale.locationName = currentTransferTargetSession.locationName;

                // 4. Reenvia email com o novo ingresso se marcado
                let emailSentOk = false;
                if (transferAutoResendEmail && transferAutoResendEmail.checked) {
                    try {
                        const functions = getFunctions();
                        const resendEmail = httpsCallable(functions, 'resendEmail');
                        await resendEmail({ saleId: saleId });
                        emailSentOk = true;
                    } catch (mailErr) {
                        console.warn('Erro ao disparar reenvio de e-mail automático pós-transferência:', mailErr);
                    }
                }

                alert(`Transferência concluída com sucesso!\n\n` +
                    `Nova Sessão: ${newSessionLabel}\n` +
                    `Nova Cadeira: ${newSeatId}` +
                    (emailSentOk ? '\n\nO ingresso atualizado foi reenviado para o e-mail do aluno.' : ''));

                closeTransferSeatDialog();

                // Recarrega detalhes no modal de venda e na listagem
                await openModalWithSaleDetails(saleId);
                await fetchSales(false);

            } catch (err) {
                console.error('Erro na transferência:', err);
                alert('Erro ao transferir assento: ' + (err.message || err));
            } finally {
                confirmTransferSeatBtn.disabled = false;
                confirmTransferSeatBtn.innerHTML = originalBtnHtml;
            }
        });
    }

    const populateFilters = () => {
        // Populate units
        const units = [...new Set(allSales.map(sale => sale.userUnit).filter(Boolean))];
        unitFilter.innerHTML = '<option value="">Todas as Unidades</option>';
        units.sort().forEach(unit => {
            const option = document.createElement('option');
            option.value = unit;
            option.textContent = unit.charAt(0).toUpperCase() + unit.slice(1).replace('-', ' ');
            unitFilter.appendChild(option);
        });

        // Populate products
        productFilter.innerHTML = '<option value="">Todos os Produtos</option>';
        const matriculaOpt = document.createElement('option');
        matriculaOpt.value = 'matricula-online';
        matriculaOpt.textContent = '🎓 Matrículas Online';
        productFilter.appendChild(matriculaOpt);

        allProducts.forEach(product => {
            const option = document.createElement('option');
            option.value = product.id;
            option.textContent = product.name;
            productFilter.appendChild(option);
        });
    };

    // --- Initial Load ---
    const initialLoad = async () => {
        // 1. Critical path for Sales Log view (default tab)
        await fetchSales(false);   // Fetch recent sales (fast initial window)
        await fetchProducts();     // Fetch products to populate filters
        populateFilters();        // Populate filters with units and products
        applyFilters();

        // 2. Secondary non-blocking data (deferred so page is immediately responsive)
        setTimeout(async () => {
            await Promise.all([fetchMpAccounts(), fetchCieloAccounts(), fetchFiscalAccounts()]);
            populateEventFilter();
            populateBIFilters();
        }, 150);
    };

    // --- Events Tab Logic (Upgraded) ---
    const isExtraTicketEventProduct = (product) => Boolean(
        product && product.hasSeatMap && (
            product.hasExtraTicketPrice ||
            (product.extraTicketPrice || 0) > 0 ||
            (product.hasLocations && Array.isArray(product.locations) && product.locations.some(l => l && (l.extraTicketPrice || 0) > 0))
        )
    );

    const isEventExtraSeatRecord = (sub, product) => {
        if (!sub) return false;
        if (sub.isExtraTicket === true || sub.isMultiSessionFree === true) return true;
        if (sub.isMainParticipant === true || sub.isExtraTicket === false) return false;

        const variantName = String((sub.priceData && sub.priceData.variantName) || sub.variationName || sub.chosenVariant || '').toLowerCase();
        const prodName = String(sub.productName || '').toLowerCase();
        if (
            variantName.includes('cadeira extra') ||
            variantName.includes('ingresso acompanhante') ||
            variantName.includes('ingresso adicional') ||
            variantName.includes('cadeira multi-sess') ||
            prodName.includes('cadeiras extras')
        ) {
            return true;
        }

        if (isExtraTicketEventProduct(product)) {
            const hasDirectSeat = Boolean(sub.seatId && String(sub.seatId).trim());
            const hasStudentGradInfo = Boolean(
                (sub.userGraduacao && String(sub.userGraduacao).trim()) ||
                (sub.userPrograma && String(sub.userPrograma).trim()) ||
                (sub.userAge && String(sub.userAge).trim()) ||
                (sub.userSize && String(sub.userSize).trim()) ||
                (sub.userProfessor && String(sub.userProfessor).trim())
            );
            if (hasDirectSeat && !hasStudentGradInfo) return true;
        }
        return false;
    };

    const normalizeEventUnitKey = (rawUnit) => {
        const trimmed = String(rawUnit || '').trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed || lower === 'n/a' || lower === 'null' || lower === 'undefined') {
            return '__NO_UNIT__';
        }
        return trimmed
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[-_]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    };

    const formatEventUnitLabel = (rawUnit) => {
        const trimmed = String(rawUnit || '').trim();
        if (normalizeEventUnitKey(trimmed) === '__NO_UNIT__') return 'Sem unidade';
        if (/[A-ZÀ-Ý]/.test(trimmed) && !trimmed.includes('-')) return trimmed;
        return trimmed
            .replace(/[-_]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .split(' ')
            .map(w => (w.length > 0 ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : ''))
            .join(' ');
    };

    const getEventSeatLabel = (sub, product = currentSelectedEventProduct) => {
        if (!sub) return '';
        if (isExtraTicketEventProduct(product) && !isEventExtraSeatRecord(sub, product)) {
            return (sub.seatId && String(sub.seatId).trim()) ? String(sub.seatId).trim() : '';
        }
        if (sub.seatId && String(sub.seatId).trim()) return String(sub.seatId).trim();
        if (Array.isArray(sub.selectedSeats) && sub.selectedSeats.length > 0) {
            return sub.selectedSeats.filter(Boolean).join(', ');
        }
        if (Array.isArray(sub.seats) && sub.seats.length > 0) {
            return sub.seats.filter(Boolean).join(', ');
        }
        return '';
    };

    const getEventSessionLabel = (sub) => {
        if (!sub) return '';
        return sub.sessionLabel || sub.sessionName || '';
    };

    const UNIT_CITY_FALLBACK = {
        centro: 'Florianópolis',
        'santa monica': 'Florianópolis',
        coqueiros: 'Florianópolis',
        florianopolis: 'Florianópolis',
        'asa sul': 'Brasília',
        'lago sul': 'Brasília',
        sudoeste: 'Brasília',
        'jardim botanico': 'Brasília',
        noroeste: 'Brasília',
        'aguas claras': 'Brasília',
        brasilia: 'Brasília',
        'pontos de ensino': 'Brasília',
        dourados: 'Dourados'
    };

    const findMatchingProductLocation = (sub, product = currentSelectedEventProduct) => {
        if (!sub || !product || !Array.isArray(product.locations)) return null;
        if (sub.locationId) {
            const byId = product.locations.find(loc => loc && loc.id === sub.locationId);
            if (byId) return byId;
        }
        if (sub.sessionId) {
            const bySession = product.locations.find(
                loc => loc && Array.isArray(loc.sessions) && loc.sessions.some(s => s && s.id === sub.sessionId)
            );
            if (bySession) return bySession;
        }
        return null;
    };

    const resolveEventCity = (sub, product = currentSelectedEventProduct) => {
        if (!sub) return 'Sem Cidade';
        if (sub.locationName && String(sub.locationName).trim()) {
            return String(sub.locationName).trim();
        }
        const matchedLoc = findMatchingProductLocation(sub, product);
        if (matchedLoc && matchedLoc.name && String(matchedLoc.name).trim()) {
            return String(matchedLoc.name).trim();
        }
        const unitKey = normalizeEventUnitKey(sub.userUnit);
        if (UNIT_CITY_FALLBACK[unitKey]) {
            return UNIT_CITY_FALLBACK[unitKey];
        }
        return 'Sem Cidade';
    };

    const resolveEventVenue = (sub, product = currentSelectedEventProduct) => {
        if (!sub) return '';
        if (sub.locationVenue && String(sub.locationVenue).trim()) {
            return String(sub.locationVenue).trim();
        }
        const matchedLoc = findMatchingProductLocation(sub, product);
        return (matchedLoc && matchedLoc.venue) ? String(matchedLoc.venue).trim() : '';
    };

    const sanitizeExcelSheetName = (rawName, usedNames = new Set()) => {
        let base = String(rawName || 'Cidade')
            .replace(/[\\/?*[\]:]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim() || 'Cidade';
        base = base.slice(0, 31).trim();
        if (!usedNames.has(base)) {
            usedNames.add(base);
            return base;
        }
        let counter = 2;
        while (counter < 100) {
            const suffix = ` (${counter})`;
            const candidate = `${base.slice(0, 31 - suffix.length).trim()}${suffix}`;
            if (!usedNames.has(candidate)) {
                usedNames.add(candidate);
                return candidate;
            }
            counter++;
        }
        return base;
    };

    const formatBrlAmount = (cents) => {
        const val = Number(cents || 0) / 100;
        return val.toFixed(2).replace('.', ',');
    };

    const classifyLinkedEventRecords = (sale, candidates = [], product = null) => {
        if (!sale) return { linkedSeats: [], linkedRegistrations: [] };
        const normStr = (v) => String(v || '').trim().toLowerCase();
        const normDigits = (v) => String(v || '').replace(/\D/g, '');
        const saleEmail = normStr(sale.userEmail);
        const saleCpf = normDigits(sale.userCpf || sale.userCPF);

        const dedupMap = new Map();
        (Array.isArray(candidates) ? candidates : []).forEach((cand) => {
            if (!cand || !cand.id || cand.id === sale.id) return;
            if (sale.productId && cand.productId && cand.productId !== sale.productId) return;
            dedupMap.set(cand.id, cand);
        });

        const linkedSeats = [];
        const linkedRegistrations = [];

        dedupMap.forEach((cand) => {
            const sameOrder = Boolean(
                (sale.mercadoPagoPreferenceId && cand.mercadoPagoPreferenceId && String(sale.mercadoPagoPreferenceId) === String(cand.mercadoPagoPreferenceId)) ||
                (sale.mercadoPagoPaymentId && cand.mercadoPagoPaymentId && String(sale.mercadoPagoPaymentId) === String(cand.mercadoPagoPaymentId)) ||
                (sale.pagarmeOrderId && cand.pagarmeOrderId && String(sale.pagarmeOrderId) === String(cand.pagarmeOrderId)) ||
                (sale.cieloOrderNumber && cand.cieloOrderNumber && String(sale.cieloOrderNumber) === String(cand.cieloOrderNumber)) ||
                (sale.stripeSessionId && cand.stripeSessionId && String(sale.stripeSessionId) === String(cand.stripeSessionId))
            );

            const candStatus = normStr(cand.paymentStatus);
            const isVoidedStatus = ['cancelled', 'canceled', 'rejected', 'refunded', 'failed'].includes(candStatus);
            const candEmail = normStr(cand.userEmail);
            const candCpf = normDigits(cand.userCpf || cand.userCPF);
            const sameBuyer = !isVoidedStatus && Boolean(
                (sale.userId && cand.userId && String(sale.userId) === String(cand.userId)) ||
                (saleEmail && candEmail && saleEmail === candEmail) ||
                (saleCpf.length >= 11 && candCpf === saleCpf)
            );

            if (!sameOrder && !sameBuyer) return;

            const isSeat = isEventExtraSeatRecord(cand, product);
            const seatLabel = getEventSeatLabel(cand, product);
            const enriched = {
                ...cand,
                _linkType: sameOrder ? 'same_order' : 'same_buyer',
                _seatLabel: seatLabel,
                _sessionLabel: getEventSessionLabel(cand)
            };

            if (isSeat || seatLabel) {
                linkedSeats.push(enriched);
            } else {
                linkedRegistrations.push(enriched);
            }
        });

        const sortLinked = (a, b) => {
            if (a._linkType !== b._linkType) return a._linkType === 'same_order' ? -1 : 1;
            const aPaid = normStr(a.paymentStatus) === 'paid' ? 0 : 1;
            const bPaid = normStr(b.paymentStatus) === 'paid' ? 0 : 1;
            if (aPaid !== bPaid) return aPaid - bPaid;
            return String(a._seatLabel || a.userName || '').localeCompare(String(b._seatLabel || b.userName || ''), 'pt-BR');
        };

        linkedSeats.sort(sortLinked);
        linkedRegistrations.sort(sortLinked);
        return { linkedSeats, linkedRegistrations };
    };

    const renderEventUnitSummaryAndChips = () => {
        if (eventUnitFilterLabel) {
            if (selectedEventUnits.size === 0) {
                eventUnitFilterLabel.textContent = 'Todas';
            } else if (eventUnitsCatalog.length > 1 && selectedEventUnits.size === eventUnitsCatalog.length) {
                eventUnitFilterLabel.textContent = `Todas (${eventUnitsCatalog.length})`;
            } else if (selectedEventUnits.size === 1) {
                const onlyKey = Array.from(selectedEventUnits)[0];
                const match = eventUnitsCatalog.find(u => u.key === onlyKey);
                eventUnitFilterLabel.textContent = match ? match.label : onlyKey;
            } else {
                eventUnitFilterLabel.textContent = `${selectedEventUnits.size} unidades`;
            }
        }

        if (!eventSelectedUnitsChips) return;
        const showChips = selectedEventUnits.size > 0 && !(eventUnitsCatalog.length > 1 && selectedEventUnits.size === eventUnitsCatalog.length);
        if (!showChips) {
            eventSelectedUnitsChips.innerHTML = '';
            eventSelectedUnitsChips.classList.add('hidden');
            return;
        }

        eventSelectedUnitsChips.classList.remove('hidden');
        const labelSpan = document.createElement('span');
        labelSpan.className = 'text-[10px] font-bold uppercase tracking-widest text-gray-400 mr-1';
        labelSpan.textContent = 'Unidades filtradas:';

        const frag = document.createDocumentFragment();
        frag.appendChild(labelSpan);

        Array.from(selectedEventUnits).forEach((unitKey) => {
            const unitMeta = eventUnitsCatalog.find(u => u.key === unitKey);
            const chip = document.createElement('span');
            chip.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-primary/10 text-primary border border-primary/20';

            const txt = document.createElement('span');
            txt.textContent = unitMeta ? unitMeta.label : unitKey;

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'w-4 h-4 rounded-full hover:bg-primary/20 flex items-center justify-center text-[11px] leading-none transition-colors';
            removeBtn.setAttribute('aria-label', `Remover unidade ${txt.textContent}`);
            removeBtn.innerHTML = '&times;';
            removeBtn.addEventListener('click', () => {
                selectedEventUnits.delete(unitKey);
                renderEventUnitOptions();
                renderEventUnitSummaryAndChips();
                applyEventFilters();
            });

            chip.appendChild(txt);
            chip.appendChild(removeBtn);
            frag.appendChild(chip);
        });

        if (selectedEventUnits.size > 1) {
            const clearAllChipBtn = document.createElement('button');
            clearAllChipBtn.type = 'button';
            clearAllChipBtn.className = 'text-[11px] font-bold text-gray-500 dark:text-gray-400 hover:text-red-500 ml-1 underline';
            clearAllChipBtn.textContent = 'Limpar filtros';
            clearAllChipBtn.addEventListener('click', () => {
                selectedEventUnits.clear();
                renderEventUnitOptions();
                renderEventUnitSummaryAndChips();
                applyEventFilters();
            });
            frag.appendChild(clearAllChipBtn);
        }

        eventSelectedUnitsChips.innerHTML = '';
        eventSelectedUnitsChips.appendChild(frag);
    };

    const renderEventUnitOptions = () => {
        if (!eventUnitOptionsList) return;
        if (eventUnitsCatalog.length === 0) {
            eventUnitOptionsList.innerHTML = '<p class="text-xs text-gray-400 italic p-2 text-center">Nenhuma unidade encontrada</p>';
            return;
        }

        const searchQ = normalizeEventUnitKey(eventUnitSearchInput ? eventUnitSearchInput.value : '');
        const hasSearch = searchQ !== '__NO_UNIT__';
        const filteredUnits = hasSearch
            ? eventUnitsCatalog.filter(u => normalizeEventUnitKey(u.label).includes(searchQ))
            : eventUnitsCatalog;

        if (filteredUnits.length === 0) {
            eventUnitOptionsList.innerHTML = '<p class="text-xs text-gray-400 italic p-2 text-center">Nenhuma unidade corresponde à busca</p>';
            return;
        }

        const frag = document.createDocumentFragment();
        filteredUnits.forEach((unit) => {
            const labelEl = document.createElement('label');
            labelEl.className = 'flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800/70 cursor-pointer transition-colors text-xs';

            const leftDiv = document.createElement('div');
            leftDiv.className = 'flex items-center gap-2 min-w-0';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = unit.key;
            cb.checked = selectedEventUnits.has(unit.key);
            cb.className = 'rounded border-gray-300 dark:border-gray-600 text-primary focus:ring-primary/30 shrink-0';
            cb.addEventListener('change', () => {
                if (cb.checked) {
                    selectedEventUnits.add(unit.key);
                } else {
                    selectedEventUnits.delete(unit.key);
                }
                renderEventUnitSummaryAndChips();
                applyEventFilters();
            });

            const nameSpan = document.createElement('span');
            nameSpan.className = 'font-medium text-gray-800 dark:text-gray-200 truncate';
            nameSpan.textContent = unit.label;

            leftDiv.appendChild(cb);
            leftDiv.appendChild(nameSpan);

            const countSpan = document.createElement('span');
            countSpan.className = 'text-[10px] font-bold text-gray-400 shrink-0 tabular-nums';
            countSpan.textContent = unit.seatCount > 0
                ? `${unit.regCount} inscr · ${unit.seatCount} ass`
                : `${unit.totalCount}`;

            labelEl.appendChild(leftDiv);
            labelEl.appendChild(countSpan);
            frag.appendChild(labelEl);
        });

        eventUnitOptionsList.innerHTML = '';
        eventUnitOptionsList.appendChild(frag);
    };

    const updateEventRecordTypeUI = () => {
        eventTypeTabButtons.forEach((btn) => {
            const type = btn.dataset.eventType;
            const isActive = type === currentEventRecordType;
            if (isActive) {
                const activeBg = type === 'seats'
                    ? 'bg-amber-500 text-black shadow-sm'
                    : (type === 'all' ? 'bg-gray-900 dark:bg-white text-white dark:text-black shadow-sm' : 'bg-blue-600 text-white shadow-sm');
                btn.className = `event-type-tab-btn px-3.5 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 ${activeBg}`;
            } else {
                btn.className = 'event-type-tab-btn px-3.5 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700';
            }
        });

        if (kpiCardRegistrations) {
            const activeReg = currentEventRecordType === 'registrations';
            kpiCardRegistrations.classList.toggle('border-2', activeReg);
            kpiCardRegistrations.classList.toggle('border-blue-500/50', activeReg);
            kpiCardRegistrations.classList.toggle('border', !activeReg);
            kpiCardRegistrations.classList.toggle('border-gray-200', !activeReg);
            kpiCardRegistrations.classList.toggle('dark:border-gray-800', !activeReg);
        }
        if (kpiCardSeats) {
            const activeSeat = currentEventRecordType === 'seats';
            kpiCardSeats.classList.toggle('border-2', activeSeat);
            kpiCardSeats.classList.toggle('border-amber-500/50', activeSeat);
            kpiCardSeats.classList.toggle('border', !activeSeat);
            kpiCardSeats.classList.toggle('border-gray-200', !activeSeat);
            kpiCardSeats.classList.toggle('dark:border-gray-800', !activeSeat);
        }
    };

    const setEventRecordType = (type) => {
        if (!['registrations', 'seats', 'all'].includes(type)) return;
        currentEventRecordType = type;
        updateEventRecordTypeUI();
        applyEventFilters();
    };

    const fetchEventSubscribers = async () => {
        const selectedProductId = eventProductFilter.value;
        currentSelectedEventProduct = allProducts.find(p => p.id === selectedProductId) || null;
        selectedEventUnits.clear();
        eventUnitsCatalog = [];
        if (eventUnitSearchInput) eventUnitSearchInput.value = '';

        if (!selectedProductId) {
            allCheckins = [];
            currentFilteredEventSubscribers = [];
            eventsTableBody.innerHTML = '<tr><td colspan="6" class="text-center p-8 text-gray-500 italic">Selecione um evento para visualizar os inscritos.</td></tr>';
            updateEventKPIs([], [], []);
            if (eventRingFilter) eventRingFilter.innerHTML = '<option value="">Todos</option>';
            if (eventLocationFilter) eventLocationFilter.innerHTML = '<option value="">Todas as Cidades</option>';
            renderEventUnitOptions();
            renderEventUnitSummaryAndChips();
            if (eventTypeCountRegistrations) eventTypeCountRegistrations.textContent = '0';
            if (eventTypeCountSeats) eventTypeCountSeats.textContent = '0';
            if (eventTypeCountAll) eventTypeCountAll.textContent = '0';
            if (eventActiveSummary) eventActiveSummary.textContent = '';
            return;
        }

        eventsTableBody.innerHTML = '<tr><td colspan="6" class="text-center p-8">Carregando inscritos...</td></tr>';
        try {
            const q = query(
                collection(db, 'inscricoesFaixaPreta'),
                where('productId', '==', selectedProductId),
                where('paymentStatus', '==', 'paid'),
                orderBy('created', 'desc')
            );
            const querySnapshot = await getDocs(q);
            allCheckins = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            const rings = new Set();
            const unitsMap = new Map();
            const locationsMap = new Map();
            let allRegsCount = 0;
            let allSeatsCount = 0;

            allCheckins.forEach(sub => {
                const isExtraSeat = isEventExtraSeatRecord(sub, currentSelectedEventProduct);
                if (isExtraSeat) {
                    allSeatsCount += 1;
                } else {
                    allRegsCount += 1;
                    if (sub.eventRing) rings.add(sub.eventRing);
                }

                const cityName = resolveEventCity(sub, currentSelectedEventProduct);
                locationsMap.set(cityName, (locationsMap.get(cityName) || 0) + 1);

                const unitKey = normalizeEventUnitKey(sub.userUnit);
                const formattedLabel = formatEventUnitLabel(sub.userUnit);
                if (!unitsMap.has(unitKey)) {
                    unitsMap.set(unitKey, {
                        key: unitKey,
                        label: formattedLabel,
                        hasNiceRawLabel: Boolean(sub.userUnit && /[A-ZÀ-Ý]/.test(String(sub.userUnit)) && !String(sub.userUnit).includes('-')),
                        regCount: 0,
                        seatCount: 0,
                        totalCount: 0
                    });
                }
                const entry = unitsMap.get(unitKey);
                if (!entry.hasNiceRawLabel && sub.userUnit && /[A-ZÀ-Ý]/.test(String(sub.userUnit)) && !String(sub.userUnit).includes('-')) {
                    entry.label = String(sub.userUnit).trim();
                    entry.hasNiceRawLabel = true;
                }
                if (isExtraSeat) entry.seatCount += 1;
                else entry.regCount += 1;
                entry.totalCount += 1;
            });

            if (eventRingFilter) {
                const sortedRings = Array.from(rings).sort((a, b) => a - b);
                eventRingFilter.innerHTML = '<option value="">Todos</option>' +
                    sortedRings.map(r => `<option value="${r}">Ringue ${r}</option>`).join('');
            }

            if (eventLocationFilter) {
                const sortedCities = Array.from(locationsMap.entries()).sort((a, b) => {
                    if (a[0] === 'Sem Cidade') return 1;
                    if (b[0] === 'Sem Cidade') return -1;
                    return a[0].localeCompare(b[0], 'pt-BR');
                });
                eventLocationFilter.innerHTML = '<option value="">Todas as Cidades</option>' +
                    sortedCities.map(([city, count]) => `<option value="${city}">${city} (${count})</option>`).join('');
            }

            eventUnitsCatalog = Array.from(unitsMap.values()).sort((a, b) => {
                if (a.key === '__NO_UNIT__') return 1;
                if (b.key === '__NO_UNIT__') return -1;
                return a.label.localeCompare(b.label, 'pt-BR');
            });

            currentEventRecordType = (allRegsCount > 0 || allSeatsCount === 0) ? 'registrations' : 'seats';
            updateEventRecordTypeUI();
            renderEventUnitOptions();
            renderEventUnitSummaryAndChips();
            applyEventFilters();
        } catch (error) {
            console.error('Error fetching event subscribers:', error);
            eventsTableBody.innerHTML = `<tr><td colspan="6" class="text-center p-8 text-red-500">Erro ao carregar inscritos: ${error.message}</td></tr>`;
        }
    };

    const updateEventKPIs = (registrations = [], seats = [], visibleList = []) => {
        if (totalEventSubscribersElem) totalEventSubscribersElem.textContent = registrations.length;
        if (totalEventSeatsElem) totalEventSeatsElem.textContent = seats.length;

        const checkins = visibleList.filter(s => s.checkinStatus === 'realizado');
        if (totalEventCheckinsElem) totalEventCheckinsElem.textContent = checkins.length;
        if (eventCheckinsSubtitle) {
            eventCheckinsSubtitle.textContent = currentEventRecordType === 'seats'
                ? 'em Assentos'
                : (currentEventRecordType === 'all' ? 'no Total' : 'em Inscrições');
        }

        if (ringStatsList) {
            const rings = {};
            registrations.forEach(s => {
                const ring = s.eventRing || 'S/R';
                rings[ring] = (rings[ring] || 0) + 1;
            });

            ringStatsList.innerHTML = Object.entries(rings)
                .sort((a, b) => a[0] - b[0])
                .map(([ring, count]) => `
                    <div class="px-4 py-2 bg-gray-50 dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 min-w-[80px] text-center">
                        <p class="text-[10px] text-gray-500 dark:text-gray-400 uppercase font-bold">Ringue ${ring}</p>
                        <p class="text-lg font-bold text-blue-600 dark:text-blue-400">${count}</p>
                    </div>
                `).join('') || '<p class="text-xs text-gray-500 italic">Nenhum inscrito de graduação neste filtro</p>';
        }
    };

    const populateEventFilter = () => {
        const eventProducts = allProducts.filter(p => p.isEvent || p.isTicket || p.hasSeatMap);
        eventProductFilter.innerHTML = '<option value="">Selecione um Evento...</option>';
        eventProducts.forEach(product => {
            const option = document.createElement('option');
            option.value = product.id;
            option.textContent = product.name;
            eventProductFilter.appendChild(option);
        });
    };

    const displayEventSubscribers = (subscribers) => {
        if (!eventsTableBody) return;

        if (subscribers.length === 0) {
            const emptyMsg = currentEventRecordType === 'seats'
                ? 'Nenhum assento/cadeira extra encontrado com estes filtros.'
                : 'Nenhuma inscrição encontrada com estes filtros.';
            eventsTableBody.innerHTML = `<tr><td colspan="6" class="text-center p-8 text-gray-500 italic">${emptyMsg}</td></tr>`;
            return;
        }

        const fragment = document.createDocumentFragment();
        subscribers.forEach(sub => {
            const row = document.createElement('tr');
            row.className = 'border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/40 cursor-pointer transition-all duration-200';
            row.dataset.saleId = sub.id;

            const isExtraSeat = isEventExtraSeatRecord(sub, currentSelectedEventProduct);
            const checkinStatusClass = sub.checkinStatus === 'realizado' ? 'bg-green-500/10 text-green-600 dark:text-green-400' : 'bg-gray-500/10 text-gray-500';
            const checkinStatusText = sub.checkinStatus === 'realizado' ? 'Check-in OK' : 'Pendente';

            let variant;
            if (isExtraSeat) {
                const rawVar = sub.userGraduacao || sub.variationName || sub.chosenVariant || (sub.priceData && sub.priceData.variantName) || sub.ticketTypeName || 'Acompanhante / Assento';
                variant = sub.userPrograma ? `${rawVar} (${sub.userPrograma})` : rawVar;
            } else {
                const graduation = sub.userGraduacao || sub.variationName || sub.chosenVariant || 'N/A';
                const program = sub.userPrograma ? ` (${sub.userPrograma})` : '';
                variant = `${graduation}${program}`;
            }

            const typeBadge = isExtraSeat
                ? '<span class="px-1.5 py-0.5 text-[9px] font-black uppercase bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 rounded">Assento Extra</span>'
                : '<span class="px-1.5 py-0.5 text-[9px] font-black uppercase bg-blue-500/15 text-blue-600 dark:text-blue-400 border border-blue-500/30 rounded">Graduação</span>';
            const multiBadge = sub.isMultiSessionFree
                ? '<span class="px-1.5 py-0.5 text-[9px] font-bold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 rounded">Multi-Sessão</span>'
                : '';

            const seatLabel = getEventSeatLabel(sub, currentSelectedEventProduct);
            const sessionLabel = getEventSessionLabel(sub);
            const cityLabel = resolveEventCity(sub, currentSelectedEventProduct);
            const hasKnownCity = cityLabel && cityLabel !== 'Sem Cidade';
            const seatBadges = (seatLabel || sessionLabel || hasKnownCity)
                ? `<div class="mt-1 flex flex-wrap items-center gap-1">
                    ${typeBadge}
                    ${multiBadge}
                    ${hasKnownCity ? `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300 rounded"><i class="fas fa-map-marker-alt mr-0.5"></i> ${cityLabel}</span>` : ''}
                    ${sessionLabel ? `<span class="px-1.5 py-0.5 text-[9px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 rounded">${sessionLabel}</span>` : ''}
                    ${seatLabel ? `<span class="px-1.5 py-0.5 text-[9px] font-black bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 rounded"><i class="fas fa-chair mr-0.5"></i> Cadeira ${seatLabel}</span>` : ''}
                </div>`
                : `<div class="mt-1 flex flex-wrap items-center gap-1">${typeBadge}${multiBadge}</div>`;

            const ring = sub.eventRing || '-';
            const dateTime = sub.eventDay && sub.eventTime ? `${sub.eventDay} às ${sub.eventTime}` : (sub.eventTime || '-');

            let nameDisplay = `<div class="font-bold text-gray-900 dark:text-white">${sub.userName || 'N/A'}</div>`;
            if (sub.payerName && sub.payerName !== sub.userName) {
                nameDisplay += `<div class="text-[10px] text-gray-500 dark:text-gray-400">Responsável: ${sub.payerName} | ${sub.userEmail || ''}</div>`;
            } else {
                nameDisplay += `<div class="text-[10px] text-gray-500 dark:text-gray-400">${sub.userEmail || ''}</div>`;
            }
            if (sub.userUnit) {
                nameDisplay += `<div class="mt-1"><span class="inline-block px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-800 text-[9px] font-bold text-gray-600 dark:text-gray-300 uppercase tracking-wider"><i class="fas fa-map-pin mr-1 text-primary/70"></i>${formatEventUnitLabel(sub.userUnit)}</span></div>`;
            }

            row.innerHTML = `
                <td class="p-4 font-mono text-[10px] font-bold text-primary">#${sub.attendeeNumber || '---'}</td>
                <td class="p-4">
                    ${nameDisplay}
                </td>
                <td class="p-4 text-[11px] font-medium text-gray-600 dark:text-gray-400"><div>${variant}</div>${seatBadges}</td>
                <td class="p-4 text-center"><span class="px-2 py-1 bg-primary/10 rounded text-primary font-bold text-[11px]">${ring}</span></td>
                <td class="p-4 text-[11px] text-gray-500 dark:text-gray-400">${dateTime}</td>
                <td class="p-4">
                    <span class="px-2 py-1 rounded-full text-[9px] font-bold uppercase tracking-wider ${checkinStatusClass}">
                        ${checkinStatusText}
                    </span>
                </td>
            `;
            fragment.appendChild(row);
        });

        eventsTableBody.innerHTML = '';
        eventsTableBody.appendChild(fragment);
    };

    const applyEventFilters = () => {
        const searchTerm = (eventSearchInput ? eventSearchInput.value : '').toLowerCase().trim();
        const ringFilter = eventRingFilter?.value || '';
        const locationFilter = eventLocationFilter?.value || '';

        const filteredAll = allCheckins.filter(sub => {
            const seatStr = getEventSeatLabel(sub, currentSelectedEventProduct).toLowerCase();
            const cityLabel = resolveEventCity(sub, currentSelectedEventProduct);
            const searchMatch = !searchTerm ||
                (sub.userName && sub.userName.toLowerCase().includes(searchTerm)) ||
                (sub.payerName && sub.payerName.toLowerCase().includes(searchTerm)) ||
                (sub.userEmail && sub.userEmail.toLowerCase().includes(searchTerm)) ||
                (seatStr && seatStr.includes(searchTerm)) ||
                (cityLabel && cityLabel.toLowerCase().includes(searchTerm));
            const ringMatch = !ringFilter || (sub.eventRing == ringFilter);
            const unitMatch = selectedEventUnits.size === 0 || selectedEventUnits.has(normalizeEventUnitKey(sub.userUnit));
            const locationMatch = !locationFilter || cityLabel === locationFilter;
            return searchMatch && ringMatch && unitMatch && locationMatch;
        });

        const filteredRegistrations = [];
        const filteredSeats = [];
        filteredAll.forEach(sub => {
            if (isEventExtraSeatRecord(sub, currentSelectedEventProduct)) {
                filteredSeats.push(sub);
            } else {
                filteredRegistrations.push(sub);
            }
        });

        const visibleList = currentEventRecordType === 'seats'
            ? filteredSeats
            : (currentEventRecordType === 'all' ? filteredAll : filteredRegistrations);

        currentFilteredEventSubscribers = visibleList;

        if (eventTypeCountRegistrations) eventTypeCountRegistrations.textContent = filteredRegistrations.length;
        if (eventTypeCountSeats) eventTypeCountSeats.textContent = filteredSeats.length;
        if (eventTypeCountAll) eventTypeCountAll.textContent = filteredAll.length;
        if (eventActiveSummary) {
            eventActiveSummary.textContent = `Exibindo ${visibleList.length} ${currentEventRecordType === 'seats' ? 'assentos extras' : (currentEventRecordType === 'all' ? 'registros' : 'inscrições (graduação)')} (${filteredRegistrations.length} inscr. · ${filteredSeats.length} assentos no filtro)`;
        }

        updateEventKPIs(filteredRegistrations, filteredSeats, visibleList);
        displayEventSubscribers(visibleList);
    };

    const buildEventExportRecord = (sub) => {
        const isExtraSeat = isEventExtraSeatRecord(sub, currentSelectedEventProduct);
        const city = resolveEventCity(sub, currentSelectedEventProduct);
        const venue = resolveEventVenue(sub, currentSelectedEventProduct);
        const paymentAccInfo = resolveSalePaymentAccount(sub);
        return {
            city,
            venue,
            type: isExtraSeat ? 'Assento Extra' : 'Inscrição (Graduação)',
            isExtraSeat,
            attendeeNumber: sub.attendeeNumber || '',
            sessionLabel: getEventSessionLabel(sub),
            seatLabel: getEventSeatLabel(sub, currentSelectedEventProduct),
            userName: sub.userName || '',
            payerName: sub.payerName || '',
            userEmail: sub.userEmail || '',
            userPhone: sub.userPhone || '',
            userCpf: sub.userCpf || sub.userCPF || '',
            unit: sub.userUnit ? formatEventUnitLabel(sub.userUnit) : '',
            program: sub.userPrograma || '',
            graduation: sub.userGraduacao || sub.variationName || sub.chosenVariant || (isExtraSeat ? ((sub.priceData && sub.priceData.variantName) || sub.ticketTypeName || 'Acompanhante / Assento') : ''),
            ring: sub.eventRing || '',
            day: sub.eventDay || '',
            time: sub.eventTime || '',
            amountCents: Number(sub.amountTotal || 0),
            amountFormatted: formatBrlAmount(sub.amountTotal),
            gateway: paymentAccInfo.gateway,
            paymentAccount: paymentAccInfo.account,
            checkin: sub.checkinStatus === 'realizado' ? 'SIM' : 'NAO',
            createdAt: sub.created && sub.created.toDate ? new Date(sub.created.toDate()).toLocaleString('pt-BR') : ''
        };
    };

    const exportEventToCSV = () => {
        const exportRowsSource = currentFilteredEventSubscribers;
        if (!exportRowsSource || exportRowsSource.length === 0) {
            alert('Não há dados para exportar com os filtros atuais.');
            return;
        }
        const selectedProduct = allProducts.find(p => p.id === eventProductFilter.value);
        const eventName = selectedProduct ? selectedProduct.name.replace(/\s+/g, '_') : 'evento';
        const selectedCity = eventLocationFilter?.value ? `_${eventLocationFilter.value.replace(/\s+/g, '_')}` : '';
        const modePrefix = currentEventRecordType === 'seats'
            ? 'assentos'
            : (currentEventRecordType === 'all' ? 'todos' : 'inscricoes');
        const headers = ['Cidade', 'Local/Teatro', 'Numero', 'Tipo', 'Nome', 'Responsavel/Pagador', 'Email', 'Telefone', 'CPF', 'Unidade', 'Programa', 'Graduacao/Categoria', 'Sessao', 'Assento/Cadeira', 'Ringue', 'Dia', 'Hora', 'Valor (R$)', 'Gateway', 'Conta de Recebimento', 'Check-in', 'Data Compra'];
        const rows = exportRowsSource.map(sub => {
            const r = buildEventExportRecord(sub);
            return [
                r.city, r.venue, r.attendeeNumber, r.type, r.userName, r.payerName, r.userEmail, r.userPhone, r.userCpf,
                r.unit, r.program, r.graduation, r.sessionLabel, r.seatLabel, r.ring, r.day, r.time,
                r.amountFormatted, r.gateway, r.paymentAccount, r.checkin, r.createdAt
            ];
        });
        const csvLines = [
            headers.map(h => `"${String(h).replace(/"/g, '""')}"`).join(','),
            ...rows.map(r => r.map(field => `"${String(field ?? '').replace(/"/g, '""')}"`).join(','))
        ];
        const blob = new Blob(['\uFEFF' + csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', `${modePrefix}_${eventName}${selectedCity}_${new Date().toISOString().split('T')[0]}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    const exportEventByCityToXlsx = () => {
        const exportRowsSource = currentFilteredEventSubscribers;
        if (!exportRowsSource || exportRowsSource.length === 0) {
            alert('Não há dados para exportar com os filtros atuais.');
            return;
        }
        if (typeof window.XLSX === 'undefined') {
            alert('Biblioteca Excel ainda carregando. Exportando em CSV como alternativa.');
            exportEventToCSV();
            return;
        }

        const selectedProduct = allProducts.find(p => p.id === eventProductFilter.value);
        const eventName = selectedProduct ? selectedProduct.name.replace(/\s+/g, '_') : 'evento';
        const modePrefix = currentEventRecordType === 'seats'
            ? 'assentos'
            : (currentEventRecordType === 'all' ? 'ingressos_completos' : 'inscricoes');

        const groupedByCity = new Map();
        exportRowsSource.forEach((sub) => {
            const rec = buildEventExportRecord(sub);
            if (!groupedByCity.has(rec.city)) {
                groupedByCity.set(rec.city, []);
            }
            groupedByCity.get(rec.city).push(rec);
        });

        const sortedCities = Array.from(groupedByCity.keys()).sort((a, b) => {
            if (a === 'Sem Cidade') return 1;
            if (b === 'Sem Cidade') return -1;
            return a.localeCompare(b, 'pt-BR');
        });

        const wb = window.XLSX.utils.book_new();
        const usedSheetNames = new Set();

        let grandRegs = 0;
        let grandSeats = 0;
        let grandAmountCents = 0;
        let grandCheckins = 0;

        const summaryRows = [
            ['Cidade', 'Inscrições (Graduação)', 'Assentos Extras', 'Total de Ingressos', 'Valor Total (R$)', 'Check-ins']
        ];

        sortedCities.forEach((city) => {
            const list = groupedByCity.get(city) || [];
            const regsCount = list.filter(r => !r.isExtraSeat).length;
            const seatsCount = list.filter(r => r.isExtraSeat).length;
            const totalCents = list.reduce((acc, r) => acc + r.amountCents, 0);
            const checkinsCount = list.filter(r => r.checkin === 'SIM').length;

            grandRegs += regsCount;
            grandSeats += seatsCount;
            grandAmountCents += totalCents;
            grandCheckins += checkinsCount;

            summaryRows.push([
                city,
                regsCount,
                seatsCount,
                list.length,
                Number((totalCents / 100).toFixed(2)),
                checkinsCount
            ]);
        });

        summaryRows.push([
            'TOTAL GERAL',
            grandRegs,
            grandSeats,
            exportRowsSource.length,
            Number((grandAmountCents / 100).toFixed(2)),
            grandCheckins
        ]);

        const summaryWs = window.XLSX.utils.aoa_to_sheet(summaryRows);
        summaryWs['!cols'] = [
            { wch: 24 }, { wch: 22 }, { wch: 16 }, { wch: 18 }, { wch: 16 }, { wch: 12 }
        ];
        window.XLSX.utils.book_append_sheet(wb, summaryWs, sanitizeExcelSheetName('Resumo por Cidade', usedSheetNames));

        const cityHeaders = [
            'Cidade', 'Local/Teatro', 'Tipo', 'Numero', 'Sessao', 'Assento/Cadeira',
            'Participante', 'Responsavel/Pagador', 'Email', 'Telefone', 'CPF',
            'Unidade', 'Programa', 'Graduacao/Categoria', 'Valor (R$)', 'Gateway', 'Conta de Recebimento', 'Check-in', 'Data Compra'
        ];

        sortedCities.forEach((city) => {
            const list = [...(groupedByCity.get(city) || [])].sort((a, b) => {
                const sCmp = a.sessionLabel.localeCompare(b.sessionLabel, 'pt-BR');
                if (sCmp !== 0) return sCmp;
                const seatCmp = a.seatLabel.localeCompare(b.seatLabel, 'pt-BR', { numeric: true });
                if (seatCmp !== 0) return seatCmp;
                return a.userName.localeCompare(b.userName, 'pt-BR');
            });

            const sheetRows = [
                cityHeaders,
                ...list.map(r => [
                    r.city,
                    r.venue,
                    r.type,
                    r.attendeeNumber,
                    r.sessionLabel,
                    r.seatLabel,
                    r.userName,
                    r.payerName,
                    r.userEmail,
                    r.userPhone,
                    r.userCpf,
                    r.unit,
                    r.program,
                    r.graduation,
                    Number((r.amountCents / 100).toFixed(2)),
                    r.gateway,
                    r.paymentAccount,
                    r.checkin,
                    r.createdAt
                ])
            ];

            const ws = window.XLSX.utils.aoa_to_sheet(sheetRows);
            ws['!cols'] = [
                { wch: 18 }, { wch: 24 }, { wch: 20 }, { wch: 10 }, { wch: 22 }, { wch: 16 },
                { wch: 28 }, { wch: 26 }, { wch: 28 }, { wch: 16 }, { wch: 15 },
                { wch: 18 }, { wch: 14 }, { wch: 22 }, { wch: 13 }, { wch: 14 }, { wch: 24 }, { wch: 10 }, { wch: 20 }
            ];
            window.XLSX.utils.book_append_sheet(wb, ws, sanitizeExcelSheetName(city, usedSheetNames));
        });

        const selectedCitySuffix = eventLocationFilter?.value ? `_${eventLocationFilter.value.replace(/\s+/g, '_')}` : '_por_cidade';
        window.XLSX.writeFile(wb, `${modePrefix}_${eventName}${selectedCitySuffix}_${new Date().toISOString().split('T')[0]}.xlsx`);
    };

    if (eventProductFilter) eventProductFilter.addEventListener('change', fetchEventSubscribers);
    const debouncedEventFilter = debounce(applyEventFilters, 300);
    if (eventSearchInput) eventSearchInput.addEventListener('input', debouncedEventFilter);
    if (eventLocationFilter) eventLocationFilter.addEventListener('change', applyEventFilters);
    if (eventRingFilter) eventRingFilter.addEventListener('change', applyEventFilters);
    if (eventUnitSearchInput) eventUnitSearchInput.addEventListener('input', renderEventUnitOptions);
    if (eventUnitSelectAllBtn) {
        eventUnitSelectAllBtn.addEventListener('click', () => {
            const searchQ = normalizeEventUnitKey(eventUnitSearchInput ? eventUnitSearchInput.value : '');
            const hasSearch = searchQ !== '__NO_UNIT__';
            const targets = hasSearch
                ? eventUnitsCatalog.filter(u => normalizeEventUnitKey(u.label).includes(searchQ))
                : eventUnitsCatalog;
            targets.forEach(u => selectedEventUnits.add(u.key));
            renderEventUnitOptions();
            renderEventUnitSummaryAndChips();
            applyEventFilters();
        });
    }
    if (eventUnitClearAllBtn) {
        eventUnitClearAllBtn.addEventListener('click', () => {
            selectedEventUnits.clear();
            renderEventUnitOptions();
            renderEventUnitSummaryAndChips();
            applyEventFilters();
        });
    }
    if (!Object.hasOwn(HTMLElement.prototype, 'popover') && eventUnitFilterBtn && eventUnitFilterPopover) {
        eventUnitFilterPopover.classList.add('hidden');
        eventUnitFilterBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            eventUnitFilterPopover.classList.toggle('hidden');
        });
        document.addEventListener('click', (e) => {
            if (!eventUnitFilterPopover.contains(e.target) && !eventUnitFilterBtn.contains(e.target)) {
                eventUnitFilterPopover.classList.add('hidden');
            }
        });
    }
    eventTypeTabButtons.forEach((btn) => {
        btn.addEventListener('click', () => setEventRecordType(btn.dataset.eventType));
    });
    if (kpiCardRegistrations) {
        kpiCardRegistrations.addEventListener('click', () => setEventRecordType('registrations'));
        kpiCardRegistrations.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setEventRecordType('registrations');
            }
        });
    }
    if (kpiCardSeats) {
        kpiCardSeats.addEventListener('click', () => setEventRecordType('seats'));
        kpiCardSeats.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setEventRecordType('seats');
            }
        });
    }
    if (exportEventXlsxBtn) exportEventXlsxBtn.addEventListener('click', exportEventByCityToXlsx);
    if (exportEventCsvBtn) exportEventCsvBtn.addEventListener('click', exportEventToCSV);
    if (eventsTableBody) eventsTableBody.addEventListener('click', (e) => {
        const row = e.target.closest('tr');
        if (row && row.dataset.saleId) openModalWithSaleDetails(row.dataset.saleId);
    });


    // --- Banner Management Logic ---
    const fetchBanners = async () => {
        bannersList.innerHTML = '<p class="text-center">Carregando banners...</p>';
        try {
            const q = query(collection(db, 'banners'), orderBy('createdAt', 'desc'));
            const querySnapshot = await getDocs(q);
            allBanners = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            allBanners.sort((a, b) => {
                const orderA = typeof a.order === 'number' ? a.order : 9999;
                const orderB = typeof b.order === 'number' ? b.order : 9999;
                if (orderA !== orderB) return orderA - orderB;
                const timeA = a.createdAt?.seconds || 0;
                const timeB = b.createdAt?.seconds || 0;
                return timeB - timeA;
            });
            displayBanners(allBanners);
        } catch (error) {
            console.error('Error fetching banners:', error);
            bannersList.innerHTML = '<p class="text-center text-red-500">Erro ao carregar banners.</p>';
        }
    };

    const displayBanners = (banners) => {
        bannersList.innerHTML = '';
        if (banners.length === 0) {
            bannersList.innerHTML = '<p class="text-center">Nenhum banner cadastrado.</p>';
            return;
        }

        banners.forEach(banner => {
            const placementLabel = banner.placement === 'feed' ? 'Apenas Feed' : (banner.placement === 'all' ? 'Loja & Feed' : 'Loja (App & Web)');
            const bannerEl = document.createElement('div');
            bannerEl.className = 'glass-panel p-4 rounded-xl flex flex-col sm:flex-row items-center justify-between gap-4 border border-gray-100 dark:border-gray-800 hover:border-primary/30 transition-all group';
            bannerEl.innerHTML = `
                <div class="flex items-center gap-4 flex-grow">
                    <div class="relative overflow-hidden rounded-lg shadow-md border border-gray-200 dark:border-gray-700 w-32 h-16 flex-shrink-0 group-hover:scale-[1.02] transition-transform">
                        <img src="${banner.imageUrl}" class="w-full h-full object-cover">
                        ${!banner.active ? '<div class="absolute inset-0 bg-black/40 flex items-center justify-center"><span class="text-[8px] text-white font-bold uppercase tracking-widest">Inativo</span></div>' : ''}
                    </div>
                    <div class="min-w-0">
                        ${banner.title ? `<div class="text-xs font-black text-gray-900 dark:text-white truncate">${banner.title}</div>` : ''}
                        <a href="${banner.link || '#'}" target="_blank" class="text-xs font-bold text-primary hover:underline truncate block">
                            ${banner.link ? banner.link.replace(/^https?:\/\//, '') : 'Sem link de destino'}
                        </a>
                        <div class="flex items-center gap-2 mt-1">
                            <span class="px-1.5 py-0.5 rounded text-[8px] font-bold uppercase tracking-widest ${banner.active ? 'bg-green-500/10 text-green-600' : 'bg-gray-500/10 text-gray-500'}">
                                ${banner.active ? 'Ativo' : 'Pausado'}
                            </span>
                            <span class="px-1.5 py-0.5 rounded text-[8px] font-bold uppercase tracking-widest bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20">
                                ${placementLabel}
                            </span>
                        </div>
                    </div>
                </div>
                <div class="flex gap-2">
                    <button class="edit-banner-btn w-8 h-8 flex items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-400 hover:text-primary hover:bg-white dark:hover:bg-gray-700 transition-all border border-gray-200 dark:border-gray-700 shadow-sm" 
                        data-id="${banner.id}" title="Editar">
                        <i class="fas fa-pencil-alt text-[10px]"></i>
                    </button>
                    <button class="delete-banner-btn w-8 h-8 flex items-center justify-center rounded-lg bg-gray-50 dark:bg-gray-800 text-gray-400 hover:text-red-500 hover:bg-white dark:hover:bg-gray-700 transition-all border border-gray-200 dark:border-gray-700 shadow-sm" 
                        data-id="${banner.id}" title="Excluir">
                        <i class="fas fa-trash-alt text-[10px]"></i>
                    </button>
                </div>
            `;
            bannersList.appendChild(bannerEl);
        });
    };

    const resetBannerForm = () => {
        bannerForm.reset();
        bannerIdInput.value = '';
        if (bannerTitleInput) bannerTitleInput.value = '';
        if (bannerPlacementSelect) bannerPlacementSelect.value = 'store';
        bannerImageInput.dataset.existingImageUrl = '';
        bannerActiveInput.checked = false;
        bannerFormTitle.textContent = 'Adicionar Novo Banner';
        saveBannerBtn.textContent = 'Salvar Banner';
        cancelBannerEditBtn.classList.add('hidden');
    };

    if (bannerForm) bannerForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        saveBannerBtn.disabled = true;
        saveBannerBtn.textContent = 'Salvando...';

        const id = bannerIdInput.value;
        const imageFile = bannerImageInput.files[0];
        let imageUrl = bannerImageInput.dataset.existingImageUrl || null;

        try {
            if (imageFile) {
                const storage = getStorage();
                const storageRef = ref(storage, `banners/${Date.now()}_${imageFile.name}`);
                const snapshot = await uploadBytes(storageRef, imageFile);
                imageUrl = await getDownloadURL(snapshot.ref);
            }

            const bannerData = {
                imageUrl: imageUrl,
                title: bannerTitleInput ? bannerTitleInput.value.trim() : '',
                placement: bannerPlacementSelect ? bannerPlacementSelect.value : 'store',
                link: bannerLinkInput.value,
                active: bannerActiveInput.checked,
                createdAt: serverTimestamp(),
            };

            if (id) {
                const bannerRef = doc(db, 'banners', id);
                await updateDoc(bannerRef, bannerData);
                alert('Banner atualizado com sucesso!');
            } else {
                await addDoc(collection(db, 'banners'), bannerData);
                alert('Banner adicionado com sucesso!');
            }

            resetBannerForm();
            fetchBanners();
        } catch (error) {
            console.error('Error saving banner:', error);
            alert('Erro ao salvar banner.');
        } finally {
            saveBannerBtn.disabled = false;
            saveBannerBtn.textContent = 'Salvar Banner';
        }
    });

    if (bannersList) bannersList.addEventListener('click', (e) => {
        const editBtn = e.target.closest('.edit-banner-btn');
        const deleteBtn = e.target.closest('.delete-banner-btn');

        if (editBtn) {
            const id = editBtn.dataset.id;
            const banner = allBanners.find(b => b.id === id);
            if (banner) {
                bannerFormTitle.textContent = 'Editar Banner';
                bannerIdInput.value = banner.id;
                if (bannerTitleInput) bannerTitleInput.value = banner.title || '';
                if (bannerPlacementSelect) bannerPlacementSelect.value = banner.placement || 'store';
                bannerLinkInput.value = banner.link || '';
                bannerImageInput.dataset.existingImageUrl = banner.imageUrl || '';
                bannerActiveInput.checked = banner.active || false;
                saveBannerBtn.textContent = 'Atualizar Banner';
                cancelBannerEditBtn.classList.remove('hidden');
            }
        }

        if (deleteBtn) {
            const id = deleteBtn.dataset.id;
            if (confirm('Tem certeza que deseja excluir este banner?')) {
                deleteBanner(id);
            }
        }
    });

    const deleteBanner = async (id) => {
        try {
            await deleteDoc(doc(db, 'banners', id));
            alert('Banner excluído com sucesso!');
            fetchBanners();
        } catch (error) {
            console.error('Error deleting banner:', error);
            alert('Erro ao excluir banner.');
        }
    };

    if (cancelBannerEditBtn) cancelBannerEditBtn.addEventListener('click', resetBannerForm);

    // --- Coupon Management Logic ---
    const fetchCoupons = async () => {
        couponsTableBody.innerHTML = '<tr><td colspan="5" class="text-center p-8">Carregando cupons...</td></tr>';
        try {
            const q = query(collection(db, 'coupons'), orderBy('code', 'asc'));
            const querySnapshot = await getDocs(q);
            allCoupons = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            displayCoupons(allCoupons);
        } catch (error) {
            console.error('Error fetching coupons:', error);
            couponsTableBody.innerHTML = '<tr><td colspan="5" class="text-center p-8 text-red-500">Erro ao carregar cupons.</td></tr>';
        }
    };

    const displayCoupons = (couponsToDisplay) => {
        couponsTableBody.innerHTML = '';
        if (couponsToDisplay.length === 0) {
            couponsTableBody.innerHTML = '<tr><td colspan="5" class="text-center p-8">Nenhum cupom cadastrado.</td></tr>';
            return;
        }

        couponsToDisplay.forEach(coupon => {
            const row = couponsTableBody.insertRow();
            row.classList.add('border-b', 'border-gray-100', 'dark:border-gray-800', 'hover:bg-gray-50', 'dark:hover:bg-gray-800/30', 'transition-colors');

            const value = coupon.type === 'percentage' ? `${coupon.value}%` : (coupon.value / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
            const expiry = coupon.expiry ? new Date(coupon.expiry).toLocaleDateString('pt-BR') : 'Sem validade';

            row.innerHTML = `
                <td class="p-4" data-label="Código">${coupon.code}</td>
                <td class="p-4" data-label="Tipo">${coupon.type === 'percentage' ? 'Porcentagem' : 'Valor Fixo'}</td>
                <td class="p-4" data-label="Valor">${value}</td>
                <td class="p-4" data-label="Validade">${expiry}</td>
                <td class="p-4" data-label="Ações">
                    <button class="edit-coupon-btn text-blue-400 hover:text-blue-300 mr-2" data-id="${coupon.id}"><i class="fas fa-pencil-alt"></i></button>
                    <button class="delete-coupon-btn text-red-500 hover:text-red-400" data-id="${coupon.id}"><i class="fas fa-trash-alt"></i></button>
                </td>
            `;
        });
    };

    const resetCouponForm = () => {
        couponForm.reset();
        couponIdInput.value = '';
        couponFormTitle.textContent = 'Adicionar Novo Cupom';
        saveCouponBtn.textContent = 'Salvar Cupom';
        cancelCouponEditBtn.classList.add('hidden');
    };

    if (couponForm) couponForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        saveCouponBtn.disabled = true;
        saveCouponBtn.textContent = 'Salvando...';

        const id = couponIdInput.value;
        const couponData = {
            code: couponCodeInput.value,
            type: couponTypeInput.value,
            value: parseInt(couponValueInput.value, 10),
            expiry: couponExpiryInput.value || null,
        };

        try {
            if (id) {
                const couponRef = doc(db, 'coupons', id);
                await updateDoc(couponRef, couponData);
                alert('Cupom atualizado com sucesso!');
            } else {
                await addDoc(collection(db, 'coupons'), couponData);
                alert('Cupom adicionado com sucesso!');
            }

            resetCouponForm();
            fetchCoupons();
        } catch (error) {
            console.error('Error saving coupon:', error);
            alert('Erro ao salvar cupom.');
        } finally {
            saveCouponBtn.disabled = false;
            saveCouponBtn.textContent = 'Salvar Cupom';
        }
    });

    if (couponsTableBody) couponsTableBody.addEventListener('click', (e) => {
        const editBtn = e.target.closest('.edit-coupon-btn');
        const deleteBtn = e.target.closest('.delete-coupon-btn');

        if (editBtn) {
            const id = editBtn.dataset.id;
            const coupon = allCoupons.find(c => c.id === id);
            if (coupon) {
                couponFormTitle.textContent = 'Editar Cupom';
                couponIdInput.value = coupon.id;
                couponCodeInput.value = coupon.code;
                couponTypeInput.value = coupon.type;
                couponValueInput.value = coupon.value;
                couponExpiryInput.value = coupon.expiry || '';
                saveCouponBtn.textContent = 'Atualizar Cupom';
                cancelCouponEditBtn.classList.remove('hidden');
            }
        }

        if (deleteBtn) {
            const id = deleteBtn.dataset.id;
            if (confirm('Tem certeza que deseja excluir este cupom?')) {
                deleteCoupon(id);
            }
        }
    });

    const deleteCoupon = async (id) => {
        try {
            await deleteDoc(doc(db, 'coupons', id));
            alert('Cupom excluído com sucesso!');
            fetchCoupons();
        } catch (error) {
            console.error('Error deleting coupon:', error);
            alert('Erro ao excluir cupom.');
        }
    };

    if (cancelCouponEditBtn) cancelCouponEditBtn.addEventListener('click', resetCouponForm);

    // --- Payment / Pix Discount Management ---
    const updatePixSimulation = () => {
        if (!pixDiscountSimulation) return;
        const isEnabled = pixDiscountEnabled ? pixDiscountEnabled.checked : false;
        const pct = pixDiscountPercentage ? (parseFloat(pixDiscountPercentage.value) || 0) : 0;
        if (!isEnabled || pct <= 0) {
            pixDiscountSimulation.textContent = 'O desconto via Pix está desativado. Clientes pagarão o valor integral no Pix e no Cartão.';
        } else {
            const discountVal = 100 * (pct / 100);
            const finalVal = 100 - discountVal;
            pixDiscountSimulation.textContent = `Em uma compra de R$ 100,00, o cliente terá R$ ${discountVal.toFixed(2).replace('.', ',')} (${pct}%) de desconto e pagará R$ ${finalVal.toFixed(2).replace('.', ',')} via Pix.`;
        }
    };

    if (pixDiscountPercentage) {
        pixDiscountPercentage.addEventListener('input', updatePixSimulation);
    }
    if (pixDiscountEnabled) {
        pixDiscountEnabled.addEventListener('change', updatePixSimulation);
    }

    const fetchPaymentSettings = async () => {
        try {
            const docRef = doc(db, 'settings', 'payment');
            const docSnap = await getDoc(docRef);
            if (docSnap.exists()) {
                const data = docSnap.data();
                if (pixDiscountEnabled) pixDiscountEnabled.checked = !!data.pixDiscountEnabled;
                if (pixDiscountPercentage) pixDiscountPercentage.value = data.pixDiscountPercentage !== undefined ? data.pixDiscountPercentage : 5;
            } else {
                if (pixDiscountEnabled) pixDiscountEnabled.checked = false;
                if (pixDiscountPercentage) pixDiscountPercentage.value = 5;
            }
            updatePixSimulation();
        } catch (err) {
            console.error('Error fetching payment settings:', err);
        }
    };

    if (pixDiscountForm) {
        pixDiscountForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!savePixDiscountBtn) return;
            savePixDiscountBtn.disabled = true;
            savePixDiscountBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>Salvando...</span>';
            
            try {
                const isEnabled = pixDiscountEnabled ? pixDiscountEnabled.checked : false;
                const percentage = pixDiscountPercentage ? (parseFloat(pixDiscountPercentage.value) || 0) : 0;
                
                await setDoc(doc(db, 'settings', 'payment'), {
                    pixDiscountEnabled: isEnabled,
                    pixDiscountPercentage: percentage,
                    updatedAt: serverTimestamp()
                }, { merge: true });

                if (pixDiscountStatusMsg) {
                    pixDiscountStatusMsg.className = 'p-3 rounded-xl text-xs font-bold text-center bg-green-500/10 text-green-600 dark:text-green-400 border border-green-500/20';
                    pixDiscountStatusMsg.textContent = 'Configurações de desconto Pix salvas com sucesso!';
                    pixDiscountStatusMsg.classList.remove('hidden');
                    setTimeout(() => pixDiscountStatusMsg.classList.add('hidden'), 4000);
                }
            } catch (error) {
                console.error('Error saving payment settings:', error);
                if (pixDiscountStatusMsg) {
                    pixDiscountStatusMsg.className = 'p-3 rounded-xl text-xs font-bold text-center bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/20';
                    pixDiscountStatusMsg.textContent = 'Erro ao salvar configurações. Tente novamente.';
                    pixDiscountStatusMsg.classList.remove('hidden');
                }
            } finally {
                savePixDiscountBtn.disabled = false;
                savePixDiscountBtn.innerHTML = '<i class="fas fa-save"></i> <span>Salvar Configurações</span>';
            }
        });
    }

    async function displayStoreKpis(sales = allSales) {
        const kpiContainer = document.getElementById('store-kpi-container');
        kpiContainer.innerHTML = `
            <div class="kpi-card p-6 rounded-xl flex items-center justify-between animate-pulse">
                <div>
                    <p class="text-gray-400 text-[10px] font-bold uppercase tracking-widest">Total de Vendas</p>
                    <p class="text-3xl font-bold text-gray-900 dark:text-white mt-1">...</p>
                </div>
                <div class="text-4xl text-blue-500 opacity-80"><i class="fas fa-shopping-cart"></i></div>
            </div>
            <div class="kpi-card p-6 rounded-xl flex items-center justify-between animate-pulse">
                <div>
                    <p class="text-gray-400 text-[10px] font-bold uppercase tracking-widest">Receita Total</p>
                    <p class="text-3xl font-bold text-gray-900 dark:text-white mt-1">...</p>
                </div>
                <div class="text-4xl text-green-500 opacity-80"><i class="fas fa-dollar-sign"></i></div>
            </div>
            <div class="kpi-card p-6 rounded-xl flex items-center justify-between animate-pulse">
                <div>
                    <p class="text-gray-400 text-[10px] font-bold uppercase tracking-widest">Ticket Médio</p>
                    <p class="text-3xl font-bold text-gray-900 dark:text-white mt-1">...</p>
                </div>
                <div class="text-4xl text-purple-500 opacity-80"><i class="fas fa-chart-line"></i></div>
            </div>
        `;

        try {
            const totalSales = sales.length;
            const totalRevenue = sales.reduce((acc, sale) => acc + (sale.amountTotal || 0), 0);
            const averageTicket = totalSales > 0 ? totalRevenue / totalSales : 0;

            let kpiHtml = `
                <div class="kpi-card p-6 rounded-xl flex items-center justify-between">
                    <div>
                        <p class="text-gray-400 text-[10px] font-bold uppercase tracking-widest">Total de Vendas</p>
                        <p class="text-3xl font-bold text-gray-900 dark:text-white mt-1">${totalSales.toLocaleString('pt-BR')}</p>
                    </div>
                    <div class="text-4xl text-blue-500 opacity-80"><i class="fas fa-shopping-cart"></i></div>
                </div>
            `;

            if (isAdmin || isStore) {
                kpiHtml += `
                    <div class="kpi-card p-6 rounded-xl flex items-center justify-between">
                        <div>
                            <p class="text-gray-400 text-[10px] font-bold uppercase tracking-widest">Receita Total</p>
                            <p class="text-3xl font-bold text-gray-900 dark:text-white mt-1">${(totalRevenue / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</p>
                        </div>
                        <div class="text-4xl text-green-500 opacity-80"><i class="fas fa-dollar-sign"></i></div>
                    </div>
                `;
                kpiHtml += `
                    <div class="kpi-card p-6 rounded-xl flex items-center justify-between">
                        <div>
                            <p class="text-gray-400 text-[10px] font-bold uppercase tracking-widest">Ticket Médio</p>
                            <p class="text-3xl font-bold text-gray-900 dark:text-white mt-1">${(averageTicket / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</p>
                        </div>
                        <div class="text-4xl text-purple-500 opacity-80"><i class="fas fa-chart-line"></i></div>
                    </div>
                `;
            }

            kpiContainer.innerHTML = kpiHtml;
        } catch (error) {
            console.error("Erro ao carregar KPIs da loja:", error);
            kpiContainer.innerHTML = `
                <div class="kpi-card p-6 rounded-xl flex items-center justify-between border-red-500/50">
                    <div>
                        <p class="text-gray-400 text-sm font-medium uppercase tracking-wider">Erro</p>
                        <p class="text-xl font-bold text-red-500 mt-1">Falha ao carregar</p>
                    </div>
                    <div class="text-4xl text-red-500 opacity-80"><i class="fas fa-exclamation-triangle"></i></div>
                </div>
            `;
        }
    }

    // ==========================================
    // --- Business Intelligence (BI) Dashboard ---
    // ==========================================
    let biChartTimeline = null;
    let biChartUnits = null;
    let biChartInstructors = null;
    let biChartProducts = null;
    let biChartPaymentMethods = null;
    let biChartGraduation = null;
    let biChartDow = null;
    let biChartComparison = null;

    let biCompareMode = 'unit'; // 'unit' or 'instructor'
    let biCompareTargetA = '';
    let biCompareTargetB = '';

    window.setBICompareMode = (mode) => {
        biCompareMode = mode;
        biCompareTargetA = '';
        biCompareTargetB = '';
        const btnUnits = document.getElementById('bi-cmp-mode-units');
        const btnInsts = document.getElementById('bi-cmp-mode-instructors');
        if (btnUnits && btnInsts) {
            if (mode === 'unit') {
                btnUnits.className = 'px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all bg-white dark:bg-[#1a1a1a] text-indigo-600 dark:text-indigo-400 shadow-sm';
                btnInsts.className = 'px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white';
            } else {
                btnInsts.className = 'px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all bg-white dark:bg-[#1a1a1a] text-indigo-600 dark:text-indigo-400 shadow-sm';
                btnUnits.className = 'px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white';
            }
        }
        if (typeof updateBIDashboard === 'function') updateBIDashboard();
    };

    const biExcludedProducts = new Set();
    const biExcludedCategories = new Set();

    window.removeBIExcludedProduct = (pName) => {
        biExcludedProducts.delete(pName);
        if (typeof updateBIDashboard === 'function') updateBIDashboard();
    };

    window.removeBIExcludedCategory = (catName) => {
        biExcludedCategories.delete(catName);
        if (typeof updateBIDashboard === 'function') updateBIDashboard();
    };

    window.clearAllBIExcludedProducts = () => {
        biExcludedProducts.clear();
        biExcludedCategories.clear();
        if (typeof updateBIDashboard === 'function') updateBIDashboard();
    };

    const biPeriodFilter = document.getElementById('bi-period-filter');
    const biCustomDatesContainer = document.getElementById('bi-custom-dates-container');
    const biStartDate = document.getElementById('bi-start-date');
    const biEndDate = document.getElementById('bi-end-date');
    const biUnitFilter = document.getElementById('bi-unit-filter');
    const biInstructorFilter = document.getElementById('bi-instructor-filter');
    const biGraduationFilter = document.getElementById('bi-graduation-filter');
    const biStatusFilter = document.getElementById('bi-status-filter');
    const biKpiContainer = document.getElementById('bi-kpi-container');
    const biTableUnits = document.getElementById('bi-table-units');
    const biTableInstructors = document.getElementById('bi-table-instructors');
    const biTableGraduations = document.getElementById('bi-table-graduations');

    const getSaleDateObj = (sale) => {
        if (!sale || !sale.created) return null;
        if (typeof sale.created.toDate === 'function') return sale.created.toDate();
        if (sale.created instanceof Date) return sale.created;
        const parsed = new Date(sale.created);
        return isNaN(parsed.getTime()) ? null : parsed;
    };

    const getSaleAmountInCents = (sale) => {
        if (sale.amountTotal !== undefined && sale.amountTotal !== null) return parseInt(sale.amountTotal, 10) || 0;
        if (sale.amount !== undefined && sale.amount !== null) {
            const val = parseFloat(sale.amount);
            return val < 1000 ? val * 100 : val;
        }
        if (sale.totalAmount !== undefined && sale.totalAmount !== null) return parseInt(sale.totalAmount, 10) || 0;
        return 0;
    };

    const getSaleGraduation = (sale) => {
        const g = sale.userGraduacao || sale.graduacao || sale.faixa || sale.chosenVariant || sale.variationName;
        if (g && String(g).trim() !== '') return String(g).trim();
        return 'Venda Direta / Sem Faixa';
    };

    const getSaleCategory = (sale) => {
        if (!sale) return 'Outros / Gerais';
        if (sale.category && String(sale.category).trim() !== '') return String(sale.category).trim();
        if (sale.productCategory && String(sale.productCategory).trim() !== '') return String(sale.productCategory).trim();
        
        const prodName = sale.productName || sale.title || sale.name || '';
        const norm = (str) => String(str || '').trim().toLowerCase();

        if (typeof allProducts !== 'undefined' && Array.isArray(allProducts)) {
            const found = allProducts.find(p => 
                (sale.productId && p.id === sale.productId) || 
                (sale.product_id && p.id === sale.product_id) || 
                (prodName && (norm(p.name) === norm(prodName) || norm(p.title) === norm(prodName) || norm(p.nome) === norm(prodName)))
            );
            if (found && (found.category || found.categoria)) {
                const c = found.category || found.categoria;
                if (String(c).trim() !== '') return String(c).trim();
            }
        }

        const lower = prodName.toLowerCase();
        if (lower.includes('graduaç') || lower.includes('exame') || lower.includes('1bd') || lower.includes('2bd') || lower.includes('3bd')) {
            return 'Graduação';
        }
        if (lower.includes('experience') || lower.includes('torneio') || lower.includes('evento') || lower.includes('campeonato')) {
            return 'Eventos & Experiências';
        }
        if (lower.includes('equipamento') || lower.includes('dobok') || lower.includes('protetor') || lower.includes('luva') || lower.includes('canela') || lower.includes('capacete') || lower.includes('faixa')) {
            return 'Equipamentos & Uniformes';
        }
        if (lower.includes('curso') || lower.includes('treinamento') || lower.includes('seminario')) {
            return 'Cursos & Treinamentos';
        }

        return 'Outros / Gerais';
    };

    const getPaymentMethodLabel = (sale) => {
        if (!sale) return 'Outros';

        let raw = '';
        if (sale.paymentDetails) {
            raw = sale.paymentDetails.method || 
                  sale.paymentDetails.paymentMethodId || 
                  sale.paymentDetails.paymentTypeId || 
                  sale.paymentDetails.payment_method_id || '';
        }
        if (!raw) {
            raw = sale.paymentMethod || 
                  sale.paymentType || 
                  sale.payment_method_id || 
                  sale.payment_type_id || '';
        }

        const lower = String(raw).toLowerCase().trim();

        if (lower.includes('pix') || lower.includes('bank_transfer')) {
            return 'PIX';
        }
        if (lower.includes('credit') || lower.includes('card') || lower === 'visa' || lower === 'master' || lower === 'elo' || lower === 'amex' || lower === 'hipercard') {
            return 'Cartão de Crédito';
        }
        if (lower.includes('debit') || lower === 'debvisa' || lower === 'debmaster') {
            return 'Cartão de Débito';
        }
        if (lower.includes('ticket') || lower.includes('boleto') || lower.includes('bolbradesco')) {
            return 'Boleto Bancário';
        }
        if (lower.includes('account_money') || lower.includes('saldo')) {
            return 'Saldo Mercado Pago';
        }
        if (lower.includes('cash') || lower.includes('dinheiro') || lower.includes('especie')) {
            return 'Dinheiro / Espécie';
        }

        if (sale.saleType === 'manual') {
            if (sale.paymentDetails && sale.paymentDetails.method) {
                const m = String(sale.paymentDetails.method).toLowerCase();
                if (m.includes('pix')) return 'PIX';
                if (m.includes('card') || m.includes('credit')) return 'Cartão de Crédito';
                if (m.includes('debit')) return 'Cartão de Débito';
                if (m.includes('cash') || m.includes('dinheiro')) return 'Dinheiro / Espécie';
            }
            return 'Venda Manual';
        }

        if (!raw) return 'Mercado Pago (Outros)';

        const formatMap = {
            'pix': 'PIX',
            'card': 'Cartão de Crédito',
            'credit': 'Cartão de Crédito',
            'debit': 'Cartão de Débito',
            'ticket': 'Boleto Bancário',
            'cash': 'Dinheiro / Espécie'
        };
        return formatMap[lower] || raw.charAt(0).toUpperCase() + raw.slice(1);
    };

    const populateBIFilters = () => {
        if (!biUnitFilter || !biInstructorFilter) return;

        const currentUnitVal = biUnitFilter.value;
        const currentInstVal = biInstructorFilter.value;
        const currentGradVal = biGraduationFilter ? biGraduationFilter.value : '';

        const units = new Set();
        const instructors = new Set();
        const graduations = new Set();

        allSales.forEach(sale => {
            const u = sale.userUnit || sale.unit || sale.unidade;
            if (u && u.trim() !== '') units.add(u.trim());

            const inst = sale.userProfessor || sale.professor || sale.selectedProfessor || sale.instructor;
            if (inst && inst.trim() !== '') instructors.add(inst.trim());

            const g = getSaleGraduation(sale);
            if (g && g !== 'Venda Direta / Sem Faixa') graduations.add(g);
        });

        let unitOptionsHtml = '<option value="">Todas as Unidades</option>';
        Array.from(units).sort().forEach(u => {
            unitOptionsHtml += `<option value="${u}" ${u === currentUnitVal ? 'selected' : ''}>${u}</option>`;
        });
        biUnitFilter.innerHTML = unitOptionsHtml;

        let instOptionsHtml = '<option value="">Todos os Instrutores</option>';
        Array.from(instructors).sort().forEach(inst => {
            instOptionsHtml += `<option value="${inst}" ${inst === currentInstVal ? 'selected' : ''}>${inst}</option>`;
        });
        biInstructorFilter.innerHTML = instOptionsHtml;

        if (biGraduationFilter) {
            let gradOptionsHtml = '<option value="">Todas as Graduações</option>';
            Array.from(graduations).sort().forEach(g => {
                gradOptionsHtml += `<option value="${g}" ${g === currentGradVal ? 'selected' : ''}>${g}</option>`;
            });
            biGraduationFilter.innerHTML = gradOptionsHtml;
        }
    };

    const updateBIDashboard = () => {
        if (!biKpiContainer) return;

        const period = biPeriodFilter ? biPeriodFilter.value : '30_days';
        const selectedUnit = biUnitFilter ? biUnitFilter.value : '';
        const selectedInstructor = biInstructorFilter ? biInstructorFilter.value : '';
        const selectedGraduation = biGraduationFilter ? biGraduationFilter.value : '';
        const statusFilterVal = biStatusFilter ? biStatusFilter.value : 'approved_only';

        const now = new Date();
        let startDateLimit = null;
        let endDateLimit = null;

        if (period === 'this_month') {
            startDateLimit = new Date(now.getFullYear(), now.getMonth(), 1);
        } else if (period === 'last_month') {
            startDateLimit = new Date(now.getFullYear(), now.getMonth() - 1, 1);
            endDateLimit = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);
        } else if (period === '30_days') {
            startDateLimit = new Date(now.getTime() - (30 * 24 * 60 * 60 * 1000));
        } else if (period === '90_days') {
            startDateLimit = new Date(now.getTime() - (90 * 24 * 60 * 60 * 1000));
        } else if (period === 'this_year') {
            startDateLimit = new Date(now.getFullYear(), 0, 1);
        } else if (period === 'custom') {
            if (biStartDate && biStartDate.value) {
                startDateLimit = new Date(biStartDate.value + 'T00:00:00');
            }
            if (biEndDate && biEndDate.value) {
                endDateLimit = new Date(biEndDate.value + 'T23:59:59');
            }
        }

        const filteredSales = allSales.filter(sale => {
            const saleDate = getSaleDateObj(sale);
            if (startDateLimit && (!saleDate || saleDate < startDateLimit)) return false;
            if (endDateLimit && (!saleDate || saleDate > endDateLimit)) return false;

            const unit = sale.userUnit || sale.unit || sale.unidade || '';
            if (selectedUnit && unit !== selectedUnit) return false;

            const inst = sale.userProfessor || sale.professor || sale.selectedProfessor || sale.instructor || '';
            if (selectedInstructor && inst !== selectedInstructor) return false;

            const grad = getSaleGraduation(sale);
            if (selectedGraduation && grad !== selectedGraduation) return false;

            const status = (sale.paymentStatus || '').toLowerCase();
            if (statusFilterVal === 'approved_only') {
                if (status !== 'paid' && status !== 'approved' && status !== 'pago' && status !== 'concluido') return false;
            } else if (statusFilterVal === 'pending') {
                if (status !== 'pending' && status !== 'aguardando') return false;
            }

            return true;
        });

        // 1. Metrics Calculations
        const totalSalesCount = filteredSales.length;
        const totalRevenueCents = filteredSales.reduce((acc, s) => acc + getSaleAmountInCents(s), 0);
        const totalRevenue = totalRevenueCents / 100;
        const avgTicket = totalSalesCount > 0 ? totalRevenue / totalSalesCount : 0;

        const paidSalesCount = filteredSales.filter(s => {
            const st = (s.paymentStatus || '').toLowerCase();
            return st === 'paid' || st === 'approved' || st === 'pago' || st === 'concluido';
        }).length;
        const approvalRate = totalSalesCount > 0 ? Math.round((paidSalesCount / totalSalesCount) * 100) : 0;

        const unitAgg = {};
        const instAgg = {};
        const prodAgg = {};
        const prodCategoryMap = {};
        const payAgg = {};
        const gradAgg = {};
        const dowRevenue = [0, 0, 0, 0, 0, 0, 0];
        const timeAgg = {};

        filteredSales.forEach(sale => {
            const amount = getSaleAmountInCents(sale) / 100;

            // Unit
            const unit = sale.userUnit || sale.unit || sale.unidade || 'Outras Unidades';
            if (!unitAgg[unit]) unitAgg[unit] = { count: 0, revenue: 0 };
            unitAgg[unit].count += 1;
            unitAgg[unit].revenue += amount;

            // Instructor
            const inst = sale.userProfessor || sale.professor || sale.selectedProfessor || sale.instructor || 'Venda Direta';
            if (!instAgg[inst]) instAgg[inst] = { count: 0, revenue: 0 };
            instAgg[inst].count += 1;
            instAgg[inst].revenue += amount;

            // Graduation
            const grad = getSaleGraduation(sale);
            if (!gradAgg[grad]) gradAgg[grad] = { count: 0, revenue: 0 };
            gradAgg[grad].count += 1;
            gradAgg[grad].revenue += amount;

            // Product & Category
            const prodName = sale.productName || 'Produto Genérico';
            const catName = getSaleCategory(sale);
            prodCategoryMap[prodName] = catName;

            if (!prodAgg[prodName]) prodAgg[prodName] = { count: 0, revenue: 0, category: catName };
            prodAgg[prodName].count += 1;
            prodAgg[prodName].revenue += amount;

            if (sale.recommendedItems && Array.isArray(sale.recommendedItems)) {
                sale.recommendedItems.forEach(item => {
                    const rName = item.productName || 'Item Extra';
                    const rPrice = (item.price || 0) * (item.quantity || 1);
                    const rCat = getSaleCategory({ productName: rName, ...item });
                    prodCategoryMap[rName] = rCat;
                    if (!prodAgg[rName]) prodAgg[rName] = { count: 0, revenue: 0, category: rCat };
                    prodAgg[rName].count += (item.quantity || 1);
                    prodAgg[rName].revenue += rPrice;
                });
            }

            // Payment method
            const pMethod = getPaymentMethodLabel(sale);
            if (!payAgg[pMethod]) payAgg[pMethod] = 0;
            payAgg[pMethod] += amount;

            // Date & DOW
            const d = getSaleDateObj(sale);
            if (d) {
                dowRevenue[d.getDay()] += amount;
                const isMonthly = (period === 'all' || period === 'this_year' || period === '90_days');
                const sortKey = isMonthly
                    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
                    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                const label = isMonthly
                    ? `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`
                    : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
                
                if (!timeAgg[sortKey]) timeAgg[sortKey] = { label, amount: 0, sortKey };
                timeAgg[sortKey].amount += amount;
            }
        });

        const sortedUnits = Object.entries(unitAgg).sort((a, b) => b[1].revenue - a[1].revenue);
        const topUnit = sortedUnits.length > 0 ? sortedUnits[0] : null;

        const sortedInstructors = Object.entries(instAgg).sort((a, b) => b[1].revenue - a[1].revenue);
        const topInstructor = sortedInstructors.length > 0 ? sortedInstructors[0] : null;

        const sortedGraduations = Object.entries(gradAgg).sort((a, b) => b[1].revenue - a[1].revenue);

        // KPI Cards HTML
        biKpiContainer.innerHTML = `
            <div class="glass-card bg-gradient-to-br from-blue-600/10 to-indigo-600/10 dark:from-blue-600/20 dark:to-indigo-600/20 p-4 rounded-3xl border border-blue-200 dark:border-blue-800/40 shadow-sm flex flex-col justify-between overflow-hidden">
                <div class="flex items-center justify-between gap-2 mb-1.5">
                    <span class="text-gray-500 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider truncate">Faturamento Total</span>
                    <div class="w-8 h-8 rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400 flex items-center justify-center text-sm flex-shrink-0">
                        <i class="fas fa-sack-dollar"></i>
                    </div>
                </div>
                <div>
                    <p class="text-xl xl:text-2xl font-extrabold text-blue-600 dark:text-blue-400 tracking-tight truncate" title="${totalRevenue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}">
                        ${totalRevenue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                    </p>
                    <p class="text-[10px] text-gray-400 mt-1 font-medium truncate">${totalSalesCount} transações</p>
                </div>
            </div>

            <div class="glass-card bg-gradient-to-br from-emerald-600/10 to-teal-600/10 dark:from-emerald-600/20 dark:to-teal-600/20 p-4 rounded-3xl border border-emerald-200 dark:border-emerald-800/40 shadow-sm flex flex-col justify-between overflow-hidden">
                <div class="flex items-center justify-between gap-2 mb-1.5">
                    <span class="text-gray-500 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider truncate">Total de Vendas</span>
                    <div class="w-8 h-8 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center text-sm flex-shrink-0">
                        <i class="fas fa-shopping-cart"></i>
                    </div>
                </div>
                <div>
                    <p class="text-xl xl:text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 tracking-tight truncate">${totalSalesCount.toLocaleString('pt-BR')}</p>
                    <p class="text-[10px] text-gray-400 mt-1 font-medium truncate">Vendas finalizadas</p>
                </div>
            </div>

            <div class="glass-card bg-gradient-to-br from-purple-600/10 to-pink-600/10 dark:from-purple-600/20 dark:to-pink-600/20 p-4 rounded-3xl border border-purple-200 dark:border-purple-800/40 shadow-sm flex flex-col justify-between overflow-hidden">
                <div class="flex items-center justify-between gap-2 mb-1.5">
                    <span class="text-gray-500 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider truncate">Ticket Médio</span>
                    <div class="w-8 h-8 rounded-xl bg-purple-500/10 text-purple-600 dark:text-purple-400 flex items-center justify-center text-sm flex-shrink-0">
                        <i class="fas fa-receipt"></i>
                    </div>
                </div>
                <div>
                    <p class="text-xl xl:text-2xl font-extrabold text-purple-600 dark:text-purple-400 tracking-tight truncate" title="${avgTicket.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}">
                        ${avgTicket.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                    </p>
                    <p class="text-[10px] text-gray-400 mt-1 font-medium truncate">Por pedido</p>
                </div>
            </div>

            <div class="glass-card bg-gradient-to-br from-amber-600/10 to-orange-600/10 dark:from-amber-600/20 dark:to-orange-600/20 p-4 rounded-3xl border border-amber-200 dark:border-amber-800/40 shadow-sm flex flex-col justify-between overflow-hidden">
                <div class="flex items-center justify-between gap-2 mb-1.5">
                    <span class="text-gray-500 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider truncate">Top Unidade</span>
                    <div class="w-8 h-8 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center text-sm flex-shrink-0">
                        <i class="fas fa-building text-amber-500"></i>
                    </div>
                </div>
                <div>
                    <p class="text-lg xl:text-xl font-extrabold text-amber-600 dark:text-amber-400 tracking-tight truncate" title="${topUnit ? topUnit[0] : 'N/A'}">
                        ${topUnit ? topUnit[0] : 'N/A'}
                    </p>
                    <p class="text-[10px] text-gray-400 mt-1 font-medium truncate">${topUnit ? topUnit[1].revenue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'R$ 0,00'}</p>
                </div>
            </div>

            <div class="glass-card bg-gradient-to-br from-indigo-600/10 to-cyan-600/10 dark:from-indigo-600/20 dark:to-cyan-600/20 p-4 rounded-3xl border border-indigo-200 dark:border-indigo-800/40 shadow-sm flex flex-col justify-between overflow-hidden">
                <div class="flex items-center justify-between gap-2 mb-1.5">
                    <span class="text-gray-500 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider truncate">Top Instrutor</span>
                    <div class="w-8 h-8 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center text-sm flex-shrink-0">
                        <i class="fas fa-user-ninja text-indigo-500"></i>
                    </div>
                </div>
                <div>
                    <p class="text-lg xl:text-xl font-extrabold text-indigo-600 dark:text-indigo-400 tracking-tight truncate" title="${topInstructor ? topInstructor[0] : 'N/A'}">
                        ${topInstructor ? topInstructor[0] : 'N/A'}
                    </p>
                    <p class="text-[10px] text-gray-400 mt-1 font-medium truncate">${topInstructor ? topInstructor[1].revenue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'R$ 0,00'}</p>
                </div>
            </div>

            <div class="glass-card bg-gradient-to-br from-rose-600/10 to-red-600/10 dark:from-rose-600/20 dark:to-red-600/20 p-4 rounded-3xl border border-rose-200 dark:border-rose-800/40 shadow-sm flex flex-col justify-between overflow-hidden">
                <div class="flex items-center justify-between gap-2 mb-1.5">
                    <span class="text-gray-500 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider truncate">Taxa de Conclusão</span>
                    <div class="w-8 h-8 rounded-xl bg-rose-500/10 text-rose-600 dark:text-rose-400 flex items-center justify-center text-sm flex-shrink-0">
                        <i class="fas fa-check-circle"></i>
                    </div>
                </div>
                <div>
                    <p class="text-xl xl:text-2xl font-extrabold text-rose-600 dark:text-rose-400 tracking-tight truncate">${approvalRate}%</p>
                    <p class="text-[10px] text-gray-400 mt-1 font-medium truncate">${paidSalesCount} pagas de ${totalSalesCount}</p>
                </div>
            </div>
        `;

        if (typeof Chart === 'undefined') {
            console.warn('[BI Dashboard] Chart.js não está carregado.');
            return;
        }

        const isDark = document.documentElement.classList.contains('dark');
        const textColor = isDark ? '#9ca3af' : '#4b5563';
        const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';

        // 2. Chart 1: Timeline
        if (biChartTimeline) biChartTimeline.destroy();
        const ctxTimeline = document.getElementById('bi-chart-timeline');
        if (ctxTimeline) {
            const sortedTimelineEntries = Object.values(timeAgg).sort((a, b) => a.sortKey.localeCompare(b.sortKey));
            const labels = sortedTimelineEntries.map(e => e.label);
            const data = sortedTimelineEntries.map(e => e.amount);
            biChartTimeline = new Chart(ctxTimeline.getContext('2d'), {
                type: 'line',
                data: {
                    labels: labels.length > 0 ? labels : ['Sem dados'],
                    datasets: [{
                        label: 'Faturamento (R$)',
                        data: data.length > 0 ? data : [0],
                        borderColor: '#3b82f6',
                        backgroundColor: 'rgba(59, 130, 246, 0.15)',
                        borderWidth: 3,
                        fill: true,
                        tension: 0.35,
                        pointBackgroundColor: '#3b82f6',
                        pointRadius: 4
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => `Faturamento: R$ ${ctx.parsed.y.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
                            }
                        }
                    },
                    scales: {
                        x: { grid: { color: gridColor }, ticks: { color: textColor, font: { size: 10 } } },
                        y: {
                            beginAtZero: true,
                            grid: { color: gridColor },
                            ticks: {
                                color: textColor,
                                font: { size: 10 },
                                callback: val => 'R$ ' + (val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val)
                            }
                        }
                    }
                }
            });
        }

        // 3. Chart 2: Units
        if (biChartUnits) biChartUnits.destroy();
        const ctxUnits = document.getElementById('bi-chart-units');
        if (ctxUnits) {
            const unitLabels = sortedUnits.map(u => u[0]);
            const unitRevenues = sortedUnits.map(u => u[1].revenue);
            biChartUnits = new Chart(ctxUnits.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: unitLabels.length > 0 ? unitLabels : ['Sem dados'],
                    datasets: [{
                        label: 'Faturamento (R$)',
                        data: unitRevenues.length > 0 ? unitRevenues : [0],
                        backgroundColor: 'rgba(99, 102, 241, 0.75)',
                        borderColor: '#6366f1',
                        borderWidth: 1,
                        borderRadius: 8
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => `Faturamento: R$ ${ctx.parsed.y.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
                            }
                        }
                    },
                    scales: {
                        x: { grid: { display: false }, ticks: { color: textColor, font: { size: 10 } } },
                        y: {
                            beginAtZero: true,
                            grid: { color: gridColor },
                            ticks: {
                                color: textColor,
                                font: { size: 10 },
                                callback: val => 'R$ ' + (val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val)
                            }
                        }
                    }
                }
            });
        }

        // 4. Chart 3: Instructors
        if (biChartInstructors) biChartInstructors.destroy();
        const ctxInstructors = document.getElementById('bi-chart-instructors');
        if (ctxInstructors) {
            const instLabels = sortedInstructors.map(i => i[0]);
            const instRevenues = sortedInstructors.map(i => i[1].revenue);
            biChartInstructors = new Chart(ctxInstructors.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: instLabels.length > 0 ? instLabels : ['Sem dados'],
                    datasets: [{
                        label: 'Faturamento (R$)',
                        data: instRevenues.length > 0 ? instRevenues : [0],
                        backgroundColor: 'rgba(16, 185, 129, 0.75)',
                        borderColor: '#10b981',
                        borderWidth: 1,
                        borderRadius: 8
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => `Faturamento: R$ ${ctx.parsed.y.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
                            }
                        }
                    },
                    scales: {
                        x: { grid: { display: false }, ticks: { color: textColor, font: { size: 10 } } },
                        y: {
                            beginAtZero: true,
                            grid: { color: gridColor },
                            ticks: {
                                color: textColor,
                                font: { size: 10 },
                                callback: val => 'R$ ' + (val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val)
                            }
                        }
                    }
                }
            });
        }

        // Populate bi-prod-exclude-picker & bi-cat-exclude-picker options dynamically
        const biProdLimit = document.getElementById('bi-prod-limit');
        const biProdSort = document.getElementById('bi-prod-sort');
        const biProdExcludePicker = document.getElementById('bi-prod-exclude-picker');
        const biCatExcludePicker = document.getElementById('bi-cat-exclude-picker');
        const biProdExcludedPills = document.getElementById('bi-prod-excluded-pills');

        if (biProdExcludePicker) {
            const allProdNames = Object.keys(prodAgg).sort();
            let excludeOptsHtml = '<option value="">+ Excluir Produto...</option>';
            allProdNames.forEach(pName => {
                if (!biExcludedProducts.has(pName)) {
                    excludeOptsHtml += `<option value="${pName}">🚫 ${pName}</option>`;
                }
            });
            biProdExcludePicker.innerHTML = excludeOptsHtml;
        }

        if (biCatExcludePicker) {
            const allCatSet = new Set(Object.values(prodCategoryMap));
            if (typeof allProducts !== 'undefined' && Array.isArray(allProducts)) {
                allProducts.forEach(p => {
                    const c = p.category || p.categoria;
                    if (c && String(c).trim() !== '') allCatSet.add(String(c).trim());
                });
            }
            const allCategories = Array.from(allCatSet).sort();
            let catOptsHtml = '<option value="">+ Excluir Categoria...</option>';
            allCategories.forEach(catName => {
                if (!biExcludedCategories.has(catName)) {
                    catOptsHtml += `<option value="${catName}">📁 Categoria: ${catName}</option>`;
                }
            });
            biCatExcludePicker.innerHTML = catOptsHtml;
        }

        if (biProdExcludedPills) {
            if (biExcludedProducts.size === 0 && biExcludedCategories.size === 0) {
                biProdExcludedPills.innerHTML = '';
            } else {
                let pillsHtml = '<span class="text-[10px] font-bold text-gray-400 uppercase mr-1 flex items-center">Excluídos:</span>';
                
                // Categories pills
                biExcludedCategories.forEach(catName => {
                    const escaped = catName.replace(/'/g, "\\'");
                    pillsHtml += `
                        <span class="inline-flex items-center gap-1.5 text-[10px] font-bold px-2 py-0.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800/40">
                            <span>📁 Cat: ${catName}</span>
                            <button type="button" onclick="removeBIExcludedCategory('${escaped}')" class="hover:text-amber-800 dark:hover:text-amber-200 font-extrabold focus:outline-none">&times;</button>
                        </span>
                    `;
                });

                // Product pills
                biExcludedProducts.forEach(pName => {
                    const escaped = pName.replace(/'/g, "\\'");
                    pillsHtml += `
                        <span class="inline-flex items-center gap-1.5 text-[10px] font-bold px-2 py-0.5 rounded-lg bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800/40">
                            <span>🚫 ${pName}</span>
                            <button type="button" onclick="removeBIExcludedProduct('${escaped}')" class="hover:text-red-800 dark:hover:text-red-200 font-extrabold focus:outline-none">&times;</button>
                        </span>
                    `;
                });

                pillsHtml += `
                    <button type="button" onclick="clearAllBIExcludedProducts()" class="text-[10px] font-bold text-gray-400 hover:text-red-500 underline ml-1">Limpar todos</button>
                `;
                biProdExcludedPills.innerHTML = pillsHtml;
            }
        }

        // 5. Chart 4: Top Products
        if (biChartProducts) biChartProducts.destroy();
        const ctxProducts = document.getElementById('bi-chart-products');
        if (ctxProducts) {
            const sortMode = biProdSort ? biProdSort.value : 'revenue';
            const limitVal = biProdLimit ? biProdLimit.value : '7';

            let prodEntries = Object.entries(prodAgg);

            // Filter out all excluded products AND excluded categories
            if (biExcludedProducts.size > 0 || biExcludedCategories.size > 0) {
                prodEntries = prodEntries.filter(([pName]) => {
                    if (biExcludedProducts.has(pName)) return false;
                    const cat = prodCategoryMap[pName];
                    if (cat && biExcludedCategories.has(cat)) return false;
                    return true;
                });
            }

            // Sort by Revenue or Count
            if (sortMode === 'count') {
                prodEntries.sort((a, b) => b[1].count - a[1].count);
            } else {
                prodEntries.sort((a, b) => b[1].revenue - a[1].revenue);
            }

            // Limit products count
            if (limitVal !== 'all') {
                const limitNum = parseInt(limitVal, 10) || 7;
                prodEntries = prodEntries.slice(0, limitNum);
            }

            const prodLabels = prodEntries.map(p => p[0]);
            const prodValues = prodEntries.map(p => sortMode === 'count' ? p[1].count : p[1].revenue);
            const valueLabel = sortMode === 'count' ? 'Unidades Vendidas' : 'Faturamento (R$)';

            // Dynamically adjust container height if showing many products
            const canvasContainer = ctxProducts.parentElement;
            if (canvasContainer) {
                const itemCount = prodLabels.length;
                if (itemCount > 10) {
                    canvasContainer.style.minHeight = `${Math.max(300, itemCount * 28)}px`;
                } else {
                    canvasContainer.style.minHeight = '300px';
                }
            }

            biChartProducts = new Chart(ctxProducts.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: prodLabels.length > 0 ? prodLabels : ['Sem dados'],
                    datasets: [{
                        label: valueLabel,
                        data: prodValues.length > 0 ? prodValues : [0],
                        backgroundColor: sortMode === 'count' ? 'rgba(236, 72, 153, 0.75)' : 'rgba(245, 158, 11, 0.75)',
                        borderColor: sortMode === 'count' ? '#ec4899' : '#f59e0b',
                        borderWidth: 1,
                        borderRadius: 8
                    }]
                },
                options: {
                    indexAxis: 'y',
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => {
                                    const val = ctx.parsed.x;
                                    return sortMode === 'count'
                                        ? ` Qtd Vendida: ${val} un.`
                                        : ` Faturamento: R$ ${val.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
                                }
                            }
                        }
                    },
                    scales: {
                        x: {
                            beginAtZero: true,
                            grid: { color: gridColor },
                            ticks: {
                                color: textColor,
                                font: { size: 10 },
                                callback: val => sortMode === 'count'
                                    ? val
                                    : 'R$ ' + (val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val)
                            }
                        },
                        y: { grid: { display: false }, ticks: { color: textColor, font: { size: 10 } } }
                    }
                }
            });
        }

        // 6. Chart 5: Payment Methods
        if (biChartPaymentMethods) biChartPaymentMethods.destroy();
        const ctxPay = document.getElementById('bi-chart-payment-methods');
        if (ctxPay) {
            const payEntries = Object.entries(payAgg).sort((a, b) => b[1] - a[1]);
            const payLabels = payEntries.map(p => p[0]);
            const payValues = payEntries.map(p => p[1]);

            const colorPalette = {
                'PIX': 'rgba(16, 185, 129, 0.85)',
                'Cartão de Crédito': 'rgba(59, 130, 246, 0.85)',
                'Cartão de Débito': 'rgba(99, 102, 241, 0.85)',
                'Boleto Bancário': 'rgba(245, 158, 11, 0.85)',
                'Dinheiro / Espécie': 'rgba(168, 85, 247, 0.85)',
                'Saldo Mercado Pago': 'rgba(6, 182, 212, 0.85)',
                'Venda Manual': 'rgba(236, 72, 153, 0.85)',
                'Mercado Pago (Outros)': 'rgba(107, 114, 128, 0.85)'
            };

            const defaultColors = [
                'rgba(16, 185, 129, 0.85)',
                'rgba(59, 130, 246, 0.85)',
                'rgba(168, 85, 247, 0.85)',
                'rgba(245, 158, 11, 0.85)',
                'rgba(236, 72, 153, 0.85)',
                'rgba(6, 182, 212, 0.85)'
            ];

            const backgroundColors = payLabels.map((lbl, idx) => colorPalette[lbl] || defaultColors[idx % defaultColors.length]);
            const totalPayRevenue = payValues.reduce((a, b) => a + b, 0);

            biChartPaymentMethods = new Chart(ctxPay.getContext('2d'), {
                type: 'doughnut',
                data: {
                    labels: payLabels.length > 0 ? payLabels : ['Sem dados'],
                    datasets: [{
                        data: payValues.length > 0 ? payValues : [1],
                        backgroundColor: backgroundColors,
                        borderWidth: 2,
                        borderColor: isDark ? '#1a1a1a' : '#ffffff'
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { position: 'bottom', labels: { color: textColor, font: { size: 11, weight: 'bold' } } },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => {
                                    const val = ctx.parsed;
                                    const pct = totalPayRevenue > 0 ? ((val / totalPayRevenue) * 100).toFixed(1) : 0;
                                    return ` ${ctx.label}: R$ ${val.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} (${pct}%)`;
                                }
                            }
                        }
                    }
                }
            });
        }

        // 7. Chart 6: Graduation
        if (biChartGraduation) biChartGraduation.destroy();
        const ctxGrad = document.getElementById('bi-chart-graduation');
        if (ctxGrad) {
            const gradLabels = sortedGraduations.map(g => g[0]);
            const gradRevenues = sortedGraduations.map(g => g[1].revenue);

            biChartGraduation = new Chart(ctxGrad.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: gradLabels.length > 0 ? gradLabels : ['Sem dados'],
                    datasets: [{
                        label: 'Faturamento (R$)',
                        data: gradRevenues.length > 0 ? gradRevenues : [0],
                        backgroundColor: 'rgba(6, 182, 212, 0.75)',
                        borderColor: '#06b6d4',
                        borderWidth: 1,
                        borderRadius: 8
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => `Faturamento: R$ ${ctx.parsed.y.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
                            }
                        }
                    },
                    scales: {
                        x: { grid: { display: false }, ticks: { color: textColor, font: { size: 10 } } },
                        y: {
                            beginAtZero: true,
                            grid: { color: gridColor },
                            ticks: {
                                color: textColor,
                                font: { size: 10 },
                                callback: val => 'R$ ' + (val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val)
                            }
                        }
                    }
                }
            });
        }

        // 8. Chart 7: Day of Week
        if (biChartDow) biChartDow.destroy();
        const ctxDow = document.getElementById('bi-chart-dow');
        if (ctxDow) {
            biChartDow = new Chart(ctxDow.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'],
                    datasets: [{
                        label: 'Faturamento (R$)',
                        data: dowRevenue,
                        backgroundColor: 'rgba(244, 63, 94, 0.75)',
                        borderColor: '#f43f5e',
                        borderWidth: 1,
                        borderRadius: 8
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => `Faturamento: R$ ${ctx.parsed.y.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
                            }
                        }
                    },
                    scales: {
                        x: { grid: { display: false }, ticks: { color: textColor, font: { size: 10 } } },
                        y: {
                            beginAtZero: true,
                            grid: { color: gridColor },
                            ticks: {
                                color: textColor,
                                font: { size: 10 },
                                callback: val => 'R$ ' + (val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val)
                            }
                        }
                    }
                }
            });
        }

        // 9. BI Tables
        if (biTableUnits) {
            if (sortedUnits.length === 0) {
                biTableUnits.innerHTML = '<tr><td colspan="4" class="py-4 text-center text-gray-400 italic">Sem vendas registradas no período.</td></tr>';
            } else {
                biTableUnits.innerHTML = sortedUnits.map(([unitName, data]) => {
                    const ticket = data.count > 0 ? data.revenue / data.count : 0;
                    const pct = totalRevenue > 0 ? Math.round((data.revenue / totalRevenue) * 100) : 0;
                    return `
                        <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
                            <td class="py-3 font-bold text-gray-900 dark:text-white">
                                <div class="flex items-center gap-2">
                                    <span>${unitName}</span>
                                    <span class="text-[9px] px-1.5 py-0.5 rounded-full bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 font-semibold">${pct}%</span>
                                </div>
                            </td>
                            <td class="py-3 text-center text-gray-600 dark:text-gray-300 font-semibold">${data.count}</td>
                            <td class="py-3 text-right font-extrabold text-blue-600 dark:text-blue-400">${data.revenue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
                            <td class="py-3 text-right text-gray-500 dark:text-gray-400 font-medium">${ticket.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
                        </tr>
                    `;
                }).join('');
            }
        }

        if (biTableInstructors) {
            if (sortedInstructors.length === 0) {
                biTableInstructors.innerHTML = '<tr><td colspan="4" class="py-4 text-center text-gray-400 italic">Sem vendas registradas no período.</td></tr>';
            } else {
                biTableInstructors.innerHTML = sortedInstructors.map(([instName, data]) => {
                    const ticket = data.count > 0 ? data.revenue / data.count : 0;
                    const pct = totalRevenue > 0 ? Math.round((data.revenue / totalRevenue) * 100) : 0;
                    return `
                        <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
                            <td class="py-3 font-bold text-gray-900 dark:text-white">
                                <div class="flex items-center gap-2">
                                    <span>${instName}</span>
                                    <span class="text-[9px] px-1.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400 font-semibold">${pct}%</span>
                                </div>
                            </td>
                            <td class="py-3 text-center text-gray-600 dark:text-gray-300 font-semibold">${data.count}</td>
                            <td class="py-3 text-right font-extrabold text-emerald-600 dark:text-emerald-400">${data.revenue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
                            <td class="py-3 text-right text-gray-500 dark:text-gray-400 font-medium">${ticket.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
                        </tr>
                    `;
                }).join('');
            }
        }

        if (biTableGraduations) {
            if (sortedGraduations.length === 0) {
                biTableGraduations.innerHTML = '<tr><td colspan="4" class="py-4 text-center text-gray-400 italic">Sem vendas registradas no período.</td></tr>';
            } else {
                biTableGraduations.innerHTML = sortedGraduations.map(([gradName, data]) => {
                    const ticket = data.count > 0 ? data.revenue / data.count : 0;
                    const pct = totalRevenue > 0 ? Math.round((data.revenue / totalRevenue) * 100) : 0;
                    return `
                        <tr class="hover:bg-gray-50 dark:hover:bg-gray-800/40 transition-colors">
                            <td class="py-3 font-bold text-gray-900 dark:text-white">
                                <div class="flex items-center gap-2">
                                    <span>${gradName}</span>
                                    <span class="text-[9px] px-1.5 py-0.5 rounded-full bg-cyan-50 dark:bg-cyan-900/30 text-cyan-600 dark:text-cyan-400 font-semibold">${pct}%</span>
                                </div>
                            </td>
                            <td class="py-3 text-center text-gray-600 dark:text-gray-300 font-semibold">${data.count}</td>
                            <td class="py-3 text-right font-extrabold text-cyan-600 dark:text-cyan-400">${data.revenue.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
                            <td class="py-3 text-right text-gray-500 dark:text-gray-400 font-medium">${ticket.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
                        </tr>
                    `;
                }).join('');
            }
        }

        // 10. BI Side-by-Side Comparator Logic
        const cmpSelectA = document.getElementById('bi-cmp-select-a');
        const cmpSelectB = document.getElementById('bi-cmp-select-b');
        const cmpLabelA = document.getElementById('bi-cmp-label-a');
        const cmpLabelB = document.getElementById('bi-cmp-label-b');
        const cmpCardsContainer = document.getElementById('bi-cmp-cards-container');
        const ctxComparison = document.getElementById('bi-chart-comparison');

        if (cmpSelectA && cmpSelectB && cmpCardsContainer) {
            const isUnitMode = biCompareMode === 'unit';
            const entityAgg = isUnitMode ? unitAgg : instAgg;
            const sortedEntities = Object.entries(entityAgg).sort((a, b) => b[1].revenue - a[1].revenue);
            const entityList = sortedEntities.map(e => e[0]);

            if (cmpLabelA) cmpLabelA.textContent = isUnitMode ? 'Primeira Unidade (A)' : 'Primeiro Professor (A)';
            if (cmpLabelB) cmpLabelB.textContent = isUnitMode ? 'Segunda Unidade (B)' : 'Segundo Professor (B)';

            if (entityList.length > 0) {
                if (!biCompareTargetA || !entityList.includes(biCompareTargetA)) {
                    biCompareTargetA = entityList[0];
                }
                if (!biCompareTargetB || !entityList.includes(biCompareTargetB)) {
                    biCompareTargetB = entityList.length > 1 ? entityList[1] : entityList[0];
                }
            }

            // Populate Selectors A & B
            let optsAHtml = '';
            let optsBHtml = '';
            entityList.forEach(eName => {
                optsAHtml += `<option value="${eName}" ${eName === biCompareTargetA ? 'selected' : ''}>${eName}</option>`;
                optsBHtml += `<option value="${eName}" ${eName === biCompareTargetB ? 'selected' : ''}>${eName}</option>`;
            });
            cmpSelectA.innerHTML = optsAHtml || '<option value="">Sem dados</option>';
            cmpSelectB.innerHTML = optsBHtml || '<option value="">Sem dados</option>';

            // Helper to compute stats for a single entity
            const getEntityStats = (entityName) => {
                if (!entityName) return { revenue: 0, count: 0, ticket: 0, topProduct: 'N/A', topProductCount: 0, timeAgg: {} };

                const entitySales = filteredSales.filter(sale => {
                    if (isUnitMode) {
                        const u = sale.userUnit || sale.unit || sale.unidade || 'Outras Unidades';
                        return u === entityName;
                    } else {
                        const inst = sale.userProfessor || sale.professor || sale.selectedProfessor || sale.instructor || 'Venda Direta';
                        return inst === entityName;
                    }
                });

                let revenueCents = 0;
                const prodCounts = {};
                const timeMap = {};

                entitySales.forEach(sale => {
                    const amtCents = getSaleAmountInCents(sale);
                    revenueCents += amtCents;

                    const pName = sale.productName || 'Produto Genérico';
                    if (!prodCounts[pName]) prodCounts[pName] = 0;
                    prodCounts[pName] += 1;

                    const d = getSaleDateObj(sale);
                    if (d) {
                        const isMonthly = (period === 'all' || period === 'this_year' || period === '90_days');
                        const sortKey = isMonthly
                            ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
                            : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                        const label = isMonthly
                            ? `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`
                            : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
                        if (!timeMap[sortKey]) timeMap[sortKey] = { label, amount: 0, sortKey };
                        timeMap[sortKey].amount += amtCents / 100;
                    }
                });

                const count = entitySales.length;
                const revenue = revenueCents / 100;
                const ticket = count > 0 ? revenue / count : 0;

                const sortedProds = Object.entries(prodCounts).sort((a, b) => b[1] - a[1]);
                const topProduct = sortedProds.length > 0 ? sortedProds[0][0] : 'N/A';
                const topProductCount = sortedProds.length > 0 ? sortedProds[0][1] : 0;

                return { revenue, count, ticket, topProduct, topProductCount, timeAgg: timeMap };
            };

            const statsA = getEntityStats(biCompareTargetA);
            const statsB = getEntityStats(biCompareTargetB);

            // Render Comparison Cards
            const formatCurrency = (val) => val.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

            const getDiffBadge = (valSelf, valOther) => {
                if (valSelf === valOther || valOther === 0) return '';
                if (valSelf > valOther) {
                    const diff = valSelf - valOther;
                    const pct = Math.round((diff / valOther) * 100);
                    return `<span class="inline-flex items-center gap-1 text-[9px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">
                        <i class="fas fa-crown text-[8px]"></i> Líder (+${pct}%)
                    </span>`;
                }
                return '';
            };

            cmpCardsContainer.innerHTML = `
                <!-- Card Entity A -->
                <div class="bg-gradient-to-br from-blue-500/10 via-blue-500/5 to-transparent dark:from-blue-600/20 dark:via-blue-600/10 dark:to-transparent p-5 sm:p-6 rounded-3xl border border-blue-200 dark:border-blue-800/40 shadow-sm flex flex-col justify-between">
                    <div>
                        <div class="flex items-center justify-between gap-2 mb-4 pb-3 border-b border-blue-100 dark:border-blue-800/30">
                            <div class="flex items-center gap-2">
                                <span class="w-6 h-6 rounded-lg bg-blue-500 text-white font-extrabold text-xs flex items-center justify-center">A</span>
                                <h4 class="font-extrabold text-sm sm:text-base text-gray-900 dark:text-white truncate">${biCompareTargetA || 'Selecione...'}</h4>
                            </div>
                            ${statsA.revenue > statsB.revenue ? '<span class="text-[10px] font-black text-amber-500 bg-amber-50 dark:bg-amber-900/30 px-2 py-0.5 rounded-full border border-amber-200 dark:border-amber-800/40">🏆 Maior Faturamento</span>' : ''}
                        </div>

                        <div class="grid grid-cols-2 gap-3">
                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-blue-100/60 dark:border-blue-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Faturamento</span>
                                <p class="text-base sm:text-lg font-extrabold text-blue-600 dark:text-blue-400 tracking-tight">${formatCurrency(statsA.revenue)}</p>
                                <div class="mt-1">${getDiffBadge(statsA.revenue, statsB.revenue)}</div>
                            </div>

                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-blue-100/60 dark:border-blue-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Vendas</span>
                                <p class="text-base sm:text-lg font-extrabold text-gray-900 dark:text-white tracking-tight">${statsA.count} un.</p>
                                <div class="mt-1">${getDiffBadge(statsA.count, statsB.count)}</div>
                            </div>

                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-blue-100/60 dark:border-blue-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Ticket Médio</span>
                                <p class="text-base font-bold text-purple-600 dark:text-purple-400 tracking-tight">${formatCurrency(statsA.ticket)}</p>
                                <div class="mt-1">${getDiffBadge(statsA.ticket, statsB.ticket)}</div>
                            </div>

                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-blue-100/60 dark:border-blue-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Top Produto</span>
                                <p class="text-xs font-bold text-gray-800 dark:text-gray-200 truncate" title="${statsA.topProduct}">${statsA.topProduct}</p>
                                <span class="text-[9px] text-gray-400 font-medium">${statsA.topProductCount} vendid.</span>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Card Entity B -->
                <div class="bg-gradient-to-br from-purple-500/10 via-purple-500/5 to-transparent dark:from-purple-600/20 dark:via-purple-600/10 dark:to-transparent p-5 sm:p-6 rounded-3xl border border-purple-200 dark:border-purple-800/40 shadow-sm flex flex-col justify-between">
                    <div>
                        <div class="flex items-center justify-between gap-2 mb-4 pb-3 border-b border-purple-100 dark:border-purple-800/30">
                            <div class="flex items-center gap-2">
                                <span class="w-6 h-6 rounded-lg bg-purple-500 text-white font-extrabold text-xs flex items-center justify-center">B</span>
                                <h4 class="font-extrabold text-sm sm:text-base text-gray-900 dark:text-white truncate">${biCompareTargetB || 'Selecione...'}</h4>
                            </div>
                            ${statsB.revenue > statsA.revenue ? '<span class="text-[10px] font-black text-amber-500 bg-amber-50 dark:bg-amber-900/30 px-2 py-0.5 rounded-full border border-amber-200 dark:border-amber-800/40">🏆 Maior Faturamento</span>' : ''}
                        </div>

                        <div class="grid grid-cols-2 gap-3">
                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-purple-100/60 dark:border-purple-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Faturamento</span>
                                <p class="text-base sm:text-lg font-extrabold text-purple-600 dark:text-purple-400 tracking-tight">${formatCurrency(statsB.revenue)}</p>
                                <div class="mt-1">${getDiffBadge(statsB.revenue, statsA.revenue)}</div>
                            </div>

                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-purple-100/60 dark:border-purple-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Vendas</span>
                                <p class="text-base sm:text-lg font-extrabold text-gray-900 dark:text-white tracking-tight">${statsB.count} un.</p>
                                <div class="mt-1">${getDiffBadge(statsB.count, statsA.count)}</div>
                            </div>

                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-purple-100/60 dark:border-purple-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Ticket Médio</span>
                                <p class="text-base font-bold text-purple-600 dark:text-purple-400 tracking-tight">${formatCurrency(statsB.ticket)}</p>
                                <div class="mt-1">${getDiffBadge(statsB.ticket, statsA.ticket)}</div>
                            </div>

                            <div class="bg-white/80 dark:bg-[#202020]/80 p-3 rounded-2xl border border-purple-100/60 dark:border-purple-900/30">
                                <span class="text-[9px] font-bold text-gray-400 uppercase tracking-wider block mb-1">Top Produto</span>
                                <p class="text-xs font-bold text-gray-800 dark:text-gray-200 truncate" title="${statsB.topProduct}">${statsB.topProduct}</p>
                                <span class="text-[9px] text-gray-400 font-medium">${statsB.topProductCount} vendid.</span>
                            </div>
                        </div>
                    </div>
                </div>
            `;

            // Chart Comparison Timeline
            if (biChartComparison) biChartComparison.destroy();
            if (ctxComparison) {
                const allKeysSet = new Set([...Object.keys(statsA.timeAgg), ...Object.keys(statsB.timeAgg)]);
                const sortedTimelineKeys = Array.from(allKeysSet).sort();

                const labelMap = {};
                Object.values(statsA.timeAgg).forEach(item => { if (item && item.sortKey) labelMap[item.sortKey] = item.label; });
                Object.values(statsB.timeAgg).forEach(item => { if (item && item.sortKey) labelMap[item.sortKey] = item.label; });

                const labels = sortedTimelineKeys.map(k => labelMap[k] || k);
                const dataA = sortedTimelineKeys.map(k => statsA.timeAgg[k]?.amount || 0);
                const dataB = sortedTimelineKeys.map(k => statsB.timeAgg[k]?.amount || 0);

                biChartComparison = new Chart(ctxComparison.getContext('2d'), {
                    type: 'bar',
                    data: {
                        labels: sortedTimelineKeys.length > 0 ? sortedTimelineKeys : ['Sem dados'],
                        datasets: [
                            {
                                label: biCompareTargetA || 'A',
                                data: dataA.length > 0 ? dataA : [0],
                                backgroundColor: 'rgba(59, 130, 246, 0.85)',
                                borderColor: '#3b82f6',
                                borderWidth: 1,
                                borderRadius: 6
                            },
                            {
                                label: biCompareTargetB || 'B',
                                data: dataB.length > 0 ? dataB : [0],
                                backgroundColor: 'rgba(168, 85, 247, 0.85)',
                                borderColor: '#a855f7',
                                borderWidth: 1,
                                borderRadius: 6
                            }
                        ]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: {
                            legend: { position: 'top', labels: { color: textColor, font: { size: 11, weight: 'bold' } } },
                            tooltip: {
                                callbacks: {
                                    label: (ctx) => ` ${ctx.dataset.label}: R$ ${ctx.parsed.y.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`
                                }
                            }
                        },
                        scales: {
                            x: { grid: { display: false }, ticks: { color: textColor, font: { size: 10 } } },
                            y: {
                                beginAtZero: true,
                                grid: { color: gridColor },
                                ticks: {
                                    color: textColor,
                                    font: { size: 10 },
                                    callback: val => 'R$ ' + (val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val)
                                }
                            }
                        }
                    }
                });
            }
        }
    };

    // Filter event listeners for BI Dashboard
    if (biPeriodFilter) {
        biPeriodFilter.addEventListener('change', () => {
            if (biPeriodFilter.value === 'custom') {
                if (biCustomDatesContainer) biCustomDatesContainer.classList.remove('hidden');
            } else {
                if (biCustomDatesContainer) biCustomDatesContainer.classList.add('hidden');
            }
            updateBIDashboard();
        });
    }
    if (biStartDate) biStartDate.addEventListener('change', updateBIDashboard);
    if (biEndDate) biEndDate.addEventListener('change', updateBIDashboard);
    if (biUnitFilter) biUnitFilter.addEventListener('change', updateBIDashboard);
    if (biInstructorFilter) biInstructorFilter.addEventListener('change', updateBIDashboard);
    if (biGraduationFilter) biGraduationFilter.addEventListener('change', updateBIDashboard);
    if (biStatusFilter) biStatusFilter.addEventListener('change', updateBIDashboard);

    const biProdLimit = document.getElementById('bi-prod-limit');
    const biProdSort = document.getElementById('bi-prod-sort');
    const biProdExcludePicker = document.getElementById('bi-prod-exclude-picker');
    const biCatExcludePicker = document.getElementById('bi-cat-exclude-picker');
    if (biProdLimit) biProdLimit.addEventListener('change', updateBIDashboard);
    if (biProdSort) biProdSort.addEventListener('change', updateBIDashboard);
    if (biProdExcludePicker) {
        biProdExcludePicker.addEventListener('change', () => {
            const val = biProdExcludePicker.value;
            if (val) {
                biExcludedProducts.add(val);
                biProdExcludePicker.value = '';
                updateBIDashboard();
            }
        });
    }
    if (biCatExcludePicker) {
        biCatExcludePicker.addEventListener('change', () => {
            const val = biCatExcludePicker.value;
            if (val) {
                biExcludedCategories.add(val);
                biCatExcludePicker.value = '';
                updateBIDashboard();
            }
        });
    }

    const biCmpSelectA = document.getElementById('bi-cmp-select-a');
    const biCmpSelectB = document.getElementById('bi-cmp-select-b');
    if (biCmpSelectA) {
        biCmpSelectA.addEventListener('change', () => {
            biCompareTargetA = biCmpSelectA.value;
            updateBIDashboard();
        });
    }
    if (biCmpSelectB) {
        biCmpSelectB.addEventListener('change', () => {
            biCompareTargetB = biCmpSelectB.value;
            updateBIDashboard();
        });
    }

    initialLoad();
}
