// Importa as funções necessárias do SDK do Firebase
import { db, functions } from '../intranet/firebase-config.js';
import { collection, addDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js";

const getPublicEvoUnits = httpsCallable(functions, 'getPublicEvoUnits');

document.addEventListener('DOMContentLoaded', () => {
    populateUnitsDropdown();
});

async function populateUnitsDropdown() {
    const unidadeSelect = document.getElementById('unidade');
    if (!unidadeSelect) return;

    // Mapeamento de unidades por cidade para organizar o dropdown
    const cityGroups = {
        'Brasília': ['asa-sul', 'lago-sul', 'sudoeste', 'noroeste', 'jardim-botanico', 'pontos-de-ensino'],
        'Florianópolis': ['centro', 'coqueiros', 'santa-monica'],
        'Mato Grosso do Sul': ['dourados'],
    };

    try {
        const result = await getPublicEvoUnits();
        const evoUnits = new Set(result.data);

        unidadeSelect.innerHTML = '<option value="" disabled selected>Selecione a unidade de interesse</option>';

        for (const [city, units] of Object.entries(cityGroups)) {
            const group = document.createElement('optgroup');
            group.label = city;

            units.forEach(unitId => {
                if (evoUnits.has(unitId)) {
                    const option = document.createElement('option');
                    const displayName = unitId.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                    option.value = displayName;
                    option.textContent = displayName;
                    group.appendChild(option);
                }
            });

            if (group.children.length > 0) {
                unidadeSelect.appendChild(group);
            }
        }
    } catch (error) {
        console.error("Erro ao buscar unidades do EVO:", error);
        // Fallback estático caso a API falhe
        unidadeSelect.innerHTML = `
            <option value="" disabled selected>Selecione a unidade de interesse</option>
            <optgroup label="Brasília">
                <option value="Asa Sul">Asa Sul</option>
                <option value="Lago Sul">Lago Sul</option>
                <option value="Sudoeste">Sudoeste</option>
                <option value="Noroeste">Noroeste</option>
                <option value="Jardim Botânico">Jardim Botânico</option>
                <option value="Pontos de Ensino">Pontos de Ensino</option>
            </optgroup>
            <optgroup label="Florianópolis">
                <option value="Centro">Centro</option>
                <option value="Coqueiros">Coqueiros</option>
                <option value="Santa Mônica">Santa Mônica</option>
            </optgroup>
            <optgroup label="Mato Grosso do Sul">
                <option value="Dourados">Dourados</option>
            </optgroup>
        `;
    }

    // Lógica para pré-seleção baseada na cidade via parâmetro da URL ou Nome da Página (GEO)
    const urlParams = new URLSearchParams(window.location.search);
    let targetCity = urlParams.get('cidade') || urlParams.get('utm_cidade');
    
    if (!targetCity) {
        const path = window.location.pathname.toLowerCase();
        if (path.includes('brasilia')) targetCity = 'brasilia';
        else if (path.includes('florianopolis')) targetCity = 'florianopolis';
        else if (path.includes('dourados')) targetCity = 'dourados';
    }
    
    if (targetCity) {
        const cityLower = targetCity.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const options = unidadeSelect.options;
        
        for (let i = 0; i < options.length; i++) {
            const optVal = options[i].value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
            // Brasília check
            if (cityLower === 'brasilia' && (optVal.includes('asa sul') || optVal.includes('lago sul') || optVal.includes('sudoeste') || optVal.includes('noroeste') || optVal.includes('jardim botanico') || optVal.includes('pontos de ensino'))) {
                unidadeSelect.selectedIndex = i;
                break;
            }
            // Florianópolis check
            else if (cityLower === 'florianopolis' && (optVal.includes('centro') || optVal.includes('coqueiros') || optVal.includes('santa monica'))) {
                unidadeSelect.selectedIndex = i;
                break;
            }
            // Dourados check
            else if (cityLower === 'dourados' && optVal.includes('dourados')) {
                unidadeSelect.selectedIndex = i;
                break;
            }
        }
    }
}

// --- Lógica do Formulário ---
function normalizePhoneBR(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
        return digits.slice(2);
    }
    return digits;
}

const leadForm = document.getElementById('lead-form');
const formStatus = document.getElementById('form-status');

if (leadForm) {
    leadForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const submitBtn = leadForm.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Enviando...';
        submitBtn.classList.add('opacity-50');
        formStatus.textContent = '';

        const telefoneVal = document.getElementById('telefone').value;
        const data = {
            nome: document.getElementById('nome').value,
            email: document.getElementById('email').value,
            telefone: telefoneVal,
            telefoneNormalizado: normalizePhoneBR(telefoneVal),
            unidade: document.getElementById('unidade').value,
            origem: 'Site',
            origemLead: 'Site',
            'origem do lead': 'Site',
            status: 'Novo',
            createdAt: serverTimestamp()
        };

        try {
            const leadsCollectionRef = collection(db, 'leads');
            await addDoc(leadsCollectionRef, data);

            // --- Google Tag Manager dataLayer event ---
            window.dataLayer = window.dataLayer || [];
            const getCityFromUnit = (unit) => {
                const name = unit.toLowerCase();
                if (name.includes('dourados')) return 'Dourados';
                if (name.includes('centro') || name.includes('coqueiros') || name.includes('santa monica')) return 'Florianópolis';
                return 'Brasília';
            };

            window.dataLayer.push({
                'event': 'lead_form_submitted',
                'form_name': 'Agendamento Aula Experimental',
                'lead_unidade': data.unidade,
                'lead_cidade': getCityFromUnit(data.unidade)
            });

            // --- Meta Pixel lead event ---
            if (typeof fbq === 'function') {
                fbq('track', 'Lead', {
                    content_category: 'Aula Experimental',
                    content_name: data.unidade
                });
            }

            formStatus.textContent = 'Inscrição enviada com sucesso! Redirecionando para o WhatsApp...';
            formStatus.className = 'text-green-800 text-center mt-4';
            leadForm.reset();

            const unidadeSelecionada = data.unidade.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
            let whatsappUrl = '';

            if (unidadeSelecionada.includes('asa sul')) whatsappUrl = 'https://wa.me/556183007146';
            else if (unidadeSelecionada.includes('sudoeste')) whatsappUrl = 'https://wa.me/556182107146';
            else if (unidadeSelecionada.includes('lago sul')) whatsappUrl = 'https://wa.me/556192028980';
            else if (unidadeSelecionada.includes('noroeste')) whatsappUrl = 'https://wa.me/556184170472';
            else if (unidadeSelecionada.includes('jardim botanico')) whatsappUrl = 'https://wa.me/556184171059';
            else if (unidadeSelecionada.includes('pontos de ensino')) whatsappUrl = 'https://wa.me/556182823380';
            else if (unidadeSelecionada.includes('centro')) whatsappUrl = 'https://wa.me/554892182423';
            else if (unidadeSelecionada.includes('coqueiros')) whatsappUrl = 'https://wa.me/554896296941';
            else if (unidadeSelecionada.includes('santa monica')) whatsappUrl = 'https://wa.me/554892172423';
            else if (unidadeSelecionada.includes('dourados')) whatsappUrl = 'https://wa.me/556799597001';

            if (whatsappUrl) {
                setTimeout(() => {
                    window.location.href = whatsappUrl;
                }, 1500);
            } else {
                setTimeout(() => {
                    formStatus.textContent = '';
                }, 5000);
            }

        } catch (error) {
            console.error("Erro ao salvar o lead:", error);
            formStatus.textContent = 'Ocorreu um erro ao enviar sua inscrição. Tente novamente.';
            formStatus.className = 'text-red-800 text-center mt-4';
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'AGENDAR AULA EXPERIMENTAL';
            submitBtn.classList.remove('opacity-50');
        }
    });
}


// --- Lógica do Formulário do Curso Mente Faixa Preta ---
const cursoLeadForm = document.getElementById('curso-lead-form');
const cursoFormStatus = document.getElementById('curso-form-status');

if (cursoLeadForm) {
    cursoLeadForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const submitBtn = cursoLeadForm.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Enviando...';
        submitBtn.classList.add('opacity-50');
        cursoFormStatus.textContent = '';

        const cursoTel = document.getElementById('curso-telefone').value;
        let cursoUnit = 'Online / Geral';
        const cleanCursoTel = cursoTel.replace(/\D/g, '');
        if (cleanCursoTel.startsWith('5567') || cleanCursoTel.startsWith('67')) cursoUnit = 'Dourados';
        else if (cleanCursoTel.startsWith('5548') || cleanCursoTel.startsWith('48')) cursoUnit = 'Florianópolis';
        else if (cleanCursoTel.startsWith('5561') || cleanCursoTel.startsWith('61')) cursoUnit = 'Brasília';

        const data = {
            nome: document.getElementById('curso-nome').value,
            email: document.getElementById('curso-email').value,
            telefone: cursoTel,
            telefoneNormalizado: normalizePhoneBR(cursoTel),
            unidade: cursoUnit,
            origem: 'Curso Mente Faixa Preta',
            origemLead: 'Curso Mente Faixa Preta',
            'origem do lead': 'Curso Mente Faixa Preta',
            tags: ['Mente Faixa Preta'],
            status: 'Novo',
            createdAt: serverTimestamp()
        };

        try {
            const leadsCollectionRef = collection(db, 'leads');
            await addDoc(leadsCollectionRef, data);

            cursoFormStatus.textContent = 'Inscrição enviada com sucesso! Verifique seu e-mail.';
            cursoFormStatus.className = 'text-green-800 text-center mt-4';
            cursoLeadForm.reset();

            setTimeout(() => {
                cursoFormStatus.textContent = '';
            }, 5000);

        } catch (error) {
            console.error("Erro ao salvar o lead do curso:", error);
            cursoFormStatus.textContent = 'Ocorreu um erro ao enviar sua inscrição. Tente novamente.';
            cursoFormStatus.className = 'text-red-800 text-center mt-4';
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'INSCREVA-SE AGORA';
            submitBtn.classList.remove('opacity-50');
        }
    });
}


// --- Lógica do Formulário do Modal Academy ---
const academyLeadForm = document.getElementById('academy-lead-form');
const academyFormStatus = document.getElementById('academy-form-status');

if (academyLeadForm) {
    academyLeadForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const submitBtn = academyLeadForm.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Enviando...';
        submitBtn.classList.add('opacity-50');
        academyFormStatus.textContent = '';

        const academyTel = document.getElementById('academy-telefone').value;
        let academyUnit = 'Online / Geral';
        const cleanAcademyTel = academyTel.replace(/\D/g, '');
        if (cleanAcademyTel.startsWith('5567') || cleanAcademyTel.startsWith('67')) academyUnit = 'Dourados';
        else if (cleanAcademyTel.startsWith('5548') || cleanAcademyTel.startsWith('48')) academyUnit = 'Florianópolis';
        else if (cleanAcademyTel.startsWith('5561') || cleanAcademyTel.startsWith('61')) academyUnit = 'Brasília';

        const data = {
            nome: document.getElementById('academy-nome').value,
            email: document.getElementById('academy-email').value,
            telefone: academyTel,
            telefoneNormalizado: normalizePhoneBR(academyTel),
            unidade: academyUnit,
            origem: 'Academy',
            origemLead: 'Academy',
            'origem do lead': 'Academy',
            debug_source: 'Academy Form',
            status: 'Novo',
            createdAt: serverTimestamp()
        };

        try {
            const leadsCollectionRef = collection(db, 'leads');
            await addDoc(leadsCollectionRef, data);

            academyFormStatus.textContent = 'Inscrição enviada com sucesso! Entraremos em contato em breve.';
            academyFormStatus.className = 'text-green-400 text-center mt-4';
            academyLeadForm.reset();

            setTimeout(() => {
                academyFormStatus.textContent = '';
                // Opcional: fechar o modal após o sucesso
                document.getElementById('academy-modal').classList.add('hidden');
                document.body.classList.remove('no-scroll');
            }, 3000);

        } catch (error) {
            console.error("Erro ao salvar o lead do Academy:", error);
            academyFormStatus.textContent = 'Ocorreu um erro ao enviar sua inscrição. Tente novamente.';
            academyFormStatus.className = 'text-red-400 text-center mt-4';
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'ENVIAR INTERESSE';
            submitBtn.classList.remove('opacity-50');
        }
    });
}

// --- Lógica do Formulário de Newsletter ---
const newsletterForm = document.getElementById('newsletter-form');
const newsletterStatus = document.getElementById('newsletter-status');

if (newsletterForm) {
    newsletterForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const submitBtn = newsletterForm.querySelector('button[type="submit"]');
        const emailInput = document.getElementById('newsletter-email');

        submitBtn.disabled = true;
        submitBtn.textContent = 'Enviando...';
        submitBtn.classList.add('opacity-50');
        newsletterStatus.textContent = '';
        newsletterStatus.className = 'mt-4 text-sm'; // Reset classes

        const email = emailInput.value;

        try {
            // Chama a função Cloud Function 'subscribeUser'
            // Nota: subscribeUser foi exportada em functions/index.js
            const subscribeFn = httpsCallable(functions, 'subscribeUser');
            await subscribeFn({ email: email, source: 'landing_page_footer' });

            newsletterStatus.textContent = 'Inscrição realizada com sucesso! Bem-vindo(a) à família Kihap.';
            newsletterStatus.classList.add('text-green-500');
            newsletterForm.reset();

        } catch (error) {
            console.error("Erro ao inscrever na newsletter:", error);
            newsletterStatus.textContent = 'Erro ao processar inscrição. Tente novamente.';
            newsletterStatus.classList.add('text-red-500');
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = 'INSCREVER-SE';
            submitBtn.classList.remove('opacity-50');
        }
    });
}
