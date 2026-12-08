import { db } from '../intranet/firebase-config.js';
import { collection, getDocs, query, where } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

document.addEventListener('DOMContentLoaded', () => {
    const productsGrid = document.getElementById('products-grid');
    const bannerContainer = document.getElementById('banner-container');
    const resultsCountEl = document.getElementById('store-results-count');
    let hasVisibleBanner = false;

    const fetchActiveBanners = async () => {
        if (!bannerContainer) return;

        try {
            const q = query(collection(db, 'banners'), where('active', '==', true));
            const querySnapshot = await getDocs(q);
            if (!querySnapshot.empty) {
                const banners = querySnapshot.docs
                    .map(doc => doc.data())
                    .filter(b => !b.placement || b.placement === 'store' || b.placement === 'all');

                banners.sort((a, b) => {
                    const orderA = typeof a.order === 'number' ? a.order : 9999;
                    const orderB = typeof b.order === 'number' ? b.order : 9999;
                    if (orderA !== orderB) return orderA - orderB;
                    const timeA = a.createdAt?.seconds || 0;
                    const timeB = b.createdAt?.seconds || 0;
                    return timeB - timeA;
                });

                displayBanners(banners);
            }
        } catch (error) {
            console.error('Error fetching active banners:', error);
        }
    };

    const displayBanners = (banners) => {
        if (!banners || banners.length === 0) return;

        hasVisibleBanner = true;
        bannerContainer.classList.remove('hidden');

        bannerContainer.innerHTML = `
            <div class="banner-wrapper aspect-[2/1] md:aspect-[4/1]">
                ${banners.map((banner, index) => {
                    const isFirst = index === 0;
                    const priorityAttrs = isFirst
                        ? 'fetchpriority="high"'
                        : 'fetchpriority="low" loading="lazy"';
                    const hrefAttr = banner.link ? `href="${escapeHtml(banner.link)}" target="_blank" rel="noopener noreferrer"` : '';
                    const innerImg = `<img src="${escapeHtml(banner.imageUrl)}" alt="${escapeHtml(banner.title || `Destaque Kihap ${index + 1}`)}" class="w-full h-full object-cover" ${priorityAttrs}>`;
                    return `
                        <div class="banner-slide ${isFirst ? 'active' : ''}" data-index="${index}">
                            ${hrefAttr ? `<a ${hrefAttr} class="block h-full">${innerImg}</a>` : innerImg}
                        </div>
                    `;
                }).join('')}
                ${banners.length > 1 ? `
                    <div class="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/85 backdrop-blur-sm border border-[#D6D0C6]" aria-hidden="true">
                        ${banners.map((_, idx) => `<span class="banner-dot w-2 h-2 rounded-full ${idx === 0 ? 'bg-[#C26200] w-4' : 'bg-[#8C857A]/50'} transition-all"></span>`).join('')}
                    </div>
                ` : ''}
            </div>
        `;

        const slides = bannerContainer.querySelectorAll('.banner-slide');
        const dots = bannerContainer.querySelectorAll('.banner-dot');
        if (slides.length <= 1) return;

        const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (prefersReduced) return;

        let currentIndex = 0;
        const rotateBanners = () => {
            slides[currentIndex].classList.remove('active');
            if (dots[currentIndex]) {
                dots[currentIndex].classList.remove('bg-[#C26200]', 'w-4');
                dots[currentIndex].classList.add('bg-[#8C857A]/50');
            }
            currentIndex = (currentIndex + 1) % slides.length;
            slides[currentIndex].classList.add('active');
            if (dots[currentIndex]) {
                dots[currentIndex].classList.add('bg-[#C26200]', 'w-4');
                dots[currentIndex].classList.remove('bg-[#8C857A]/50');
            }
        };

        setInterval(rotateBanners, 5000);
    };

    let allProducts = [];
    let selectedCategory = 'all';

    const fetchPublicProducts = async () => {
        if (!productsGrid) return;

        try {
            const q = query(
                collection(db, 'products'),
                where('acessoPublico', '==', true),
                where('visible', '==', true)
            );
            const querySnapshot = await getDocs(q);
            allProducts = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            allProducts.sort((a, b) => {
                const orderA = (typeof a.order === 'number' && !isNaN(a.order)) ? a.order : 99999;
                const orderB = (typeof b.order === 'number' && !isNaN(b.order)) ? b.order : 99999;
                if (orderA !== orderB) return orderA - orderB;
                return (a.name || '').localeCompare(b.name || '');
            });

            renderCategoryFilters();
            applyFilters();
        } catch (error) {
            console.error('Error fetching public products:', error);
            if (resultsCountEl) resultsCountEl.textContent = 'Erro ao carregar catálogo';
            productsGrid.innerHTML = `
                <div class="col-span-full bg-white border border-[#FCA5A5] bg-[#FEF2F2] rounded-2xl p-8 text-center">
                    <p class="text-[#B91C1C] font-bold"><i class="fas fa-exclamation-triangle mr-2" aria-hidden="true"></i>Não foi possível carregar os produtos no momento.</p>
                </div>
            `;
        }
    };

    const getChipClasses = (isActive) => isActive
        ? 'category-chip px-3.5 py-2 rounded-full text-xs font-extrabold uppercase tracking-wider bg-[#111111] text-white whitespace-nowrap transition-all shrink-0'
        : 'category-chip px-3.5 py-2 rounded-full text-xs font-bold uppercase tracking-wider bg-white text-[#4A453E] border border-[#D6D0C6] hover:border-[#FF9800] hover:text-[#111111] whitespace-nowrap transition-all shrink-0';

    const renderCategoryFilters = () => {
        const categoryFilters = document.getElementById('category-filters');
        if (!categoryFilters) return;

        const categories = [...new Set(allProducts.map(p => p.category).filter(Boolean))].sort();

        let html = `
            <button type="button" class="${getChipClasses(selectedCategory === 'all')}" data-category="all" aria-pressed="${selectedCategory === 'all'}">
                Todos
            </button>
        `;

        categories.forEach(cat => {
            const isActive = selectedCategory === cat;
            html += `
                <button type="button" class="${getChipClasses(isActive)}" data-category="${escapeHtml(cat)}" aria-pressed="${isActive}">
                    ${escapeHtml(cat)}
                </button>
            `;
        });

        categoryFilters.innerHTML = html;

        categoryFilters.querySelectorAll('.category-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                selectedCategory = chip.dataset.category;

                categoryFilters.querySelectorAll('.category-chip').forEach(c => {
                    const active = c.dataset.category === selectedCategory;
                    c.className = getChipClasses(active);
                    c.setAttribute('aria-pressed', active ? 'true' : 'false');
                });

                applyFilters();
            });
        });
    };

    const applyFilters = () => {
        const searchInput = document.getElementById('store-search');
        const searchTerm = (searchInput?.value || '')
            .toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .trim();

        const filtered = allProducts.filter(product => {
            const nameNorm = (product.name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const descNorm = (product.description || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const matchesSearch = !searchTerm || nameNorm.includes(searchTerm) || descNorm.includes(searchTerm);
            const matchesCategory = selectedCategory === 'all' || product.category === selectedCategory;
            return matchesSearch && matchesCategory;
        });

        displayProducts(filtered);
    };

    const getEffectiveProductTotalStock = (product) => {
        if (!product) return 0;
        if (typeof product.stockQuantity === 'number' && product.stockQuantity <= 0) return 0;
        if (product.hasSizes && product.sizeStock && typeof product.sizeStock === 'object' && Object.keys(product.sizeStock).length > 0) {
            const sizeSum = Object.values(product.sizeStock).reduce((sum, q) => sum + Math.max(0, Number(q) || 0), 0);
            return typeof product.stockQuantity === 'number' ? Math.min(product.stockQuantity, sizeSum) : sizeSum;
        }
        if (typeof product.stockQuantity === 'number') return Math.max(0, product.stockQuantity);
        if (product.cdStock && typeof product.cdStock === 'object' && Object.keys(product.cdStock).length > 0) {
            return Object.values(product.cdStock).reduce((sum, cd) => sum + Math.max(0, Number(cd?.total) || 0), 0);
        }
        return 0;
    };

    const displayProducts = (products) => {
        if (resultsCountEl) {
            resultsCountEl.textContent = products.length === 1
                ? '1 item encontrado'
                : `${products.length} itens encontrados`;
        }

        if (products.length === 0) {
            productsGrid.innerHTML = `
                <div class="col-span-full bg-white border border-[#D6D0C6] rounded-2xl p-10 text-center space-y-2">
                    <i class="fas fa-search text-2xl text-[#8C857A]" aria-hidden="true"></i>
                    <p class="text-base font-bold text-[#111111]">Nenhum produto encontrado neste filtro.</p>
                    <p class="text-sm text-[#4A453E]">Tente buscar por outro nome ou selecionar outra categoria acima.</p>
                </div>
            `;
            return;
        }

        productsGrid.className = "grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 sm:gap-6";

        const cardsHtml = products.map((product, idx) => {
            const hasExpired = product.availabilityDate && new Date() > new Date(product.availabilityDate);
            const hasStock = !product.controlStock || getEffectiveProductTotalStock(product) > 0;
            const isAvailable = product.available !== false && !hasExpired && hasStock;
            const price = ((Number(product.price) || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

            let imgPriorityAttr = '';
            if (!hasVisibleBanner && idx < 2) {
                imgPriorityAttr = 'fetchpriority="high"';
            } else if (idx >= 4) {
                imgPriorityAttr = 'loading="lazy"';
            }

            return `
                <a href="produto.html?id=${encodeURIComponent(product.id)}" class="store-product-card-link ${!isAvailable ? 'opacity-80' : ''}">
                    <article class="store-product-card">
                        <div class="relative aspect-square overflow-hidden bg-[#F2EFEA] border-b border-[#EFECE6]">
                            <img
                                src="${escapeHtml(product.imageUrl || 'imgs/placeholder.jpg')}"
                                alt="${escapeHtml(product.name || 'Produto Kihap')}"
                                ${imgPriorityAttr}
                                class="w-full h-full object-cover transform transition-transform duration-500 ${!isAvailable ? 'grayscale opacity-55' : ''}"
                            >
                            ${product.category ? `
                                <span class="absolute top-2.5 left-2.5 bg-white/95 backdrop-blur-sm text-[10px] font-extrabold uppercase tracking-wider text-[#111111] px-2.5 py-1 rounded-lg border border-[#D6D0C6] shadow-sm">
                                    ${escapeHtml(product.category)}
                                </span>
                            ` : ''}
                            ${!isAvailable ? `
                                <div class="absolute inset-0 flex items-center justify-center p-2">
                                    <span class="inline-flex items-center gap-1.5 bg-[#FEF2F2] text-[#B91C1C] border border-[#FCA5A5] text-[10px] sm:text-xs font-black uppercase tracking-wider px-3 py-1.5 rounded-full shadow-md">
                                        <i class="fas fa-ban" aria-hidden="true"></i> Esgotado
                                    </span>
                                </div>
                            ` : ''}
                        </div>
                        <div class="store-product-card__meta p-3.5 sm:p-4 flex-1 flex flex-col justify-between gap-3">
                            <div>
                                <h3 class="text-sm sm:text-base font-extrabold text-[#111111] leading-snug line-clamp-2 mb-1">
                                    ${escapeHtml(product.name)}
                                </h3>
                                <p class="text-xs text-[#4A453E] line-clamp-2 leading-relaxed">
                                    ${escapeHtml(product.description || '')}
                                </p>
                            </div>
                            <div class="flex items-center justify-between gap-2 pt-2 border-t border-[#F2EFEA]">
                                <span class="text-base sm:text-lg font-black ${isAvailable ? 'text-[#C26200]' : 'text-[#665F56]'}">
                                    ${price}
                                </span>
                                ${isAvailable ? `
                                    <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-[#FF9800] text-[#111111] text-xs font-black shadow-sm" aria-hidden="true">
                                        <i class="fas fa-arrow-right"></i>
                                    </span>
                                ` : ''}
                            </div>
                        </div>
                    </article>
                </a>
            `;
        }).join('');

        productsGrid.innerHTML = cardsHtml;
    };

    const searchInput = document.getElementById('store-search');
    if (searchInput) searchInput.addEventListener('input', applyFilters);

    fetchActiveBanners();
    fetchPublicProducts();
});
