export class CartManager {
    constructor() {
        this.storageKey = 'kihap_cart';
        this.items = this.loadCart();
        this.initFloatingCart();
    }

    loadCart() {
        const cartStr = localStorage.getItem(this.storageKey);
        return cartStr ? JSON.parse(cartStr) : [];
    }

    saveCart() {
        localStorage.setItem(this.storageKey, JSON.stringify(this.items));
        this.updateFloatingCartCount();
        window.dispatchEvent(new CustomEvent('kihap-cart-updated', { detail: { count: this.items.length } }));
    }

    addItem(item) {
        // Gera um ID único para o item no carrinho (já que o mesmo produto pode ser adicionado com dados de aluno diferentes)
        item.cartId = Date.now().toString() + Math.random().toString(36).substr(2, 5);
        this.items.push(item);
        this.saveCart();
    }

    removeItem(cartId) {
        this.items = this.items.filter(item => item.cartId !== cartId);
        this.saveCart();
    }

    clearCart() {
        this.items = [];
        this.saveCart();
    }

    getCart() {
        return this.items;
    }

    getTotalAmount() {
        return this.items.reduce((total, item) => total + item.totalAmount, 0);
    }

    initFloatingCart() {
        // Não renderiza no carrinho, checkout ou confirmação
        const path = window.location.pathname;
        if (path.includes('cart') || path.includes('checkout') || path.includes('compra-success')) return;
        
        let cartContainer = document.getElementById('kihap-floating-cart');
        if (!cartContainer) {
            cartContainer = document.createElement('div');
            cartContainer.id = 'kihap-floating-cart';
            cartContainer.className = 'fixed bottom-6 right-6 z-40 transition-transform duration-300 hover:scale-105';
            
            cartContainer.innerHTML = `
                <a href="/cart.html" aria-label="Abrir carrinho de compras" class="flex items-center justify-center w-14 h-14 sm:w-16 sm:h-16 bg-[#FF9800] hover:bg-[#e68900] text-[#111111] border-2 border-white rounded-full shadow-xl relative">
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-7 w-7 sm:h-8 sm:w-8 text-[#111111]" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" />
                    </svg>
                    <span id="kihap-cart-count" class="absolute -top-1.5 -right-1.5 bg-[#111111] text-white text-xs font-extrabold min-w-[1.5rem] h-6 px-1 flex items-center justify-center rounded-full border-2 border-[#F8F7F4] shadow">
                        0
                    </span>
                </a>
            `;
            document.body.appendChild(cartContainer);
        }
        this.updateFloatingCartCount();
    }

    updateFloatingCartCount() {
        const countSpan = document.getElementById('kihap-cart-count');
        const cartContainer = document.getElementById('kihap-floating-cart');
        
        if (countSpan && cartContainer) {
            const count = this.items.length;
            countSpan.textContent = count;
            
            // Sempre visível, mas pode adicionar animação quando itens são adicionados
            if (count > 0) {
                cartContainer.classList.add('animate-bounce');
                setTimeout(() => cartContainer.classList.remove('animate-bounce'), 1000);
            }
        }
    }
}

// Instância global
export const cart = new CartManager();
