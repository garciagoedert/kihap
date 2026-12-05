'use strict';

const VALID_BR_DDDS = new Set([
    11, 12, 13, 14, 15, 16, 17, 18, 19,
    21, 22, 24, 27, 28,
    31, 32, 33, 34, 35, 37, 38,
    41, 42, 43, 44, 45, 46, 47, 48, 49,
    51, 53, 54, 55,
    61, 62, 63, 64, 65, 66, 67, 68, 69,
    71, 73, 74, 75, 77, 79,
    81, 82, 83, 84, 85, 86, 87, 88, 89,
    91, 92, 93, 94, 95, 96, 97, 98, 99
]);

const KIHAP_INTENT_KEYWORDS = [
    'kihap',
    'aula',
    'experimental',
    'matricula',
    'mensalidade',
    'valor',
    'preco',
    'horario',
    'grade',
    'unidade',
    'crianca',
    'filho',
    'filha',
    'taekwondo',
    'karate',
    'defesa',
    'arte marcial',
    'artes marciais',
    'littles',
    'kids',
    'teens',
    'adulto',
    'asa sul',
    'sudoeste',
    'lago sul',
    'noroeste',
    'jardim botanico',
    'pontos de ensino',
    'coqueiros',
    'santa monica',
    'centro',
    'dourados',
    'brasilia',
    'floripa',
    'florianopolis'
];

function normalizePhoneDigits(raw) {
    if (raw === null || raw === undefined) return '';
    return String(raw).replace(/\D/g, '');
}

function canonicalPhoneKey(raw) {
    const digits = normalizePhoneDigits(raw);
    if (!digits) return '';
    if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
        return digits.slice(2);
    }
    return digits;
}

function buildPhoneVariants(raw) {
    const digits = normalizePhoneDigits(raw);
    if (!digits) return [];

    const set = new Set();
    set.add(digits);

    const local = (digits.startsWith('55') && (digits.length === 12 || digits.length === 13))
        ? digits.slice(2)
        : digits;

    if (local.length === 10 || local.length === 11) {
        set.add(local);
        set.add('55' + local);

        const ddd = local.slice(0, 2);
        if (local.length === 11 && local[2] === '9') {
            const withoutNine = ddd + local.slice(3);
            set.add(withoutNine);
            set.add('55' + withoutNine);
        } else if (local.length === 10) {
            const withNine = ddd + '9' + local.slice(2);
            set.add(withNine);
            set.add('55' + withNine);
        }
    }

    return Array.from(set).slice(0, 10);
}

function isBrazilianPhone(raw) {
    const digits = normalizePhoneDigits(raw);
    if (!digits) return false;

    let local = digits;
    if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
        local = digits.slice(2);
    } else if (digits.length === 11) {
        // Celular BR sem DDI sempre tem '9' como terceiro dígito (evita falso positivo com +1 EUA/Canadá)
        if (digits[2] !== '9') return false;
    } else if (digits.length !== 10) {
        return false;
    }

    const ddd = parseInt(local.slice(0, 2), 10);
    return VALID_BR_DDDS.has(ddd);
}

function normalizeStatusKey(status) {
    if (status === null || status === undefined) return '';
    return String(status)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

function hasKihapLeadIntent(text) {
    const normalized = normalizeStatusKey(text);
    if (!normalized) return false;
    return KIHAP_INTENT_KEYWORDS.some((kw) => normalized.includes(kw));
}

function isActiveCrmRecord(data) {
    if (!data) return false;
    if (data.pagina && data.pagina !== 'Prospecção') return false;
    return true;
}

async function findExistingLeadByPhone(db, phone) {
    if (!db) return null;
    const variants = buildPhoneVariants(phone);
    const canonical = canonicalPhoneKey(phone);
    if (variants.length === 0 && !canonical) return null;

    const queries = [];
    if (canonical) {
        queries.push(
            db.collection('prospects').where('telefoneNormalizado', '==', canonical).limit(5).get()
                .then((snap) => ({ col: 'prospects', snap }))
                .catch(() => ({ col: 'prospects', snap: null }))
        );
        queries.push(
            db.collection('leads').where('telefoneNormalizado', '==', canonical).limit(5).get()
                .then((snap) => ({ col: 'leads', snap }))
                .catch(() => ({ col: 'leads', snap: null }))
        );
    }

    if (variants.length > 0) {
        const phoneVariants = variants.slice(0, 10);
        queries.push(
            db.collection('prospects').where('telefone', 'in', phoneVariants).limit(5).get()
                .then((snap) => ({ col: 'prospects', snap }))
                .catch(() => ({ col: 'prospects', snap: null }))
        );
        queries.push(
            db.collection('leads').where('telefone', 'in', phoneVariants).limit(5).get()
                .then((snap) => ({ col: 'leads', snap }))
                .catch(() => ({ col: 'leads', snap: null }))
        );
    }

    const results = await Promise.all(queries);

    // Prefer active records in 'prospects', then active records in 'leads'
    for (const targetCol of ['prospects', 'leads']) {
        for (const res of results) {
            if (res.col !== targetCol || !res.snap || res.snap.empty) continue;
            for (const doc of res.snap.docs) {
                const data = doc.data();
                if (targetCol === 'prospects' && !isActiveCrmRecord(data)) continue;
                return { collection: targetCol, id: doc.id, data };
            }
        }
    }

    return null;
}

module.exports = {
    normalizePhoneDigits,
    canonicalPhoneKey,
    buildPhoneVariants,
    isBrazilianPhone,
    hasKihapLeadIntent,
    findExistingLeadByPhone,
    normalizeStatusKey
};
