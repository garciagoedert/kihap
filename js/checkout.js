import { cart } from './cart.js';
import { db } from '../intranet/firebase-config.js';
import { doc, getDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";
import { onAuthReady, getUserData } from '../members/js/auth.js';

document.addEventListener('DOMContentLoaded', async () => {
    const checkoutForm = document.getElementById('checkout-form');
    const urlParams = new URLSearchParams(window.location.search);
    const directProductId = urlParams.get('product');

    if (directProductId) {
        try {
            const productSnap = await getDoc(doc(db, 'products', directProductId));
            if (productSnap.exists()) {
                const product = { id: productSnap.id, ...productSnap.data() };
                
                // Check if product is complex (requires options)
                const isComplex = 
                    product.hasSizes || 
                    product.priceType === 'variable' || 
                    product.priceType === 'kit' || 
                    product.priceType === 'lotes' || 
                    product.askAge || 
                    product.askProfessor ||
                    (product.addons && product.addons.length > 0);

                if (isComplex) {
                    // Redirect to product page for configuration
                    window.location.href = `produto.html?id=${directProductId}`;
                    return;
                } else {
                    // Simple product: add to cart (clearing it first for direct link logic)
                    cart.clearCart();
                    cart.addItem({
                        productId: product.id,
                        productName: product.name,
                        imageUrl: product.imageUrl,
                        isSubscription: product.isSubscription || false,
                        subscriptionFrequency: product.subscriptionFrequency || null,
                        subscriptionPeriod: product.subscriptionPeriod || null,
                        priceType: product.priceType || 'fixed',
                        customUnits: product.customUnits || [],
                        formDataList: [{ userAge: null, userSize: null, priceData: { amount: product.price } }],
                        totalAmount: product.price,
                        recommendedItems: [],
                        addedAt: new Date().toISOString()
                    });
                }
            }
        } catch (error) {
            console.error("Error handling direct product link:", error);
        }
    }

    const unitSelector = document.getElementById('unidade');
    const summaryItemsContainer = document.getElementById('checkout-summary-items');
    const summarySubtotal = document.getElementById('summary-subtotal');
    const summaryTotal = document.getElementById('summary-total');
    const participantsContainer = document.getElementById('participants-container');
    const checkoutError = document.getElementById('checkout-error');
    const payBtn = document.getElementById('final-pay-btn');

    // Payment method & discount elements
    const pixDiscountRow = document.getElementById('pix-discount-row');
    const pixDiscountLabel = document.getElementById('pix-discount-label');
    const summaryPixDiscount = document.getElementById('summary-pix-discount');
    const pixBadge = document.getElementById('pix-badge');
    const pixSubtitle = document.getElementById('pix-subtitle');
    const paymentPixCard = document.getElementById('payment-method-pix-card');
    const paymentCardCard = document.getElementById('payment-method-card-card');
    const paymentMethodInputs = document.querySelectorAll('input[name="payment-method"]');

    let currentUser = null;
    let unitsCache = [];
    let instructors = [];
    let paymentSettings = { pixDiscountEnabled: false, pixDiscountPercentage: 0 };
    let selectedPaymentMethod = 'pix';

    const formatCurrency = (amount) => {
        return (amount / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    };

    const calculatePixDiscount = (items, baseTotal, pSettings) => {
        let discount = 0;
        const globalPct = (pSettings && pSettings.pixDiscountEnabled && Number(pSettings.pixDiscountPercentage) > 0)
            ? Number(pSettings.pixDiscountPercentage)
            : 0;
        let hasExplicitPixPrice = false;

        items.forEach(item => {
            if (item.formDataList && Array.isArray(item.formDataList)) {
                item.formDataList.forEach(form => {
                    const priceData = form.priceData;
                    const amount = (priceData && typeof priceData.amount === 'number') ? priceData.amount : (item.totalAmount / item.formDataList.length);
                    if (priceData && priceData.pixAmount && Number(priceData.pixAmount) > 0 && Number(priceData.pixAmount) < amount) {
                        hasExplicitPixPrice = true;
                        discount += (amount - Number(priceData.pixAmount));
                    } else if (globalPct > 0) {
                        discount += Math.round(amount * (globalPct / 100));
                    }
                });
            }
            if (item.recommendedItems && Array.isArray(item.recommendedItems)) {
                item.recommendedItems.forEach(rec => {
                    if (globalPct > 0) {
                        discount += Math.round(rec.amount * (globalPct / 100));
                    }
                });
            }
        });

        return { discount, hasExplicitPixPrice };
    };

    const updatePaymentMethodUI = () => {
        const baseTotal = cart.getTotalAmount();
        let finalTotal = baseTotal;

        paymentMethodInputs.forEach(input => {
            if (input.checked) selectedPaymentMethod = input.value;
        });

        const items = cart.getCart();
        const { discount: pixDiscountAmount, hasExplicitPixPrice } = calculatePixDiscount(items, baseTotal, paymentSettings);

        if (paymentPixCard && paymentCardCard) {
            const pixDot = paymentPixCard.querySelector('.radio-dot');
            const cardDot = paymentCardCard.querySelector('.radio-dot');
            const pixIndicator = paymentPixCard.querySelector('.radio-indicator');
            const cardIndicator = paymentCardCard.querySelector('.radio-indicator');

            if (selectedPaymentMethod === 'pix') {
                paymentPixCard.className = 'store-choice-card relative flex items-center p-4 rounded-xl border-2 border-[#FF9800] bg-[#FFF8EE] cursor-pointer transition-all';
                paymentCardCard.className = 'store-choice-card relative flex items-center p-4 rounded-xl border-2 border-[#D6D0C6] bg-white cursor-pointer transition-all hover:border-[#8C857A]';
                if (pixDot) pixDot.classList.remove('hidden');
                if (pixIndicator) { pixIndicator.classList.add('border-[#FF9800]'); pixIndicator.classList.remove('border-[#8C857A]'); }
                if (cardDot) cardDot.classList.add('hidden');
                if (cardIndicator) { cardIndicator.classList.remove('border-[#FF9800]'); cardIndicator.classList.add('border-[#8C857A]'); }
            } else {
                paymentCardCard.className = 'store-choice-card relative flex items-center p-4 rounded-xl border-2 border-[#FF9800] bg-[#FFF8EE] cursor-pointer transition-all';
                paymentPixCard.className = 'store-choice-card relative flex items-center p-4 rounded-xl border-2 border-[#D6D0C6] bg-white cursor-pointer transition-all hover:border-[#8C857A]';
                if (cardDot) cardDot.classList.remove('hidden');
                if (cardIndicator) { cardIndicator.classList.add('border-[#FF9800]'); cardIndicator.classList.remove('border-[#8C857A]'); }
                if (pixDot) pixDot.classList.add('hidden');
                if (pixIndicator) { pixIndicator.classList.remove('border-[#FF9800]'); pixIndicator.classList.add('border-[#8C857A]'); }
            }
        }

        if (pixBadge && (hasExplicitPixPrice || (paymentSettings.pixDiscountEnabled && Number(paymentSettings.pixDiscountPercentage) > 0))) {
            const pct = paymentSettings.pixDiscountPercentage;
            pixBadge.textContent = hasExplicitPixPrice ? 'Preço Especial no Pix' : `${pct}% de Desconto`;
            pixBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-black bg-[#15803D] text-white uppercase tracking-wider';
            if (pixSubtitle) {
                pixSubtitle.textContent = hasExplicitPixPrice 
                    ? 'Desconto exclusivo no Pix já configurado neste pedido!' 
                    : `Pague via Pix e ganhe ${pct}% de desconto imediato`;
                pixSubtitle.className = 'text-xs text-[#15803D] font-bold mt-0.5';
            }
        }

        if (selectedPaymentMethod === 'pix' && pixDiscountAmount > 0) {
            finalTotal = Math.max(0, baseTotal - pixDiscountAmount);
            if (pixDiscountRow) {
                pixDiscountRow.classList.remove('hidden');
                if (pixDiscountLabel) pixDiscountLabel.textContent = `⚡ Desconto Pix`;
                if (summaryPixDiscount) summaryPixDiscount.textContent = `- ${formatCurrency(pixDiscountAmount)}`;
            }
        } else {
            if (pixDiscountRow) pixDiscountRow.classList.add('hidden');
        }

        if (summaryTotal) summaryTotal.textContent = formatCurrency(finalTotal);
    };

    paymentMethodInputs.forEach(input => {
        input.addEventListener('change', updatePaymentMethodUI);
    });

    const fetchPaymentSettings = async () => {
        try {
            const snap = await getDoc(doc(db, 'settings', 'payment'));
            if (snap.exists()) {
                paymentSettings = snap.data();
                if (paymentSettings.pixDiscountEnabled && Number(paymentSettings.pixDiscountPercentage) > 0) {
                    const pct = Number(paymentSettings.pixDiscountPercentage);
                    if (pixBadge) {
                        pixBadge.textContent = `${pct}% de Desconto`;
                        pixBadge.className = 'px-2 py-0.5 rounded-full text-[10px] font-black bg-[#15803D] text-white uppercase tracking-wider';
                    }
                    if (pixSubtitle) {
                        pixSubtitle.textContent = `Pague via Pix e ganhe ${pct}% de desconto imediato`;
                        pixSubtitle.className = 'text-xs text-[#15803D] font-bold mt-0.5';
                    }
                }
            }
        } catch (e) {
            console.warn('Error loading payment settings:', e);
        }
        updatePaymentMethodUI();
    };

    const renderSummary = () => {
        const items = cart.getCart();
        if (items.length === 0) {
            window.location.href = 'cart.html';
            return;
        }

        summaryItemsContainer.innerHTML = '';
        items.forEach(item => {
            const el = document.createElement('div');
            el.className = 'flex justify-between items-start gap-3 text-sm border-b border-[#E6E0D6] pb-3.5 mb-3.5 last:border-0 last:pb-0 last:mb-0';
            
            let itemDetails = '';
            item.formDataList.forEach((form, idx) => {
                if (form.userSize) itemDetails += `Tamanho: ${form.userSize} `;
            });

            let seatInfoHtml = '';
            if (item.hasSeatMap || (item.seats && item.seats.length > 0)) {
                const seatsList = (item.seats && item.seats.length > 0) ? item.seats.join(', ') : item.formDataList.map(f => f.seatId).filter(Boolean).join(', ');
                const meiaCount = item.formDataList ? item.formDataList.filter(f => f.ticketType === 'meia').length : 0;
                const inteiraCount = item.formDataList ? item.formDataList.filter(f => f.ticketType === 'inteira').length : 0;
                const ticketTypeBadge = meiaCount > 0 ? `<span class="px-2 py-0.5 bg-[#F5F3FF] text-[#6D28D9] border border-[#DDD6FE] rounded-md text-xs font-bold"><i class="fas fa-graduation-cap mr-1" aria-hidden="true"></i>${meiaCount}x Meia-Entrada${inteiraCount > 0 ? `, ${inteiraCount}x Inteira` : ''}</span>` : '';

                seatInfoHtml = `
                    <div class="mt-1.5 flex flex-wrap gap-1.5 items-center">
                        ${item.locationName ? `<span class="px-2 py-0.5 bg-[#F5F3FF] text-[#6D28D9] border border-[#DDD6FE] rounded-md text-xs font-bold"><i class="fas fa-map-marker-alt mr-1" aria-hidden="true"></i>${item.locationName}${item.locationVenue ? ` - ${item.locationVenue}` : ''}</span>` : ''}
                        ${item.sessionLabel ? `<span class="px-2 py-0.5 bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] rounded-md text-xs font-bold"><i class="fas fa-calendar-day mr-1" aria-hidden="true"></i>${item.sessionLabel}</span>` : ''}
                        ${seatsList ? `<span class="px-2 py-0.5 bg-[#FFF4E0] text-[#B45309] border border-[#F5C57A] rounded-md text-xs font-black"><i class="fas fa-couch mr-1" aria-hidden="true"></i>Cadeira(s): ${seatsList}</span>` : ''}
                        ${ticketTypeBadge}
                    </div>
                `;
            }

            let priceText = formatCurrency(item.totalAmount);
            if (item.isSubscription) {
                const periodMap = { 'months': 'Mês', 'years': 'Ano', 'days': 'Dia' };
                const periodName = periodMap[item.subscriptionPeriod] || 'Mês';
                const freq = item.subscriptionFrequency || 1;
                if (freq > 1) {
                    priceText += ` / ${freq} ${periodName}s`;
                } else {
                    priceText += ` / ${periodName}`;
                }
            }

            el.innerHTML = `
                <div class="min-w-0">
                    <p class="font-extrabold text-[#111111]">${item.productName}</p>
                    <p class="text-xs text-[#4A453E]">Qtd: ${item.formDataList.length} ${itemDetails ? `| ${itemDetails}` : ''}</p>
                    ${seatInfoHtml}
                </div>
                <span class="font-black text-[#C26200] shrink-0">${priceText}</span>
            `;
            summaryItemsContainer.appendChild(el);
        });

        summarySubtotal.textContent = formatCurrency(cart.getTotalAmount());
        updatePaymentMethodUI();
        initSeatReservationTimer();
        
        renderParticipantFields();
    };

    const initSeatReservationTimer = () => {
        const items = cart.getCart();
        const banner = document.getElementById('seat-reservation-banner');
        const timerDisplay = document.getElementById('seat-timer-display');
        if (!banner || !timerDisplay) return;

        const seatItem = items.find(i => i.hasSeatMap && i.lockExpiresAt);
        if (!seatItem) {
            banner.classList.add('hidden');
            return;
        }

        banner.classList.remove('hidden');

        const updateTimer = () => {
            const now = Date.now();
            const diff = seatItem.lockExpiresAt - now;

            if (diff <= 0) {
                timerDisplay.textContent = 'EXPIRADO';
                timerDisplay.classList.add('text-[#B91C1C]');
                return;
            }

            const minutes = Math.floor(diff / 60000);
            const seconds = Math.floor((diff % 60000) / 1000);
            timerDisplay.textContent = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        };

        updateTimer();
        setInterval(updateTimer, 1000);
    };

    const getFormSlotKey = (form, item) => {
        if (form && form.multiSessionSlotKey) return form.multiSessionSlotKey;
        if (form && typeof form.multiSessionSlotIndex === 'number') {
            return `${form.locationId || item?.locationId || 'default'}::${form.multiSessionSlotIndex}`;
        }
        return null;
    };

    const renderParticipantFields = () => {
        const items = cart.getCart();
        participantsContainer.innerHTML = '';
        
        let participantIndex = 1;
        
        items.forEach((item, itemIdx) => {
            item.formDataList.forEach((form, formIdx) => {
                // Sessões extras inclusas no mesmo slot são exibidas agrupadas dentro do card principal do slot
                if (form.isMultiSessionFree) return;

                const assignedSeat = form.seatId || (item.seats && item.seats[formIdx]);
                const sessionTag = form.sessionName || form.sessionLabel;
                const slotKey = getFormSlotKey(form, item);
                const linkedFreeForms = slotKey
                    ? item.formDataList
                        .map((f, fIdx) => ({ form: f, formIdx: fIdx }))
                        .filter((entry) => Boolean(entry.form.isMultiSessionFree) && getFormSlotKey(entry.form, item) === slotKey)
                    : [];
                const isGroupedMultiSession = linkedFreeForms.length > 0;

                const seatBadge = (!isGroupedMultiSession && assignedSeat) ? `
                    <span class="px-2.5 py-0.5 bg-[#FFF4E0] text-[#B45309] border border-[#F5C57A] rounded-lg text-xs font-black normal-case ml-2">
                        <i class="fas fa-couch mr-1" aria-hidden="true"></i>Cadeira ${assignedSeat}${sessionTag ? ` (${sessionTag})` : ''}
                    </span>
                ` : '';

                const isExtra = Boolean(form.isExtraTicket);
                const titleLabel = isExtra ? `Ingresso Adicional ${participantIndex}` : `Participante ${participantIndex}`;
                const roleBadge = isExtra
                    ? `<span class="px-2 py-0.5 bg-[#ECFDF5] text-[#15803D] border border-[#86EFAC] rounded-lg text-xs font-bold normal-case ml-2"><i class="fas fa-ticket-alt mr-1" aria-hidden="true"></i>Acompanhante</span>`
                    : (item.hasExtraTicketPrice ? `<span class="px-2 py-0.5 bg-[#FFF4E0] text-[#B45309] border border-[#F5C57A] rounded-lg text-xs font-bold normal-case ml-2"><i class="fas fa-user-graduate mr-1" aria-hidden="true"></i>Graduando</span>` : '');
                const groupedMultiBadge = isGroupedMultiSession
                    ? `<span class="px-2 py-0.5 bg-[#ECFDF5] text-[#15803D] border border-[#86EFAC] rounded-lg text-xs font-black normal-case ml-2"><i class="fas fa-layer-group mr-1" aria-hidden="true"></i>${1 + linkedFreeForms.length} sessões • Paga 1x</span>`
                    : '';

                let multiSessionsListHtml = '';
                let multiAltNamesHtml = '';
                if (isGroupedMultiSession) {
                    const allGroupEntries = [{ form, formIdx, isFree: false }, ...linkedFreeForms.map(e => ({ form: e.form, formIdx: e.formIdx, isFree: true }))];
                    const rowsHtml = allGroupEntries.map((entry, eIdx) => {
                        const sName = entry.form.sessionLabel || entry.form.sessionName || 'Sessão';
                        const seatCode = entry.form.seatId || '-';
                        const rowBadge = entry.isFree
                            ? `<span class="px-2 py-0.5 rounded bg-[#DCFCE7] text-[#166534] text-[10px] font-black">Incluso • R$ 0,00</span>`
                            : `<span class="px-2 py-0.5 rounded bg-[#FFF4E0] text-[#B45309] text-[10px] font-black">${eIdx + 1}ª sessão</span>`;
                        return `
                            <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-white border ${entry.isFree ? 'border-[#86EFAC]' : 'border-[#F5C57A]'}">
                                <div class="text-xs">
                                    <span class="font-bold text-[#111111]">${sName}</span>
                                    <span class="text-[#4A453E] ml-1">• Cadeira <strong class="${entry.isFree ? 'text-[#15803D]' : 'text-[#C26200]'}">${seatCode}</strong></span>
                                </div>
                                ${rowBadge}
                            </div>
                        `;
                    }).join('');

                    multiSessionsListHtml = `
                        <div class="p-3.5 bg-[#ECFDF5] border border-[#86EFAC] rounded-xl space-y-2">
                            <p class="text-[11px] font-black text-[#15803D] uppercase tracking-wider flex items-center gap-1.5">
                                <i class="fas fa-layer-group" aria-hidden="true"></i> Sessões e cadeiras incluídas neste ingresso:
                            </p>
                            <div class="space-y-1.5">${rowsHtml}</div>
                        </div>
                    `;

                    const altInputsHtml = linkedFreeForms.map((entry) => {
                        const sLabel = entry.form.sessionName || entry.form.sessionLabel || 'Outra sessão';
                        const altId = `alt-name-${itemIdx}-${entry.formIdx}`;
                        return `
                            <div>
                                <label for="${altId}" class="block text-[11px] font-bold text-[#4A453E] mb-1">Nome em ${sLabel} (Cadeira ${entry.form.seatId || '-'})</label>
                                <input id="${altId}" type="text" name="participant-name" data-item="${itemIdx}" data-form="${entry.formIdx}" placeholder="Deixe em branco para manter o mesmo nome" class="store-input !min-block-size-[40px] !py-2 !text-xs">
                            </div>
                        `;
                    }).join('');

                    multiAltNamesHtml = `
                        <p class="text-[11px] text-[#15803D] font-medium mt-1.5"><i class="fas fa-info-circle mr-1" aria-hidden="true"></i>Este nome será usado em todas as ${1 + linkedFreeForms.length} sessões incluídas sem custo adicional.</p>
                        <details class="mt-2">
                            <summary class="text-xs font-bold text-[#1D4ED8] hover:text-[#1E40AF] cursor-pointer select-none">Outra pessoa ocupará alguma sessão?</summary>
                            <div class="mt-2.5 p-3 rounded-xl bg-white border border-[#D6D0C6] space-y-2.5">
                                ${altInputsHtml}
                            </div>
                        </details>
                    `;
                }

                const block = document.createElement('div');
                block.className = 'bg-[#F8F7F4] p-5 sm:p-6 rounded-2xl border border-[#D6D0C6] space-y-4';
                const pNameId = `participant-name-${itemIdx}-${formIdx}`;
                const pProgId = `participant-program-${itemIdx}-${formIdx}`;
                const pGradId = `participant-grad-${itemIdx}-${formIdx}`;
                const pProfId = `participant-professor-${itemIdx}-${formIdx}`;

                if (isExtra) {
                    block.innerHTML = `
                        <div class="flex items-center justify-between flex-wrap gap-2">
                            <h3 class="text-base sm:text-lg font-extrabold text-[#15803D] uppercase flex items-center flex-wrap">
                                ${titleLabel} ${roleBadge} ${seatBadge} ${groupedMultiBadge}
                            </h3>
                            <span class="text-xs text-[#4A453E] font-medium normal-case">${item.productName}</span>
                        </div>
                        ${multiSessionsListHtml}
                        <div class="grid grid-cols-1 gap-4">
                            <div>
                                <label for="${pNameId}" class="block text-xs font-extrabold text-[#4A453E] mb-1.5 uppercase">Nome Completo do Acompanhante / Convidado</label>
                                <input id="${pNameId}" type="text" name="participant-name" data-item="${itemIdx}" data-form="${formIdx}" placeholder="Nome do familiar ou acompanhante" class="store-input" required>
                                ${multiAltNamesHtml}
                            </div>
                        </div>
                    `;
                } else {
                    block.innerHTML = `
                        <div class="flex items-center justify-between flex-wrap gap-2">
                            <h3 class="text-base sm:text-lg font-extrabold text-[#111111] uppercase flex items-center flex-wrap">
                                ${titleLabel} ${roleBadge} ${seatBadge} ${groupedMultiBadge}
                            </h3>
                            <span class="text-xs text-[#4A453E] font-medium normal-case">${item.productName}</span>
                        </div>
                        ${multiSessionsListHtml}
                        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div class="md:col-span-2">
                                <label for="${pNameId}" class="block text-xs font-extrabold text-[#4A453E] mb-1.5 uppercase">Nome Completo do Aluno</label>
                                <input id="${pNameId}" type="text" name="participant-name" data-item="${itemIdx}" data-form="${formIdx}" placeholder="Nome do participante" class="store-input" required>
                                ${multiAltNamesHtml}
                            </div>
                            <div>
                                <label for="${pProgId}" class="block text-xs font-extrabold text-[#4A453E] mb-1.5 uppercase">Programa</label>
                                <select id="${pProgId}" name="participant-program" data-item="${itemIdx}" data-form="${formIdx}" class="store-select" required>
                                    <option value="">Selecione</option>
                                    <option value="tradicional">Tradicional</option>
                                    <option value="littles">Littles</option>
                                    <option value="não aluno">Ainda não sou aluno</option>
                                </select>
                            </div>
                            <div class="grad-container hidden">
                                <label for="${pGradId}" class="block text-xs font-extrabold text-[#4A453E] mb-1.5 uppercase">Graduação</label>
                                <select id="${pGradId}" name="participant-grad" data-item="${itemIdx}" data-form="${formIdx}" class="store-select">
                                    <option value="">Selecione</option>
                                </select>
                            </div>
                            ${form.hasOwnProperty('userProfessor') ? `
                            <div class="professor-container">
                                <label for="${pProfId}" class="block text-xs font-extrabold text-[#4A453E] mb-1.5 uppercase">Professor Responsável</label>
                                <select id="${pProfId}" name="participant-professor" data-item="${itemIdx}" data-form="${formIdx}" class="store-select" required>
                                    <option value="">Selecione o Professor</option>
                                    ${(item.availableProfessors && item.availableProfessors.length > 0) 
                                        ? item.availableProfessors.map(prof => `<option value="${prof}" ${form.userProfessor === prof ? 'selected' : ''}>${prof}</option>`).join('')
                                        : instructors.map(instr => `<option value="${instr.name || instr.id}" ${form.userProfessor === (instr.name || instr.id) ? 'selected' : ''}>${instr.name || instr.id}</option>`).join('')
                                    }
                                </select>
                            </div>
                            ` : ''}
                        </div>
                    `;
                    
                    const programSelect = block.querySelector('[name="participant-program"]');
                    const gradContainer = block.querySelector('.grad-container');
                    const gradSelect = block.querySelector('[name="participant-grad"]');
                    
                    if (programSelect) {
                        programSelect.addEventListener('change', () => {
                            populateGraduacao(programSelect.value, gradContainer, gradSelect);
                        });
                    }
                }
                
                participantsContainer.appendChild(block);
                participantIndex++;
            });
        });

        window.KihapStoreUI?.initFormA11y?.(participantsContainer);
    };

    const fetchInstructors = async () => {
        try {
            const q = query(collection(db, 'users'), where('isInstructor', '==', true));
            const querySnapshot = await getDocs(q);
            instructors = [];
            querySnapshot.forEach(doc => {
                instructors.push({ id: doc.id, ...doc.data() });
            });
            instructors.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        } catch (error) {
            console.error("Error fetching instructors:", error);
        }
    };

    const fetchUnits = async () => {
        try {
            const functions = getFunctions();
            const getPublicEvoUnits = httpsCallable(functions, 'getPublicEvoUnits');
            const result = await getPublicEvoUnits();
            unitsCache = result.data;
            populateUnits();
        } catch (error) {
            console.error("Error fetching units:", error);
            unitSelector.innerHTML = '<option value="">Erro ao carregar unidades</option>';
        }
    };

    const normalizeString = (str) => {
        if (!str) return '';
        return str.toLowerCase()
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // Remove accents
            .replace(/[-_]/g, ' ') // Replace hyphens/underscores with spaces
            .replace(/\s+/g, ' ') // Remove extra spaces
            .trim();
    };

    const populateUnits = () => {
        unitSelector.innerHTML = '<option value="">Selecione sua unidade</option>';
        
        const items = cart.getCart();
        let allowedUnitsIntersection = null;

        items.forEach(item => {
            if (item.customUnits && item.customUnits.length > 0) {
                // Fail-safe: Split by newline in case data was saved as a single block (legacy)
                const cleanUnits = item.customUnits.flatMap(u => u.split(/\n/)).map(u => u.trim()).filter(u => u);
                
                if (allowedUnitsIntersection === null) {
                    allowedUnitsIntersection = [...cleanUnits];
                } else {
                    allowedUnitsIntersection = allowedUnitsIntersection.filter(au => 
                        cleanUnits.some(itemUnit => {
                            const n1 = normalizeString(au);
                            const n2 = normalizeString(itemUnit);
                            return n1.includes(n2) || n2.includes(n1);
                        })
                    );
                }
            }
        });

        // Caso haja restrições específicas por produto
        if (allowedUnitsIntersection !== null) {
            allowedUnitsIntersection.forEach(customUnit => {
                const normalizedCustom = normalizeString(customUnit);
                
                // Busca se esse nome customizado corresponde a uma unidade do sistema EVO
                const matchingEvoUnit = unitsCache.find(evoUnit => {
                    if (evoUnit.toLowerCase() === 'atadf') return false;
                    const n1 = normalizeString(customUnit);
                    const n2 = normalizeString(evoUnit);
                    return n1.includes(n2) || n2.includes(n1);
                });

                const option = document.createElement('option');
                // Se bater com uma unidade EVO, usamos o ID da EVO como value para o backend
                // Mas mostramos o texto bonito que o usuário digitou
                option.value = matchingEvoUnit ? matchingEvoUnit : customUnit;
                option.textContent = customUnit;
                unitSelector.appendChild(option);
            });
        } else {
            // Caso NÃO haja restrições, mostra a lista global padrão (EVO)
            unitsCache.forEach(unit => {
                const unitLower = unit.toLowerCase();
                if (unitLower !== 'atadf') {
                    const option = document.createElement('option');
                    option.value = unit;
                    option.textContent = unit.charAt(0).toUpperCase() + unit.slice(1).replace('-', ' ');
                    unitSelector.appendChild(option);
                }
            });
        }
    };

    const populateGraduacao = (program, container, selector) => {
        const graduacoes = {
            tradicional: ['Branca', 'Laranja recomendada', 'Laranja decidida', 'Amarela recomendada', 'Amarela decidida', 'Camuflada recomendada', 'Camuflada decidida', 'Verde recomendada', 'Verde decidida', 'Roxa recomendada', 'Roxa decidida', 'Azul recomendada', 'Azul decidida', 'Marrom recomendada', 'Marrom decidida', 'Vermelha recomendada', 'Vermelha decidida', 'Vermelha e preta', 'Preta 1º Dan', 'Preta 2º Dan', 'Preta 3º Dan', 'Preta 4º Dan', 'Preta 5º Dan', 'Preta 6º Dan', 'Preta 7º Dan', 'Preta 8º Dan', 'Preta 9º Dan'],
            littles: ['Littles Branca', 'Littles Panda', 'Littles Leão', 'Littles Girafa', 'Littles Borboleta', 'Littles Jacaré', 'Littles Coruja', 'Littles Arara', 'Littles Macaco', 'Littles Fênix']
        };
        const options = graduacoes[program];
        if (options) {
            container.classList.remove('hidden');
            selector.innerHTML = '<option value="">Selecione sua graduação</option>';
            selector.required = true;
            options.forEach(grad => {
                const option = document.createElement('option');
                option.value = grad;
                option.textContent = grad;
                selector.appendChild(option);
            });
        } else {
            container.classList.add('hidden');
            selector.required = false;
            selector.innerHTML = '<option value="">Selecione sua graduação</option>';
        }
    };


    const cepInput = document.getElementById('cep');
    const cepStatus = document.getElementById('cep-status');
    const logradouroInput = document.getElementById('logradouro');
    const numeroInput = document.getElementById('numero');
    const complementoInput = document.getElementById('complemento');
    const bairroInput = document.getElementById('bairro');
    const cidadeInput = document.getElementById('cidade');
    const estadoInput = document.getElementById('estado');

    let lastFetchedCep = '';
    const lookupCep = async (digits) => {
        if (digits.length !== 8 || digits === lastFetchedCep) return;
        lastFetchedCep = digits;
        if (cepStatus) cepStatus.textContent = 'Buscando endereço...';
        try {
            const res = await fetch(`https://viacep.com.br/ws/${digits}/json/`);
            const data = await res.json();
            if (data && !data.erro) {
                if (logradouroInput && data.logradouro) logradouroInput.value = data.logradouro;
                if (bairroInput && data.bairro) bairroInput.value = data.bairro;
                if (cidadeInput && data.localidade) cidadeInput.value = data.localidade;
                if (estadoInput && data.uf) estadoInput.value = data.uf.toUpperCase();
                if (cepStatus) cepStatus.textContent = `${data.localidade || ''}${data.uf ? ` - ${data.uf}` : ''}`;
                [logradouroInput, bairroInput, cidadeInput, estadoInput].forEach((el) => {
                    if (el && el.value) window.KihapStoreUI?.syncFieldAria?.(el, false);
                });
            } else if (cepStatus) {
                cepStatus.textContent = 'CEP não encontrado; preencha manualmente.';
            }
        } catch {
            if (cepStatus) cepStatus.textContent = 'Preencha o endereço manualmente.';
        }
    };

    if (cepInput) {
        cepInput.addEventListener('input', () => {
            const digits = cepInput.value.replace(/\D/g, '').slice(0, 8);
            cepInput.value = digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
            if (digits.length === 8) {
                lookupCep(digits);
            } else if (cepStatus) {
                cepStatus.textContent = '';
            }
        });
    }

    onAuthReady(async (user) => {
        if (user) {
            const userData = await getUserData(user.uid);
            if (userData) {
                currentUser = { uid: user.uid, ...userData };
                const nameResp = document.getElementById('nome-responsavel');
                if (nameResp) nameResp.value = currentUser.name || '';
                document.getElementById('email').value = currentUser.email || '';
                document.getElementById('telefone').value = currentUser.phoneNumber || '';
                document.getElementById('cpf').value = currentUser.cpf || '';

                const savedAddr = currentUser.userAddress || currentUser.address;
                if (savedAddr && typeof savedAddr === 'object') {
                    const cepDigits = String(savedAddr.cep || '').replace(/\D/g, '').slice(0, 8);
                    if (cepInput && cepDigits) cepInput.value = cepDigits.length > 5 ? `${cepDigits.slice(0, 5)}-${cepDigits.slice(5)}` : cepDigits;
                    if (logradouroInput && (savedAddr.logradouro || savedAddr.endereco)) logradouroInput.value = savedAddr.logradouro || savedAddr.endereco;
                    if (numeroInput && savedAddr.numero) numeroInput.value = savedAddr.numero;
                    if (complementoInput && savedAddr.complemento) complementoInput.value = savedAddr.complemento;
                    if (bairroInput && savedAddr.bairro) bairroInput.value = savedAddr.bairro;
                    if (cidadeInput && savedAddr.cidade) cidadeInput.value = savedAddr.cidade;
                    if (estadoInput && (savedAddr.estado || savedAddr.uf)) estadoInput.value = String(savedAddr.estado || savedAddr.uf).toUpperCase();
                }

                if (currentUser.unit) {
                    // Wait for units to load then select
                    const checkUnits = setInterval(() => {
                        if (unitsCache.length > 0) {
                            unitSelector.value = currentUser.unit;
                            clearInterval(checkUnits);
                        }
                    }, 500);
                }
            }
        }
    });

    const handleCheckout = async (e) => {
        e.preventDefault();
        payBtn.disabled = true;
        payBtn.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i> Processando...';
        checkoutError.classList.add('hidden');

        const items = cart.getCart();
        
        // Coletar dados dos participantes e injetar nos itens
        const names = document.querySelectorAll('[name="participant-name"]');
        const programs = document.querySelectorAll('[name="participant-program"]');
        const grads = document.querySelectorAll('[name="participant-grad"]');
        const professors = document.querySelectorAll('[name="participant-professor"]');
        
        names.forEach((input) => {
            const itemIdx = input.dataset.item;
            const formIdx = input.dataset.form;
            const form = items[itemIdx].formDataList[formIdx];
            const isExtra = Boolean(form.isExtraTicket);
            
            form.userName = input.value;
            if (!isExtra) {
                const programInput = document.querySelector(`[name="participant-program"][data-item="${itemIdx}"][data-form="${formIdx}"]`);
                const gradInput = document.querySelector(`[name="participant-grad"][data-item="${itemIdx}"][data-form="${formIdx}"]`);
                const profInput = document.querySelector(`[name="participant-professor"][data-item="${itemIdx}"][data-form="${formIdx}"]`);

                form.userPrograma = programInput ? programInput.value : '';
                form.userGraduacao = (gradInput && gradInput.required) ? gradInput.value : null;
                form.userProfessor = profInput ? profInput.value : (form.userProfessor || null);
            }

            if (!items[itemIdx].formDataList[formIdx].seatId && items[itemIdx].seats && items[itemIdx].seats[formIdx]) {
                items[itemIdx].formDataList[formIdx].seatId = items[itemIdx].seats[formIdx];
            }
            if (!items[itemIdx].formDataList[formIdx].sessionId && items[itemIdx].sessionId) {
                items[itemIdx].formDataList[formIdx].sessionId = items[itemIdx].sessionId;
            }
            if (!items[itemIdx].formDataList[formIdx].sessionLabel && items[itemIdx].sessionLabel) {
                items[itemIdx].formDataList[formIdx].sessionLabel = items[itemIdx].sessionLabel;
            }
            if (!items[itemIdx].formDataList[formIdx].locationId && items[itemIdx].locationId) {
                items[itemIdx].formDataList[formIdx].locationId = items[itemIdx].locationId;
                items[itemIdx].formDataList[formIdx].locationName = items[itemIdx].locationName;
                items[itemIdx].formDataList[formIdx].locationVenue = items[itemIdx].locationVenue;
                items[itemIdx].formDataList[formIdx].locationAddress = items[itemIdx].locationAddress;
            }
        });

        // Preenche automaticamente nomes/dados deixados em branco nos assentos inclusos multi-sessão usando o slot pago correspondente
        items.forEach((item) => {
            if (!Array.isArray(item.formDataList)) return;
            const paidBySlot = new Map();
            item.formDataList.forEach((fd) => {
                const sKey = getFormSlotKey(fd, item);
                if (!fd.isMultiSessionFree && sKey && !paidBySlot.has(sKey)) {
                    paidBySlot.set(sKey, fd);
                }
            });
            item.formDataList.forEach((fd) => {
                if (fd.isMultiSessionFree) {
                    const sKey = getFormSlotKey(fd, item);
                    const source = sKey ? paidBySlot.get(sKey) : null;
                    if (source) {
                        if (!fd.userName || !fd.userName.trim()) fd.userName = source.userName || '';
                        if (!fd.isExtraTicket) {
                            if (!fd.userPrograma) fd.userPrograma = source.userPrograma || '';
                            if (!fd.userGraduacao && source.userGraduacao) fd.userGraduacao = source.userGraduacao;
                            if (!fd.userProfessor && source.userProfessor) fd.userProfessor = source.userProfessor;
                        }
                    }
                }
            });
        });

        const globalUserData = {
            userName: document.getElementById('nome-responsavel').value,
            userEmail: document.getElementById('email').value,
            userPhone: document.getElementById('telefone').value,
            userCpf: document.getElementById('cpf').value,
            userUnit: document.getElementById('unidade').value,
            userId: currentUser ? currentUser.uid : null,
            userAddress: {
                cep: (cepInput?.value || '').replace(/\D/g, ''),
                logradouro: (logradouroInput?.value || '').trim(),
                numero: (numeroInput?.value || '').trim(),
                complemento: (complementoInput?.value || '').trim(),
                bairro: (bairroInput?.value || '').trim(),
                cidade: (cidadeInput?.value || '').trim(),
                estado: (estadoInput?.value || '').trim().toUpperCase()
            }
        };

        try {
            const baseTotal = cart.getTotalAmount();
            let finalTotal = baseTotal;
            let isPixDiscountApplied = false;

            if (selectedPaymentMethod === 'pix') {
                const { discount: pixDiscountAmount } = calculatePixDiscount(items, baseTotal, paymentSettings);
                if (pixDiscountAmount > 0) {
                    finalTotal = Math.max(0, baseTotal - pixDiscountAmount);
                    isPixDiscountApplied = true;
                }
            }

            // Robust check for free purchases (handles potential float precision issues)
            const isFree = finalTotal <= 0;
            console.log(`[Checkout] Processing ${isFree ? 'FREE' : 'PAID'} purchase with ${selectedPaymentMethod}. Total: ${finalTotal/100}`);
            
            const endpoint = isFree 
                ? 'https://us-central1-intranet-kihap.cloudfunctions.net/processCartFreePurchase'
                : 'https://us-central1-intranet-kihap.cloudfunctions.net/createCartCheckoutSession';

            const response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    cartItems: items,
                    globalUserData: globalUserData,
                    totalAmount: finalTotal,
                    paymentMethod: selectedPaymentMethod,
                    isPixDiscountApplied: isPixDiscountApplied
                }),
            });

            if (!response.ok) {
                const errorData = await response.json();
                throw new Error(errorData.error || 'Erro ao processar o checkout.');
            }

            const data = await response.json();
            
            if (isFree && data.status === 'success') {
                cart.clearCart();
                window.location.href = 'compra-success.html';
            } else if (data.checkoutUrl) {
                cart.clearCart();
                window.location.href = data.checkoutUrl;
            } else {
                throw new Error('Resposta inválida do servidor.');
            }
        } catch (error) {
            console.error('Checkout Error:', error);
            checkoutError.textContent = error.message;
            checkoutError.classList.remove('hidden');
            payBtn.disabled = false;
            payBtn.innerHTML = '<i class="fas fa-check-circle mr-2"></i> Pagar Agora';
        }
    };

    checkoutForm.addEventListener('submit', handleCheckout);

    renderSummary();
    await fetchPaymentSettings();
    await fetchInstructors();
    fetchUnits();
});
