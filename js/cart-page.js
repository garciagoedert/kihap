import { cart } from './cart.js';
import { db } from '../intranet/firebase-config.js';
import { getDocs, query, collection, where } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

document.addEventListener('DOMContentLoaded', () => {
    const cartItemsContainer = document.getElementById('cart-items-container');
    const emptyCartMessage = document.getElementById('cart-empty');
    const cartContent = document.getElementById('cart-content');
    const subtotalDisplay = document.getElementById('cart-subtotal');
    const totalDisplay = document.getElementById('cart-total');
    const checkoutBtn = document.getElementById('checkout-btn');

    const couponInput = document.getElementById('coupon-code');
    const applyCouponBtn = document.getElementById('apply-coupon-btn');
    const couponStatus = document.getElementById('coupon-status');

    let appliedCoupon = null;

    const formatCurrency = (amount) => {
        return (amount / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    };

    const renderCart = () => {
        const items = cart.getCart();

        if (items.length === 0) {
            cartContent.classList.add('hidden');
            emptyCartMessage.classList.remove('hidden');
            return;
        }

        emptyCartMessage.classList.add('hidden');
        cartContent.classList.remove('hidden');

        cartItemsContainer.innerHTML = '';

        items.forEach((item) => {
            const itemElement = document.createElement('article');
            itemElement.className = 'store-cart-item store-surface-card p-5 sm:p-6 flex flex-col sm:flex-row items-start sm:items-center gap-4 sm:gap-5';

            let detailsHtml = `<p class="text-xs font-bold text-[#4A453E] mt-1">Quantidade: ${item.formDataList.length}</p>`;

            item.formDataList.forEach((form, idx) => {
                let addontsText = '';
                if (form.addonsSelected && form.addonsSelected.length > 0) {
                    addontsText = form.addonsSelected.map(a => a.name).join(', ');
                }

                let seatText = '';
                if (form.seatId) {
                    seatText = `
                        <div class="mt-1.5 flex flex-wrap gap-1.5 items-center">
                            ${form.locationName ? `<span class="px-2 py-0.5 bg-[#F5F3FF] text-[#6D28D9] border border-[#DDD6FE] rounded-md text-xs font-bold"><i class="fas fa-map-marker-alt mr-1" aria-hidden="true"></i>${form.locationName}${form.locationVenue ? ` - ${form.locationVenue}` : ''}</span>` : ''}
                            ${form.sessionLabel ? `<span class="px-2 py-0.5 bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] rounded-md text-xs font-bold"><i class="fas fa-calendar-day mr-1" aria-hidden="true"></i>${form.sessionLabel}</span>` : ''}
                            <span class="px-2 py-0.5 bg-[#FFF4E0] text-[#B45309] border border-[#F5C57A] rounded-md text-xs font-black"><i class="fas fa-couch mr-1" aria-hidden="true"></i>Cadeira ${form.seatId}</span>
                        </div>
                    `;
                }

                const isExtra = Boolean(form.isExtraTicket);
                const roleBadge = isExtra
                    ? `<span class="px-2 py-0.5 bg-[#ECFDF5] text-[#15803D] border border-[#86EFAC] rounded-md text-[11px] font-bold ml-1.5"><i class="fas fa-ticket-alt mr-1" aria-hidden="true"></i>Acompanhante</span>`
                    : (item.hasExtraTicketPrice ? `<span class="px-2 py-0.5 bg-[#FFF4E0] text-[#B45309] border border-[#F5C57A] rounded-md text-[11px] font-bold ml-1.5"><i class="fas fa-user-graduate mr-1" aria-hidden="true"></i>Graduando</span>` : '');
                const ticketTypeBadge = (form.ticketType === 'meia')
                    ? `<span class="px-2 py-0.5 bg-[#F5F3FF] text-[#6D28D9] border border-[#DDD6FE] rounded-md text-[11px] font-bold ml-1.5"><i class="fas fa-graduation-cap mr-1" aria-hidden="true"></i>Meia-Entrada</span>`
                    : (form.ticketType === 'inteira' ? `<span class="px-2 py-0.5 bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] rounded-md text-[11px] font-bold ml-1.5">Inteira</span>` : '');

                const extraMeta = [
                    form.userSize ? `<span>Tamanho: <strong class="text-[#111111]">${form.userSize}</strong></span>` : '',
                    form.userAge ? `<span>Idade: <strong class="text-[#111111]">${form.userAge} anos</strong></span>` : '',
                    form.userProfessor ? `<span>Professor: <strong class="text-[#111111]">${form.userProfessor}</strong></span>` : '',
                    form.variantName ? `<span>Opção: <strong class="text-[#111111]">${form.variantName}</strong></span>` : '',
                    addontsText ? `<span>Extras: <strong class="text-[#111111]">${addontsText}</strong></span>` : ''
                ].filter(Boolean).join(' • ');

                detailsHtml += `
                    <div class="mt-2.5 text-xs bg-[#F8F7F4] p-3 rounded-xl text-[#4A453E] border border-[#E6E0D6] space-y-1">
                        <div class="flex items-center flex-wrap gap-1">
                            <span class="text-[11px] text-[#4A453E] uppercase font-black tracking-wider">Item ${idx + 1}</span>
                            ${roleBadge} ${ticketTypeBadge}
                        </div>
                        ${seatText}
                        ${extraMeta ? `<p class="pt-0.5">${extraMeta}</p>` : ''}
                    </div>
                `;
            });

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

            itemElement.innerHTML = `
                <img src="${item.imageUrl || 'imgs/placeholder.jpg'}" alt="${item.productName}" loading="lazy" class="w-24 h-24 object-cover rounded-xl flex-shrink-0 border border-[#E6E0D6] bg-[#F2EFEA]">
                <div class="flex-grow min-w-0 w-full">
                    <h3 class="text-lg sm:text-xl font-extrabold text-[#111111]">${item.productName}</h3>
                    ${detailsHtml}
                </div>
                <div class="flex flex-row sm:flex-col items-center sm:items-end justify-between w-full sm:w-auto self-stretch sm:self-auto min-w-[120px] pt-2 sm:pt-0 border-t sm:border-t-0 border-[#E6E0D6] gap-3">
                    <span class="text-xl font-black text-[#C26200]">${priceText}</span>
                    <button type="button" class="remove-item-btn inline-flex items-center gap-1.5 text-xs font-bold text-[#B91C1C] hover:text-[#7F1D1D] bg-[#FEF2F2] hover:bg-[#FEE2E2] border border-[#FCA5A5] px-3 py-1.5 rounded-lg transition-colors" data-cart-id="${item.cartId}">
                        <i class="fas fa-trash-alt" aria-hidden="true"></i> Remover
                    </button>
                </div>
            `;
            cartItemsContainer.appendChild(itemElement);
        });

        document.querySelectorAll('.remove-item-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const cartId = e.target.closest('button').dataset.cartId;
                cart.removeItem(cartId);
                renderCart();
            });
        });

        updateTotals();
    };

    const updateTotals = () => {
        let subtotal = cart.getTotalAmount();
        let total = subtotal;

        subtotalDisplay.textContent = formatCurrency(subtotal);

        if (appliedCoupon) {
            if (appliedCoupon.type === 'percentage') {
                total -= total * (appliedCoupon.value / 100);
            } else if (appliedCoupon.type === 'fixed') {
                total -= appliedCoupon.value;
            }
        }

        total = Math.max(0, total);
        totalDisplay.textContent = formatCurrency(total);
    };

    const applyCoupon = async () => {
        const code = couponInput.value.trim();
        if (!code) {
            couponStatus.textContent = 'Por favor, insira um código de cupom.';
            couponStatus.className = 'mt-1.5 text-xs font-bold text-[#B91C1C]';
            return;
        }

        try {
            const qUpper = query(collection(db, 'coupons'), where('code', '==', code.toUpperCase()));
            const qLower = query(collection(db, 'coupons'), where('code', '==', code.toLowerCase()));
            const [snapUpper, snapLower] = await Promise.all([getDocs(qUpper), getDocs(qLower)]);

            const querySnapshot = !snapUpper.empty ? snapUpper : snapLower;

            if (querySnapshot.empty) {
                couponStatus.textContent = 'Cupom inválido.';
                couponStatus.className = 'mt-1.5 text-xs font-bold text-[#B91C1C]';
                appliedCoupon = null;
                updateTotals();
                return;
            }

            const couponDoc = querySnapshot.docs[0];
            const coupon = { id: couponDoc.id, ...couponDoc.data() };

            if (coupon.expiry && new Date(coupon.expiry) < new Date()) {
                couponStatus.textContent = 'Cupom expirado.';
                couponStatus.className = 'mt-1.5 text-xs font-bold text-[#B91C1C]';
                appliedCoupon = null;
                updateTotals();
                return;
            }

            appliedCoupon = coupon;
            couponStatus.textContent = 'Cupom aplicado com sucesso!';
            couponStatus.className = 'mt-1.5 text-xs font-bold text-[#15803D]';
            updateTotals();

        } catch (error) {
            console.error('Error applying coupon:', error);
            couponStatus.textContent = 'Erro ao aplicar o cupom.';
            couponStatus.className = 'mt-1.5 text-xs font-bold text-[#B91C1C]';
        }
    };

    applyCouponBtn.addEventListener('click', applyCoupon);

    checkoutBtn.addEventListener('click', () => {
        const items = cart.getCart();
        if (items.length === 0) return;
        window.location.href = 'checkout.html';
    });

    renderCart();
});
