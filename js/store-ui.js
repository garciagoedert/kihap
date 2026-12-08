// Shared UI helpers for Kihap Store pages:
// 1) Accessible mobile navigation drawer (<dialog>)
// 2) Live cart count sync in header
// 3) Modern Web Guidance post-interaction validation & ARIA sync

const readCartCount = () => {
    try {
        const raw = localStorage.getItem('kihap_cart');
        if (!raw) return 0;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.length : 0;
    } catch {
        return 0;
    }
};

export const updateHeaderCartBadge = (explicitCount) => {
    const count = typeof explicitCount === 'number' ? explicitCount : readCartCount();
    const badges = document.querySelectorAll('[data-store-cart-count], #store-header-cart-count');
    badges.forEach((badge) => {
        badge.textContent = String(count);
        badge.classList.toggle('hidden', count <= 0);
        const link = badge.closest('a');
        if (link) {
            link.setAttribute(
                'aria-label',
                count > 0 ? `Carrinho de compras (${count} ${count === 1 ? 'item' : 'itens'})` : 'Carrinho de compras'
            );
        }
    });
};

const initMobileDrawer = () => {
    const dialog = document.getElementById('store-mobile-dialog');
    const openBtn = document.getElementById('store-mobile-menu-btn');
    const closeBtn = document.getElementById('store-mobile-close-btn');

    if (!dialog || !openBtn) return;

    const closeDrawer = () => {
        if (dialog.open) dialog.close();
        openBtn.setAttribute('aria-expanded', 'false');
    };

    openBtn.addEventListener('click', () => {
        if (typeof dialog.showModal === 'function') {
            dialog.showModal();
        } else {
            dialog.setAttribute('open', '');
        }
        openBtn.setAttribute('aria-expanded', 'true');
    });

    if (closeBtn) {
        closeBtn.addEventListener('click', closeDrawer);
    }

    dialog.addEventListener('cancel', () => {
        openBtn.setAttribute('aria-expanded', 'false');
    });

    dialog.addEventListener('close', () => {
        openBtn.setAttribute('aria-expanded', 'false');
    });

    dialog.addEventListener('click', (event) => {
        if (event.target === dialog) {
            closeDrawer();
        }
    });

    dialog.querySelectorAll('a').forEach((link) => {
        link.addEventListener('click', closeDrawer);
    });
};

// Accessible Validation Sync (:user-invalid + aria-invalid + polite live region)
let announcerEl = null;
let announceTimer = null;
let announcedField = null;
const flagged = new WeakSet();
const announced = new WeakSet();
const dirtyState = new WeakMap();
const supportsUserInvalid = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('selector(:user-invalid)');

const getAnnouncer = () => {
    if (announcerEl) return announcerEl;
    announcerEl = document.createElement('div');
    announcerEl.setAttribute('aria-live', 'polite');
    announcerEl.className = 'visually-hidden';
    document.body.appendChild(announcerEl);
    return announcerEl;
};

const linkError = (el, shown) => {
    const errorId = el?.dataset?.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
};

const spokenText = (node) => {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
        n.replaceWith(`${n.getAttribute('aria-label')}: `);
    });
    return copy.textContent.replace(/\s+/g, ' ').trim();
};

const announceError = (el) => {
    if (!el?.dataset?.error) return;
    const error = document.getElementById(el.dataset.error);
    if (!error) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : '';
    const announcer = getAnnouncer();
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
        announcer.textContent = label + spokenText(error);
    }, 500);
};

export const syncFieldAria = (el, announce = false) => {
    if (!el || !el.matches?.('input, select, textarea')) return;

    let isInvalid = false;
    if (supportsUserInvalid) {
        isInvalid = el.matches(':user-invalid');
    } else {
        isInvalid = el.classList.contains('user-invalid-fallback');
    }

    if (isInvalid) {
        if (announce && !announced.has(el)) {
            announceError(el);
            announced.add(el);
        }
        el.setAttribute('aria-invalid', 'true');
        linkError(el, true);
        flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
        el.setAttribute('aria-invalid', 'false');
        linkError(el, false);
        flagged.delete(el);
        announced.delete(el);
        if (announcedField === el && announcerEl) {
            clearTimeout(announceTimer);
            announcerEl.textContent = '';
        }
    }
};

export const initFormA11y = (root = document) => {
    if (!root) return;
    root.querySelectorAll('input, select, textarea').forEach((el) => {
        if (el.type === 'hidden') return;
        syncFieldAria(el, false);
    });
};

const initGlobalValidationSync = () => {
    if (!document.querySelector('form')) return;

    initFormA11y(document);

    const handleFallback = (event) => {
        if (supportsUserInvalid) return;
        const input = event.target;
        if (!input?.checkValidity) return;

        const updateFallback = () => {
            const isValid = input.validity.valid;
            input.classList.toggle('user-invalid-fallback', !isValid);
            input.classList.toggle('user-valid-fallback', isValid);
        };

        if (event.type === 'invalid') {
            dirtyState.set(input, { hasInteracted: true, hasBlurred: true });
            updateFallback();
        } else if (event.type === 'input' || event.type === 'change') {
            const state = dirtyState.get(input) || { hasInteracted: false, hasBlurred: false };
            state.hasInteracted = true;
            dirtyState.set(input, state);
            if (state.hasBlurred) updateFallback();
        } else if (event.type === 'blur') {
            const state = dirtyState.get(input) || { hasInteracted: false, hasBlurred: false };
            state.hasBlurred = true;
            dirtyState.set(input, state);
            if (state.hasInteracted) updateFallback();
        }
    };

    document.addEventListener('blur', (e) => {
        handleFallback(e);
        syncFieldAria(e.target, true);
    }, true);

    document.addEventListener('input', (e) => {
        handleFallback(e);
        if (e.target?.hasAttribute?.('aria-invalid')) {
            syncFieldAria(e.target, false);
        }
    });

    document.addEventListener('change', (e) => {
        handleFallback(e);
        syncFieldAria(e.target, true);
    }, true);

    document.addEventListener('invalid', (e) => {
        handleFallback(e);
        announced.add(e.target);
        syncFieldAria(e.target, false);
    }, true);

    document.addEventListener('reset', (e) => {
        setTimeout(() => {
            const controls = e.target?.elements ? [...e.target.elements] : [];
            controls.forEach((el) => {
                dirtyState.delete(el);
                el.classList?.remove('user-invalid-fallback', 'user-valid-fallback');
                syncFieldAria(el, false);
            });
        });
    }, true);
};

window.KihapStoreUI = {
    updateHeaderCartBadge,
    syncFieldAria,
    initFormA11y
};

document.addEventListener('DOMContentLoaded', () => {
    initMobileDrawer();
    updateHeaderCartBadge();
    initGlobalValidationSync();

    window.addEventListener('storage', (e) => {
        if (e.key === 'kihap_cart') updateHeaderCartBadge();
    });

    window.addEventListener('kihap-cart-updated', (e) => {
        updateHeaderCartBadge(e?.detail?.count);
    });
});
