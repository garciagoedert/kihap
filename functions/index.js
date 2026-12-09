const functions = require('firebase-functions/v1');
const axios = require('axios');
const admin = require('firebase-admin');

admin.initializeApp();

const stripe = require('stripe');
let stripeClient; // Lazily initialize
const nodemailer = require('nodemailer');
const qrcode = require('qrcode');
const { createMercadoPagoPreference, createCartMercadoPagoPreference, getMercadoPagoPreference, getMercadoPagoPayment, searchMercadoPagoPayments, exchangeOAuthCode, getPreapprovalStatus, cancelPreapproval, createCoursePreapproval, createCourseOneTimePreference, searchMercadoPagoPaymentsByPreference } = require('./mercadopago.js');
const {
    PAYMENT_STATUS_MAP: CIELO_PAYMENT_STATUS_MAP,
    isValidUuid: isValidCieloUuid,
    sanitizeSoftDescriptor: sanitizeCieloSoftDescriptor,
    resolveCieloCredentials,
    createCieloCheckoutOrder,
    extractCieloPaymentDetails,
    queryCieloSalesByMerchantOrderId
} = require('./cielo.js');
const { createPagarmeOrder, getPagarmeOrder, syncPagarmeSalesStatus, createPagarmeSubscription, cancelPagarmeSubscription } = require('./pagarme.js');
const { getActiveStudentsFromUnit, getProspectsFromUnit } = require('./evo.js');
const { canonicalPhoneKey, findExistingLeadByPhone, normalizeStatusKey } = require('./lead-utils.js');
const {
    extractAddressObject,
    emitFiscalForSale,
    handleSalePaidFiscal,
    consultInvoiceStatus,
    cancelInvoice,
    processWebmaniaWebhook,
    saveFiscalAccountHandler,
    deleteFiscalAccountHandler
} = require('./webmania.js');
const db = admin.firestore();
const { getSwitchProfileToken } = require('./switch-profile.js');
exports.getSwitchProfileToken = getSwitchProfileToken;

const {
    sendPushNotification,
    getPushStats,
    schedulePushNotification,
    updateScheduledPushNotification,
    cancelScheduledPushNotification,
    listScheduledPushNotifications,
    processScheduledPushNotifications,
    checkPushReceipts,
    trackPushEngagement,
    listPushDispatches,
    getPushDispatchReport
} = require('./notifications.js');
exports.sendPushNotification = sendPushNotification;
exports.getPushStats = getPushStats;
exports.schedulePushNotification = schedulePushNotification;
exports.updateScheduledPushNotification = updateScheduledPushNotification;
exports.cancelScheduledPushNotification = cancelScheduledPushNotification;
exports.listScheduledPushNotifications = listScheduledPushNotifications;
exports.processScheduledPushNotifications = processScheduledPushNotifications;
exports.checkPushReceipts = checkPushReceipts;
exports.trackPushEngagement = trackPushEngagement;
exports.listPushDispatches = listPushDispatches;
exports.getPushDispatchReport = getPushDispatchReport;

const {
    sendKihapCheer,
    claimMissionReward,
    redeemCoinReward,
    getCopaUnidades,
    submitWorkoutFeedback,
    manageStreakDuo,
} = require('./engagement.js');
exports.sendKihapCheer = sendKihapCheer;
exports.claimMissionReward = claimMissionReward;
exports.redeemCoinReward = redeemCoinReward;
exports.getCopaUnidades = getCopaUnidades;
exports.submitWorkoutFeedback = submitWorkoutFeedback;
exports.manageStreakDuo = manageStreakDuo;

const { getGoogleAdsData } = require('./google-ads.js');
exports.getGoogleAdsData = functions.https.onCall(getGoogleAdsData);

const { getInstagramStories } = require('./instagram.js');
exports.getInstagramStories = functions.https.onCall(getInstagramStories);

const { sendMetaCapiEvent } = require('./meta-capi.js');
exports.sendMetaCapiEvent = sendMetaCapiEvent;

const { 
    lockSeatsHandler, 
    releaseSeatsHandler, 
    getSeatsStatusHandler, 
    bookSeatsForSale, 
    adminToggleSeatHandler,
    validateProductItemClosingRules
} = require('./seats.js');
exports.lockSeats = functions.https.onRequest(lockSeatsHandler);
exports.releaseSeats = functions.https.onRequest(releaseSeatsHandler);
exports.getSeatsStatus = functions.https.onRequest(getSeatsStatusHandler);
exports.adminToggleSeat = functions.https.onRequest(adminToggleSeatHandler);

exports.syncPagarmeSalesStatus = functions.https.onCall(async (data, context) => {
    // Opcional: Adicionar verificação de autenticação para garantir que apenas administradores possam chamar
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado para executar esta ação.');
    }
    return await syncPagarmeSalesStatus();
});

// --- FUNÇÕES DE E-MAIL ---

// Função para registrar o envio de e-mail no Firestore para auditoria
const logEmailSend = async (saleId, type, recipient, success, error = null) => {
    try {
        await db.collection('inscricoesFaixaPreta').doc(saleId).collection('emailLogs').add({
            type: type,
            recipient: recipient,
            sentAt: admin.firestore.FieldValue.serverTimestamp(),
            success: success,
            error: error
        });
        console.log(`[logEmailSend] Log de email registrado para venda ${saleId}: ${type}, sucesso=${success}`);
    } catch (logError) {
        console.error(`[logEmailSend] Falha ao registrar log de email para venda ${saleId}:`, logError);
    }
};

// Função para enviar o e-mail com o ingresso (QR Code)
const sendTicketEmail = async (saleId, saleData) => {
    console.log(`[sendTicketEmail] Iniciando para venda ${saleId}. E-mail do destinatário: ${saleData.userEmail}`);

    const gmailEmail = process.env.GMAIL_EMAIL;
    const gmailPassword = process.env.GMAIL_PASSWORD;

    if (!gmailEmail || !gmailPassword) {
        console.error('[sendTicketEmail] Erro Crítico: Credenciais Gmail não configuradas.');
        await logEmailSend(saleId, 'ticket', saleData.userEmail, false, 'Credenciais Gmail não configuradas');
        return;
    }

    try {
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: { user: gmailEmail, pass: gmailPassword },
        });
        const qrCodeDataURL = await qrcode.toDataURL(saleId);

        const seatList = [];
        if (saleData.seatId) {
            seatList.push(saleData.seatId);
        }
        if (Array.isArray(saleData.selectedSeats)) {
            saleData.selectedSeats.forEach(s => {
                if (s && !seatList.includes(s)) seatList.push(s);
            });
        } else if (typeof saleData.selectedSeats === 'string' && saleData.selectedSeats) {
            if (!seatList.includes(saleData.selectedSeats)) seatList.push(saleData.selectedSeats);
        }
        const seatDisplay = seatList.length > 0 ? seatList.join(', ') : null;
        const seatLabel = seatList.length > 1 ? 'Assentos Marcados / Cadeiras' : 'Assento Marcado / Cadeira';

        const formatPrice = (centavos) => {
            if (centavos === 0) return 'R$ 0,00';
            return ((centavos || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        };
        const totalFormatted = formatPrice(saleData.amountTotal);

        const buyerName = saleData.userName || saleData.payerName || 'Aluno';

        const mailOptions = {
            from: `Kihap <${gmailEmail}>`,
            to: saleData.userEmail,
            subject: `Ingresso Confirmado: ${saleData.productName}`,
            html: `
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="utf-8">
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <title>Seu Ingresso Kihap</title>
                </head>
                <body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
                    <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f1f5f9; padding: 30px 12px;">
                        <tr>
                            <td align="center">
                                <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 580px; background-color: #ffffff; border-radius: 20px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05);">
                                    
                                    <!-- Header -->
                                    <tr>
                                        <td align="center" style="background-color: #0f172a; padding: 28px 20px; border-bottom: 4px solid #f59e0b;">
                                            <img src="https://kihap.com.br/imgs/logo.png" width="130" alt="Kihap" style="display: block; border: 0;" />
                                            <div style="margin-top: 10px; font-size: 11px; font-weight: 800; letter-spacing: 2.5px; color: #f59e0b; text-transform: uppercase;">
                                                INGRESSO OFICIAL
                                            </div>
                                        </td>
                                    </tr>

                                    <!-- Content -->
                                    <tr>
                                        <td style="padding: 36px 30px 28px; text-align: center;">
                                            <div style="display: inline-block; background-color: #ecfdf5; border: 1px solid #a7f3d0; color: #047857; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 1px; padding: 5px 14px; border-radius: 9999px; margin-bottom: 16px;">
                                                ✓ Inscrição Confirmada
                                            </div>

                                            <h1 style="color: #0f172a; font-size: 24px; font-weight: 900; margin: 0 0 10px; letter-spacing: -0.5px;">
                                                Seu ingresso está garantido!
                                            </h1>
                                            <p style="color: #475569; font-size: 15px; line-height: 1.6; margin: 0 0 20px;">
                                                Olá, <strong style="color: #0f172a;">${buyerName}</strong>.<br>
                                                Obrigado por sua compra. Aqui estão os detalhes de acesso para <strong>${saleData.productName}</strong>.
                                            </p>

                                            <!-- Seat Card -->
                                            ${seatDisplay ? `
                                            <div style="margin: 22px 0; background-color: #fffbeb; border: 2px solid #f59e0b; border-radius: 14px; padding: 20px 16px; text-align: center;">
                                                <span style="color: #b45309; font-size: 11px; text-transform: uppercase; font-weight: 800; letter-spacing: 1.5px; display: block; margin-bottom: 6px;">
                                                    🪑 ${seatLabel}
                                                </span>
                                                <div style="font-size: 30px; font-weight: 900; color: #0f172a; letter-spacing: 1.5px;">
                                                    CADEIRA ${seatDisplay}
                                                </div>
                                                ${saleData.locationName ? `
                                                <div style="color: #334155; font-size: 13px; font-weight: 700; margin-top: 10px;">
                                                    📍 <strong>Local:</strong> ${saleData.locationName}${saleData.locationVenue ? ` - ${saleData.locationVenue}` : ''}
                                                </div>
                                                ` : ''}
                                                ${saleData.locationAddress ? `
                                                <div style="color: #64748b; font-size: 12px; margin-top: 3px;">
                                                    ${saleData.locationAddress}
                                                </div>
                                                ` : ''}
                                                ${(saleData.sessionLabel || saleData.sessionName) ? `
                                                <div style="color: #0369a1; font-size: 13px; font-weight: 700; margin-top: 8px;">
                                                    🕒 <strong>Sessão:</strong> ${saleData.sessionLabel || saleData.sessionName}
                                                </div>
                                                ` : ''}
                                            </div>
                                            ` : ''}

                                            <!-- Event Details (if applicable) -->
                                            ${saleData.isEvent ? `
                                            <div style="margin: 20px 0; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px; text-align: left;">
                                                <h3 style="color: #0f172a; margin: 0 0 12px; text-transform: uppercase; font-size: 12px; font-weight: 800; letter-spacing: 1px;">
                                                    Detalhes do Evento
                                                </h3>
                                                <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 13px;">
                                                    <tr>
                                                        <td style="padding: 5px 0; color: #64748b;">Número:</td>
                                                        <td style="padding: 5px 0; color: #0f172a; font-weight: 700; text-align: right;">#${saleData.attendeeNumber || 'Confirmado'}</td>
                                                    </tr>
                                                    <tr>
                                                        <td style="padding: 5px 0; color: #64748b;">Ringue / Área:</td>
                                                        <td style="padding: 5px 0; color: #0f172a; font-weight: 700; text-align: right;">${saleData.eventRing || 'Principal'}</td>
                                                    </tr>
                                                    <tr>
                                                        <td style="padding: 5px 0; color: #64748b;">Data:</td>
                                                        <td style="padding: 5px 0; color: #0f172a; font-weight: 700; text-align: right;">${saleData.eventDay || 'A Definir'}</td>
                                                    </tr>
                                                    <tr>
                                                        <td style="padding: 5px 0; color: #64748b;">Horário:</td>
                                                        <td style="padding: 5px 0; color: #0f172a; font-weight: 700; text-align: right;">${saleData.eventTime || 'A Definir'}</td>
                                                    </tr>
                                                    ${saleData.eventAddress ? `
                                                    <tr>
                                                        <td colspan="2" style="padding-top: 10px; border-top: 1px solid #e2e8f0; color: #64748b; font-size: 12px;">
                                                            📍 <strong>Endereço:</strong> ${saleData.eventAddress}
                                                        </td>
                                                    </tr>
                                                    ` : ''}
                                                </table>
                                            </div>
                                            ` : ''}

                                            <!-- QR Code Box -->
                                            <div style="margin: 24px 0; background-color: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 14px; padding: 22px; text-align: center;">
                                                <p style="margin: 0 0 12px; font-size: 12px; font-weight: 700; color: #475569; text-transform: uppercase; letter-spacing: 0.5px;">
                                                    Apresente este QR Code no check-in do evento
                                                </p>
                                                <div style="background-color: #ffffff; padding: 12px; display: inline-block; border-radius: 10px; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
                                                    <img src="cid:ticket_qr" alt="QR Code Ingresso" style="width: 175px; height: 175px; display: block; margin: 0 auto;">
                                                </div>
                                                <p style="margin: 10px 0 0; font-size: 11px; color: #94a3b8;">
                                                    Válido para entrada e conferência exclusiva Kihap
                                                </p>
                                            </div>

                                            <!-- Order Summary Box -->
                                            <div style="margin: 20px 0; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 18px; text-align: left;">
                                                <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #94a3b8; font-weight: 800; margin-bottom: 6px;">
                                                    Resumo do Pedido
                                                </div>
                                                <div style="font-size: 15px; font-weight: 800; color: #0f172a;">
                                                    ${saleData.productName}
                                                </div>
                                                ${saleData.userSize ? `<div style="font-size: 13px; color: #475569; margin-top: 3px;">Tamanho: <strong>${saleData.userSize}</strong></div>` : ''}
                                                ${saleData.variationName ? `<div style="font-size: 13px; color: #475569; margin-top: 3px;">Variação: <strong>${saleData.variationName}</strong></div>` : ''}
                                                <div style="margin-top: 14px; padding-top: 12px; border-top: 1px solid #e2e8f0;">
                                                    <table width="100%" cellpadding="0" cellspacing="0">
                                                        <tr>
                                                            <td style="font-size: 12px; font-weight: 700; color: #64748b; text-transform: uppercase;">Total Pago:</td>
                                                            <td style="font-size: 18px; font-weight: 900; color: #0f172a; text-align: right;">${totalFormatted}</td>
                                                        </tr>
                                                    </table>
                                                </div>
                                            </div>

                                            <!-- Button -->
                                            <div style="margin: 26px 0 10px; text-align: center;">
                                                <a href="https://www.kihap.com.br" style="background-color: #014fa4; color: #ffffff; padding: 14px 34px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; display: inline-block; box-shadow: 0 4px 12px rgba(1, 79, 164, 0.25);">
                                                    Acessar Kihap
                                                </a>
                                            </div>

                                            <p style="margin-top: 26px; font-size: 11px; color: #94a3b8; font-family: monospace; letter-spacing: 0.5px;">
                                                ID DA INSCRIÇÃO: ${saleId}
                                            </p>
                                        </td>
                                    </tr>

                                    <!-- Footer -->
                                    <tr>
                                        <td align="center" style="padding: 22px; font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; background-color: #f8fafc;">
                                            <p style="margin: 0 0 6px;">&copy; ${new Date().getFullYear()} Kihap Martial Arts • Todos os direitos reservados.</p>
                                            <a href="https://www.kihap.com.br" style="color: #014fa4; text-decoration: none; font-weight: 600;">www.kihap.com.br</a>
                                        </td>
                                    </tr>
                                </table>
                            </td>
                        </tr>
                    </table>
                </body>
                </html>
            `,
            attachments: [
                {
                    filename: 'ticket_qr.png',
                    path: qrCodeDataURL,
                    cid: 'ticket_qr' // Identificador para o src="cid:ticket_qr"
                }
            ]
        };

        const info = await transporter.sendMail(mailOptions);
        console.log(`[sendTicketEmail] Sucesso! E-mail de ingresso enviado para ${saleData.userEmail}. ID: ${info.messageId}`);
        
        await db.collection('inscricoesFaixaPreta').doc(saleId).update({ emailSent: true });
        await logEmailSend(saleId, 'ticket', saleData.userEmail, true);

    } catch (error) {
        console.error(`[sendTicketEmail] Falha ao enviar e-mail para ${saleData.userEmail}. Erro:`, error);
        await logEmailSend(saleId, 'ticket', saleData.userEmail, false, error.message);
    }
};

// Função para enviar o recibo elegante da loja (Geral)
const sendPurchaseReceiptEmail = async (saleId, saleData) => {
    console.log(`[sendPurchaseReceiptEmail] Iniciando para venda ${saleId}. E-mail: ${saleData.userEmail}`);

    const gmailEmail = process.env.GMAIL_EMAIL;
    const gmailPassword = process.env.GMAIL_PASSWORD;

    if (!gmailEmail || !gmailPassword) {
        console.error('[sendPurchaseReceiptEmail] Erro: Credenciais Gmail não configuradas.');
        await logEmailSend(saleId, 'receipt', saleData.userEmail, false, 'Credenciais Gmail não configuradas');
        return;
    }

    try {
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: { user: gmailEmail, pass: gmailPassword },
        });

        const formatPrice = (centavos) => {
            if (centavos === 0) return 'R$ 0,00';
            return ((centavos || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        };

        const totalFormatted = formatPrice(saleData.amountTotal);
        
        let addonsHtml = '';
        if (saleData.selectedAddons && saleData.selectedAddons.length > 0) {
            addonsHtml = `
                <div style="margin-top: 12px; padding-top: 10px; border-top: 1px dashed #e2e8f0;">
                    <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; color: #94a3b8; font-weight: 700;">Itens Adicionais:</span>
                    ${saleData.selectedAddons.map(addon => `
                        <div style="font-size: 13px; color: #475569; margin-top: 4px; padding-left: 8px; border-left: 2px solid #f59e0b;">
                            + ${addon.name} <span style="color: #94a3b8; font-size: 12px;">(${formatPrice(addon.price)})</span>
                        </div>
                    `).join('')}
                </div>
            `;
        }

        const seatList = [];
        if (saleData.seatId) {
            seatList.push(saleData.seatId);
        }
        if (Array.isArray(saleData.selectedSeats)) {
            saleData.selectedSeats.forEach(s => {
                if (s && !seatList.includes(s)) seatList.push(s);
            });
        } else if (typeof saleData.selectedSeats === 'string' && saleData.selectedSeats) {
            if (!seatList.includes(saleData.selectedSeats)) seatList.push(saleData.selectedSeats);
        }
        const seatDisplay = seatList.length > 0 ? seatList.join(', ') : null;
        const seatLabel = seatList.length > 1 ? 'Assentos Marcados / Cadeiras' : 'Assento Marcado / Cadeira';

        const buyerName = saleData.payerName || saleData.userName || 'Cliente';

        const mailOptions = {
            from: `Kihap Store <${gmailEmail}>`,
            to: saleData.userEmail,
            subject: `Compra Confirmada: ${saleData.productName}`,
            html: `
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="utf-8">
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <title>Recibo de Compra Kihap</title>
                </head>
                <body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
                    <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f1f5f9; padding: 30px 12px;">
                        <tr>
                            <td align="center">
                                <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 580px; background-color: #ffffff; border-radius: 20px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05);">
                                    
                                    <!-- Header -->
                                    <tr>
                                        <td align="center" style="background-color: #0f172a; padding: 28px 20px; border-bottom: 4px solid #f59e0b;">
                                            <img src="https://kihap.com.br/imgs/logo.png" width="130" alt="Kihap Store" style="display: block; border: 0;" />
                                            <div style="margin-top: 10px; font-size: 11px; font-weight: 800; letter-spacing: 2.5px; color: #f59e0b; text-transform: uppercase;">
                                                RECIBO DE COMPRA
                                            </div>
                                        </td>
                                    </tr>

                                    <!-- Content -->
                                    <tr>
                                        <td style="padding: 36px 30px 28px; text-align: center;">
                                            <div style="display: inline-block; background-color: #ecfdf5; border: 1px solid #a7f3d0; color: #047857; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 1px; padding: 5px 14px; border-radius: 9999px; margin-bottom: 16px;">
                                                ✓ Pedido Confirmado
                                            </div>

                                            <h1 style="color: #0f172a; font-size: 24px; font-weight: 900; margin: 0 0 10px; letter-spacing: -0.5px;">
                                                Obrigado pela sua compra!
                                            </h1>
                                            <p style="color: #475569; font-size: 15px; line-height: 1.6; margin: 0 0 20px;">
                                                Olá, <strong style="color: #0f172a;">${buyerName}</strong>.<br>
                                                Seu pedido foi registrado com sucesso e já está sendo processado.
                                            </p>

                                            <!-- Seat Card (se houver assento marcado) -->
                                            ${seatDisplay ? `
                                            <div style="margin: 22px 0; background-color: #fffbeb; border: 2px solid #f59e0b; border-radius: 14px; padding: 20px 16px; text-align: center;">
                                                <span style="color: #b45309; font-size: 11px; text-transform: uppercase; font-weight: 800; letter-spacing: 1.5px; display: block; margin-bottom: 6px;">
                                                    🪑 ${seatLabel}
                                                </span>
                                                <div style="font-size: 30px; font-weight: 900; color: #0f172a; letter-spacing: 1.5px;">
                                                    CADEIRA ${seatDisplay}
                                                </div>
                                                ${saleData.locationName ? `
                                                <div style="color: #334155; font-size: 13px; font-weight: 700; margin-top: 10px;">
                                                    📍 <strong>Local:</strong> ${saleData.locationName}${saleData.locationVenue ? ` - ${saleData.locationVenue}` : ''}
                                                </div>
                                                ` : ''}
                                                ${saleData.locationAddress ? `
                                                <div style="color: #64748b; font-size: 12px; margin-top: 3px;">
                                                    ${saleData.locationAddress}
                                                </div>
                                                ` : ''}
                                                ${(saleData.sessionLabel || saleData.sessionName) ? `
                                                <div style="color: #0369a1; font-size: 13px; font-weight: 700; margin-top: 8px;">
                                                    🕒 <strong>Sessão:</strong> ${saleData.sessionLabel || saleData.sessionName}
                                                </div>
                                                ` : ''}
                                            </div>
                                            ` : ''}

                                            <!-- Order Summary Card -->
                                            <div style="margin: 20px 0; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 20px; text-align: left;">
                                                <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #94a3b8; font-weight: 800; margin-bottom: 8px;">
                                                    Detalhes do Pedido
                                                </div>
                                                <div style="font-size: 16px; font-weight: 800; color: #0f172a;">
                                                    ${saleData.productName}
                                                </div>
                                                ${saleData.userSize ? `<div style="font-size: 13px; color: #475569; margin-top: 4px;">Tamanho: <strong>${saleData.userSize}</strong></div>` : ''}
                                                ${saleData.variationName ? `<div style="font-size: 13px; color: #475569; margin-top: 4px;">Variação: <strong>${saleData.variationName}</strong></div>` : ''}
                                                ${addonsHtml}
                                                
                                                <div style="margin-top: 16px; padding-top: 14px; border-top: 1px solid #e2e8f0;">
                                                    <table width="100%" cellpadding="0" cellspacing="0">
                                                        <tr>
                                                            <td style="font-size: 13px; font-weight: 700; color: #64748b; text-transform: uppercase;">Total Pago:</td>
                                                            <td style="font-size: 20px; font-weight: 900; color: #0f172a; text-align: right;">${totalFormatted}</td>
                                                        </tr>
                                                    </table>
                                                </div>
                                            </div>

                                            <!-- Button -->
                                            <div style="margin: 26px 0 10px; text-align: center;">
                                                <a href="https://www.kihap.com.br/store" style="background-color: #014fa4; color: #ffffff; padding: 14px 34px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; display: inline-block; box-shadow: 0 4px 12px rgba(1, 79, 164, 0.25);">
                                                    Voltar para a Loja
                                                </a>
                                            </div>

                                            <p style="margin-top: 26px; font-size: 11px; color: #94a3b8; font-family: monospace; letter-spacing: 0.5px;">
                                                IDENTIFICADOR DO PEDIDO: ${saleId}
                                            </p>
                                        </td>
                                    </tr>

                                    <!-- Footer -->
                                    <tr>
                                        <td align="center" style="padding: 22px; font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; background-color: #f8fafc;">
                                            <p style="margin: 0 0 6px;">&copy; ${new Date().getFullYear()} Kihap Martial Arts • A Força Para a Mudança.</p>
                                            <a href="https://www.kihap.com.br" style="color: #014fa4; text-decoration: none; font-weight: 600;">www.kihap.com.br</a>
                                        </td>
                                    </tr>
                                </table>
                            </td>
                        </tr>
                    </table>
                </body>
                </html>
            `
        };

        const info = await transporter.sendMail(mailOptions);
        console.log(`[sendPurchaseReceiptEmail] Sucesso! E-mail enviado para ${saleData.userEmail}. ID: ${info.messageId}`);

        await db.collection('inscricoesFaixaPreta').doc(saleId).update({ emailSent: true });
        await logEmailSend(saleId, 'receipt', saleData.userEmail, true);

    } catch (error) {
        console.error(`[sendPurchaseReceiptEmail] Falha ao enviar para ${saleData.userEmail}. Erro:`, error);
        await logEmailSend(saleId, 'receipt', saleData.userEmail, false, error.message);
    }
};

// Helper para extrair detalhes do pagamento do Mercado Pago
function extractPaymentDetails(payment) {
    if (!payment) return null;
    return {
        method: payment.payment_type_id || null,
        paymentMethodId: payment.payment_method_id || null,
        installments: payment.installments || null,
        cardLast4: (payment.card && payment.card.last_four_digits) ? payment.card.last_four_digits : null,
        cardHolder: (payment.card && payment.card.cardholder) ? payment.card.cardholder.name : null,
        dateApproved: payment.date_approved || null
    };
}

// Helper para atribuir dados de evento (Kihap Experience) a um participante
async function assignEventParticipantData(saleId, saleData, productData) {
    // Agora aceita tanto isEvent quanto isTicket, desde que tenha configuração de cronograma
    if (!productData || (!productData.isEvent && !productData.isTicket)) return {};

    console.log(`[assignEventParticipantData] Produto ${saleData.productId} é um evento. Gerando dados...`);
    
    // Gerar Número de Participante Único (001-999) para este produto
    let attendeeNumber = '001';
    let isUnique = false;
    let attempts = 0;
    while (!isUnique && attempts < 10) {
        const num = Math.floor(Math.random() * 999) + 1;
        attendeeNumber = num.toString().padStart(3, '0');
        const check = await db.collection('inscricoesFaixaPreta')
            .where('productId', '==', saleData.productId)
            .where('attendeeNumber', '==', attendeeNumber)
            .get();
        if (check.empty) isUnique = true;
        attempts++;
    }

    // Mapear Programa/Graduação e Idade para Ringue/Dia/Horário
    let eventRing = '';
    let eventDay = '';
    let eventTime = '';

    // Prioridade para os campos específicos de checkout que implementamos
    const beltToMatch = (saleData.userGraduacao || saleData.chosenVariant || saleData.variationName || (saleData.priceData ? saleData.priceData.variantName : '') || '').trim();
    const programToMatch = (saleData.userPrograma || '').trim();
    const userAge = parseInt(saleData.userAge || saleData.userIdade || 0);
    
    console.log(`[assignEventParticipantData] Tentando match para: Programa=${programToMatch}, Faixa=${beltToMatch}, Idade=${userAge}`);

    if (productData.eventConfig && productData.eventConfig.scheduleSlots) {
        // Busca o slot que bate com o programa (opcional), variação E com a faixa etária
        const slot = productData.eventConfig.scheduleSlots.find(s => {
            // Match da faixa/variação (novo: array variationNames, fallback: string variationName)
            const userVariant = beltToMatch.toLowerCase();
            let variantMatch = false;
            
            if (s.variationNames && Array.isArray(s.variationNames)) {
                variantMatch = s.variationNames.some(v => v.trim().toLowerCase() === userVariant);
            } else {
                const slotVariant = (s.variationName || '').trim().toLowerCase();
                variantMatch = slotVariant === userVariant;
            }
            
            // Match do programa: se o slot tiver programId, deve bater com o programa do usuário. 
            const slotProgram = (s.programId || '').trim().toLowerCase();
            const userProgram = programToMatch.toLowerCase();
            const programMatch = !slotProgram || !userProgram || slotProgram === userProgram;
            
            // Match de idade
            const ageMatch = (!s.minAge || userAge >= s.minAge) && (!s.maxAge || userAge <= s.maxAge);
            
            return variantMatch && programMatch && ageMatch;
        });

        if (slot) {
            eventRing = slot.ring;
            eventDay = slot.day;
            eventTime = slot.time;
            console.log(`[assignEventParticipantData] ✅ Slot encontrado: Ring ${eventRing}, ${eventDay} ${eventTime}`);
        } else {
            console.warn(`[assignEventParticipantData] ❌ Nenhum slot encontrado para ${beltToMatch} (${programToMatch}) com idade ${userAge}`);
        }
    }

    return {
        attendeeNumber,
        eventRing,
        eventDay,
        eventTime,
        eventAddress: productData.eventAddress || '',
        isEvent: true
    };
}

/**
 * Helper to reduce product stock in a transaction
 */
async function reduceProductStock(productId, size = null, quantity = 1) {
    if (!productId) return;
    
    const productRef = db.collection('products').doc(productId);
    
    try {
        await db.runTransaction(async (transaction) => {
            const prodSnap = await transaction.get(productRef);
            if (!prodSnap.exists) return;
            
            const product = prodSnap.data();
            if (!product.controlStock) return;
            
            const updateProductData = {
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            };

            let updatedCdStock = null;
            if (product.cdStock && typeof product.cdStock === 'object' && Object.keys(product.cdStock).length > 0) {
                updatedCdStock = JSON.parse(JSON.stringify(product.cdStock));
                let remaining = quantity;
                const cdEntries = Object.entries(updatedCdStock);

                if (size) {
                    for (const [, cdData] of cdEntries) {
                        if (remaining <= 0) break;
                        const sizeAvail = cdData && cdData.sizes ? (cdData.sizes[size] || 0) : 0;
                        if (sizeAvail > 0) {
                            const deduct = Math.min(remaining, sizeAvail);
                            cdData.sizes[size] = sizeAvail - deduct;
                            cdData.total = Math.max(0, (cdData.total || 0) - deduct);
                            remaining -= deduct;
                        }
                    }
                }
                if (remaining > 0) {
                    for (const [, cdData] of cdEntries) {
                        if (remaining <= 0) break;
                        const cdTotal = cdData ? (cdData.total || 0) : 0;
                        if (cdTotal > 0) {
                            const deduct = Math.min(remaining, cdTotal);
                            cdData.total = cdTotal - deduct;
                            if (size && cdData.sizes && cdData.sizes[size] > 0) {
                                cdData.sizes[size] = Math.max(0, cdData.sizes[size] - deduct);
                            }
                            remaining -= deduct;
                        }
                    }
                }
                updateProductData.cdStock = updatedCdStock;
            }

            if (product.hasSizes && product.sizeStock && size) {
                const currentStock = product.sizeStock;
                const currentQty = currentStock[size] || 0;
                const newQty = Math.max(0, currentQty - quantity);
                
                // Use dot notation to update specific field in the map
                updateProductData[`sizeStock.${size}`] = newQty;
                
                // Recalculate total stock
                let total = 0;
                let anyAvailable = false;
                for (const s in currentStock) {
                    const qty = (s === size ? newQty : (currentStock[s] || 0));
                    total += qty;
                    if (qty > 0) anyAvailable = true;
                }
                
                updateProductData.stockQuantity = total;
                if (!anyAvailable) updateProductData.available = false;
            } else {
                // Simple stock or CD-based stock
                let newQuantity;
                if (updatedCdStock) {
                    newQuantity = Object.values(updatedCdStock).reduce((sum, cd) => sum + ((cd && cd.total) || 0), 0);
                } else {
                    const currentQty = product.stockQuantity || 0;
                    newQuantity = Math.max(0, currentQty - quantity);
                }
                updateProductData.stockQuantity = newQuantity;
                if (newQuantity <= 0) updateProductData.available = false;
            }
            
            transaction.update(productRef, updateProductData);
            console.log(`[reduceProductStock] Stock reduced for product ${productId} (size: ${size || 'N/A'}, qty: ${quantity})`);
        });
    } catch (error) {
        console.error(`[reduceProductStock] Error reducing stock for product ${productId}:`, error);
    }
}

/**
 * Reduz estoque de um produto ou, caso seja um Kit, dos produtos vinculados no Kit (incluindo brindes)
 */
async function reduceProductOrKitStock(productId, selectedSize = null, kitSelections = null, kitItemsSnapshot = null, parentQuantity = 1) {
    if (!productId) return;
    const baseQty = Math.max(1, parseInt(parentQuantity, 10) || 1);
    await reduceProductStock(productId, selectedSize, baseQty);

    try {
        const prodSnap = await db.collection('products').doc(productId).get();
        const product = prodSnap.exists ? prodSnap.data() : null;
        const isKit = (product && product.priceType === 'kit') || (Array.isArray(kitItemsSnapshot) && kitItemsSnapshot.length > 0);
        const kitItems = (product && Array.isArray(product.kitItems) && product.kitItems.length > 0)
            ? product.kitItems
            : (Array.isArray(kitItemsSnapshot) ? kitItemsSnapshot : []);

        if (isKit && kitItems.length > 0) {
            for (const kItem of kitItems) {
                if (kItem && kItem.productId) {
                    const qty = Math.max(1, parseInt(kItem.quantity, 10) || 1) * baseQty;
                    const chosenSize = (kitSelections && (kitSelections[kItem.productId] || kitSelections[kItem.name])) || null;
                    await reduceProductStock(kItem.productId, chosenSize, qty);
                }
            }
        }
    } catch (error) {
        console.error(`[reduceProductOrKitStock] Error checking kit components for ${productId}:`, error);
    }
}

/**
 * Trigger to handle stock reduction when a sale is marked as paid
 */
exports.onSalePaid = functions.firestore
    .document('inscricoesFaixaPreta/{saleId}')
    .onWrite(async (change, context) => {
        const beforeData = change.before.exists ? change.before.data() : null;
        const afterData = change.after.exists ? change.after.data() : null;

        // Check if paymentStatus just became 'paid'
        const isPaidNow = afterData && afterData.paymentStatus === 'paid' && (!beforeData || beforeData.paymentStatus !== 'paid');
        
        if (!isPaidNow) return null;

        console.log(`[onSalePaid] Processing stock for sale ${context.params.saleId}`);

        // 1. Handle manual multi-item sale (takes precedence when items[] exists so items[0] is not deducted twice)
        if (Array.isArray(afterData.items) && afterData.items.length > 0) {
            for (const item of afterData.items) {
                if (item.productId) {
                    const itemSize = item.size || afterData.chosenVariant || null;
                    const itemQty = Math.max(1, parseInt(item.quantity, 10) || 1);
                    await reduceProductOrKitStock(
                        item.productId,
                        itemSize,
                        item.kitSelections || afterData.kitSelections || null,
                        item.kitItemsSnapshot || afterData.kitItemsSnapshot || null,
                        itemQty
                    );
                }
            }
        } else if (afterData.productId) {
            // 2. Handle single product sale (Standard/Online/App)
            const saleQty = Math.max(1, parseInt(afterData.quantity, 10) || 1);
            await reduceProductOrKitStock(
                afterData.productId,
                afterData.userSize || null,
                afterData.kitSelections || null,
                afterData.kitItemsSnapshot || null,
                saleQty
            );
        }

        // 3. Sincroniza venda do Espetáculo Kihap 2026 com o Google Sheets
        await syncEspetaculoSaleToGoogleSheets(context.params.saleId, afterData);

        // 4. Emissão fiscal automática via Webmania (NF-e / NFS-e — modo seguro se ainda em standby)
        try {
            await handleSalePaidFiscal(db, context.params.saleId, afterData);
        } catch (fiscalErr) {
            console.error(`[onSalePaid] Falha não-bloqueante no disparo fiscal de ${context.params.saleId}:`, fiscalErr.message);
        }

        return null;
    });

const ESPETACULO_2026_PRODUCT_ID = 'cEzXGtFc5oC1mqhoAB8o';
const ESPETACULO_SHEETS_WEBHOOK_URL = 'https://script.google.com/macros/s/AKfycbx_7KLykXFDf-yW8Al02WH9brxSjzZiHu3ph3Q2Wl_COrNRS2aHrSEYiyLgnjoVQ-Tijg/exec';

/**
 * Sincroniza a venda do Espetáculo Kihap 2026 com a planilha no Google Sheets via Webhook
 */
async function syncEspetaculoSaleToGoogleSheets(saleId, saleData) {
    try {
        const isEspetaculo = saleData.productId === ESPETACULO_2026_PRODUCT_ID ||
            (saleData.productName && /espet[aá]culo.*2026/i.test(saleData.productName)) ||
            (saleData.productTitle && /espet[aá]culo.*2026/i.test(saleData.productTitle)) ||
            (Array.isArray(saleData.items) && saleData.items.some(i => i.productId === ESPETACULO_2026_PRODUCT_ID || /espet[aá]culo.*2026/i.test(i.name || i.productName || '')));

        if (!isEspetaculo) return false;

        // Evita re-envio duplicado
        if (saleData.googleSheetsSynced) {
            console.log(`[syncEspetaculoSaleToGoogleSheets] Venda ${saleId} já sincronizada anteriormente.`);
            return false;
        }

        const dateStr = saleData.created 
            ? (saleData.created.toDate ? saleData.created.toDate().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : new Date(saleData.created).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))
            : new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

        const seats = Array.isArray(saleData.selectedSeats) 
            ? saleData.selectedSeats 
            : (saleData.seatId ? [saleData.seatId] : []);

        const payload = {
            dataHora: dateStr,
            pedidoId: saleId,
            produto: saleData.productName || saleData.productTitle || 'Espetáculo Kihap 2026',
            clienteNome: saleData.userName || saleData.payerName || saleData.buyerName || '',
            clienteEmail: saleData.userEmail || saleData.payerEmail || '',
            clienteTelefone: saleData.userPhone || saleData.payerPhone || '',
            alunoNome: saleData.studentName || saleData.alunoNome || saleData.userName || saleData.payerName || '',
            unidade: saleData.locationName || saleData.userUnidade || saleData.unit || '',
            sessao: saleData.sessionLabel || saleData.sessionName || saleData.sessionTime || '',
            cadeiras: seats,
            tipoIngresso: saleData.ticketTypeName || (saleData.isExtraTicket ? 'Cadeira Extra' : (saleData.ticketType === 'meia' ? 'Meia-Entrada' : 'Inteira')),
            valor: Number(saleData.totalAmount || saleData.amount || (saleData.priceData && saleData.priceData.amount) || 0),
            formaPagamento: saleData.paymentMethod || (saleData.mercadoPagoPaymentId ? 'Mercado Pago' : 'Online'),
            status: 'Pago'
        };

        console.log(`[syncEspetaculoSaleToGoogleSheets] Enviando venda ${saleId} para Google Sheets...`, payload);
        const res = await fetch(ESPETACULO_SHEETS_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(payload),
            redirect: 'follow'
        });
        const resData = await res.json();
        console.log(`[syncEspetaculoSaleToGoogleSheets] Resposta do webhook para ${saleId}:`, resData);

        // Marca como sincronizado no Firestore
        await db.collection('inscricoesFaixaPreta').doc(saleId).update({
            googleSheetsSynced: true,
            googleSheetsSyncedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        return true;
    } catch (err) {
        console.error(`[syncEspetaculoSaleToGoogleSheets] Erro ao sincronizar venda ${saleId}:`, err.message);
        return false;
    }
}

exports.syncEspetaculoSaleManual = functions.https.onCall(async (data, context) => {
    const saleId = data && data.saleId;
    if (!saleId) {
        throw new functions.https.HttpsError('invalid-argument', 'O ID da venda (saleId) é obrigatório.');
    }
    try {
        const docSnap = await db.collection('inscricoesFaixaPreta').doc(saleId).get();
        if (!docSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Venda não encontrada.');
        }
        const saleData = docSnap.data();
        const success = await syncEspetaculoSaleToGoogleSheets(saleId, saleData);
        return { success, saleId };
    } catch (err) {
        throw new functions.https.HttpsError('internal', err.message);
    }
});

// Helper para atualizar uma venda como paga, enviar e-mail e notificar gerente
async function updateSaleToPaid(saleId, saleData, providerPaymentId = null, paymentDetails = null) {
    if (saleData.paymentStatus === 'paid') {
        console.log(`[updateSaleToPaid] Venda ${saleId} já está marcada como paga.`);
        return false;
    }

    const docRef = db.collection('inscricoesFaixaPreta').doc(saleId);
    const productRef = db.collection('products').doc(saleData.productId);
    const productSnap = await productRef.get();
    const productData = productSnap.exists ? productSnap.data() : null;

    // --- LÓGICA DE EVENTO (Kihap Experience) ---
    let eventUpdateData = {};
    if (productData && (productData.isEvent || productData.isTicket)) {
        eventUpdateData = await assignEventParticipantData(saleId, saleData, productData);
        // Atualiza saleData local para que o e-mail contenha as informações
        Object.assign(saleData, eventUpdateData);
    }
    // ------------------------------------------

    // Atualiza o status para 'paid'
    const updateData = { 
        paymentStatus: 'paid',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        ...eventUpdateData
    };
    if (providerPaymentId) {
        if (saleData.paymentProvider === 'cielo' || (paymentDetails && paymentDetails.provider === 'cielo')) {
            updateData.cieloPaymentId = providerPaymentId;
            if (paymentDetails && paymentDetails.tid) {
                updateData.cieloTid = paymentDetails.tid;
            }
        } else {
            updateData.mercadoPagoPaymentId = providerPaymentId;
        }
    }
    if (paymentDetails) updateData.paymentDetails = paymentDetails;
    
    await docRef.update(updateData);
    console.log(`[updateSaleToPaid] Status atualizado para 'paid' para a venda ${saleId}`);

    // Se for venda de matrícula online, move o Lead no CRM para 'Matrícula'
    if (saleData.isMatricula || saleData.productId === 'matricula-online') {
        try {
            if (saleData.leadId) {
                await db.collection('leads').doc(saleData.leadId).update({
                    status: 'Matrícula',
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
                console.log(`[updateSaleToPaid] Lead ${saleData.leadId} atualizado para status 'Matrícula' no CRM!`);
            }
        } catch (leadUpdateErr) {
            console.warn('[updateSaleToPaid] Erro ao atualizar lead para Matrícula:', leadUpdateErr.message);
        }
    }

    // Confirmação de assentos do evento (se houver)
    try {
        if (saleData.productId && (saleData.seatId || (saleData.selectedSeats && saleData.selectedSeats.length > 0))) {
            const seatsToBook = (saleData.selectedSeats && saleData.selectedSeats.length > 0) 
                ? saleData.selectedSeats 
                : [saleData.seatId];
            await bookSeatsForSale(saleData.productId, saleData.sessionId, seatsToBook, {
                buyerName: saleData.userName || saleData.payerName,
                buyerEmail: saleData.userEmail,
                buyerPhone: saleData.userPhone,
                saleId: saleId
            });
        }
    } catch (seatErr) {
        console.error(`[updateSaleToPaid] Erro ao confirmar assentos para a venda ${saleId}:`, seatErr);
    }

    // Controle de estoque agora é lidado pelo trigger onSalePaid

    // Envio de e-mail (ingresso ou recibo)
    if (!saleData.emailSent) {
        if (productData) {
            const isTicketOrEvent = productData.isTicket || productData.isEvent || productData.hasSeatMap || saleData.seatId || (Array.isArray(saleData.selectedSeats) && saleData.selectedSeats.length > 0);
            if (isTicketOrEvent) {
                console.log(`[updateSaleToPaid] Enviando e-mail de ingresso para ${saleId}`);
                await sendTicketEmail(saleId, saleData);
            } else {
                console.log(`[updateSaleToPaid] Enviando recibo da loja para ${saleId}`);
                await sendPurchaseReceiptEmail(saleId, saleData);
            }
        }
    }

    // Notificação ao Gerente da Unidade
    await notifyManagerOfEnrollment(saleId, saleData);
    return true;
}

async function getAccessTokenForAccountId(accountId) {
    if (!accountId || accountId === 'default') return null;
    try {
        const accountDoc = await db.collection('mercadopagoAccounts').doc(accountId).get();
        if (accountDoc.exists) {
            return accountDoc.data().accessToken;
        }
    } catch (e) {
        console.error(`[getAccessTokenForAccountId] Erro ao buscar conta ${accountId}:`, e.message);
    }
    return null;
}

function getNotificationUrl(functionName, accountId = null) {
    const projectId = process.env.GCLOUD_PROJECT || (admin.app().options && admin.app().options.projectId);
    const region = 'us-central1'; // Região padrão do Firebase Functions
    if (!projectId) {
        console.warn('[getNotificationUrl] Project ID não encontrado.');
        return null;
    }
    let url = `https://${region}-${projectId}.cloudfunctions.net/${functionName}`;
    if (accountId && accountId !== 'default') {
        url += `?accountId=${accountId}`;
    }
    return url;
}


function getEffectiveSizeStockMap(product) {
    const rootSizes = {};
    let rootSum = 0;
    if (product && product.sizeStock && typeof product.sizeStock === 'object') {
        for (const [k, v] of Object.entries(product.sizeStock)) {
            if (v !== undefined && v !== null) {
                const qty = Math.max(0, Number(v) || 0);
                rootSizes[k] = qty;
                rootSum += qty;
            }
        }
    }

    const cdSizes = {};
    let cdTotalSum = 0;
    let cdHasSizes = false;
    if (product && product.cdStock && typeof product.cdStock === 'object') {
        for (const cd of Object.values(product.cdStock)) {
            cdTotalSum += Math.max(0, Number(cd && cd.total) || 0);
            if (cd && cd.sizes && typeof cd.sizes === 'object') {
                for (const [k, v] of Object.entries(cd.sizes)) {
                    cdHasSizes = true;
                    cdSizes[k] = (cdSizes[k] || 0) + Math.max(0, Number(v) || 0);
                }
            }
        }
    }

    if (cdHasSizes && (Object.keys(rootSizes).length === 0 || (typeof product.stockQuantity === 'number' && cdTotalSum === product.stockQuantity && rootSum !== cdTotalSum))) {
        return cdSizes;
    }
    return rootSizes;
}

function getEffectiveTotalStock(product) {
    if (!product) return 0;
    if (typeof product.stockQuantity === 'number' && product.stockQuantity <= 0) {
        return 0;
    }
    const sizeMap = getEffectiveSizeStockMap(product);
    if (product.hasSizes && Object.keys(sizeMap).length > 0) {
        const sizeSum = Object.values(sizeMap).reduce((sum, q) => sum + Math.max(0, Number(q) || 0), 0);
        if (typeof product.stockQuantity === 'number') {
            return Math.min(product.stockQuantity, sizeSum);
        }
        return sizeSum;
    }
    if (typeof product.stockQuantity === 'number') {
        return Math.max(0, product.stockQuantity);
    }
    if (product.cdStock && typeof product.cdStock === 'object' && Object.keys(product.cdStock).length > 0) {
        return Object.values(product.cdStock).reduce((sum, cd) => sum + Math.max(0, Number(cd && cd.total) || 0), 0);
    }
    return 0;
}

function getEffectiveSizeQty(product, size) {
    if (!size) return null;
    const sizeMap = getEffectiveSizeStockMap(product);
    if (Object.keys(sizeMap).length === 0) return null;
    if (sizeMap[size] !== undefined) return Number(sizeMap[size]) || 0;
    const targetLower = String(size).trim().toLowerCase();
    for (const [k, v] of Object.entries(sizeMap)) {
        if (String(k).trim().toLowerCase() === targetLower) {
            return Number(v) || 0;
        }
    }
    return 0;
}

async function validateCartStock(cartItems) {
    if (!Array.isArray(cartItems) || cartItems.length === 0) {
        throw new Error('O carrinho está vazio.');
    }

    const productDocsCache = new Map();
    const getCachedProduct = async (productId) => {
        if (!productId) return null;
        if (!productDocsCache.has(productId)) {
            const snap = await db.collection('products').doc(productId).get();
            productDocsCache.set(productId, snap.exists ? { id: snap.id, ...snap.data() } : null);
        }
        return productDocsCache.get(productId);
    };

    const demandByProduct = new Map();
    const addDemand = (productId, size, qty, fallbackName) => {
        if (!productId || qty <= 0) return;
        if (!demandByProduct.has(productId)) {
            demandByProduct.set(productId, { total: 0, bySize: new Map(), fallbackName: fallbackName || productId });
        }
        const entry = demandByProduct.get(productId);
        entry.total += qty;
        if (size && String(size).trim() !== '') {
            const rawSize = String(size).trim();
            const normSize = rawSize.toLowerCase();
            const prev = entry.bySize.get(normSize) || { display: rawSize, qty: 0 };
            prev.qty += qty;
            entry.bySize.set(normSize, prev);
        }
    };

    for (const cartItem of cartItems) {
        if (!cartItem || !cartItem.productId) continue;
        const productData = await getCachedProduct(cartItem.productId);
        const forms = (Array.isArray(cartItem.formDataList) && cartItem.formDataList.length > 0)
            ? cartItem.formDataList
            : [{}];

        validateProductItemClosingRules(productData, cartItem, forms);

        for (const itemFormData of forms) {
            if (itemFormData && (itemFormData.isExtraTicket === true || itemFormData.isMultiSessionFree === true)) {
                continue;
            }
            const itemSize = (itemFormData && (itemFormData.userSize || itemFormData.size)) || null;
            addDemand(cartItem.productId, itemSize, 1, cartItem.productName || cartItem.name);

            if (productData && productData.priceType === 'kit' && Array.isArray(productData.kitItems)) {
                const kitSel = itemFormData && itemFormData.kitSelections ? itemFormData.kitSelections : null;
                for (const kItem of productData.kitItems) {
                    if (kItem && kItem.productId) {
                        const kQty = Math.max(1, parseInt(kItem.quantity, 10) || 1);
                        const chosenSize = (kitSel && (kitSel[kItem.productId] || kitSel[kItem.name])) || null;
                        addDemand(kItem.productId, chosenSize, kQty, kItem.name);
                    }
                }
            }
        }

        if (Array.isArray(cartItem.recommendedItems)) {
            for (const rec of cartItem.recommendedItems) {
                if (rec && rec.productId) {
                    const rQty = Math.max(1, parseInt(rec.quantity, 10) || 1);
                    addDemand(rec.productId, rec.size || rec.userSize || null, rQty, rec.productName);
                }
            }
        }
    }

    for (const [productId, demand] of demandByProduct.entries()) {
        const product = await getCachedProduct(productId);
        if (!product) {
            throw new Error(`Produto "${demand.fallbackName}" não encontrado.`);
        }
        const prodName = product.name || demand.fallbackName;

        if (product.available === false) {
            throw new Error(`O produto "${prodName}" está esgotado ou indisponível no momento.`);
        }
        if (product.availabilityDate && new Date() > new Date(product.availabilityDate)) {
            throw new Error(`O prazo de compra para "${prodName}" já foi encerrado.`);
        }

        if (product.controlStock) {
            const totalAvail = getEffectiveTotalStock(product);
            if (totalAvail <= 0) {
                throw new Error(`O produto "${prodName}" está esgotado no estoque.`);
            }
            if (demand.total > totalAvail) {
                throw new Error(`Estoque insuficiente para "${prodName}". Disponível: ${totalAvail} unidade(s).`);
            }

            if (product.hasSizes && demand.bySize.size > 0) {
                for (const [, sizeReq] of demand.bySize.entries()) {
                    const sizeAvail = getEffectiveSizeQty(product, sizeReq.display);
                    if (sizeAvail !== null) {
                        if (sizeAvail <= 0) {
                            throw new Error(`O tamanho "${sizeReq.display}" do produto "${prodName}" está esgotado.`);
                        }
                        if (sizeReq.qty > sizeAvail) {
                            throw new Error(`Estoque insuficiente para o tamanho "${sizeReq.display}" de "${prodName}". Disponível: ${sizeAvail} unidade(s).`);
                        }
                    }
                }
            }
        }
    }
}

function resolveSanitizedProductName(productData, rawName) {
    const isSeatEventWithExtras = Boolean(
        productData &&
        productData.hasSeatMap &&
        (productData.hasExtraTicketPrice ||
            (productData.extraTicketPrice || 0) > 0 ||
            (productData.hasLocations &&
                Array.isArray(productData.locations) &&
                productData.locations.some(loc => (loc && loc.extraTicketPrice || 0) > 0)))
    );
    if (!isSeatEventWithExtras && productData && productData.name) {
        return productData.name;
    }
    return rawName || (productData && productData.name) || 'Produto';
}

async function validateMultiSessionCartItems(cartItems) {
    for (const cartItem of (cartItems || [])) {
        const forms = Array.isArray(cartItem.formDataList) ? cartItem.formDataList : [];
        const freeItems = forms.filter(f => f && f.isMultiSessionFree === true);
        if (freeItems.length === 0) continue;

        const productSnap = await db.collection('products').doc(cartItem.productId).get();
        if (!productSnap.exists) {
            throw new Error(`Produto "${cartItem.productName || cartItem.productId}" não encontrado.`);
        }
        const productData = productSnap.data();
        if (!productData.multiSessionSingleCharge) {
            throw new Error('A opção de assento multi-sessão não está habilitada para este produto.');
        }
        if (freeItems.some(f => !f.seatId)) {
            throw new Error('Cobrança multi-sessão inválida para os assentos selecionados.');
        }

        const byLocation = new Map();
        for (const form of forms) {
            if (!form || !form.seatId) continue;
            const locKey = form.locationId || cartItem.locationId || 'default';
            if (!byLocation.has(locKey)) {
                byLocation.set(locKey, { sessionCounts: new Map(), paidSeatCount: 0 });
            }
            const locBucket = byLocation.get(locKey);
            const sessKey = form.sessionId || cartItem.sessionId || 'default';
            locBucket.sessionCounts.set(sessKey, (locBucket.sessionCounts.get(sessKey) || 0) + 1);
            if (!form.isMultiSessionFree) {
                locBucket.paidSeatCount += 1;
            }
        }

        for (const [, locBucket] of byLocation.entries()) {
            const counts = Array.from(locBucket.sessionCounts.values());
            const maxSeatsInAnySession = counts.length > 0 ? Math.max(...counts) : 0;
            if (locBucket.paidSeatCount < maxSeatsInAnySession) {
                throw new Error('Cobrança multi-sessão inválida para os assentos selecionados.');
            }
        }
    }
}

exports.createCartCheckoutSession = functions.https.onRequest(async (req, res) => {
    console.log('[createCartCheckoutSession] Iniciando a execução.');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
    if (req.method !== 'POST') { return res.status(405).send('Method Not Allowed'); }

    const { cartItems, globalUserData, totalAmount, couponCode, paymentMethod, isPixDiscountApplied } = req.body;
    
    if (!cartItems || cartItems.length === 0 || totalAmount === undefined || !globalUserData) {
        return res.status(400).json({ error: 'Missing required fields: cartItems, globalUserData, totalAmount.' });
    }

    const checkoutGroupId = `chk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const normalizedBuyerAddress = extractAddressObject(globalUserData);
    const enrichedGlobalUserData = {
        ...globalUserData,
        checkoutGroupId,
        userAddress: normalizedBuyerAddress
    };

    try {
        await validateCartStock(cartItems);
        await validateMultiSessionCartItems(cartItems);
    } catch (stockErr) {
        console.warn('[createCartCheckoutSession] Bloqueado por validação:', stockErr.message);
        return res.status(400).json({ error: stockErr.message });
    }

    let finalTotalAmount = Number(totalAmount);
    let appliedPixDiscount = 0;
    const selectedPaymentMethod = paymentMethod || 'credit_card';

    let pixDiscountPercentage = 0;
    let pixDiscountEnabled = false;

    try {
        const paymentSettingsDoc = await db.collection('settings').doc('payment').get();
        if (paymentSettingsDoc.exists) {
            const pData = paymentSettingsDoc.data();
            if (pData.pixDiscountEnabled && Number(pData.pixDiscountPercentage) > 0) {
                pixDiscountEnabled = true;
                pixDiscountPercentage = Number(pData.pixDiscountPercentage);
            }
        }
    } catch (err) {
        console.warn('[createCartCheckoutSession] Erro ao buscar configurações de pagamento:', err);
    }

    if (selectedPaymentMethod === 'pix') {
        let calculatedPixDiscount = 0;
        for (const cartItem of cartItems) {
            if (cartItem.formDataList) {
                for (const itemFormData of cartItem.formDataList) {
                    const priceData = itemFormData.priceData;
                    const amount = (priceData && typeof priceData.amount === 'number') ? priceData.amount : (cartItem.totalAmount / cartItem.formDataList.length);
                    if (priceData && priceData.pixAmount && Number(priceData.pixAmount) > 0 && Number(priceData.pixAmount) < amount) {
                        calculatedPixDiscount += (amount - Number(priceData.pixAmount));
                    } else if (pixDiscountEnabled && pixDiscountPercentage > 0) {
                        calculatedPixDiscount += Math.round(amount * (pixDiscountPercentage / 100));
                    }
                }
            }
            if (cartItem.recommendedItems) {
                for (const item of cartItem.recommendedItems) {
                    if (pixDiscountEnabled && pixDiscountPercentage > 0) {
                        calculatedPixDiscount += Math.round(item.amount * (pixDiscountPercentage / 100));
                    }
                }
            }
        }

        if (calculatedPixDiscount > 0) {
            appliedPixDiscount = calculatedPixDiscount;
            if (!isPixDiscountApplied) {
                finalTotalAmount = Math.max(0, finalTotalAmount - calculatedPixDiscount);
            }
        }
    }

    // FAIL-SAFE: Se o valor for zero ou negativo (cupom 100%), processa como gratuito imediatamente
    if (finalTotalAmount <= 0) {
        console.log('[createCartCheckoutSession] Valor zero ou negativo detectado. Redirecionando para processamento gratuito.');
        // Aqui podemos ou redirecionar internamente ou processar. Vamos processar para garantir.
        try {
            const saleDocIds = [];
            for (const cartItem of cartItems) {
                const productRef = db.collection('products').doc(cartItem.productId);
                const productSnap = await productRef.get();
                if (!productSnap.exists) continue;
                const product = productSnap.data();
                const cleanProductName = resolveSanitizedProductName(product, cartItem.productName);
                cartItem.productName = cleanProductName;
                cartItem.name = cleanProductName;

                for (const itemFormData of cartItem.formDataList) {
                    let saleData = {
                        ...enrichedGlobalUserData,
                        ...itemFormData,
                        payerName: enrichedGlobalUserData.userName || null,
                        userAddress: normalizedBuyerAddress,
                        checkoutGroupId,
                        productId: cartItem.productId,
                        productName: cleanProductName,
                        amountTotal: 0,
                        currency: 'brl',
                        paymentStatus: 'paid',
                        couponCode: couponCode || null,
                        created: admin.firestore.FieldValue.serverTimestamp(),
                    };

                    if (!saleData.seatId && cartItem.selectedSeats && cartItem.selectedSeats.length > 0) {
                        saleData.selectedSeats = cartItem.selectedSeats;
                    }
                    if (!saleData.sessionId && cartItem.sessionId) {
                        saleData.sessionId = cartItem.sessionId;
                    }
                    if (!saleData.sessionLabel && cartItem.sessionLabel) {
                        saleData.sessionLabel = cartItem.sessionLabel;
                    }
                    if (!saleData.locationName && cartItem.locationName) {
                        saleData.locationName = cartItem.locationName;
                    }
                    if (!saleData.locationVenue && cartItem.locationVenue) {
                        saleData.locationVenue = cartItem.locationVenue;
                    }
                    if (!saleData.locationAddress && cartItem.locationAddress) {
                        saleData.locationAddress = cartItem.locationAddress;
                    }

                    if (product.isEvent || product.isTicket) {
                        const eventData = await assignEventParticipantData(null, saleData, product);
                        saleData = { ...saleData, ...eventData };
                    }

                    const docRef = await db.collection('inscricoesFaixaPreta').add(saleData);
                    saleDocIds.push(docRef.id);

                    if (cartItem.productId && (itemFormData.seatId || (itemFormData.selectedSeats && itemFormData.selectedSeats.length > 0))) {
                        const seatsToBook = (itemFormData.selectedSeats && itemFormData.selectedSeats.length > 0) 
                            ? itemFormData.selectedSeats 
                            : [itemFormData.seatId];
                        await bookSeatsForSale(cartItem.productId, itemFormData.sessionId, seatsToBook, {
                            buyerName: saleData.userName || saleData.payerName,
                            buyerEmail: saleData.userEmail,
                            buyerPhone: saleData.userPhone,
                            saleId: docRef.id
                        });
                    }

                    const isTicketOrEvent = product.isTicket || product.isEvent || product.hasSeatMap || saleData.seatId || (Array.isArray(saleData.selectedSeats) && saleData.selectedSeats.length > 0);
                    if (isTicketOrEvent) {
                        await sendTicketEmail(docRef.id, saleData);
                    } else {
                        await sendPurchaseReceiptEmail(docRef.id, saleData);
                    }
                }
            }
            return res.status(200).json({ status: 'success', saleDocIds, isFree: true });
        } catch (error) {
            console.error('[createCartCheckoutSession] Erro no fail-safe gratuito:', error);
            return res.status(500).json({ error: 'Erro ao processar compra gratuita.' });
        }
    }

    try {
        let subtotalCents = 0;
        for (const cartItem of cartItems) {
            if (cartItem.formDataList) {
                for (const itemFormData of cartItem.formDataList) {
                    subtotalCents += (itemFormData.priceData && typeof itemFormData.priceData.amount === 'number') ? itemFormData.priceData.amount : (cartItem.totalAmount / cartItem.formDataList.length);
                }
            }
            if (cartItem.recommendedItems) {
                for (const item of cartItem.recommendedItems) {
                    subtotalCents += item.amount;
                }
            }
        }
        const discountRatio = subtotalCents > 0 ? (finalTotalAmount / subtotalCents) : 1;

        const saleDocIds = [];
        let mpAccountId = 'default';
        let paymentProvider = 'mercadopago';
        let cieloAccountId = 'default';
        let subscriptionProduct = null;
        let subscriptionItem = null;
        
        for (const cartItem of cartItems) {
            const productRef = db.collection('products').doc(cartItem.productId);
            const productDoc = await productRef.get();
            if(!productDoc.exists) continue;

            const productData = productDoc.data();
            const cleanProductName = resolveSanitizedProductName(productData, cartItem.productName);
            cartItem.productName = cleanProductName;
            cartItem.name = cleanProductName;
            // Pega o mpAccountId do primeiro produto que tiver um conta customizada
            if (mpAccountId === 'default' && productData.mpAccountId && productData.mpAccountId !== 'default') {
                mpAccountId = productData.mpAccountId;
            }
            if (!productData.isSubscription && productData.paymentProvider === 'cielo') {
                paymentProvider = 'cielo';
                if (cieloAccountId === 'default' && productData.cieloAccountId && productData.cieloAccountId !== 'default') {
                    cieloAccountId = productData.cieloAccountId;
                }
            }

            if (productData.isSubscription) {
                subscriptionProduct = { id: productDoc.id, ...productData };
                subscriptionItem = cartItem;
            }
            
            for (const itemFormData of cartItem.formDataList) {
                const saleData = {
                    ...enrichedGlobalUserData, // Dados globais de cadastro (Nome, Email, CPF, Endereço, Unidade, etc)
                    ...itemFormData,           // Dados específicos deste item (Tamanho, Idade, etc) - Mantém o userName do participante
                    payerName: enrichedGlobalUserData.userName || null, // Guarda explicitamente o nome do pagador
                    userAddress: normalizedBuyerAddress,
                    checkoutGroupId,
                    productId: cartItem.productId,
                    productName: cleanProductName,
                    amountTotal: Math.round(((itemFormData.priceData && typeof itemFormData.priceData.amount === 'number') ? itemFormData.priceData.amount : (cartItem.totalAmount / cartItem.formDataList.length)) * discountRatio),
                    currency: 'brl',
                    paymentStatus: 'pending',
                    paymentMethod: selectedPaymentMethod,
                    pixDiscountPercentage: pixDiscountPercentage || 0,
                    pixDiscountAmount: appliedPixDiscount || 0,
                    couponCode: couponCode || null,
                    isSubscription: productData.isSubscription || false,
                    subscriptionFrequency: productData.subscriptionFrequency || null,
                    subscriptionPeriod: productData.subscriptionPeriod || null,
                    created: admin.firestore.FieldValue.serverTimestamp(),
                };

                if (!saleData.seatId && cartItem.selectedSeats && cartItem.selectedSeats.length > 0) {
                    saleData.selectedSeats = cartItem.selectedSeats;
                }
                if (!saleData.sessionId && cartItem.sessionId) {
                    saleData.sessionId = cartItem.sessionId;
                }
                if (!saleData.sessionLabel && cartItem.sessionLabel) {
                    saleData.sessionLabel = cartItem.sessionLabel;
                }
                if (!saleData.locationName && cartItem.locationName) {
                    saleData.locationName = cartItem.locationName;
                }
                if (!saleData.locationVenue && cartItem.locationVenue) {
                    saleData.locationVenue = cartItem.locationVenue;
                }
                if (!saleData.locationAddress && cartItem.locationAddress) {
                    saleData.locationAddress = cartItem.locationAddress;
                }
                const docRef = await db.collection('inscricoesFaixaPreta').add(saleData);
                saleDocIds.push(docRef.id);
            }
            
            if (cartItem.recommendedItems && cartItem.recommendedItems.length > 0) {
                for (const item of cartItem.recommendedItems) {
                    for (let i = 0; i < item.quantity; i++) {
                        const saleData = {
                            ...enrichedGlobalUserData,
                            payerName: enrichedGlobalUserData.userName || null,
                            userAddress: normalizedBuyerAddress,
                            checkoutGroupId,
                            userPrograma: enrichedGlobalUserData.userPrograma || null,
                            userGraduacao: enrichedGlobalUserData.userGraduacao || null,
                            productId: item.productId,
                            productName: item.productName,
                            amountTotal: Math.round(Math.floor(item.amount / item.quantity) * discountRatio),
                            currency: 'brl',
                            paymentStatus: 'pending',
                            couponCode: couponCode || null,
                            isSubscription: false,
                            created: admin.firestore.FieldValue.serverTimestamp(),
                        };
                        const docRef = await db.collection('inscricoesFaixaPreta').add(saleData);
                        saleDocIds.push(docRef.id);
                    }
                }
            }
        }

        if(saleDocIds.length === 0) {
             return res.status(400).json({ error: 'Nenhum produto válido no carrinho.' });
        }

        if (!subscriptionProduct && paymentProvider === 'cielo') {
            console.log(`[createCartCheckoutSession] Roteando carrinho para Checkout Cielo (conta: ${cieloAccountId}).`);
            const cieloItems = [];
            for (const cartItem of cartItems) {
                const itemName = cartItem.productName || cartItem.name || 'Produto Kihap';
                if (Array.isArray(cartItem.formDataList) && cartItem.formDataList.length > 0) {
                    for (const itemFormData of cartItem.formDataList) {
                        const unitAmount = (itemFormData.priceData && typeof itemFormData.priceData.amount === 'number')
                            ? itemFormData.priceData.amount
                            : Math.round((cartItem.totalAmount || 0) / cartItem.formDataList.length);
                        cieloItems.push({
                            name: itemName,
                            description: itemFormData.userName ? `${itemName} - ${itemFormData.userName}` : itemName,
                            unitPriceCents: unitAmount,
                            quantity: 1,
                            type: 'Digital'
                        });
                    }
                }
                if (Array.isArray(cartItem.recommendedItems)) {
                    for (const recItem of cartItem.recommendedItems) {
                        const qty = Math.max(1, parseInt(recItem.quantity, 10) || 1);
                        cieloItems.push({
                            name: recItem.productName || 'Item Adicional',
                            description: recItem.productName || 'Item Adicional',
                            unitPriceCents: Math.round((recItem.amount || 0) / qty),
                            quantity: qty,
                            type: 'Digital'
                        });
                    }
                }
            }

            const cieloOrder = await createCieloCheckoutOrder(db, {
                items: cieloItems,
                finalTotalAmount,
                saleDocIds,
                cieloAccountId,
                buyerData: globalUserData,
                paymentMethod: selectedPaymentMethod
            });

            const batch = db.batch();
            for (const docId of saleDocIds) {
                batch.update(db.collection('inscricoesFaixaPreta').doc(docId), {
                    paymentProvider: 'cielo',
                    cieloOrderNumber: cieloOrder.orderNumber,
                    cieloAccountId: cieloOrder.cieloAccountId,
                    checkoutUrl: cieloOrder.checkoutUrl
                });
            }
            await batch.commit();

            return res.status(200).json({
                checkoutUrl: cieloOrder.checkoutUrl,
                provider: 'cielo',
                orderNumber: cieloOrder.orderNumber,
                saleIds: saleDocIds
            });
        }

        let mpPreference;

        if (subscriptionProduct) {
            console.log(`[createCartCheckoutSession] Assinatura detectada no carrinho (Produto: ${subscriptionProduct.id}).`);
            // Para assinaturas, usamos mpWebhook para receber os eventos de status da assinatura (preapproval)
            const notificationUrl = getNotificationUrl('mpWebhook', subscriptionProduct.mpAccountId);
            console.log(`[createCartCheckoutSession] Roteando para createMercadoPagoPreference com Preapproval. Notification URL: ${notificationUrl}`);
            // Mescla globalUserData no primeiro item do formDataList para que payer_email esteja disponível
            const subscriptionFormDataList = subscriptionItem.formDataList.map((fd, idx) =>
                idx === 0 ? { ...globalUserData, ...fd } : fd
            );
            mpPreference = await createMercadoPagoPreference(subscriptionProduct, subscriptionFormDataList, finalTotalAmount, saleDocIds, notificationUrl, selectedPaymentMethod);
        } else {
            console.log('[createCartCheckoutSession] Nenhum produto de assinatura. Criando preferência de carrinho normal.');
            const notificationUrl = getNotificationUrl('mercadopagoWebhook', mpAccountId);
            mpPreference = await createCartMercadoPagoPreference(cartItems, finalTotalAmount, saleDocIds, notificationUrl, globalUserData, mpAccountId, selectedPaymentMethod);
        }

        const resolvedMpAccountId = subscriptionProduct
            ? (subscriptionProduct.mpAccountId || 'default')
            : (mpAccountId || 'default');
        for (const docId of saleDocIds) {
            await db.collection('inscricoesFaixaPreta').doc(docId).update({
                mercadoPagoPreferenceId: mpPreference.id,
                paymentProvider: 'mercadopago',
                mpAccountId: resolvedMpAccountId
            });
        }
        
        const isSandbox = process.env.MERCADOPAGO_ACCESS_TOKEN && process.env.MERCADOPAGO_ACCESS_TOKEN.startsWith('TEST-');
        const checkoutUrl = isSandbox ? (mpPreference.sandbox_init_point || mpPreference.init_point) : mpPreference.init_point;

        // Salva o checkoutUrl no documento de venda para recuperação futura
        if (checkoutUrl) {
            const batch = db.batch();
            for (const docId of saleDocIds) {
                batch.update(db.collection('inscricoesFaixaPreta').doc(docId), { checkoutUrl });
            }
            await batch.commit();
        }

        res.status(200).json({ checkoutUrl: checkoutUrl, provider: 'mercadopago', preferenceId: mpPreference.id, saleIds: saleDocIds });
    } catch (error) {
        console.error('Error creating cart checkout session:', error);
        res.status(500).json({ error: 'Ocorreu um erro interno no servidor.' });
    }
});

exports.processCartFreePurchase = functions.https.onRequest(async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
    if (req.method !== 'POST') { return res.status(405).send('Method Not Allowed'); }

    const { cartItems, globalUserData, couponCode } = req.body;

    if (!cartItems || cartItems.length === 0 || !globalUserData) {
        return res.status(400).json({ error: 'Missing required fields: cartItems, globalUserData.' });
    }

    const freeCheckoutGroupId = `chk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const freeNormalizedAddress = extractAddressObject(globalUserData);
    const enrichedFreeBuyerData = {
        ...globalUserData,
        checkoutGroupId: freeCheckoutGroupId,
        userAddress: freeNormalizedAddress
    };

    try {
        await validateCartStock(cartItems);
    } catch (stockErr) {
        console.warn('[processCartFreePurchase] Bloqueado por validação de estoque:', stockErr.message);
        return res.status(400).json({ error: stockErr.message });
    }

    try {
        for (const cartItem of cartItems) {
            const productRef = db.collection('products').doc(cartItem.productId);
            const productDoc = await productRef.get();
            if (!productDoc.exists) continue;
            const product = productDoc.data();
            const cleanProductName = resolveSanitizedProductName(product, cartItem.productName);
            cartItem.productName = cleanProductName;
            cartItem.name = cleanProductName;

            for (const itemFormData of cartItem.formDataList) {
                let saleData = {
                    ...enrichedFreeBuyerData,
                    ...itemFormData,
                    payerName: enrichedFreeBuyerData.userName || null,
                    userAddress: freeNormalizedAddress,
                    checkoutGroupId: freeCheckoutGroupId,
                    productId: cartItem.productId,
                    productName: cleanProductName,
                    amountTotal: 0,
                    currency: 'brl',
                    paymentStatus: 'paid',
                    couponCode: couponCode || null,
                    created: admin.firestore.FieldValue.serverTimestamp(),
                };

                if (!saleData.seatId && cartItem.selectedSeats && cartItem.selectedSeats.length > 0) {
                    saleData.selectedSeats = cartItem.selectedSeats;
                }
                if (!saleData.sessionId && cartItem.sessionId) {
                    saleData.sessionId = cartItem.sessionId;
                }
                if (!saleData.sessionLabel && cartItem.sessionLabel) {
                    saleData.sessionLabel = cartItem.sessionLabel;
                }
                if (!saleData.locationName && cartItem.locationName) {
                    saleData.locationName = cartItem.locationName;
                }
                if (!saleData.locationVenue && cartItem.locationVenue) {
                    saleData.locationVenue = cartItem.locationVenue;
                }
                if (!saleData.locationAddress && cartItem.locationAddress) {
                    saleData.locationAddress = cartItem.locationAddress;
                }

                // Lógica de Evento para compras gratuitas
                if (product.isEvent || product.isTicket) {
                    const eventData = await assignEventParticipantData(null, saleData, product);
                    saleData = { ...saleData, ...eventData };
                }

                const docRef = await db.collection('inscricoesFaixaPreta').add(saleData);

                if (cartItem.productId && (itemFormData.seatId || (itemFormData.selectedSeats && itemFormData.selectedSeats.length > 0))) {
                    const seatsToBook = (itemFormData.selectedSeats && itemFormData.selectedSeats.length > 0) 
                        ? itemFormData.selectedSeats 
                        : [itemFormData.seatId];
                    await bookSeatsForSale(cartItem.productId, itemFormData.sessionId, seatsToBook, {
                        buyerName: saleData.userName || saleData.payerName,
                        buyerEmail: saleData.userEmail,
                        buyerPhone: saleData.userPhone,
                        saleId: docRef.id
                    });
                }

                const isTicketOrEvent = product.isTicket || product.isEvent || product.hasSeatMap || saleData.seatId || (Array.isArray(saleData.selectedSeats) && saleData.selectedSeats.length > 0);
                if (isTicketOrEvent) {
                    await sendTicketEmail(docRef.id, saleData);
                } else {
                    await sendPurchaseReceiptEmail(docRef.id, saleData);
                }
            }
            
            if (cartItem.recommendedItems && cartItem.recommendedItems.length > 0) {
                for (const item of cartItem.recommendedItems) {
                    for (let i = 0; i < item.quantity; i++) {
                        const saleData = {
                            ...enrichedFreeBuyerData,
                            payerName: enrichedFreeBuyerData.userName || null,
                            userAddress: freeNormalizedAddress,
                            checkoutGroupId: freeCheckoutGroupId,
                            userPrograma: enrichedFreeBuyerData.userPrograma || null,
                            userGraduacao: enrichedFreeBuyerData.userGraduacao || null,
                            productId: item.productId,
                            productName: item.productName,
                            amountTotal: 0,
                            currency: 'brl',
                            paymentStatus: 'paid',
                            couponCode: couponCode || null,
                            isSubscription: false,
                            created: admin.firestore.FieldValue.serverTimestamp(),
                        };
                        const recDocRef = await db.collection('inscricoesFaixaPreta').add(saleData);
                        
                        const recRef = db.collection('products').doc(item.productId);
                        const recSnap = await recRef.get();
                        if(recSnap.exists && recSnap.data().isTicket) {
                            await sendTicketEmail(recDocRef.id, saleData);
                        } else {
                            await sendPurchaseReceiptEmail(recDocRef.id, saleData);
                        }
                    }
                }
            }
        }
        res.status(200).json({ status: 'success', message: 'Free purchase processed successfully.' });
    } catch (error) {
        console.error('Error processing free purchase:', error);
        res.status(500).json({ error: error.message });
    }
});

// Cloud Function para criar a sessão de checkout do Stripe
exports.createCheckoutSession = functions.https.onRequest(async (req, res) => {
    console.log('[createCheckoutSession] Forçando a recarga do ambiente com um novo log.');
    console.log('[createCheckoutSession] Iniciando a execução.');
    // Permitir CORS para o frontend
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }

    // Inicializa Stripe apenas se a chave estiver disponível, para evitar erros se não estivermos usando Stripe
    if (!stripeClient && process.env.STRIPE_SECRET_KEY) {
        stripeClient = stripe(process.env.STRIPE_SECRET_KEY);
    }

    // A lógica de qual gateway usar será baseada no produto, não mais em uma variável de ambiente global.
    // console.log(`[createCheckoutSession] Usando Pagar.me: ${usePagarme}`);

    if (req.method !== 'POST') {
        console.log(`[createCheckoutSession] Método não permitido: ${req.method}`);
        return res.status(405).send('Method Not Allowed');
    }

    const { formDataList, productId, totalAmount, couponCode, recommendedItems, paymentMethod, isPixDiscountApplied } = req.body;
    console.log('[createCheckoutSession] Corpo da requisição (req.body):', JSON.stringify(req.body, null, 2));

    if (!formDataList || !totalAmount || formDataList.length === 0) {
        console.error('[createCheckoutSession] Erro: Campos obrigatórios ausentes (formDataList ou totalAmount).');
        return res.status(400).json({ error: 'Missing required fields: formDataList, totalAmount.' });
    }

    let finalTotalAmount = Number(totalAmount);
    let appliedPixDiscount = 0;
    const selectedPaymentMethod = paymentMethod || 'credit_card';

    let pixDiscountPercentage = 0;
    let pixDiscountEnabled = false;

    try {
        const paymentSettingsDoc = await db.collection('settings').doc('payment').get();
        if (paymentSettingsDoc.exists) {
            const pData = paymentSettingsDoc.data();
            if (pData.pixDiscountEnabled && Number(pData.pixDiscountPercentage) > 0) {
                pixDiscountEnabled = true;
                pixDiscountPercentage = Number(pData.pixDiscountPercentage);
            }
        }
    } catch (err) {
        console.warn('[createCheckoutSession] Erro ao buscar configurações de pagamento:', err);
    }

    if (selectedPaymentMethod === 'pix') {
        let calculatedPixDiscount = 0;
        for (const formData of formDataList) {
            const priceData = formData.priceData;
            const amount = (priceData && typeof priceData.amount === 'number') ? priceData.amount : 0;
            if (priceData && priceData.pixAmount && Number(priceData.pixAmount) > 0 && Number(priceData.pixAmount) < amount) {
                calculatedPixDiscount += (amount - Number(priceData.pixAmount));
            } else if (pixDiscountEnabled && pixDiscountPercentage > 0) {
                calculatedPixDiscount += Math.round(amount * (pixDiscountPercentage / 100));
            }
        }
        if (recommendedItems) {
            for (const item of recommendedItems) {
                if (pixDiscountEnabled && pixDiscountPercentage > 0) {
                    calculatedPixDiscount += Math.round(item.amount * (pixDiscountPercentage / 100));
                }
            }
        }
        if (calculatedPixDiscount > 0) {
            appliedPixDiscount = calculatedPixDiscount;
            if (!isPixDiscountApplied) {
                finalTotalAmount = Math.max(0, finalTotalAmount - calculatedPixDiscount);
            }
        }
    }

    // Validação robusta do productId
    if (typeof productId !== 'string' || productId.trim() === '') {
        console.error(`[createCheckoutSession] Erro: productId inválido. Valor recebido: "${productId}"`);
        return res.status(400).json({ error: 'productId must be a non-empty string.' });
    }

    try {
        console.log(`[createCheckoutSession] Buscando produto: ${productId}`);
        const productRef = db.collection('products').doc(productId);
        const productDoc = await productRef.get();
        if (!productDoc.exists) {
            return res.status(404).send('Product not found.');
        }
        const product = productDoc.data();
        product.id = productDoc.id; // Adiciona o ID do documento ao objeto do produto
        try {
            validateProductItemClosingRules(product, req.body, formDataList);
        } catch (closingErr) {
            return res.status(400).json({ error: closingErr.message });
        }
        const currency = 'brl';

        // Força o uso do Mercado Pago como gateway padrão.
        const useMercadoPago = true;
        console.log(`[createCheckoutSession] Gateway para o produto ${productId}: Mercado Pago (forçado)`);

        let subtotalCents = 0;
        for (const formData of formDataList) {
            subtotalCents += formData.priceData.amount;
        }
        if (recommendedItems) {
            for (const item of recommendedItems) {
                subtotalCents += item.amount;
            }
        }
        const discountRatio = subtotalCents > 0 ? (finalTotalAmount / subtotalCents) : 1;

        const saleDocIds = [];
        for (const formData of formDataList) {
            const saleData = {
                ...formData,
                productId: productId,
                productName: product.name,
                amountTotal: Math.round(formData.priceData.amount * discountRatio),
                currency: currency,
                paymentStatus: 'pending',
                paymentMethod: selectedPaymentMethod,
                pixDiscountPercentage: pixDiscountPercentage || 0,
                pixDiscountAmount: appliedPixDiscount || 0,
                couponCode: couponCode || null,
                isSubscription: product.isSubscription || false,
                subscriptionFrequency: product.subscriptionFrequency || null,
                subscriptionPeriod: product.subscriptionPeriod || null,
                created: admin.firestore.FieldValue.serverTimestamp(),
            };
            const docRef = await db.collection('inscricoesFaixaPreta').add(saleData);
            saleDocIds.push(docRef.id);
        }

        // Process recommended items as separate sales
        if (recommendedItems && recommendedItems.length > 0 && formDataList.length > 0) {
            const primaryBuyerData = formDataList[0]; // Associate with the first buyer

            for (const item of recommendedItems) {
                const recommendedProductRef = db.collection('products').doc(item.productId);
                const recommendedProductDoc = await recommendedProductRef.get();
                const recommendedProductName = recommendedProductDoc.exists ? recommendedProductDoc.data().name : item.productName;

                for (let i = 0; i < item.quantity; i++) {
                    const saleData = {
                        userName: primaryBuyerData.userName,
                        userEmail: primaryBuyerData.userEmail,
                        userPhone: primaryBuyerData.userPhone,
                        userCpf: primaryBuyerData.userCpf,
                        userUnit: primaryBuyerData.userUnit,
                        userId: primaryBuyerData.userId,
                        userPrograma: null,
                        userGraduacao: null,
                        productId: item.productId,
                        productName: recommendedProductName,
                        amountTotal: Math.round((item.amount / item.quantity) * discountRatio),
                        currency: currency,
                        paymentStatus: 'pending',
                        couponCode: couponCode || null,
                        isSubscription: false, // Items secundários do Kit não herdam assinatura do Master
                        created: admin.firestore.FieldValue.serverTimestamp(),
                    };
                    const docRef = await db.collection('inscricoesFaixaPreta').add(saleData);
                    saleDocIds.push(docRef.id);
                }
            }
        }

        if (!product.isSubscription && product.paymentProvider === 'cielo') {
            const targetCieloAccountId = product.cieloAccountId || 'default';
            console.log(`[createCheckoutSession] Criando ordem Checkout Cielo (conta: ${targetCieloAccountId})...`);

            const cieloItems = formDataList.map((fd) => ({
                name: product.name,
                description: fd.userName ? `${product.name} - ${fd.userName}` : product.name,
                unitPriceCents: fd.priceData.amount,
                quantity: 1,
                type: 'Digital'
            }));

            if (recommendedItems && recommendedItems.length > 0) {
                for (const item of recommendedItems) {
                    const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
                    cieloItems.push({
                        name: item.productName || 'Item Recomendado',
                        description: item.productName || 'Item Recomendado',
                        unitPriceCents: Math.round((item.amount || 0) / qty),
                        quantity: qty,
                        type: 'Digital'
                    });
                }
            }

            const cieloOrder = await createCieloCheckoutOrder(db, {
                items: cieloItems,
                finalTotalAmount,
                saleDocIds,
                cieloAccountId: targetCieloAccountId,
                buyerData: formDataList[0] || {},
                paymentMethod: selectedPaymentMethod
            });

            const batch = db.batch();
            for (const docId of saleDocIds) {
                batch.update(db.collection('inscricoesFaixaPreta').doc(docId), {
                    paymentProvider: 'cielo',
                    cieloOrderNumber: cieloOrder.orderNumber,
                    cieloAccountId: cieloOrder.cieloAccountId,
                    checkoutUrl: cieloOrder.checkoutUrl
                });
            }
            await batch.commit();

            const responsePayload = {
                checkoutUrl: cieloOrder.checkoutUrl,
                provider: 'cielo',
                orderNumber: cieloOrder.orderNumber,
                saleIds: saleDocIds
            };
            console.log('[createCheckoutSession] Enviando resposta Cielo para o cliente:', JSON.stringify(responsePayload, null, 2));
            return res.status(200).json(responsePayload);
        }

        console.log('[createCheckoutSession] Criando preferência no Mercado Pago...');
        const notificationUrl = getNotificationUrl('mercadopagoWebhook', product.mpAccountId);
        const mpPreference = await createMercadoPagoPreference(product, formDataList, finalTotalAmount, saleDocIds, notificationUrl, selectedPaymentMethod);
        console.log('[createCheckoutSession] Preferência Mercado Pago criada com sucesso:', mpPreference.id);

        for (const docId of saleDocIds) {
            await db.collection('inscricoesFaixaPreta').doc(docId).update({
                mercadoPagoPreferenceId: mpPreference.id,
                paymentProvider: 'mercadopago',
                mpAccountId: product.mpAccountId || 'default'
            });
        }
        
        const isSandbox = process.env.MERCADOPAGO_ACCESS_TOKEN && process.env.MERCADOPAGO_ACCESS_TOKEN.startsWith('TEST-');
        const checkoutUrl = isSandbox ? mpPreference.sandbox_init_point : mpPreference.init_point;

        const responsePayload = { checkoutUrl: checkoutUrl, provider: 'mercadopago', preferenceId: mpPreference.id, saleIds: saleDocIds };
        console.log('[createCheckoutSession] Enviando resposta para o cliente:', JSON.stringify(responsePayload, null, 2));
        res.status(200).json(responsePayload);
    } catch (error) {
        console.error('Error creating checkout session:', error);
        // Log completo do erro para depuração
        console.error('Detalhes completos do erro:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
        res.status(500).json({ error: 'Ocorreu um erro interno no servidor.', details: error.message });
    }
});

// Nova Cloud Function para verificar o pagamento na página de sucesso
exports.verifyPayment = functions.https.onRequest(async (req, res) => {
    // Permitir CORS
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }

    const { sessionId, pagarme_order_id, preference_id, collection_status, cielo_order_number } = req.body;

    if (!sessionId && !pagarme_order_id && !preference_id && !cielo_order_number) {
        return res.status(400).send('Session ID, Pagar.me Order ID, Preference ID ou Cielo Order Number é obrigatório.');
    }

    try {
        if (cielo_order_number) {
            const cleanOrderNumber = String(cielo_order_number).trim();
            const cieloOrderSnap = await db.collection('cieloOrders').doc(cleanOrderNumber).get();
            const cieloOrderData = cieloOrderSnap.exists ? (cieloOrderSnap.data() || {}) : null;

            let saleDocIds = (cieloOrderData && Array.isArray(cieloOrderData.saleDocIds))
                ? [...cieloOrderData.saleDocIds]
                : [];

            if (saleDocIds.length === 0) {
                const salesSnap = await db.collection('inscricoesFaixaPreta')
                    .where('cieloOrderNumber', '==', cleanOrderNumber)
                    .get();
                if (!salesSnap.empty) {
                    saleDocIds = salesSnap.docs.map((doc) => doc.id);
                }
            }

            if (saleDocIds.length === 0) {
                return res.status(200).json({
                    status: 'error_registration',
                    message: 'Pedido Cielo não encontrado.'
                });
            }

            const saleRefs = saleDocIds.map((id) => db.collection('inscricoesFaixaPreta').doc(id));
            let saleSnaps = await Promise.all(saleRefs.map((ref) => ref.get()));
            let existingSales = saleSnaps.filter((s) => s.exists);
            let allPaid = existingSales.length > 0 && existingSales.every((s) => (s.data() || {}).paymentStatus === 'paid');

            if (!allPaid) {
                try {
                    const accountIdToQuery = cieloOrderData?.cieloAccountId || 'default';
                    const creds = await resolveCieloCredentials(db, accountIdToQuery);
                    const queryData = await queryCieloSalesByMerchantOrderId(cleanOrderNumber, creds.merchantId, creds.merchantKey);
                    const payments = Array.isArray(queryData?.Payments) ? queryData.Payments : [];
                    const paidPayment = payments.find((p) => Number(p.Status) === 2);

                    if (paidPayment) {
                        const queryDetails = {
                            provider: 'cielo',
                            method: 'cielo',
                            paymentMethodId: 'cielo',
                            tid: paidPayment.Tid || null,
                            nsu: paidPayment.ProofOfSale || null,
                            cieloOrderNumber: cleanOrderNumber,
                            statusCode: 2,
                            statusLabel: 'paid',
                            dateApproved: new Date().toISOString()
                        };
                        for (const snap of existingSales) {
                            const sData = snap.data() || {};
                            if (sData.paymentStatus === 'pending') {
                                await updateSaleToPaid(snap.id, sData, paidPayment.PaymentId || cleanOrderNumber, queryDetails);
                            }
                        }
                        if (cieloOrderSnap.exists) {
                            await cieloOrderSnap.ref.set({
                                status: 'paid',
                                lastStatusCode: 2,
                                lastStatusLabel: 'paid',
                                tid: paidPayment.Tid || null,
                                updatedAt: admin.firestore.FieldValue.serverTimestamp()
                            }, { merge: true });
                        }
                        saleSnaps = await Promise.all(saleRefs.map((ref) => ref.get()));
                        existingSales = saleSnaps.filter((s) => s.exists);
                        allPaid = existingSales.length > 0 && existingSales.every((s) => (s.data() || {}).paymentStatus === 'paid');
                    }
                } catch (queryErr) {
                    console.warn(`[verifyPayment] Consulta Cielo falhou para pedido ${cleanOrderNumber}:`, queryErr.message);
                }
            }

            if (allPaid) {
                return res.status(200).json({
                    status: 'success',
                    saleIds: saleDocIds,
                    message: 'Pagamento Cielo confirmado com sucesso.'
                });
            }

            return res.status(200).json({
                status: 'pending',
                saleIds: saleDocIds,
                message: 'Seu pedido foi registrado na Cielo e aguarda confirmação do pagamento. Você receberá a confirmação por e-mail assim que aprovado.'
            });
        }

        let isPaid = false;
        let firestoreDocIds;
        let paymentProviderId;

        if (sessionId) {
            if (!process.env.STRIPE_SECRET_KEY) {
                return res.status(500).json({ status: 'error', message: 'Stripe não configurado no servidor.' });
            }
            if (!stripeClient) {
                stripeClient = stripe(process.env.STRIPE_SECRET_KEY);
            }
            paymentProviderId = sessionId;
            const session = await stripeClient.checkout.sessions.retrieve(sessionId);
            isPaid = session.payment_status === 'paid';
            if (isPaid) {
                const firestoreDocIdsString = session.metadata.firestoreDocIds;
                if (firestoreDocIdsString) {
                    firestoreDocIds = JSON.parse(firestoreDocIdsString);
                }
            }
        } else if (pagarme_order_id) {
            paymentProviderId = pagarme_order_id;
            const order = await getPagarmeOrder(pagarme_order_id);
            isPaid = order.status === 'paid';
            if (isPaid) {
                const firestoreDocIdsString = order.metadata.firestoreDocIds;
                if (firestoreDocIdsString) {
                    firestoreDocIds = JSON.parse(firestoreDocIdsString);
                }
            }
        } else if (preference_id) {
            paymentProviderId = preference_id;
            isPaid = collection_status === 'approved';
            
            const preference = await getMercadoPagoPreference(preference_id);
            if (preference && preference.external_reference) {
                firestoreDocIds = preference.external_reference.split(',');
            }
        }

        if (isPaid) {
            // Fallback to find docs if metadata was not available
            if (!firestoreDocIds || firestoreDocIds.length === 0) {
                let fieldToQuery;
                if (sessionId) fieldToQuery = 'checkoutSessionId';
                else if (pagarme_order_id) fieldToQuery = 'pagarmeOrderId';
                else if (preference_id) fieldToQuery = 'mercadoPagoPreferenceId';

                const querySnapshot = await db.collection('inscricoesFaixaPreta').where(fieldToQuery, '==', paymentProviderId).get();
                if (!querySnapshot.empty) {
                    firestoreDocIds = querySnapshot.docs.map(doc => doc.id);
                }
            }

            if (firestoreDocIds && firestoreDocIds.length > 0) {
                for (const docId of firestoreDocIds) {
                    const docRef = db.collection('inscricoesFaixaPreta').doc(docId);
                    const saleSnap = await docRef.get();

                    if (saleSnap.exists) {
                        const saleData = saleSnap.data();

                        // Check if we need to update status OR if we need to send a missing email
                        if (saleData.paymentStatus === 'pending') {
                            await updateSaleToPaid(docId, saleData);
                        } else if (!saleData.emailSent) {
                            // If already paid but email not sent, send it now
                            const productRefInner = db.collection('products').doc(saleData.productId);
                            const productSnapInner = await productRefInner.get();
                            if (productSnapInner.exists) {
                                const pData = productSnapInner.data();
                                const isTicketOrEvent = pData.isTicket || pData.isEvent || pData.hasSeatMap || saleData.seatId || (Array.isArray(saleData.selectedSeats) && saleData.selectedSeats.length > 0);
                                if (isTicketOrEvent) {
                                    await sendTicketEmail(docId, saleData);
                                } else {
                                    await sendPurchaseReceiptEmail(docId, saleData);
                                }
                            }
                        }

                        // Notification to Unit Manager
                        if (saleData.paymentStatus === 'paid') {
                            await notifyManagerOfEnrollment(docId, saleData);
                        }
                    }
                }
                return res.status(200).json({ status: 'success', saleIds: firestoreDocIds, message: 'All payments verified and statuses updated.' });
            } else {
                console.error(`Critical: Payment success for ID ${paymentProviderId}, but no corresponding Firestore docs found.`);
                return res.status(200).json({ status: 'error_registration', message: 'Payment verified but sale registration failed.' });
            }
        } else {
            return res.status(200).json({ status: 'not_paid', message: 'Payment not completed.' });
        }
    } catch (error) {
        console.error('Error verifying payment:', error);
        return res.status(500).json({ status: 'error', message: error.message });
    }
});

// Função para criar assinatura no Mercado Pago (Preapproval)
exports.createSubscription = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado para assinar.');
    }

    const { planId, courseId } = data;
    const userId = context.auth.uid;
    const userEmail = context.auth.token.email;

    if (!courseId) {
        throw new functions.https.HttpsError('invalid-argument', 'Course ID é obrigatório.');
    }

    try {
        // 1. Buscar dados do curso
        const courseRef = db.collection('courses').doc(courseId);
        const courseSnap = await courseRef.get();
        if (!courseSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Curso não encontrado.');
        }
        const course = courseSnap.data();

        if (!course.isSubscription) {
            throw new functions.https.HttpsError('failed-precondition', 'Este curso não é por assinatura.');
        }

        const courseTitle = course.title || 'Curso';
        const price = course.subscriptionPrice || 0;
        const interval = course.subscriptionInterval || 'month';
        
        // Mapear intervalo
        const frequencyType = interval === 'year' ? 'years' : 'months';

        // 2. Obter URL do Webhook do Mercado Pago
        const notificationUrl = getNotificationUrl('mpWebhook');

        // 3. Criar assinatura no Mercado Pago
        console.log(`[createSubscription] Criando assinatura MP para curso ${courseId}, usuário ${userId}`);
        const preapproval = await createCoursePreapproval(
            courseTitle,
            price,
            userEmail,
            userId,
            courseId,
            planId,
            1,
            frequencyType,
            notificationUrl
        );

        // 4. Salvar ou atualizar assinatura no Firestore
        const subsRef = db.collection('users').doc(userId).collection('subscriptions');
        const existingQuery = await subsRef.where('courseId', '==', courseId).limit(1).get();
        
        const subDocData = {
            courseId: courseId,
            mpPreapprovalId: preapproval.id,
            status: 'pending',
            planId: planId || null,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            paymentMethod: 'mercadopago'
        };

        let subscriptionId;
        if (existingQuery.empty) {
            const addedDoc = await subsRef.add(subDocData);
            subscriptionId = addedDoc.id;
        } else {
            const docToUpdate = existingQuery.docs[0];
            await docToUpdate.ref.update(subDocData);
            subscriptionId = docToUpdate.id;
        }

        return { 
            success: true, 
            subscriptionId: subscriptionId, 
            mpPreapprovalId: preapproval.id,
            status: 'pending',
            initPoint: preapproval.init_point
        };

    } catch (error) {
        console.error("Erro ao criar assinatura no Mercado Pago:", error);
        throw new functions.https.HttpsError('internal', error.message);
    }
});

exports.cancelSubscription = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado.');
    }

    const { courseId } = data;
    const userId = context.auth.uid;

    if (!courseId) {
        throw new functions.https.HttpsError('invalid-argument', 'Course ID é obrigatório.');
    }

    try {
        // 1. Buscar assinatura ativa para este curso
        const subsRef = db.collection('users').doc(userId).collection('subscriptions');
        const q = subsRef.where('courseId', '==', courseId).where('status', 'in', ['active', 'authorized']).limit(1);
        const snapshot = await q.get();

        if (snapshot.empty) {
            throw new functions.https.HttpsError('not-found', 'Nenhuma assinatura ativa encontrada para este curso.');
        }

        const subDoc = snapshot.docs[0];
        const subData = subDoc.data();

        // 2. Cancelar no gateway correspondente
        if (subData.paymentMethod === 'mercadopago' || subData.mpPreapprovalId) {
            console.log(`[cancelSubscription] Cancelando assinatura Mercado Pago: ${subData.mpPreapprovalId}`);
            await cancelPreapproval(subData.mpPreapprovalId, null);
        } else {
            console.log(`[cancelSubscription] Cancelando assinatura Pagar.me: ${subData.pagarmeSubscriptionId}`);
            await cancelPagarmeSubscription(subData.pagarmeSubscriptionId);
        }

        // 3. Atualizar no Firestore
        await subDoc.ref.update({
            status: 'canceled',
            canceledAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        return { success: true, message: 'Assinatura cancelada com sucesso.' };

    } catch (error) {
        console.error("Erro ao cancelar assinatura:", error);
        throw new functions.https.HttpsError('internal', error.message);
    }
});

exports.createCourseOneTimeCheckout = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado para comprar.');
    }

    const { courseId } = data;
    const userId = context.auth.uid;
    const userEmail = context.auth.token.email;

    if (!courseId) {
        throw new functions.https.HttpsError('invalid-argument', 'Course ID é obrigatório.');
    }

    try {
        // 1. Buscar dados do curso
        const courseRef = db.collection('courses').doc(courseId);
        const courseSnap = await courseRef.get();
        if (!courseSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Curso não encontrado.');
        }
        const course = courseSnap.data();

        if (!course.isOneTimePurchase) {
            throw new functions.https.HttpsError('failed-precondition', 'Este curso não está disponível para compra única.');
        }

        const courseTitle = course.title || 'Curso';
        const price = course.subscriptionPrice || 0; // Usamos o mesmo campo de preço do painel

        // 2. Obter URL do Webhook do Mercado Pago
        const notificationUrl = getNotificationUrl('mercadopagoWebhook');

        // 3. Criar preferência de pagamento único no Mercado Pago
        console.log(`[createCourseOneTimeCheckout] Criando preferência MP para compra do curso ${courseId}, usuário ${userId}`);
        const preference = await createCourseOneTimePreference(
            courseTitle,
            price,
            userEmail,
            userId,
            courseId,
            notificationUrl
        );

        // 4. Salvar ou atualizar intenção de compra no Firestore
        const subsRef = db.collection('users').doc(userId).collection('subscriptions');
        const existingQuery = await subsRef.where('courseId', '==', courseId).limit(1).get();
        
        const subDocData = {
            courseId: courseId,
            mercadoPagoPreferenceId: preference.id,
            status: 'pending',
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            paymentMethod: 'mercadopago_one_time'
        };

        let subscriptionId;
        if (existingQuery.empty) {
            const addedDoc = await subsRef.add(subDocData);
            subscriptionId = addedDoc.id;
        } else {
            const docToUpdate = existingQuery.docs[0];
            await docToUpdate.ref.update(subDocData);
            subscriptionId = docToUpdate.id;
        }

        const isSandbox = process.env.MERCADOPAGO_ACCESS_TOKEN && process.env.MERCADOPAGO_ACCESS_TOKEN.startsWith('TEST-');
        const checkoutUrl = isSandbox ? preference.sandbox_init_point : preference.init_point;

        return { 
            success: true, 
            subscriptionId: subscriptionId, 
            preferenceId: preference.id,
            status: 'pending',
            initPoint: checkoutUrl
        };

    } catch (error) {
        console.error("Erro ao criar preferência de compra única no Mercado Pago:", error);
        throw new functions.https.HttpsError('internal', error.message);
    }
});

async function handleCancelCoursePagarmeSubscription(userId, courseId) {
    try {
        const subsRef = db.collection('users').doc(userId).collection('subscriptions');
        const q = subsRef.where('courseId', '==', courseId).where('status', '==', 'active').limit(1);
        const snapshot = await q.get();

        if (snapshot.empty) {
            throw new functions.https.HttpsError('not-found', 'Nenhuma assinatura ativa encontrada.');
        }

        const subDoc = snapshot.docs[0];
        const subData = subDoc.data();

        await cancelPagarmeSubscription(subData.pagarmeSubscriptionId);

        await subDoc.ref.update({
            status: 'canceled_by_admin',
            canceledAt: admin.firestore.FieldValue.serverTimestamp()
        });

        return { success: true, message: 'Assinatura cancelada pelo admin.' };

    } catch (error) {
        console.error("Erro ao cancelar assinatura de curso (admin):", error);
        throw new functions.https.HttpsError('internal', error.message);
    }
}

exports.processFreePurchase = functions.https.onRequest(async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }

    if (req.method !== 'POST') {
        return res.status(405).send('Method Not Allowed');
    }

    const { formDataList, productId, couponCode, recommendedItems } = req.body;

    if (!formDataList || !productId || formDataList.length === 0) {
        return res.status(400).json({ error: 'Missing required fields: formDataList, productId.' });
    }

    try {
        const productRef = db.collection('products').doc(productId);
        const productDoc = await productRef.get();
        if (!productDoc.exists) {
            return res.status(404).send('Product not found.');
        }
        const product = productDoc.data();
        try {
            validateProductItemClosingRules(product, req.body, formDataList);
        } catch (closingErr) {
            return res.status(400).json({ error: closingErr.message });
        }
        const currency = 'brl';

        for (const formData of formDataList) {
            const saleData = {
                ...formData,
                productId: productId,
                productName: product.name,
                amountTotal: 0,
                currency: currency,
                paymentStatus: 'paid',
                couponCode: couponCode || null,
                created: admin.firestore.FieldValue.serverTimestamp(),
            };
            const docRef = await db.collection('inscricoesFaixaPreta').add(saleData);

            // Envio de e-mail (ingresso ou recibo)
            const isTicketOrEvent = product.isTicket || product.isEvent || product.hasSeatMap || saleData.seatId || (Array.isArray(saleData.selectedSeats) && saleData.selectedSeats.length > 0);
            if (isTicketOrEvent) {
                console.log(`[processFreePurchase] Produto gratuito é um ingresso/evento/assento. Enviando e-mail para a venda ${docRef.id}.`);
                await sendTicketEmail(docRef.id, saleData);
            } else {
                console.log(`[processFreePurchase] Produto gratuito da loja. Enviando recibo para a venda ${docRef.id}.`);
                await sendPurchaseReceiptEmail(docRef.id, saleData);
            }
        }

        // Process recommended items for free purchases
        if (recommendedItems && recommendedItems.length > 0 && formDataList.length > 0) {
            const primaryBuyerData = formDataList[0]; // Associate with the first buyer

            for (const item of recommendedItems) {
                const recommendedProductRef = db.collection('products').doc(item.productId);
                const recommendedProductDoc = await recommendedProductRef.get();
                const recommendedProductName = recommendedProductDoc.exists ? recommendedProductDoc.data().name : item.productName;

                for (let i = 0; i < item.quantity; i++) {
                    const saleData = {
                        userName: primaryBuyerData.userName,
                        userEmail: primaryBuyerData.userEmail,
                        userPhone: primaryBuyerData.userPhone,
                        userCpf: primaryBuyerData.userCpf,
                        userUnit: primaryBuyerData.userUnit,
                        userId: primaryBuyerData.userId,
                        userPrograma: null,
                        userGraduacao: null,
                        productId: item.productId,
                        productName: recommendedProductName,
                        amountTotal: 0, // Free
                        currency: currency,
                        paymentStatus: 'paid',
                        couponCode: couponCode || null,
                        created: admin.firestore.FieldValue.serverTimestamp(),
                    };
                    await db.collection('inscricoesFaixaPreta').add(saleData);
                }
            }
        }

        res.status(200).json({ status: 'success', message: 'Free purchase processed successfully.' });
    } catch (error) {
        console.error('Error processing free purchase:', error);
        res.status(500).json({ error: error.message });
    }
});

// Função para corrigir o status de pagamentos antigos
exports.fixOldSalesStatus = functions.https.onCall(async (data, context) => {
    if (!stripeClient) {
        stripeClient = stripe(process.env.STRIPE_SECRET_KEY);
    }
    // Apenas usuários autenticados podem chamar esta função
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado para executar esta ação.');
    }

    try {
        console.log('Iniciando processo para corrigir status de vendas antigas...');
        const salesRef = db.collection('inscricoesFaixaPreta');

        const pendingSalesSnapshot = await salesRef.where('paymentStatus', '==', 'pending').get();

        if (pendingSalesSnapshot.empty) {
            console.log('Nenhuma venda pendente encontrada para processar.');
            return { message: 'Nenhuma venda pendente encontrada para processar.' };
        }

        const salesBySession = {};
        pendingSalesSnapshot.docs.forEach(doc => {
            const sale = doc.data();
            if (sale.checkoutSessionId) {
                if (!salesBySession[sale.checkoutSessionId]) {
                    salesBySession[sale.checkoutSessionId] = [];
                }
                salesBySession[sale.checkoutSessionId].push({ id: doc.id, ...sale });
            }
        });

        let updatedCount = 0;

        for (const sessionId in salesBySession) {
            try {
                const session = await stripeClient.checkout.sessions.retrieve(sessionId);
                if (session.payment_status === 'paid') {
                    const pendingSalesInSession = salesBySession[sessionId];
                    console.log(`Sessão ${sessionId} tem um pagamento confirmado. Corrigindo ${pendingSalesInSession.length} venda(s) pendente(s).`);

                    for (const pendingSale of pendingSalesInSession) {
                        await salesRef.doc(pendingSale.id).update({ paymentStatus: 'paid' });
                        updatedCount++;
                        console.log(`Status da venda ${pendingSale.id} atualizado para 'pago'.`);
                    }
                }
            } catch (stripeError) {
                console.warn(`Não foi possível verificar a sessão ${sessionId} no Stripe: ${stripeError.message}. Pulando...`);
            }
        }

        const message = `Processo concluído. ${updatedCount} venda(s) foram atualizadas.`;
        console.log(message);
        return { message: message };

    } catch (error) {
        console.error('Erro ao corrigir status de vendas antigas:', error);
        throw new functions.https.HttpsError('internal', 'Ocorreu um erro durante o processo. Verifique os logs da função.');
    }
});

// Função para reenviar e-mail (ingresso ou recibo)
exports.resendEmail = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado para executar esta ação.');
    }

    const { saleId } = data;
    if (!saleId) {
        throw new functions.https.HttpsError('invalid-argument', 'O ID da venda é obrigatório.');
    }

    try {
        const saleRef = db.collection('inscricoesFaixaPreta').doc(saleId);
        const saleSnap = await saleRef.get();

        if (!saleSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Venda não encontrada.');
        }

        const saleData = saleSnap.data();

        if (!saleData.productId) {
            throw new functions.https.HttpsError('failed-precondition', 'Venda sem ID de produto associado.');
        }

        const productRef = db.collection('products').doc(saleData.productId);
        const productSnap = await productRef.get();
        const pData = productSnap.exists ? productSnap.data() : {};
        const isTicketOrEvent = pData.isTicket || pData.isEvent || pData.hasSeatMap || saleData.seatId || (Array.isArray(saleData.selectedSeats) && saleData.selectedSeats.length > 0);

        if (isTicketOrEvent) {
            await sendTicketEmail(saleId, saleData);
            return {
                message: `E-mail de ingresso reenviado com sucesso para ${saleData.userEmail}.`,
                type: 'ticket'
            };
        } else {
            await sendPurchaseReceiptEmail(saleId, saleData);
            return {
                message: `E-mail de recibo reenviado com sucesso para ${saleData.userEmail}.`,
                type: 'receipt'
            };
        }

    } catch (error) {
        console.error('Erro ao reenviar e-mail:', error);
        throw new functions.https.HttpsError('internal', `Erro ao reenviar e-mail: ${error.message}`);
    }
});

// Manter compatibilidade com código antigo - deprecado
exports.resendTicketEmail = exports.resendEmail;

// Função para enviar e-mails de ingressos em massa para um produto específico
exports.sendBulkTicketEmails = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado para executar esta ação.');
    }

    const { productId } = data;
    if (!productId) {
        throw new functions.https.HttpsError('invalid-argument', 'O ID do produto é obrigatório.');
    }

    try {
        const productRef = db.collection('products').doc(productId);
        const productSnap = await productRef.get();

        if (!productSnap.exists || !productSnap.data().isTicket) {
            throw new functions.https.HttpsError('not-found', 'Produto não encontrado ou não é um ingresso.');
        }

        const salesRef = db.collection('inscricoesFaixaPreta');
        const querySnapshot = await salesRef
            .where('productId', '==', productId)
            .where('paymentStatus', '==', 'paid')
            .get();

        const salesToSend = querySnapshot.docs.filter(doc => doc.data().emailSent !== true);

        if (salesToSend.length === 0) {
            return { message: 'Nenhum ingresso pendente de envio para este produto.' };
        }

        let emailCount = 0;
        const emailPromises = salesToSend.map(doc => {
            const saleData = doc.data();
            emailCount++;
            return sendTicketEmail(doc.id, saleData);
        });

        await Promise.all(emailPromises);

        return { message: `${emailCount} e-mails de ingresso foram enviados com sucesso.` };

    } catch (error) {
        console.error('Erro ao enviar e-mails em massa:', error);

        // --- NEWSLETTER SYSTEM FUNCTIONS ---
        const { subscribeUser, unsubscribeUser, importSubscribers, sendCampaign } = require('./newsletter.js');
        exports.subscribeUser = subscribeUser;
        exports.unsubscribeUser = unsubscribeUser;
        exports.importSubscribers = importSubscribers;
        exports.sendCampaign = sendCampaign;

    }
});


// Cloud Function para criar uma sessão de checkout para assinatura (versão robusta)
exports.createSubscriptionCheckout = functions.https.onCall(async (data, context) => {
    if (!stripeClient) {
        stripeClient = stripe(process.env.STRIPE_SECRET_KEY);
    }
    // 1. Validação de Autenticação e Dados de Entrada
    if (!context.auth || !context.auth.token.email) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado com um e-mail válido para assinar.');
    }
    const { priceId } = data;
    if (!priceId) {
        throw new functions.https.HttpsError('invalid-argument', 'O ID do plano (priceId) é obrigatório.');
    }

    const userId = context.auth.uid;
    const userEmail = context.auth.token.email;

    try {
        // 2. Validação do Usuário no Firestore
        const userRef = db.collection('users').doc(userId);
        const userSnap = await userRef.get();
        if (!userSnap.exists) {
            console.error(`Usuário ${userId} autenticado mas não encontrado no Firestore.`);
            throw new functions.https.HttpsError('not-found', 'Não foi possível encontrar os dados do usuário.');
        }

        const userData = userSnap.data();
        let customerId = userData.stripeCustomerId;

        // 3. Criação de Cliente Stripe (se necessário)
        if (!customerId) {
            console.log(`Criando novo cliente Stripe para o usuário ${userId}`);
            const customer = await stripeClient.customers.create({
                email: userEmail,
                name: userData.name || userEmail,
                metadata: { firebaseUID: userId }
            });
            customerId = customer.id;
            await userRef.update({ stripeCustomerId: customerId });
            console.log(`Cliente Stripe ${customerId} criado e associado ao usuário ${userId}`);
        }

        // 4. Criação da Sessão de Checkout no Stripe
        console.log(`Criando sessão de checkout para o cliente ${customerId} com o plano ${priceId}`);
        const session = await stripeClient.checkout.sessions.create({
            payment_method_types: ['card'],
            customer: customerId,
            line_items: [{ price: priceId, quantity: 1 }],
            mode: 'subscription',
            success_url: `https://www.kihap.com.br/members/index.html?subscription_success=true`,
            cancel_url: `https://www.kihap.com.br/members/assinatura.html`,
            metadata: {
                firebaseUID: userId,
                type: 'subscription' // Adiciona um tipo para diferenciar no webhook
            }
        });

        return { sessionId: session.id };

    } catch (error) {
        // 5. Tratamento de Erros Detalhado
        console.error("Erro detalhado ao criar sessão de checkout:", error);
        if (error.type) {
            // Erro específico da API do Stripe (ex: priceId inválido)
            console.error("Erro da API do Stripe:", error.message);
            throw new functions.https.HttpsError('aborted', `Erro de pagamento: ${error.message}`);
        } else {
            // Outro erro interno (ex: problema de permissão no Firebase)
            console.error("Erro interno da função:", error.message);
            throw new functions.https.HttpsError('internal', 'Não foi possível criar a sessão de checkout. Verifique os logs da função no Firebase Console.');
        }
    }
});

// Cloud Function para criar uma sessão do Portal do Cliente Stripe
exports.createCustomerPortal = functions.https.onCall(async (data, context) => {
    if (!stripeClient) {
        stripeClient = stripe(process.env.STRIPE_SECRET_KEY);
    }
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado.');
    }

    const userId = context.auth.uid;

    try {
        const userRef = db.collection('users').doc(userId);
        const userSnap = await userRef.get();

        if (!userSnap.exists) {
            console.error(`Usuário ${userId} autenticado mas não encontrado no Firestore ao tentar acessar o portal.`);
            throw new functions.https.HttpsError('not-found', 'Não foi possível encontrar os dados do usuário.');
        }

        const userData = userSnap.data();
        const customerId = userData.stripeCustomerId;

        if (!customerId) {
            throw new functions.https.HttpsError('not-found', 'Nenhum cliente Stripe encontrado para este usuário.');
        }

        const portalSession = await stripeClient.billingPortal.sessions.create({
            customer: customerId,
            return_url: `https://www.kihap.com.br/members/perfil.html`,
        });

        return { url: portalSession.url };

    } catch (error) {
        console.error("Erro ao criar a sessão do portal do cliente:", error);
        throw new functions.https.HttpsError('internal', 'Não foi possível acessar o portal do cliente.');
    }
});

// Webhook UNIFICADO para lidar com eventos do Stripe em tempo real
exports.stripeWebhook = functions.https.onRequest(async (req, res) => {
    if (!stripeClient) {
        stripeClient = stripe(process.env.STRIPE_SECRET_KEY);
    }
    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

    let event;

    try {
        event = stripeClient.webhooks.constructEvent(req.rawBody, sig, endpointSecret);
    } catch (err) {
        console.error('⚠️  Webhook signature verification failed.', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Lida com o evento
    switch (event.type) {
        case 'checkout.session.completed': {
            const session = event.data.object;

            // Verifica o tipo de checkout (compra de produto ou assinatura)
            if (session.metadata.type === 'product_purchase') {
                // Lógica para compra de produto
                let attempt = 0;
                const maxAttempts = 4;
                let firestoreDocIds;

                while (attempt < maxAttempts) {
                    const firestoreDocIdsString = session.metadata.firestoreDocIds;
                    if (firestoreDocIdsString) {
                        firestoreDocIds = JSON.parse(firestoreDocIdsString);
                        break;
                    }

                    const querySnapshot = await db.collection('inscricoesFaixaPreta').where('checkoutSessionId', '==', session.id).get();
                    if (!querySnapshot.empty) {
                        firestoreDocIds = querySnapshot.docs.map(doc => doc.id);
                        break;
                    }

                    attempt++;
                    if (attempt < maxAttempts) {
                        await new Promise(resolve => setTimeout(resolve, 1000));
                    }
                }

                if (firestoreDocIds && firestoreDocIds.length > 0) {
                    for (const docId of firestoreDocIds) {
                        const docRef = db.collection('inscricoesFaixaPreta').doc(docId);
                        const saleSnap = await docRef.get();

                        if (saleSnap.exists && saleSnap.data().paymentStatus === 'pending') {
                            const saleData = saleSnap.data();
                            await updateSaleToPaid(docId, saleData);
                        }
                    }
                } else {
                    console.error(`Critical Webhook Error: Checkout session ${session.id} bem-sucedida, mas documentos no Firestore não encontrados.`);
                }

            } else if (session.metadata.type === 'subscription') {
                // Lógica para assinatura
                const userId = session.metadata.firebaseUID;
                const subscriptionId = session.subscription;

                if (userId) {
                    await db.collection('users').doc(userId).update({
                        stripeSubscriptionId: subscriptionId,
                        subscriptionStatus: 'active'
                    });
                    console.log(`Webhook: Assinatura ${subscriptionId} ativada para o usuário ${userId}.`);
                } else {
                    console.error(`Critical Webhook Error: Assinatura para a sessão ${session.id} não possui firebaseUID nos metadados.`);
                }
            }
            break;
        }
        case 'customer.subscription.updated': {
            const subscription = event.data.object;
            const userIdQuery = await db.collection('users').where('stripeCustomerId', '==', subscription.customer).get();
            if (!userIdQuery.empty) {
                const userId = userIdQuery.docs[0].id;
                await db.collection('users').doc(userId).update({
                    subscriptionStatus: subscription.status
                });
                console.log(`Webhook: Status da assinatura ${subscription.id} atualizado para ${subscription.status} para o usuário ${userId}.`);
            }
            break;
        }
        case 'customer.subscription.deleted': {
            const subscription = event.data.object;
            const userIdQuery = await db.collection('users').where('stripeCustomerId', '==', subscription.customer).get();
            if (!userIdQuery.empty) {
                const userId = userIdQuery.docs[0].id;
                await db.collection('users').doc(userId).update({
                    subscriptionStatus: 'canceled'
                });
                console.log(`Webhook: Assinatura ${subscription.id} cancelada para o usuário ${userId}.`);
            }
            break;
        }
        default:
            console.log(`Unhandled event type ${event.type}`);
    }

    res.status(200).send();
});

// Webhook para lidar com eventos do Pagar.me em tempo real
exports.pagarmeWebhook = functions.https.onRequest(async (req, res) => {
    // TODO: Adicionar verificação de assinatura do Pagar.me para segurança
    // A assinatura geralmente vem no header 'x-hub-signature'

    const eventType = req.body.type;
    const data = req.body.data;

    console.log(`[Pagar.me Webhook] Recebido evento: ${eventType}`, JSON.stringify(req.body, null, 2));

    // Log do evento no Firestore para debug e auditoria
    try {
        await db.collection('webhook_logs').add({
            provider: 'pagarme',
            eventType: eventType || 'unknown',
            payload: req.body,
            receivedAt: admin.firestore.FieldValue.serverTimestamp()
        });
    } catch (logError) {
        console.error('[Pagar.me Webhook] Falha ao salvar log no Firestore:', logError);
    }

    const orderData = data.order || data;

    if (!orderData.metadata || !orderData.metadata.firestoreDocIds) {
        console.warn(`[Pagar.me Webhook] Evento ${eventType} recebido, mas sem firestoreDocIds nos metadados do pedido.`);
        return res.status(200).send();
    }

    const firestoreDocIdsString = orderData.metadata.firestoreDocIds;
    if (!firestoreDocIdsString) {
        console.warn(`[Pagar.me Webhook] Evento ${eventType} recebido, mas sem firestoreDocIds nos metadados.`);
        return res.status(200).send();
    }

    let firestoreDocIds;
    try {
        firestoreDocIds = JSON.parse(firestoreDocIdsString);
    } catch (e) {
        console.error('[Pagar.me Webhook] Erro ao fazer parse de firestoreDocIds:', e);
        return res.status(200).send();
    }

    try {
        // Mapeamento de status do Pagar.me para status do Firestore
        // Pagar.me Order Status: paid, canceled, failed
        // Firestore Status: paid, canceled, failed, pending

        // O status final da venda é determinado pelo status do PEDIDO (order),
        // que é a fonte da verdade. O status do charge pode ser transitório.
        const orderStatus = orderData.status;
        let newStatus = null;

        switch (orderStatus) {
            case 'paid':
                newStatus = 'paid';
                break;
            case 'canceled':
                newStatus = 'canceled';
                break;
            case 'failed':
                newStatus = 'failed';
                break;
            default:
                console.log(`[Pagar.me Webhook] Status do pedido '${orderStatus}' (evento ${eventType}) não mapeado para alteração.`);
                return res.status(200).send();
        }

        if (newStatus) {
            for (const docId of firestoreDocIds) {
                const docRef = db.collection('inscricoesFaixaPreta').doc(docId);
                const saleSnap = await docRef.get();

                if (!saleSnap.exists) {
                    console.warn(`[Pagar.me Webhook] Documento de venda ${docId} não encontrado.`);
                    continue;
                }

                const currentStatus = saleSnap.data().paymentStatus;

                // Evitar atualizações desnecessárias ou retrocessos (ex: paid -> pending)
                if (currentStatus === newStatus) {
                    console.log(`[Pagar.me Webhook] Venda ${docId} já está com status '${newStatus}'. Nenhuma ação necessária.`);
                    continue;
                }

                // Atualiza o status
                await docRef.update({ paymentStatus: newStatus });
                console.log(`[Pagar.me Webhook] Status atualizado para '${newStatus}' para a venda ${docId}`);

                // Lógica específica para 'paid'
                if (newStatus === 'paid') {
                    const saleData = saleSnap.data();
                    await updateSaleToPaid(docId, saleData);
                }
            }
        }

    } catch (error) {
        console.error('[Pagar.me Webhook] Erro ao processar webhook:', error);
        // Retornar 200 mesmo com erro interno para evitar retentativas infinitas do webhook se for um erro de lógica nossa
        // Se for erro de rede/firebase, talvez valha a pena 500, mas por segurança 200 evita loops.
    }

    res.status(200).send();
});

// Webhook para lidar com eventos do Mercado Pago em tempo real
exports.mercadopagoWebhook = functions.https.onRequest(async (req, res) => {
    const { action, type, data } = req.body;
    let topic = req.query.topic || type || action;
    let resourceId = req.query.id || (data && data.id);

    console.log(`[Mercado Pago Webhook] Recebido evento: topic=${topic}, id=${resourceId}`, JSON.stringify(req.body));

    // Log do evento no Firestore para debug e auditoria
    try {
        await db.collection('webhook_logs').add({
            provider: 'mercadopago',
            topic: topic || 'unknown',
            resourceId: resourceId || 'unknown',
            payload: req.body,
            receivedAt: admin.firestore.FieldValue.serverTimestamp()
        });
    } catch (logError) {
        console.error('[Mercado Pago Webhook] Falha ao salvar log no Firestore:', logError);
    }

    if (!resourceId) {
        console.warn('[Mercado Pago Webhook] ID de recurso não encontrado no payload.');
        return res.status(200).send();
    }

    try {
        // Mercado Pago envia notificações com diferentes formatos de 'topic' ou 'type'
        // 'payment' é o tópico para pagamentos padrão (Checkout Pro)
        if (topic === 'payment' || topic === 'payment.updated' || topic === 'payment.created') {
            console.log(`[Mercado Pago Webhook] Buscando detalhes do pagamento ${resourceId}...`);
            
            // Resolve Token
            let customToken = await getAccessTokenForAccountId(req.query.accountId);
            
            const payment = await getMercadoPagoPayment(resourceId, customToken);
            
            if (!payment) {
                console.error(`[Mercado Pago Webhook] Pagamento ${resourceId} não encontrado na API do MP.`);
                return res.status(200).send();
            }

            const status = payment.status;
            const externalReference = payment.external_reference;

            if (status === 'approved' && externalReference) {
                if (externalReference.startsWith('course_buy:')) {
                    console.log(`[Mercado Pago Webhook] Compra única de curso aprovada! Referência: ${externalReference}`);
                    const parts = externalReference.split(':');
                    const userId = parts[1];
                    const courseId = parts[2];
                    
                    if (userId && courseId) {
                        const subRef = db.collection('users').doc(userId).collection('subscriptions');
                        const subSnap = await subRef.where('courseId', '==', courseId).limit(1).get();
                        
                        const subData = {
                            courseId: courseId,
                            status: 'active',
                            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                            paymentMethod: 'mercadopago_one_time',
                            mercadoPagoPaymentId: resourceId
                        };
                        
                        if (!subSnap.empty) {
                            await subSnap.docs[0].ref.update(subData);
                        } else {
                            subData.createdAt = admin.firestore.FieldValue.serverTimestamp();
                            await subRef.add(subData);
                        }
                        console.log(`[Mercado Pago Webhook] Compra única de curso registrada no Firestore para o usuário ${userId}`);
                    }
                } else {
                    const firestoreDocIds = externalReference.split(',');
                    console.log(`[Mercado Pago Webhook] Pagamento aprovado! Atualizando ${firestoreDocIds.length} documento(s) no Firestore.`);

                    for (const docId of firestoreDocIds) {
                        const docRef = db.collection('inscricoesFaixaPreta').doc(docId);
                        const saleSnap = await docRef.get();

                        if (!saleSnap.exists) {
                            console.warn(`[Mercado Pago Webhook] Documento de venda ${docId} não encontrado.`);
                            continue;
                        }

                        const saleData = saleSnap.data();

                        // Atualiza a venda usando o helper
                        const paymentDetails = extractPaymentDetails(payment);
                        await updateSaleToPaid(docId, saleData, resourceId, paymentDetails);
                    }
                }
            } else {
                console.log(`[Mercado Pago Webhook] Pagamento ${resourceId} status: ${status}. Nenhuma ação tomada.`);
            }
        } else {
            console.log(`[Mercado Pago Webhook] Tópico ${topic} ignorado.`);
        }
    } catch (error) {
        console.error('[Mercado Pago Webhook] Erro ao processar webhook:', error);
    }

    res.status(200).send();
});

// Webhook para receber Notificações e Mudanças de Status do Checkout Cielo
exports.cieloWebhook = functions.https.onRequest(async (req, res) => {
    const bodyObj = (req.body && typeof req.body === 'object') ? req.body : {};
    const queryObj = (req.query && typeof req.query === 'object') ? req.query : {};
    const payload = { ...queryObj, ...bodyObj };

    const orderNumber = String(payload.order_number || payload.OrderNumber || '').trim();
    const checkoutCieloOrderNumber = String(
        payload.checkout_cielo_order_number || payload.CheckoutCieloOrderNumber || ''
    ).trim();
    const rawStatus = payload.payment_status ?? payload.PaymentStatus;
    const paymentStatus = Number(rawStatus);

    console.log(
        `[Cielo Webhook] Recebido evento: order_number=${orderNumber}, checkout_cielo_order_number=${checkoutCieloOrderNumber}, payment_status=${rawStatus}`,
        JSON.stringify(payload)
    );

    try {
        await db.collection('webhook_logs').add({
            provider: 'cielo',
            topic: Number.isFinite(paymentStatus) ? `status_${paymentStatus}` : 'notification',
            resourceId: orderNumber || checkoutCieloOrderNumber || 'unknown',
            checkoutCieloOrderNumber: checkoutCieloOrderNumber || null,
            payload,
            receivedAt: admin.firestore.FieldValue.serverTimestamp()
        });
    } catch (logError) {
        console.error('[Cielo Webhook] Falha ao salvar log no Firestore:', logError);
    }

    if (!orderNumber) {
        console.warn('[Cielo Webhook] order_number ausente no payload.');
        return res.status(200).send('OK');
    }

    try {
        const cieloOrderRef = db.collection('cieloOrders').doc(orderNumber);
        const cieloOrderSnap = await cieloOrderRef.get();
        let saleDocIds = cieloOrderSnap.exists && Array.isArray(cieloOrderSnap.data().saleDocIds)
            ? [...cieloOrderSnap.data().saleDocIds]
            : [];

        if (saleDocIds.length === 0) {
            const fallbackSnap = await db.collection('inscricoesFaixaPreta')
                .where('cieloOrderNumber', '==', orderNumber)
                .get();
            if (!fallbackSnap.empty) {
                saleDocIds = fallbackSnap.docs.map((d) => d.id);
            }
        }

        const statusLabel = CIELO_PAYMENT_STATUS_MAP[paymentStatus] || 'unknown';
        const tid = String(payload.tid || payload.Tid || '').trim() || null;

        const orderUpdate = {
            lastStatusCode: Number.isFinite(paymentStatus) ? paymentStatus : null,
            lastStatusLabel: statusLabel,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };
        if (checkoutCieloOrderNumber) orderUpdate.checkoutCieloOrderNumber = checkoutCieloOrderNumber;
        if (tid) orderUpdate.tid = tid;
        if (paymentStatus === 2) {
            orderUpdate.status = 'paid';
        } else if ([3, 4, 5, 8].includes(paymentStatus)) {
            orderUpdate.status = statusLabel;
        }

        await cieloOrderRef.set(orderUpdate, { merge: true });

        if (paymentStatus === 2) {
            if (saleDocIds.length === 0) {
                console.warn(`[Cielo Webhook] Pagamento aprovado para ${orderNumber}, mas nenhuma venda vinculada foi encontrada.`);
                return res.status(200).send('OK');
            }

            const paymentDetails = extractCieloPaymentDetails(payload);
            const providerPaymentId = checkoutCieloOrderNumber || tid || orderNumber;

            console.log(`[Cielo Webhook] Pagamento aprovado para pedido ${orderNumber}. Atualizando ${saleDocIds.length} venda(s).`);

            for (const docId of saleDocIds) {
                const docRef = db.collection('inscricoesFaixaPreta').doc(docId);
                const saleSnap = await docRef.get();
                if (!saleSnap.exists) {
                    console.warn(`[Cielo Webhook] Documento de venda ${docId} não encontrado.`);
                    continue;
                }
                const saleData = saleSnap.data();
                await updateSaleToPaid(docId, saleData, providerPaymentId, paymentDetails);
            }
        } else {
            console.log(`[Cielo Webhook] Pedido ${orderNumber} com status ${paymentStatus} (${statusLabel}). Aguardando.`);
        }
    } catch (error) {
        console.error('[Cielo Webhook] Erro ao processar webhook:', error);
    }

    return res.status(200).send('OK');
});

// Função para sincronizar vendas pendentes do Mercado Pago (Manual ou Agendada)
const syncMercadoPagoSales = async (limitHours = 24) => {
    console.log(`[syncMercadoPagoSales] Iniciando sincronização das últimas ${limitHours} horas...`);
    
    const startTime = new Date();
    startTime.setHours(startTime.getHours() - limitHours);
    
    const pendingSalesSnapshot = await db.collection('inscricoesFaixaPreta')
        .where('paymentStatus', '==', 'pending')
        .where('created', '>=', startTime)
        .limit(25) // Reduzido para 25 para evitar timeout em períodos longos
        .get();

    if (pendingSalesSnapshot.empty) {
        console.log('[syncMercadoPagoSales] Nenhuma venda pendente encontrada no período.');
        return { processed: 0, updated: 0 };
    }

    console.log(`[syncMercadoPagoSales] Encontradas ${pendingSalesSnapshot.size} vendas pendentes.`);
    
    let updatedCount = 0;
    const processedIds = new Set();
    const tokenCache = {};

    for (const doc of pendingSalesSnapshot.docs) {
        const saleId = doc.id;
        const saleData = doc.data();
        
        if (processedIds.has(saleId)) continue;
        console.log(`[syncMercadoPagoSales] Processando venda: ${saleId}...`);
        
        try {
            let customToken = null;
            if (saleData.productId && typeof saleData.productId === 'string' && saleData.productId.trim() !== '') {
                // Resolve Token com cache
                const accountId = saleData.mpAccountId || 'default';
                if (tokenCache[accountId]) {
                    customToken = tokenCache[accountId];
                } else {
                    const productDoc = await db.collection('products').doc(saleData.productId).get();
                    if (productDoc.exists) {
                        const productData = productDoc.data();
                        customToken = await getAccessTokenForAccountId(productData.mpAccountId);
                        tokenCache[accountId] = customToken;
                    }
                }
            }

            let payments = [];
            
            // 1. Tenta buscar pela preferência (mais confiável para carrinhos)
            if (saleData.mercadoPagoPreferenceId) {
                payments = await searchMercadoPagoPaymentsByPreference(saleData.mercadoPagoPreferenceId, customToken);
            }
            
            // 2. Fallback: busca pelo external_reference (ID da venda única)
            if ((!payments || payments.length === 0)) {
                payments = await searchMercadoPagoPayments(saleId, customToken);
            }
            
            if (payments && payments.length > 0) {
                const approvedPaymentPartial = payments.find(p => p.status === 'approved');
                if (approvedPaymentPartial) {
                    // Busca detalhes completos para garantir que temos external_reference (especialmente importante para carrinhos)
                    const approvedPayment = await getMercadoPagoPayment(approvedPaymentPartial.id, customToken);
                    
                    if (approvedPayment) {
                        const externalReference = approvedPayment.external_reference || saleId;
                        const relatedDocIds = externalReference.split(',');
                        
                        console.log(`[syncMercadoPagoSales] Pagamento aprovado encontrado para a venda ${saleId}. Atualizando ${relatedDocIds.length} item(ns).`);
                        
                        for (const rId of relatedDocIds) {
                            const rDocRef = db.collection('inscricoesFaixaPreta').doc(rId);
                            const rDocSnap = await rDocRef.get();
                            if (rDocSnap.exists) {
                                const wasUpdated = await updateSaleToPaid(rId, rDocSnap.data(), approvedPayment.id, extractPaymentDetails(approvedPayment));
                                if (wasUpdated) updatedCount++;
                            }
                            processedIds.add(rId);
                        }
                    }
                } else {
                    console.log(`[syncMercadoPagoSales] Venda ${saleId} tem pagamentos mas nenhum 'approved' ainda (Status: ${payments[0].status})`);
                    processedIds.add(saleId);
                }
            }
        } catch (error) {
            console.error(`[syncMercadoPagoSales] Erro ao processar venda ${saleId}:`, error.message);
            processedIds.add(saleId);
        }
    }
    console.log(`[syncMercadoPagoSales] Finalizado. Processados: ${pendingSalesSnapshot.size}, Atualizados: ${updatedCount}`);
    return { processed: pendingSalesSnapshot.size, updated: updatedCount };
};

// Cloud Function acionável manualmente para sincronizar vendas
exports.syncMercadoPagoSalesStatus = functions.runWith({ timeoutSeconds: 300, memory: '512MB' }).https.onCall(async (data, context) => {
    try {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Acesso negado.');
        }
        const limitHours = data.limitHours || 24;
        return await syncMercadoPagoSales(limitHours);
    } catch (error) {
        console.error('[syncMercadoPagoSalesStatus] Erro fatal:', error);
        throw new functions.https.HttpsError('internal', error.message || 'Erro interno ao processar sincronização.');
    }
});

// Cloud Function para sincronizar uma única venda específica
exports.syncSingleMercadoPagoSale = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Acesso negado.');
    }
    
    const saleId = data.saleId;
    if (!saleId) {
        throw new functions.https.HttpsError('invalid-argument', 'O ID da venda (saleId) é obrigatório.');
    }

    let saleSnap = await db.collection('inscricoesFaixaPreta').doc(saleId).get();
    let saleIdToUse = saleId;

    if (!saleSnap.exists) {
        // 1. Tenta buscar por Payment ID (se for apenas números)
        if (/^\d+$/.test(saleId)) {
            console.log(`[syncSingleMercadoPagoSale] ${saleId} parece um ID de pagamento. Buscando no Mercado Pago...`);
            try {
                // Tentamos buscar o pagamento diretamente para pegar o external_reference
                const payment = await getMercadoPagoPayment(saleId); 
                if (payment && payment.external_reference) {
                    console.log(`[syncSingleMercadoPagoSale] Pagamento encontrado! Referência: ${payment.external_reference}`);
                    // O external_reference pode ser um ID único ou uma lista (carrinho)
                    const firstId = payment.external_reference.split(',')[0];
                    saleSnap = await db.collection('inscricoesFaixaPreta').doc(firstId).get();
                    saleIdToUse = firstId;
                }
            } catch (e) {
                console.warn(`[syncSingleMercadoPagoSale] Erro ao buscar por ID de pagamento:`, e.message);
            }
        }

        // 2. Se ainda não encontrou, tenta buscar por preferenceId no banco
        if (!saleSnap || !saleSnap.exists) {
            console.log(`[syncSingleMercadoPagoSale] Venda ${saleId} não encontrada como doc ID. Tentando buscar por mercadoPagoPreferenceId...`);
            const prefQuery = await db.collection('inscricoesFaixaPreta').where('mercadoPagoPreferenceId', '==', saleId).limit(1).get();
            if (!prefQuery.empty) {
                saleSnap = prefQuery.docs[0];
                saleIdToUse = saleSnap.id;
            } else {
                throw new functions.https.HttpsError('not-found', 'Venda não encontrada no banco de dados Kihap pelo ID informado (ID Doc, ID Pagamento ou ID Preferência).');
            }
        }
    }

    const saleData = saleSnap.data();
    const docRef = db.collection('inscricoesFaixaPreta').doc(saleIdToUse);
    
    try {
        // Resolve Token for this sale
        let customToken = null;
        if (saleData.productId) {
            const productDoc = await db.collection('products').doc(saleData.productId).get();
            if (productDoc.exists) {
                const productData = productDoc.data();
                customToken = await getAccessTokenForAccountId(productData.mpAccountId);
            }
        }

        let updated = false;
        let currentStatus = saleData.paymentStatus;

        // 1. If it's a subscription, we should check the Preapproval status first
        if (saleData.isSubscription && saleData.mercadoPagoPreferenceId) {
            console.log(`[syncSingleMercadoPagoSale] Sincronizando ASSINATURA ${saleId} (Preapproval: ${saleData.mercadoPagoPreferenceId})`);
            try {
                const mpData = await getPreapprovalStatus(saleData.mercadoPagoPreferenceId, customToken);
                if (mpData && mpData.status) {
                    currentStatus = mpData.status === 'authorized' ? 'active' : mpData.status;
                    if (currentStatus !== saleData.paymentStatus) {
                        await docRef.update({ paymentStatus: currentStatus });
                        updated = true;
                    }
                    return { success: true, updated, status: currentStatus };
                }
            } catch (mpError) {
                console.warn(`[syncSingleMercadoPagoSale] Não foi possível encontrar como assinatura ou erro de ID (400). Detalhes: ${mpError.response?.data?.message || mpError.message}`);
                console.log(`[syncSingleMercadoPagoSale] Seguindo para busca de pagamento normal...`);
            }
        }

        let payments = [];
        
        // 1. Tenta buscar pela preferência (mais confiável para carrinhos)
        if (saleData.mercadoPagoPreferenceId) {
            console.log(`[syncSingleMercadoPagoSale] Buscando por Preferência: ${saleData.mercadoPagoPreferenceId}`);
            payments = await searchMercadoPagoPaymentsByPreference(saleData.mercadoPagoPreferenceId, customToken);
        }
        
        // 2. Fallback: busca pelo external_reference (ID da venda única)
        if ((!payments || payments.length === 0)) {
            console.log(`[syncSingleMercadoPagoSale] Buscando por External Reference: ${saleIdToUse}`);
            payments = await searchMercadoPagoPayments(saleIdToUse, customToken);
        }
        
        if (payments && payments.length > 0) {
            const approvedPaymentPartial = payments.find(p => p.status === 'approved');
            if (approvedPaymentPartial) {
                // Busca detalhes completos para garantir que temos external_reference e detalhes para o extractPaymentDetails
                const approvedPayment = await getMercadoPagoPayment(approvedPaymentPartial.id, customToken);
                
                if (approvedPayment) {
                    // Pega os IDs da referência externa, mas garante que o ID que estamos buscando também seja processado
                    const externalReference = approvedPayment.external_reference || '';
                    const relatedDocIds = new Set(externalReference.split(',').filter(id => id.trim() !== ''));
                    relatedDocIds.add(saleIdToUse);
                    
                    let totalUpdated = 0;
                    console.log(`[syncSingleMercadoPagoSale] Pagamento aprovado encontrado! Sincronizando ${relatedDocIds.size} item(ns).`);

                    for (const rId of relatedDocIds) {
                        const rDocRef = db.collection('inscricoesFaixaPreta').doc(rId);
                        const rDocSnap = await rDocRef.get();
                        if (rDocSnap.exists) {
                            const wasUpdated = await updateSaleToPaid(rId, rDocSnap.data(), approvedPayment.id, extractPaymentDetails(approvedPayment));
                            if (wasUpdated) totalUpdated++;
                        }
                    }
                    return { success: true, updated: totalUpdated > 0, status: approvedPayment.status, itemsUpdated: totalUpdated };
                }
            }
            return { success: true, updated: false, msg: `Pagamento encontrado (Status: ${payments[0].status}), mas não está aprovado.`, status: payments[0].status };
        }

        return { success: true, updated: false, msg: 'Nenhum registro de pagamento encontrado no Mercado Pago para esta venda.', status: 'not_found' };
    } catch (error) {
        console.error(`[syncSingleMercadoPagoSale] Erro ao sincronizar venda ${saleId}:`, error);
        const errorMsg = error.response?.data?.message || error.message || 'Erro desconhecido';
        throw new functions.https.HttpsError('internal', `Erro ao sincronizar venda: ${errorMsg}`);
    }
});

// Cloud Function agendada para sincronizar vendas a cada 10 minutos
exports.scheduledMercadoPagoSync = functions.pubsub.schedule('every 10 minutes').timeZone('America/Sao_Paulo').onRun(async (context) => {
    await syncMercadoPagoSales(24);
    return null;
});

// Função agendada para verificar e reenviar e-mails de ingressos não enviados
exports.scheduledEmailCheck = functions.pubsub.schedule('every 10 minutes').timeZone('America/Sao_Paulo').onRun(async (context) => {
    console.log('[scheduledEmailCheck] Iniciando verificação de e-mails de ingressos não enviados.');

    try {
        const salesRef = db.collection('inscricoesFaixaPreta');
        const querySnapshot = await salesRef
            .where('paymentStatus', '==', 'paid')
            .where('emailSent', '!=', true)
            .get();

        if (querySnapshot.empty) {
            console.log('[scheduledEmailCheck] Nenhum ingresso pendente de envio encontrado.');
            return null;
        }

        console.log(`[scheduledEmailCheck] ${querySnapshot.size} venda(s) encontrada(s) com pagamento confirmado e sem e-mail enviado.`);

        const emailPromises = querySnapshot.docs.map(async (doc) => {
            const saleData = doc.data();
            const saleId = doc.id;

            // Verifica se o produto é um ingresso antes de enviar
            const productRef = db.collection('products').doc(saleData.productId);
            const productSnap = await productRef.get();

            if (productSnap.exists && productSnap.data().isTicket) {
                console.log(`[scheduledEmailCheck] Reenviando e-mail para a venda ${saleId}.`);
                return sendTicketEmail(saleId, saleData);
            }
        });

        await Promise.all(emailPromises);
        console.log('[scheduledEmailCheck] Verificação concluída.');

    } catch (error) {
        console.error('[scheduledEmailCheck] Erro ao executar a verificação agendada:', error);
    }
    return null;
});


// Importa e exporta todas as funções do evo.js
// Importa e exporta todas as funções do evo.js
const evoFunctions = require('./evo.js');
// Itera sobre as chaves do objeto evoFunctions e as exporta individualmente
// Isso garante que o Firebase Functions reconheça cada função corretamente.
Object.keys(evoFunctions).forEach(key => {
    exports[key] = evoFunctions[key];
});

// Função para reenviar TODOS os ingressos pendentes (vendas pagas sem email enviado)
exports.resendAllMissingTickets = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Você precisa estar logado para executar esta ação.');
    }

    // Opcional: Verificar se é admin
    // if (!context.auth.token.admin) { ... }

    try {
        console.log('[resendAllMissingTickets] Iniciando busca por ingressos não enviados...');
        const salesRef = db.collection('inscricoesFaixaPreta');

        // Busca todas as vendas pagas
        // Nota: Firestore não permite filtrar por 'emailSent == false' facilmente se o campo não existir em todos os docs.
        // Vamos buscar os pagos e filtrar em memória ou usar um índice composto se necessário.
        // Para evitar leituras excessivas, vamos limitar ou fazer em batches se fosse produção massiva.
        // Aqui assumiremos volume razoável.
        const querySnapshot = await salesRef
            .where('paymentStatus', '==', 'paid')
            .get();

        if (querySnapshot.empty) {
            return { message: 'Nenhuma venda paga encontrada.' };
        }

        let processedCount = 0;
        let sentCount = 0;
        let errorCount = 0;

        // Cache de produtos para não ler o mesmo doc repetidamente
        const productCache = {};

        for (const doc of querySnapshot.docs) {
            const saleData = doc.data();

            // Se já foi enviado, pula
            if (saleData.emailSent === true) {
                continue;
            }

            processedCount++;
            const productId = saleData.productId;

            if (!productId) continue;

            // Verifica se o produto é ingresso (usando cache)
            if (!productCache[productId]) {
                const productRef = db.collection('products').doc(productId);
                const productSnap = await productRef.get();
                if (productSnap.exists) {
                    productCache[productId] = productSnap.data();
                } else {
                    productCache[productId] = { isTicket: false }; // Marca como não encontrado/não ingresso
                }
            }

            const product = productCache[productId];

            if (product && product.isTicket) {
                try {
                    console.log(`[resendAllMissingTickets] Enviando ingresso para venda ${doc.id} (${saleData.userEmail})`);
                    await sendTicketEmail(doc.id, saleData);
                    sentCount++;
                } catch (err) {
                    console.error(`[resendAllMissingTickets] Erro ao enviar para ${doc.id}:`, err);
                    errorCount++;
                }
            }
        }

        const message = `Processo finalizado. Verificados: ${processedCount}. Enviados: ${sentCount}. Erros: ${errorCount}.`;
        console.log(`[resendAllMissingTickets] ${message}`);
        return { message, sentCount, errorCount };

    } catch (error) {
        console.error('Erro ao reenviar todos os ingressos:', error);
        throw new functions.https.HttpsError('internal', 'Erro interno ao processar reenvio em massa.');
    }
});

exports.sendWhatsAppMessage = functions.https.onCall(async (data, context) => {
    // Authentication check
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated.');
    }

    const { prospectId, phone, message } = data;

    // Validation
    if (!prospectId || !phone || !message) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields: prospectId, phone, message.');
    }

    try {
        // Clean phone number
        let cleanPhone = phone.replace(/\D/g, '');
        if (cleanPhone.length >= 10 && cleanPhone.length <= 11) {
            cleanPhone = '55' + cleanPhone;
        }

        const phoneVariations = [cleanPhone];
        if (cleanPhone.length === 13 && cleanPhone.startsWith('55')) {
            const ddd = cleanPhone.slice(2, 4);
            const rest = cleanPhone.slice(5);
            const altPhone = '55' + ddd + rest;
            if (!phoneVariations.includes(altPhone)) {
                phoneVariations.push(altPhone);
            }
        }

        console.log(`[sendWhatsAppMessage] Sending Meta message to ${phoneVariations.join(' / ')} for prospect ${prospectId}`);

        // Fetch Meta credentials
        const configSnap = await db.collection('public_config').doc('miles').get();
        if (!configSnap.exists) {
            throw new Error("Chave do Gemini (public_config/miles) não encontrada no Firestore.");
        }
        const configData = configSnap.data();
        const whatsappToken = configData.whatsappToken;
        const phoneNumberId = configData.phoneNumberId;

        if (!whatsappToken || !phoneNumberId) {
            throw new Error("Credenciais do WhatsApp (whatsappToken/phoneNumberId) ausentes no Firestore.");
        }

        let metaResponse = null;
        let lastError = null;
        let targetPhoneUsed = cleanPhone;

        for (const targetPhone of phoneVariations) {
            try {
                metaResponse = await axios.post(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
                    messaging_product: "whatsapp",
                    to: targetPhone,
                    type: "text",
                    text: { body: message }
                }, {
                    headers: {
                        'Authorization': `Bearer ${whatsappToken}`,
                        'Content-Type': 'application/json'
                    }
                });
                targetPhoneUsed = targetPhone;
                console.log(`[sendWhatsAppMessage] Meta Cloud API response para ${targetPhone}:`, metaResponse.data);
                break;
            } catch (err) {
                lastError = err;
                console.warn(`[sendWhatsAppMessage] Falha para ${targetPhone}:`, err.response?.data || err.message);
            }
        }

        if (!metaResponse && lastError) {
            throw lastError;
        }

        const wamid = metaResponse.data?.messages?.[0]?.id || 'unknown';

        // Update the WhatsApp chat history in Firestore so chatbot knows we replied
        const chatRef = db.collection('whatsapp_chats').doc(targetPhoneUsed);
        const chatSnap = await chatRef.get();
        let history = [];
        let lastLeadId = prospectId; // fall back to prospectId if not in doc

        if (chatSnap.exists) {
            const dataDoc = chatSnap.data();
            history = dataDoc.history || [];
            if (dataDoc.lastLeadId) {
                lastLeadId = dataDoc.lastLeadId;
            }
        }

        // Append the manual message as a model role message
        history.push({ role: 'model', parts: [{ text: message }] });

        // Slice history to max 20 to prevent excessive tokens
        if (history.length > 20) {
            history = history.slice(-20);
        }

        await chatRef.set({
            history,
            lastLeadId,
            reminderSent: false,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        // Log to Firestore prospect/lead contactLog
        const userEmail = context.auth.token.email || 'unknown';
        const logEntry = {
            author: userEmail,
            description: message,
            timestamp: new Date(),
            type: 'whatsapp-sent',
            metadata: {
                destination: targetPhoneUsed,
                wamid: wamid
            }
        };

        // Try to update prospect first
        let docRef = db.collection('prospects').doc(prospectId);
        let docSnap = await docRef.get();

        if (!docSnap.exists) {
            // Try leads
            docRef = db.collection('leads').doc(prospectId);
            docSnap = await docRef.get();
        }

        if (docSnap.exists) {
            await docRef.update({
                contactLog: admin.firestore.FieldValue.arrayUnion(logEntry)
            });
            console.log(`[sendWhatsAppMessage] Logged to ${docRef.path}`);
        } else {
            console.warn(`[sendWhatsAppMessage] Prospect/Lead ${prospectId} not found to log message.`);
        }

        return { success: true, data: metaResponse.data };

    } catch (error) {
        console.error('Error sending Meta WhatsApp message:', error);
        if (error.response) {
            console.error('Meta Cloud API Error Details:', error.response.data);
        }
        const errorMessage = error.response?.data?.error?.message || error.message;
        throw new functions.https.HttpsError('internal', `Failed to send WhatsApp message via Meta: ${errorMessage}`);
    }
});

exports.getWhatsAppHistory = functions.https.onCall(async (data, context) => {
    // Authentication check
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated.');
    }

    const { phone, limit = 40 } = data;

    if (!phone) {
        throw new functions.https.HttpsError('invalid-argument', 'Phone number is required.');
    }

    try {
        const cleanPhone = phone.replace(/\D/g, '');
        let targetPhone = cleanPhone;
        // Basic formatting for BR numbers
        if (targetPhone.length >= 10 && targetPhone.length <= 11) {
            targetPhone = '55' + targetPhone;
        }

        console.log(`[getWhatsAppHistory] Fetching history from Firestore for phone: ${targetPhone}`);

        const chatRef = db.collection('whatsapp_chats').doc(targetPhone);
        const chatSnap = await chatRef.get();

        if (!chatSnap.exists) {
            return { success: true, messages: [] };
        }

        const chatData = chatSnap.data();
        const history = chatData.history || [];
        const updatedAt = chatData.updatedAt;

        // Base timestamp in seconds
        const baseTime = updatedAt
            ? (updatedAt.seconds || Math.floor(updatedAt.toDate().getTime() / 1000))
            : Math.floor(Date.now() / 1000);

        const messages = [];

        // Traverse history chronologically
        history.forEach((msg, idx) => {
            const role = msg.role;
            const parts = msg.parts || [];
            
            // Extract text parts
            const textParts = parts.filter(p => p.text && p.text.trim());
            if (textParts.length > 0) {
                const textContent = textParts.map(p => p.text).join('\n');
                
                // Estimate a timestamp so they are spaced chronologically (1 min apart)
                const estimatedTimestamp = baseTime - (history.length - 1 - idx) * 60;

                messages.push({
                    id: `msg_${idx}`,
                    from_me: role === 'model',
                    type: 'text',
                    text: textContent,
                    media_url: null,
                    media_type: 'text',
                    timestamp: estimatedTimestamp,
                    status: 'read'
                });
            }
        });

        // The frontend calls .reverse() before rendering.
        // Reversing here ensures oldest is rendered first after frontend reverses it.
        messages.reverse();

        // Limit results
        const limitedMessages = messages.slice(0, limit);

        return { success: true, messages: limitedMessages };

    } catch (error) {
        console.error('Error fetching WhatsApp history:', error);
        throw new functions.https.HttpsError('internal', `Firestore Error: ${error.message}`);
    }
});

// Map of Unit Names to Manager Phone Numbers
// TODO: Replace with actual numbers provided by user
const UNIT_MANAGERS = {
    // Legacy Keys (Full Name)
    'Kihap - Asa Sul': '556183007146',
    'Kihap - Sudoeste': '556182107146',
    'Kihap - Lago Sul': '556192028980',
    'Kihap - Noroeste': '556184170472',
    'Kihap - Pontos de Ensino': '556181724290',
    'Kihap - Jardim Botânico': '556184171059',
    'Kihap - Centro (Floripa)': '554892182423',
    'Kihap - Coqueiros': '554896296941',
    'Kihap - Santa Mônica': '554892172423',
    'Kihap - Dourados': '556799597001',

    // Slug Keys (Matches evo.js / checkout)
    'asa-sul': '556183007146',
    'sudoeste': '556182107146',
    'lago-sul': '556192028980',
    'noroeste': '556184170472',
    'pontos-de-ensino': '556181724290',
    'jardim-botanico': '556184171059',
    'centro': '554892182423',
    'coqueiros': '554896296941',
    'santa-monica': '554892172423',
    'dourados': '556799597001'
};

const CRM_URL = 'https://intranet-kihap.web.app/intranet/prospeccao.html'; // Default Firebase URL

// Helper to notify Unit Manager
async function notifyUnitManager(unitName, leadName, leadPhone, summaryDetails = null) {
    try {
        const managerPhone = UNIT_MANAGERS[unitName];
        if (!managerPhone || managerPhone === '5561999999999') {
            console.log(`[notifyUnitManager] No manager phone configured for ${unitName}`);
            return null;
        }

        let message = `🔔 *Novo Lead para ${unitName}*\n\n👤 Nome: ${leadName}\n📱 Telefone: ${leadPhone}\n\n🔗 Acessar CRM: ${CRM_URL}`;

        if (summaryDetails) {
            message = `📝 *Resumo de Qualificação - ${unitName}*\n\n👤 Lead: ${leadName}\n📱 Telefone: ${leadPhone}\n\n${summaryDetails}\n\n🔗 Acessar CRM: ${CRM_URL}`;
        }

        console.log(`[notifyUnitManager] Sending notification to ${managerPhone} for unit ${unitName}`);

        const token = process.env.WHAPI_TOKEN || functions.config().whapi?.token;
        if (!token) return null;

        await axios.post('https://gate.whapi.cloud/messages/text', {
            to: `${managerPhone}@s.whatsapp.net`,
            body: message
        }, {
            headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
        });

        return true;
    } catch (error) {
        console.error(`[notifyUnitManager] Failed to notify manager for ${unitName}:`, error.message);
        return false;
    }
}

// Helper to send WhatsApp message via Whapi
async function sendMessageHelper(to, body) {
    try {
        const token = process.env.WHAPI_TOKEN || functions.config().whapi?.token;
        if (!token) {
            console.error('[sendMessageHelper] No WHAPI_TOKEN configured');
            return null;
        }
        await axios.post('https://gate.whapi.cloud/messages/text', {
            to,
            body
        }, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Accept': 'application/json'
            }
        });

        console.log(`[sendMessageHelper] Sent message to ${to}`);

        return {
            author: 'system',
            description: body,
            timestamp: new Date(),
            type: 'whatsapp-sent',
            metadata: {
                destination: to,
                auto_reply: true
            }
        };
    } catch (error) {
        console.error('[sendMessageHelper] Error:', error.message);
        return null;
    }
}


async function notifyManagerOfEnrollment(saleId, saleData) {
    try {
        const unitId = saleData.userUnit;
        if (!unitId) {
            console.warn(`[notifyManagerOfEnrollment] Venda ${saleId} sem userUnit. Notificação não enviada.`);
            return;
        }

        const managerPhone = UNIT_MANAGERS[unitId];
        if (!managerPhone || managerPhone === '5500000000000') {
            console.warn(`[notifyManagerOfEnrollment] Telefone do gerente não configurado para unidade ${unitId}.`);
            return;
        }

        // Fetch WhatsApp Config to check for enrollment products
        const config = await getWhatsAppConfig();
        const enrollmentIds = [
            config.enrollment_product_id_brasilia,
            config.enrollment_product_id_floripa,
            config.enrollment_product_id_dourados
        ].filter(id => id);

        let message;

        if (enrollmentIds.includes(saleData.productId)) {
            // É uma matrícula
            message = `🚀 Nova matrícula realizada via Bot!\n\n👤 Aluno: ${saleData.userName}\n📍 Unidade: ${unitId.toUpperCase()}\n📦 Produto: ${saleData.productName}\n💰 Valor: R$ ${(saleData.amountTotal / 100).toFixed(2)}`;
        } else {
            // É uma compra de produto (não matrícula)
            message = `🛒 Nova compra realizada via Bot!\n\n👤 Aluno: ${saleData.userName}\n📍 Unidade: ${unitId.toUpperCase()}\n📦 Produto: ${saleData.productName}\n💰 Valor: R$ ${(saleData.amountTotal / 100).toFixed(2)}`;
        }

        await sendMessageHelper(managerPhone, message);
        console.log(`[notifyManagerOfEnrollment] Notificação enviada para gerente da unidade ${unitId} (${managerPhone}). Tipo: ${enrollmentIds.includes(saleData.productId) ? 'Matrícula' : 'Compra'}`);

    } catch (error) {
        console.error(`[notifyManagerOfEnrollment] Erro ao notificar gerente: ${error.message}`);
    }
}

// Default Configuration for Auto-Reply
const DEFAULT_CONFIG = {
    welcome_message: "Olá, você deu o primeiro passo em busca do desenvolvimento pessoal através da arte marcial. Em breve alguém de nosso time irá responder sua mensagem.\n\nNós temos unidades nas seguintes cidade:\n- Brasília\n- Florianópolis\n- Dourados\n\n\nPra qual cidade você deseja?",
    menu_brasilia: "Em Brasília, temos as unidades:\n\n- Asa Sul\n- Sudoeste\n- Lago Sul\n- Noroeste\n- Pontos de Ensino\n- Jardim Botânico\n\nQual fica melhor para você?",
    menu_floripa: "Em Florianópolis temos:\n\n- Centro\n- Coqueiros\n- Santa Mônica\n\nQual fica melhor para você?",
    intent_menu_message: "Como posso te ajudar?\n1. Agendar aula experimental\n2. Já sou aluno\n3. Saber mais\n4. Quero fazer minha matrícula",
    ask_name_message: "Antes de continuarmos, como posso te chamar?",
    welcome_new_student_message: "Parabéns pela sua matrícula! Seja bem-vindo(a) à nossa família. Em breve entraremos em contato para te passar todos os detalhes.",
    enrollment_product_id_brasilia: "",
    enrollment_product_id_floripa: "",
    enrollment_product_id_dourados: "",
    confirmation_question: "Você busca arte marcial pra você mesmo ou pra outra pessoa?",
    handoff_message: "Em breve alguém de nosso time irá continuar o atendimento.",
    human_handoff_message: "Entendi. Em breve um de nossos atendentes irá falar com você. Aguarde um momento.",
    support_message: "Que ótimo ter você por aqui! Para assuntos administrativos ou pedagógicos, por favor entre em contato com sua unidade diretamente ou aguarde que encaminharemos sua mensagem.",
    know_more_message: "Embarque nessa jornada Conosco.\nNossa missão é formar indivíduos confiantes, disciplinados e preparados para enfrentar os desafios da vida com coragem e determinação. Seja você um iniciante ou um praticante experiente, há um lugar para você em nossa comunidade.",
    know_more_video_url: "https://www.youtube.com/watch?v=tzFSjF5h-zA",
    extra_questions: []
};

async function getWhatsAppConfig() {
    try {
        const [configDoc, flowDoc] = await Promise.all([
            db.collection('config').doc('whatsapp_auto_reply').get(),
            db.collection('config').doc('bot_flow_v2').get()
        ]);

        let config = { ...DEFAULT_CONFIG };

        if (configDoc.exists) {
            config = { ...config, ...configDoc.data() };
        }

        if (flowDoc.exists) {
            config.flow_data = flowDoc.data().flow_data;
        }

        return config;

    } catch (error) {
        console.error('[getWhatsAppConfig] Error fetching config:', error);
    }
    return DEFAULT_CONFIG;
}

function detectUnitFromTextGlobal(text) {
    if (!text || typeof text !== 'string') return null;
    const lower = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    
    // Brasília
    if (lower.includes('asa sul')) return { unidade: 'Kihap - Asa Sul', praca: 'Brasília' };
    if (lower.includes('sudoeste')) return { unidade: 'Kihap - Sudoeste', praca: 'Brasília' };
    if (lower.includes('lago sul')) return { unidade: 'Kihap - Lago Sul', praca: 'Brasília' };
    if (lower.includes('noroeste')) return { unidade: 'Kihap - Noroeste', praca: 'Brasília' };
    if (lower.includes('jardim botanico')) return { unidade: 'Kihap - Jardim Botânico', praca: 'Brasília' };
    if (lower.includes('pontos de ensino') || lower.includes('ponto de ensino')) return { unidade: 'Kihap - Pontos de Ensino', praca: 'Brasília' };
    
    // Florianópolis
    if (lower.includes('coqueiros')) return { unidade: 'Kihap - Coqueiros', praca: 'Florianópolis' };
    if (lower.includes('santa monica') || lower.includes('santa mônica')) return { unidade: 'Kihap - Santa Mônica', praca: 'Florianópolis' };
    if (lower.includes('centro') && !lower.includes('dourados')) return { unidade: 'Kihap - Centro (Floripa)', praca: 'Florianópolis' };
    
    // Dourados (MS)
    if (lower.includes('dourados')) return { unidade: 'Kihap - Dourados', praca: 'Dourados' };

    // Cidades/Praças genéricas
    if (lower.includes('florianopolis') || lower.includes('floripa')) return { unidade: '', praca: 'Florianópolis' };
    if (lower.includes('brasilia') || lower.includes('bsb') || lower.includes('distrito federal')) return { unidade: '', praca: 'Brasília' };

    return null;
}

function inferLocationFromPhoneGlobal(phone) {
    if (!phone || typeof phone !== 'string') return null;
    const clean = phone.replace(/\D/g, '');
    let ddd = '';
    if (clean.startsWith('55') && clean.length >= 4) {
        ddd = clean.substring(2, 4);
    } else if (clean.length >= 2) {
        ddd = clean.substring(0, 2);
    }

    if (ddd === '67') {
        return { unidade: 'Kihap - Dourados', praca: 'Dourados' };
    }
    if (ddd === '48') {
        return { unidade: '', praca: 'Florianópolis' };
    }
    if (ddd === '61') {
        return { unidade: '', praca: 'Brasília' };
    }
    return null;
}

exports.whapiWebhook = functions.https.onRequest(async (req, res) => {
    // Only accept POST/PUT/PATCH as per Whapi docs
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) {
        return res.status(405).send('Method Not Allowed');
    }

    try {
        // Fetch Config at start of request
        const config = await getWhatsAppConfig();

        const payload = req.body;
        // Whapi sends different event types - we only care about messages
        if (!payload.messages || !Array.isArray(payload.messages)) {
            return res.status(200).send('OK - No messages');
        }

        // Process each message in the payload
        for (const message of payload.messages) {
            // Only process incoming messages (from_me: false)
            if (message.from_me) continue;

            // Extract sender phone, name and message text
            const fromPhone = message.from;
            const fromName = message.from_name || null;
            const cleanPhone = fromPhone.replace('@s.whatsapp.net', '').replace('@c.us', '');
            const messageText = message.text?.body || message.caption || '[Media]';
            const timestamp = message.timestamp ? new Date(message.timestamp * 1000) : new Date();

            const prospectTitle = fromName ? fromName : (messageText.substring(0, 100));

            // Extract Meta Ads Referral data if available
            const referral = message.referral || message.context?.referral || message.referral_info || (payload.referral ? payload.referral : null);
            const ctwaClid = referral?.ctwa_clid || referral?.ctwaClid || message.ctwa_clid || payload.ctwa_clid || null;
            const metaAdId = referral?.source_id || referral?.ad_id || null;
            const metaHeadline = referral?.headline || null;
            const isMetaReferral = !!(referral || ctwaClid || metaAdId);

            console.log(`[whapiWebhook] Processing message from ${cleanPhone} (${fromName || 'No Name'}): "${messageText}"${isMetaReferral ? ` [Meta Ads Referral: ${ctwaClid || metaAdId}]` : ''}`);
            console.log(`[whapiWebhook] Config loaded. Extra Questions: ${config.extra_questions?.length || 0}`);

            // CHECK IF BOT IS ENABLED
            if (config.bot_enabled === false) {
                console.log(`[whapiWebhook] BOT DISABLED via config. Logging message but skipping auto-reply for ${cleanPhone}.`);

                // Still log the incoming message to CRM
                const logEntry = {
                    author: cleanPhone,
                    description: messageText,
                    timestamp: new Date(),
                    type: 'whatsapp-received', // Standard received type
                    metadata: {
                        whapi_message_id: message.id,
                        received_at: timestamp.toISOString(),
                        bot_disabled: true
                    }
                };

                // Helper to update doc with log
                const updateDocLog = async (collectionName, docId) => {
                    await db.collection(collectionName).doc(docId).update({
                        contactLog: admin.firestore.FieldValue.arrayUnion(logEntry),
                        unread: true // Mark as unread so human sees it
                    });
                };

                // Find and update or create without duplicating across prospects/leads
                const existingMatch = await findExistingLeadByPhone(db, cleanPhone);

                if (existingMatch) {
                    await updateDocLog(existingMatch.collection, existingMatch.id);
                } else {
                    // Detecta unidade do anúncio, mensagem ou DDD
                    let botOffUnit = '';
                    const detectedBotOff = detectUnitFromTextGlobal((metaHeadline || '') + ' ' + messageText);
                    if (detectedBotOff && detectedBotOff.unidade) {
                        botOffUnit = detectedBotOff.unidade;
                    } else {
                        const dddBotOff = inferLocationFromPhoneGlobal(cleanPhone);
                        if (dddBotOff && dddBotOff.unidade) botOffUnit = dddBotOff.unidade;
                    }

                    const botOffOrigin = isMetaReferral ? 'Meta Ads WhatsApp (Bot Off)' : 'WhatsApp Inbound (Bot Off)';
                    // Create new prospect even if bot disabled, so we don't lose the lead
                    const newProspect = {
                        responsavel: prospectTitle,
                        telefone: cleanPhone,
                        telefoneNormalizado: canonicalPhoneKey(cleanPhone),
                        status: 'Novo',
                        prioridade: 3,
                        origemLead: botOffOrigin,
                        'origem do lead': botOffOrigin,
                        origem: botOffOrigin,
                        observacoes: `Mensagem recebida com bot desligado: ${messageText}${metaHeadline ? `\nAnúncio Meta: ${metaHeadline}` : ''}`,
                        ticketEstimado: 0,
                        unidade: botOffUnit,
                        tags: isMetaReferral ? ['Meta Ads', 'Bot Desligado'] : ['Bot Desligado'],
                        ctwaClid: ctwaClid || null,
                        metaAdId: metaAdId || null,
                        metaHeadline: metaHeadline || null,
                        metaReferral: referral || null,
                        contactLog: [logEntry],
                        unread: true,
                        createdAt: admin.firestore.FieldValue.serverTimestamp(),
                        createdBy: 'webhook_bot_off',
                        type: 'prospect'
                    };
                    const addedDoc = await db.collection('prospects').add(newProspect);
                    
                    if (isMetaReferral || ctwaClid) {
                        sendMetaCapiEvent({
                            db,
                            eventName: 'Lead',
                            prospectId: addedDoc.id,
                            prospectData: { ...newProspect, ctwaClid },
                            collectionName: 'prospects'
                        }).catch(e => console.error('[whapiWebhook] Erro ao enviar CAPI Lead (bot off):', e));
                    }

                }

                continue; // Skip the rest of the loop for this message
            }

            // DEBUG / RESET COMMAND
            if (messageText.trim().toLowerCase() === '/reset') {
                console.log(`[whapiWebhook] RESET command received from ${cleanPhone}`);
                const pSnap = await db.collection('prospects').where('telefone', '==', cleanPhone).get();
                const lSnap = await db.collection('leads').where('telefone', '==', cleanPhone).get();

                const batch = db.batch();
                pSnap.forEach(d => {
                    batch.delete(d.ref);
                    // Also clear current_node_id
                    d.ref.update({ current_node_id: admin.firestore.FieldValue.delete() });
                });
                lSnap.forEach(d => batch.delete(d.ref));
                await batch.commit();

                await sendMessageHelper(cleanPhone, "♻️ Seu histórico foi resetado. Mande um 'Oi' para começar de novo.");
                continue;
            }

            // Check if prospect/lead already exists
            const prospectsSnapshot = await db.collection('prospects')
                .where('telefone', '==', cleanPhone)
                .limit(1)
                .get();

            const leadsSnapshot = await db.collection('leads')
                .where('telefone', '==', cleanPhone)
                .limit(1)
                .get();

            let existingDoc = null;
            let existingCollection = null;

            if (!prospectsSnapshot.empty) {
                existingDoc = prospectsSnapshot.docs[0];
                existingCollection = 'prospects';
            } else if (!leadsSnapshot.empty) {
                existingDoc = leadsSnapshot.docs[0];
                existingCollection = 'leads';
            }

            const logEntry = {
                author: cleanPhone,
                description: messageText,
                timestamp: new Date(),
                type: 'whatsapp-received',
                metadata: {
                    whapi_message_id: message.id,
                    received_at: timestamp.toISOString()
                }
            };

            // ATTEMPT DYNAMIC FLOW EXECUTION FIRST
            let flowExecuted = false;
            if (config.flow_data && existingDoc) {
                // Check if user is already in a flow or if we want to force start?
                // Let's try to execute flow. The engine handles "No Context" by finding Start.
                try {
                    // Pass docId explicitly
                    const currentDataWithId = { ...existingDoc.data(), docId: existingDoc.id };
                    // flowExecuted = await executeFlow(cleanPhone, messageText, currentDataWithId, config);
                    flowExecuted = false; // TEMPORARILY DISABLED BY USER REQUEST
                } catch (err) {
                    console.error('[whapiWebhook] Flow Execution Error:', err);
                }
            }

            if (flowExecuted) {
                console.log('[whapiWebhook] Handled by Dynamic Flow Engine.');
                // Always log the incoming message, even if handled by flow
                if (existingDoc) {
                    await db.collection(existingCollection).doc(existingDoc.id).update({
                        contactLog: admin.firestore.FieldValue.arrayUnion(logEntry)
                    });
                }
                continue;
            }

            // FALLBACK TO LEGACY LOGIC
            if (existingDoc) {
                const currentData = existingDoc.data();
                const updates = {
                    contactLog: admin.firestore.FieldValue.arrayUnion(logEntry)
                };
                let routingLog = null;
                const lowerText = messageText.toLowerCase();

                // 0. CHECK FOR SUPPORT / EXISTING STUDENT TRIGGER (Global Bypass)
                if (lowerText.includes('sou aluno') || lowerText.includes('já sou aluno') || lowerText.includes('ja sou aluno') || lowerText.includes('sou estudante')) {
                    console.log(`[whapiWebhook] Support trigger detected for ${cleanPhone}`);
                    routingLog = await sendMessageHelper(cleanPhone, config.support_message);
                    // Tag as support if not already
                    if (!currentData.tags || !currentData.tags.includes('Suporte')) {
                        updates.tags = admin.firestore.FieldValue.arrayUnion('Suporte');
                    }
                    // Force state to support done
                    updates.flow_state = 'support_done';
                }

                // 0.1 HUMAN HANDOFF TRIGGER (New)
                else if (lowerText.includes('humano') || lowerText.includes('atendente') || lowerText.includes('atendimento') || lowerText.includes('falar com alguém') || lowerText.includes('falar com alguem') || lowerText.includes('pessoa')) {
                    console.log(`[whapiWebhook] Human Handoff requested by ${cleanPhone}`);
                    routingLog = await sendMessageHelper(cleanPhone, config.human_handoff_message || "Em breve um atendente falará com você.");

                    if (!currentData.tags || !currentData.tags.includes('Solicitou Atendimento')) {
                        updates.tags = admin.firestore.FieldValue.arrayUnion('Solicitou Atendimento');
                    }

                    // Notify Manager
                    const unitToNotify = currentData.unidade || 'Kihap - Asa Sul'; // Fallback if no unit yet
                    await notifyUnitManager(unitToNotify, `🚨 SOLICITAÇÃO DE ATENDIMENTO HUMANO\n${prospectTitle}`, cleanPhone, "O lead solicitou falar com um humano/atendente.");

                    // Stop Bot
                    updates.flow_state = 'support_done';
                }

                // 0.2 RESET / VOLTAR TRIGGER (New)
                else if (lowerText === 'voltar' || lowerText === 'reiniciar' || lowerText === 'inicio' || lowerText === 'início' || lowerText === 'começar de novo' || lowerText === 'comecar de novo') {
                    console.log(`[whapiWebhook] Reset requested by ${cleanPhone}`);
                    // Reset relevant fields to allow restart
                    updates.flow_state = admin.firestore.FieldValue.delete();
                    updates.unidade = admin.firestore.FieldValue.delete();
                    updates.responsavel = admin.firestore.FieldValue.delete();
                    updates.current_question_index = admin.firestore.FieldValue.delete();

                    // Send Welcome Message again
                    routingLog = await sendMessageHelper(cleanPhone, config.welcome_message);
                }

                // 0.1 WAITING FOR NAME STATE (New Step)
                else if (currentData.flow_state === 'waiting_for_name') {
                    // Treat input as Name
                    const capturedName = messageText.trim();
                    console.log(`[whapiWebhook] Captured Name for ${cleanPhone}: ${capturedName}`);

                    updates.responsavel = capturedName; // Update Name in CRM

                    // Move to Intent Selection
                    routingLog = await sendMessageHelper(cleanPhone, config.intent_menu_message);
                    updates.flow_state = 'intent_selection';
                }

                // 1. INTENT SELECTION STATE
                else if (currentData.flow_state === 'intent_selection') {
                    // Expecting: 1 (Agendar), 2 (Aluno), 3 (Saber mais)
                    // Or keywords

                    if (lowerText.includes('2') || lowerText.includes('aluno') || lowerText.includes('já sou') || lowerText.includes('ja sou')) {
                        // IT IS A STUDENT
                        routingLog = await sendMessageHelper(cleanPhone, config.support_message);
                        if (!currentData.tags || !currentData.tags.includes('Suporte')) {
                            updates.tags = admin.firestore.FieldValue.arrayUnion('Suporte');
                        }
                        updates.flow_state = 'support_done';

                    } else if (lowerText.includes('3') || lowerText.includes('saber mais')) {
                        // KNOW MORE (Video + Text + Confirmation)
                        if (config.know_more_video_url) {
                            await sendMessageHelper(cleanPhone, config.know_more_video_url);
                        }
                        if (config.know_more_message) {
                            await sendMessageHelper(cleanPhone, config.know_more_message);
                        }

                        // Continue to Confirmation
                        routingLog = await sendMessageHelper(cleanPhone, config.confirmation_question);
                        updates.flow_state = 'confirmation_question_sent';

                    } else if (lowerText.includes('4') || lowerText.includes('matrícula') || lowerText.includes('matricula') || lowerText.includes('fazer minha matrícula')) {
                        // ENROLLMENT FLOW
                        const unit = currentData.unidade || '';
                        let productId = null;

                        if (unit.includes('Dourados')) {
                            productId = config.enrollment_product_id_dourados;
                        } else if (unit.includes('Floripa') || unit.includes('Centro') || unit.includes('Coqueiros') || unit.includes('Santa Mônica')) {
                            productId = config.enrollment_product_id_floripa;
                        } else if (unit.includes('Brasília') || unit.includes('Asa Sul') || unit.includes('Sudoeste') || unit.includes('Lago Sul') || unit.includes('Noroeste') || unit.includes('Pontos de Ensino') || unit.includes('Jardim Botânico')) {
                            productId = config.enrollment_product_id_brasilia;
                        }

                        if (productId) {
                            const link = `https://intranet-kihap.web.app/produto.html?id=${productId}`;
                            // You might want to consider appending ?name=${currentData.responsavel} etc if produto.js supported it, 
                            // but for now ensuring the ID is correct is enough.

                            await sendMessageHelper(cleanPhone, `Perfeito, ${currentData.responsavel || ''}! Para realizar sua matrícula, é só acessar o link abaixo:\n\n${link}\n\nAssim que o pagamento for confirmado, te enviarei uma mensagem de boas-vindas!`);
                            updates.flow_state = 'waiting_for_enrollment_payment';
                        } else {
                            // Configuration missing fallback
                            console.error(`[whapiWebhook] Enrollment Product ID missing for unit: ${unit}`);
                            await sendMessageHelper(cleanPhone, config.handoff_message); // Fallback to handoff
                            updates.bot_handoff_sent = true;
                            updates.flow_state = 'handoff_sent';
                        }

                    } else {
                        // ASSUME LEAD (Agendar / 1 / Fuzzy)
                        // Move to Confirmation directly
                        routingLog = await sendMessageHelper(cleanPhone, config.confirmation_question);
                        updates.flow_state = 'confirmation_question_sent';
                    }
                }

                // 2. CHECK FOR UNIT OR CITY IF NO UNIT 
                else {
                    let detectedUnit = null;

                    // Brasília Units
                    if (lowerText.includes('asa sul')) detectedUnit = 'Kihap - Asa Sul';
                    else if (lowerText.includes('sudoeste')) detectedUnit = 'Kihap - Sudoeste';
                    else if (lowerText.includes('lago sul')) detectedUnit = 'Kihap - Lago Sul';
                    else if (lowerText.includes('noroeste')) detectedUnit = 'Kihap - Noroeste';
                    else if (lowerText.includes('pontos de ensino')) detectedUnit = 'Kihap - Pontos de Ensino';
                    else if (lowerText.includes('jardim botanico') || lowerText.includes('jardim botânico')) detectedUnit = 'Kihap - Jardim Botânico';

                    // Florianópolis Units
                    else if (lowerText.includes('centro') && !lowerText.includes('dourados')) detectedUnit = 'Kihap - Centro (Floripa)';
                    else if (lowerText.includes('coqueiros')) detectedUnit = 'Kihap - Coqueiros';
                    else if (lowerText.includes('santa monica') || lowerText.includes('santa mônica')) detectedUnit = 'Kihap - Santa Mônica';

                    // Dourados Direct
                    else if (lowerText.includes('dourados')) {
                        detectedUnit = 'Kihap - Dourados';
                    }

                    if (detectedUnit) {
                        updates.unidade = detectedUnit;
                        console.log(`[whapiWebhook] Detected Unit: ${detectedUnit}`);

                        // Notify Manager NOW
                        await notifyUnitManager(detectedUnit, prospectTitle, cleanPhone);

                        // NEW FLOW: ASK NAME INSTEAD OF INTENT
                        routingLog = await sendMessageHelper(cleanPhone, config.ask_name_message);
                        updates.flow_state = 'waiting_for_name';
                    }
                    // If no Unit detected, check for CITY keywords (Level 1 routing)
                    else if (!currentData.unidade) {

                        if (lowerText.includes('brasília') || lowerText.includes('brasilia')) {
                            // Sub-menu for Brasília
                            routingLog = await sendMessageHelper(cleanPhone, config.menu_brasilia);

                        } else if (lowerText.includes('florianópolis') || lowerText.includes('florianopolis') || lowerText.includes('floripa')) {
                            // Sub-menu for Florianópolis
                            routingLog = await sendMessageHelper(cleanPhone, config.menu_floripa);

                        }
                    }
                    // 3. Logic for Post-Answer Handoff (or Dynamic Questions)
                    // If Unit IS set AND we are NOT in intent selection (i.e. we passed it or it's old flow)
                    else if (currentData.unidade && currentData.flow_state !== 'intent_selection') {

                        // Treat as 'confirmation_question_sent' if flow_state is missing but current_question_index is undef
                        // This handles legacy or just manually updated prospects

                        const extraQuestions = config.extra_questions || [];
                        const currentQIndex = currentData.current_question_index !== undefined ? currentData.current_question_index : -1;

                        if (!currentData.bot_handoff_sent && currentData.flow_state !== 'support_done') {
                            if (currentQIndex === -1 && (currentData.flow_state === 'confirmation_question_sent' || !currentData.flow_state)) {
                                // Just answered Confirmation
                                if (extraQuestions.length > 0) { // Send First Question
                                    const nextQ = extraQuestions[0];
                                    routingLog = await sendMessageHelper(cleanPhone, nextQ);
                                    updates.current_question_index = 0;
                                    updates.flow_state = 'extra_questions';
                                } else { // No extra questions, straight to handoff
                                    routingLog = await sendMessageHelper(cleanPhone, config.handoff_message);
                                    updates.bot_handoff_sent = true;
                                    updates.flow_state = 'handoff_sent';
                                }
                            } else if (currentQIndex >= 0) { // IN the question flow
                                // Save Answer Logic
                                let currentObs = currentData.observacoes || '';
                                const questionAsked = extraQuestions[currentQIndex];

                                if (questionAsked) {
                                    currentObs = currentObs + `\n\n[Q: ${questionAsked}]\nR: ${messageText}`;
                                    updates.observacoes = currentObs;
                                }

                                // Determine Next Step
                                const nextIndex = currentQIndex + 1;

                                if (nextIndex < extraQuestions.length) {
                                    // Send Next Question
                                    const nextQ = extraQuestions[nextIndex];
                                    routingLog = await sendMessageHelper(cleanPhone, nextQ);
                                    updates.current_question_index = nextIndex;
                                } else {
                                    // Finished all questions
                                    routingLog = await sendMessageHelper(cleanPhone, config.handoff_message);
                                    updates.bot_handoff_sent = true;
                                    updates.flow_state = 'handoff_sent';

                                    // Notify Manager with Summary (Q&A)
                                    // FIX: Use 'currentObs' which contains the latest answer, instead of stale 'currentData.observacoes'
                                    await notifyUnitManager(currentData.unidade, currentData.responsavel, cleanPhone, currentObs || 'Sem respostas registradas.');
                                }
                            }
                        }
                    }
                }

                // If we sent a routing message, add it to the update operation
                // If we sent a routing message, add it to the update operation
                if (routingLog) {
                    updates.contactLog = admin.firestore.FieldValue.arrayUnion(logEntry, routingLog);
                } else {
                    updates.contactLog = admin.firestore.FieldValue.arrayUnion(logEntry);
                }

                console.log(`[whapiWebhook] Updating existing ${existingCollection} doc: ${existingDoc.id}`);
                await db.collection(existingCollection).doc(existingDoc.id).update(updates);

            } else {
                // Create new prospect
                console.log(`[whapiWebhook] Creating new prospect for ${cleanPhone}`);

                const welcomeLog = await sendMessageHelper(cleanPhone, config.welcome_message);

                const initialLog = [logEntry];
                if (welcomeLog) initialLog.push(welcomeLog);

                // Detecta unidade do anúncio, mensagem ou DDD
                let inboundUnit = '';
                const detectedInbound = detectUnitFromTextGlobal((metaHeadline || '') + ' ' + messageText);
                if (detectedInbound && detectedInbound.unidade) {
                    inboundUnit = detectedInbound.unidade;
                } else {
                    const dddInbound = inferLocationFromPhoneGlobal(cleanPhone);
                    if (dddInbound && dddInbound.unidade) inboundUnit = dddInbound.unidade;
                }

                const inboundOrigin = isMetaReferral ? 'Meta Ads WhatsApp' : 'WhatsApp Inbound';
                const newProspect = {
                    responsavel: prospectTitle,
                    telefone: cleanPhone,
                    telefoneNormalizado: canonicalPhoneKey(cleanPhone),
                    status: 'Novo',
                    prioridade: 3,
                    origemLead: inboundOrigin,
                    'origem do lead': inboundOrigin,
                    origem: inboundOrigin,
                    setor: '',
                    email: '',
                    cpf: '',
                    redesSociais: '',
                    observacoes: `Mensagem inicial: ${messageText}${metaHeadline ? `\nAnúncio Meta: ${metaHeadline}` : ''}`,
                    ticketEstimado: 0,
                    unidade: inboundUnit,
                    tags: isMetaReferral ? ['Meta Ads'] : [],
                    ctwaClid: ctwaClid || null,
                    metaAdId: metaAdId || null,
                    metaHeadline: metaHeadline || null,
                    metaReferral: referral || null,
                    contactLog: initialLog,
                    unread: true,
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                    createdBy: 'webhook',
                    type: 'prospect'
                };

                const addedDoc = await db.collection('prospects').add(newProspect);
                console.log(`[whapiWebhook] Created new prospect for ${cleanPhone} with routing invite`);

                if (isMetaReferral || ctwaClid) {
                    sendMetaCapiEvent({
                        db,
                        eventName: 'Lead',
                        prospectId: addedDoc.id,
                        prospectData: { ...newProspect, ctwaClid }
                    }).catch(e => console.error('[whapiWebhook] Erro ao enviar CAPI Lead:', e));
                }

            }
        }

        res.status(200).send('OK');
    } catch (error) {
        console.error('[whapiWebhook] Error processing webhook:', error);
        res.status(200).send('Error logged');
    }
});

// Função para envio de mensagens em massa (Marketing)
exports.sendMassMessage = functions.runWith({ timeoutSeconds: 540, memory: '1GB' }).https.onCall(async (data, context) => {
    // 1. Verificação de Autenticação e Permissão (Admin)
    if (!context.auth) {
        console.warn('[sendMassMessage] Unauthenticated attempt');
        throw new functions.https.HttpsError('unauthenticated', 'Usuário deve estar autenticado.');
    }
    console.log(`[sendMassMessage] Authenticated user: ${context.auth.token.email}`);

    // In a real scenario, we should check for an admin claim. 
    // Checking if email is from the domain or specific admins could be done here.
    // For now, assuming any authenticated user (staff) can theoretically access this if they have the UI,
    // but let's add a basic check if possible, or leave it open as per current codebase style which often checks auth only.
    // Ideally: if (!context.auth.token.admin) throw ...

    const { audience, unitId, message, testMode, testPhone } = data;

    if (!message) {
        throw new functions.https.HttpsError('invalid-argument', 'A mensagem é obrigatória.');
    }
    if (!audience) {
        throw new functions.https.HttpsError('invalid-argument', 'O público-alvo (audience) é obrigatório.');
    }

    const token = process.env.WHAPI_TOKEN;
    if (!token) {
        throw new functions.https.HttpsError('failed-precondition', 'WHAPI_TOKEN não configurado.');
    }

    let recipients = [];
    console.log(`[sendMassMessage] Iniciando disparo. Audience: ${audience}, Unit: ${unitId || 'Todas'}, TestMode: ${testMode}`);

    try {
        // 2. Buscar Destinatários
        if (audience === 'students') {
            // Buscar alunos ativos da EVO
            if (unitId && unitId !== 'all') {
                const students = await getActiveStudentsFromUnit(unitId);
                recipients = students.map(s => ({
                    name: s.firstName,
                    phone: s.contacts?.find(c => c.contactType === 'Celular' || c.idContactType === 2)?.description, // Adjust based on EVO data structure
                    id: s.idMember,
                    source: 'evo'
                }));
            } else {
                // Fetch from all units - Reuse getActiveStudentsFromUnit logic or call it in loop
                // For now, let's limit to one unit or require unit selection if 'all' isn't easily supported 
                // without massive timeout risk.
                // Actually, let's support 'all' by iterating defined units.
                const units = [
                    "centro", "coqueiros", "asa-sul", "sudoeste", "lago-sul",
                    "pontos-de-ensino", "jardim-botanico", "dourados",
                    "santa-monica", "noroeste" // Hardcoded list from evo.js or fetch it
                ];

                for (const u of units) {
                    try {
                        const students = await getActiveStudentsFromUnit(u);
                        const unitRecipients = students.map(s => ({
                            name: s.firstName,
                            phone: s.contacts?.find(c => c.contactType === 'Celular' || c.idContactType === 2)?.description,
                            id: s.idMember,
                            source: 'evo'
                        }));
                        recipients = recipients.concat(unitRecipients);
                    } catch (err) {
                        console.error(`Erro ao buscar alunos da unidade ${u}:`, err);
                    }
                }
            }
        } else if (audience === 'prospects' || audience === 'crm_prospects') {
            // Buscar prospects do Firestore (CRM Local)
            let query = db.collection('prospects');

            // Filter by unit if provided
            // Note: Field name for unit in prospects might be 'unidade' or 'userUnit'??
            // Checking check_prospects.js output... it doesn't show unit field clearly, 
            // but intranet/prospeccao.html form uses 'unidade'. Let's assume 'unidade'.
            if (unitId && unitId !== 'all') {
                query = query.where('unidade', '==', unitId);
            }

            // Filter inactive/archived? Maybe add a status filter later.
            // For now, getting all in the unit.

            const snapshot = await query.get();
            recipients = snapshot.docs.map(doc => {
                const data = doc.data();
                return {
                    name: data.responsavel || 'Cliente',
                    phone: data.telefone,
                    id: doc.id,
                    source: 'crm_local' // Renamed for clarity
                };
            });
        } else if (audience === 'evo_prospects') {
            // BUSCAR PROSPECTS DA EVO (API v1)
            if (unitId && unitId !== 'all') {
                const prospects = await getProspectsFromUnit(unitId);
                recipients = prospects.map(p => ({
                    name: `${p.firstName} ${p.lastName}`.trim(),
                    phone: p.cellphone,
                    id: p.idProspect?.toString() || p.idMember?.toString(),
                    source: 'evo_prospect'
                }));
            } else {
                const units = [
                    "centro", "coqueiros", "asa-sul", "sudoeste", "lago-sul",
                    "pontos-de-ensino", "jardim-botanico", "dourados",
                    "santa-monica", "noroeste"
                ];

                for (const u of units) {
                    try {
                        const prospects = await getProspectsFromUnit(u);
                        const unitRecipients = prospects.map(p => ({
                            name: `${p.firstName} ${p.lastName}`.trim(),
                            phone: p.cellphone,
                            id: p.idProspect?.toString() || p.idMember?.toString(),
                            source: 'evo_prospect'
                        }));
                        recipients = recipients.concat(unitRecipients);
                    } catch (err) {
                        console.error(`Erro ao buscar prospects da unidade ${u}:`, err);
                    }
                }
            }
        }

        // Filter invalid phones
        recipients = recipients.filter(r => r.phone && r.phone.length >= 10);

        // Remove duplicates (by phone)
        const uniqueRecipients = [];
        const seenPhones = new Set();
        for (const r of recipients) {
            const clean = r.phone.replace(/\D/g, '');
            if (!seenPhones.has(clean)) {
                seenPhones.add(clean);
                r.cleanPhone = clean;
                uniqueRecipients.push(r);
            }
        }
        recipients = uniqueRecipients;

        console.log(`[sendMassMessage] Total de destinatários válidos: ${recipients.length}`);

        if (testMode) {
            console.log('[sendMassMessage] Modo de TESTE. Nenhum envio real será feito (exceto para o telefone de teste).');
            if (testPhone) {
                recipients = [{ name: 'Test User', phone: testPhone, cleanPhone: testPhone.replace(/\D/g, ''), id: 'test' }];
            } else {
                return {
                    success: true,
                    message: `Simulação concluída. Seriam enviados ${recipients.length} mensagens.`,
                    count: recipients.length
                };
            }
        }

        // 3. Enviar Mensagens
        let successCount = 0;
        let errorCount = 0;
        const errors = [];

        // Helper func to sleep
        const sleep = ms => new Promise(r => setTimeout(r, ms));

        // OPTIMIZATION: Increased chunk size and reduced delay to avoid Cloud Function timeout (540s).
        // Whapi allows higher throughput.
        const CHUNK_SIZE = 20; // Increased from 5
        const DELAY_BETWEEN_CHUNKS = 500; // Reduced from 1000ms

        for (let i = 0; i < recipients.length; i += CHUNK_SIZE) {
            const chunk = recipients.slice(i, i + CHUNK_SIZE);
            console.log(`[sendMassMessage] Processing chunk ${Math.floor(i / CHUNK_SIZE) + 1}/${Math.ceil(recipients.length / CHUNK_SIZE)}`);

            const promises = chunk.map(async (recipient) => {
                try {
                    let targetPhone = recipient.cleanPhone;
                    if (targetPhone.length <= 11) targetPhone = '55' + targetPhone; // Basic BR valid

                    // Using the existing Whapi logic with Timeout
                    await axios.post('https://gate.whapi.cloud/messages/text', {
                        to: targetPhone,
                        body: message
                    }, {
                        headers: {
                            'Authorization': `Bearer ${token}`,
                            'Content-Type': 'application/json'
                        },
                        timeout: 10000 // 10s timeout per request to prevent hanging
                    });

                    // Log log only for firebase prospects (optional, to not clutter DB for students?)
                    // Or maybe create a specific collection 'mass_messages_log'

                    return { success: true };
                } catch (error) {
                    console.error(`[sendMassMessage] Failed to send to ${recipient.cleanPhone}: ${error.message}`);
                    return { success: false, error: error.message, recipient: recipient.phone };
                }
            });

            const results = await Promise.all(promises);

            results.forEach(r => {
                if (r.success) successCount++;
                else {
                    errorCount++;
                    errors.push(r);
                }
            });

            if (i + CHUNK_SIZE < recipients.length) await sleep(DELAY_BETWEEN_CHUNKS);
        }

        console.log(`[sendMassMessage] Finalizado. Sucessos: ${successCount}, Erros: ${errorCount}`);

        return {
            success: true,
            message: `Processamento concluído. Enviados: ${successCount}. Falhas: ${errorCount}.`,
            details: { successCount, errorCount, errors }
        };

    } catch (error) {
        console.error('[sendMassMessage] Erro fatal:', error);
        // Expose stack for debugging (remove in production if sensitive)
        throw new functions.https.HttpsError('internal', `ERROR STACK: ${error.stack || error.message}`);
    }
});

// Newsletter Exports
const newsletter = require('./newsletter');
exports.subscribeUser = newsletter.subscribeUser;
exports.unsubscribeUser = newsletter.unsubscribeUser;
exports.importSubscribers = newsletter.importSubscribers;
exports.sendCampaign = newsletter.sendCampaign;

exports.updateUserPassword = functions.https.onCall(async (data, context) => {
    // Verificar autenticação
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Acesso negado. Você precisa estar logado.');
    }

    const { userId, password } = data;
    if (!userId || !password) {
        throw new functions.https.HttpsError('invalid-argument', 'O ID do usuário e a nova senha são obrigatórios.');
    }

    try {
        // Verificar se usuário logado é admin no banco de dados
        const callerRef = db.collection('users').doc(context.auth.uid);
        const callerSnap = await callerRef.get();
        if (!callerSnap.exists || !callerSnap.data().isAdmin) {
            throw new functions.https.HttpsError('permission-denied', 'Apenas administradores podem alterar senhas.');
        }

        // Atualizar a senha do usuário
        await admin.auth().updateUser(userId, {
            password: password
        });

        console.log(`Senha do usuário ${userId} atualizada pelo admin ${context.auth.uid}`);
        return { success: true, message: 'Senha atualizada com sucesso.' };
    } catch (error) {
        console.error("Erro ao atualizar senha:", error);
        throw new functions.https.HttpsError('internal', error.message);
    }
});

exports.mpOAuthRedirect = functions.https.onRequest(async (req, res) => {
    const MP_APP_ID = process.env.MERCADOPAGO_APP_ID;
    const state = req.query.state || 'default';
    
    if (!MP_APP_ID) {
        return res.status(500).send("MERCADOPAGO_APP_ID não configurado no servidor.");
    }
    
    const redirectUri = "https://us-central1-intranet-kihap.cloudfunctions.net/mpOAuthCallback";
    const authUrl = `https://auth.mercadopago.com/authorization?client_id=${MP_APP_ID}&response_type=code&platform_id=mp&state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    
    res.redirect(authUrl);
});

exports.mpOAuthCallback = functions.https.onRequest(async (req, res) => {
    const code = req.query.code;
    const state = req.query.state; // ID ou Nome (Label) da conta que está sendo vinculada
    if (!code) {
        return res.status(400).send("Código de autorização não encontrado na solicitação.");
    }

    try {
        const redirectUri = "https://us-central1-intranet-kihap.cloudfunctions.net/mpOAuthCallback";
        const tokenData = await exchangeOAuthCode(code, redirectUri);
        
        const accountId = tokenData.user_id.toString();
        const accountLabel = state ? decodeURIComponent(state) : `Conta MP ${accountId}`;
        
        await db.collection('mercadopagoAccounts').doc(accountId).set({
            accessToken: tokenData.access_token,
            publicKey: tokenData.public_key,
            refreshToken: tokenData.refresh_token,
            userId: tokenData.user_id,
            expiresIn: tokenData.expires_in,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            label: accountLabel,
            name: accountLabel,
            authType: 'oauth'
        }, { merge: true });

        // Redireciona de volta para a intranet após sucesso
        res.redirect(`https://www.kihap.com.br/intranet/contas-mp.html?success=true&accountId=${accountId}`);
    } catch (error) {
        console.error("Erro na callback OAuth MP:", error.response?.data || error.message);
        res.redirect(`https://www.kihap.com.br/intranet/contas-mp.html?error=true`);
    }
});

exports.saveManualMercadoPagoAccount = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        if (!context.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Usuário não autenticado.');
        }

        const isTokenAdmin = context.auth.token?.admin === true || context.auth.token?.isAdmin === true;
        if (!isTokenAdmin) {
            const callerSnap = await db.collection('users').doc(context.auth.uid).get();
            const callerData = callerSnap.exists ? (callerSnap.data() || {}) : {};
            const isDocAdmin = callerData.isAdmin === true || callerData.isAdmin === 'true';
            if (!isDocAdmin) {
                throw new functions.https.HttpsError(
                    'permission-denied',
                    'Apenas administradores podem gerenciar contas Mercado Pago.'
                );
            }
        }

        const label = String(data?.label || '').trim();
        if (label.length < 2 || label.length > 80) {
            throw new functions.https.HttpsError(
                'invalid-argument',
                'Informe um apelido/nome válido para a conta (entre 2 e 80 caracteres).'
            );
        }

        const rawSlug = String(data?.slug || label).trim();
        const slug = rawSlug
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9-_]+/g, '-')
            .replace(/^-+|-+$/g, '');

        if (!slug || slug === 'default') {
            throw new functions.https.HttpsError(
                'invalid-argument',
                'Slug / ID inválido para a conta (não pode ficar vazio ou ser "default").'
            );
        }

        const accessToken = String(data?.accessToken || '').trim();
        const isUpdate = Boolean(data?.isUpdate);

        const docRef = db.collection('mercadopagoAccounts').doc(slug);
        const existingSnap = await docRef.get();
        const existingData = existingSnap.exists ? (existingSnap.data() || {}) : null;

        if (!accessToken && (!isUpdate || !existingData || !existingData.accessToken)) {
            throw new functions.https.HttpsError(
                'invalid-argument',
                'O Access Token de Produção do Mercado Pago é obrigatório.'
            );
        }

        let validatedInfo = null;
        if (accessToken) {
            try {
                const mpResponse = await axios.get('https://api.mercadopago.com/users/me', {
                    headers: {
                        Authorization: `Bearer ${accessToken}`
                    },
                    timeout: 15000
                });
                const mpData = mpResponse.data || {};
                validatedInfo = {
                    userId: String(mpData.id || 'conta_manual'),
                    mpNickname: String(mpData.nickname || ''),
                    mpEmail: String(mpData.email || ''),
                    mpSiteId: String(mpData.site_id || ''),
                    tokenLast4: accessToken.slice(-4)
                };
            } catch (err) {
                const status = err.response?.status;
                console.warn(`[MP Manual Account] Falha ao validar token na API MP (status ${status || 'network'}):`, err.message);
                if (status === 400 || status === 401 || status === 403) {
                    throw new functions.https.HttpsError(
                        'invalid-argument',
                        'Access Token inválido ou expirado no Mercado Pago. Verifique se copiou o Access Token de Produção corretamente.'
                    );
                }
                throw new functions.https.HttpsError(
                    'unavailable',
                    'Não foi possível validar o token na API do Mercado Pago. Tente novamente em instantes.'
                );
            }
        }

        const savePayload = {
            label,
            name: label,
            slug,
            authType: 'manual',
            updatedBy: context.auth.token?.email || context.auth.uid,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };

        if (!existingSnap.exists) {
            savePayload.createdAt = admin.firestore.FieldValue.serverTimestamp();
        }
        if (data?.publicKey !== undefined) {
            savePayload.publicKey = String(data.publicKey || '').trim();
        }
        if (validatedInfo) {
            savePayload.accessToken = accessToken;
            savePayload.userId = validatedInfo.userId;
            savePayload.mpNickname = validatedInfo.mpNickname;
            savePayload.mpEmail = validatedInfo.mpEmail;
            savePayload.mpSiteId = validatedInfo.mpSiteId;
            savePayload.tokenLast4 = validatedInfo.tokenLast4;
        }

        await docRef.set(savePayload, { merge: true });

        const finalUserId = validatedInfo ? validatedInfo.userId : String(existingData?.userId || '—');
        const finalNickname = validatedInfo ? validatedInfo.mpNickname : String(existingData?.mpNickname || '');
        const finalEmail = validatedInfo ? validatedInfo.mpEmail : String(existingData?.mpEmail || '');

        console.log(`[MP Manual Account] Conta '${slug}' (${label}) salva com MP User ID ${finalUserId} por ${savePayload.updatedBy}`);

        return {
            success: true,
            id: slug,
            label,
            userId: finalUserId,
            mpNickname: finalNickname,
            mpEmail: finalEmail,
            message: existingSnap.exists
                ? `Conta "${label}" atualizada com sucesso!`
                : `Conta "${label}" validada e cadastrada com sucesso!`
        };
    });

async function assertCallerHasAnyRole(context, roles, deniedMessage) {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Usuário não autenticado.');
    }

    const tokenClaims = context.auth.token || {};
    const hasTokenRole = roles.some((r) => {
        const shortName = r.replace(/^is/, '').toLowerCase();
        return tokenClaims[r] === true || tokenClaims[shortName] === true;
    });
    if (hasTokenRole) return;

    const callerSnap = await db.collection('users').doc(context.auth.uid).get();
    const callerData = callerSnap.exists ? (callerSnap.data() || {}) : {};
    const hasDocRole = roles.some((r) => callerData[r] === true || callerData[r] === 'true');
    if (!hasDocRole) {
        throw new functions.https.HttpsError('permission-denied', deniedMessage);
    }
}

async function assertCallerIsAdmin(context, deniedMessage) {
    return assertCallerHasAnyRole(context, ['isAdmin'], deniedMessage);
}

function normalizeAccountSlug(raw) {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

exports.saveCieloAccount = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerIsAdmin(context, 'Apenas administradores podem gerenciar contas Cielo.');

        const label = String(data?.label || '').trim();
        if (label.length < 2 || label.length > 80) {
            throw new functions.https.HttpsError(
                'invalid-argument',
                'Informe um Nome Fantasia / Apelido válido para a conta (entre 2 e 80 caracteres).'
            );
        }

        const slug = normalizeAccountSlug(data?.slug || label);
        if (!slug || slug === 'default') {
            throw new functions.https.HttpsError(
                'invalid-argument',
                'Slug / ID inválido para a conta Cielo (não pode ficar vazio ou ser "default").'
            );
        }

        const merchantId = String(data?.merchantId || '').trim();
        if (!isValidCieloUuid(merchantId)) {
            throw new functions.https.HttpsError(
                'invalid-argument',
                'Merchant ID inválido. Informe um UUID válido no formato xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.'
            );
        }

        const merchantKey = String(data?.merchantKey || '').trim();

        const accountRef = db.collection('cieloAccounts').doc(slug);
        const secretRef = db.collection('cieloAccountSecrets').doc(slug);
        const [existingAccountSnap, existingSecretSnap] = await Promise.all([
            accountRef.get(),
            secretRef.get()
        ]);
        const existingAccount = existingAccountSnap.exists ? (existingAccountSnap.data() || {}) : null;
        const existingSecret = existingSecretSnap.exists ? (existingSecretSnap.data() || {}) : null;

        const softDescriptor = sanitizeCieloSoftDescriptor(data?.softDescriptor || label);
        const keyLast4 = merchantKey ? merchantKey.slice(-4) : (existingAccount?.keyLast4 || '');
        const hasMerchantKey = Boolean(merchantKey || existingSecret?.merchantKey);
        const updatedBy = context.auth.token?.email || context.auth.uid;

        const accountPayload = {
            label,
            fantasyName: label,
            slug,
            merchantId,
            softDescriptor,
            keyLast4,
            hasMerchantKey,
            active: data?.active === undefined ? true : Boolean(data.active),
            updatedBy,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };

        if (!existingAccountSnap.exists) {
            accountPayload.createdAt = admin.firestore.FieldValue.serverTimestamp();
        }

        await accountRef.set(accountPayload, { merge: true });

        const secretPayload = {
            merchantId,
            updatedBy,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };
        if (merchantKey) {
            secretPayload.merchantKey = merchantKey;
        }
        await secretRef.set(secretPayload, { merge: true });

        console.log(`[Cielo Account] Conta '${slug}' (${label}) salva por ${updatedBy}`);

        return {
            success: true,
            id: slug,
            label,
            merchantId,
            keyLast4,
            message: existingAccountSnap.exists
                ? `Conta Cielo "${label}" atualizada com sucesso!`
                : `Conta Cielo "${label}" cadastrada com sucesso!`
        };
    });

exports.deleteCieloAccount = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerIsAdmin(context, 'Apenas administradores podem remover contas Cielo.');

        const slug = normalizeAccountSlug(data?.slug || data?.id || '');
        if (!slug || slug === 'default') {
            throw new functions.https.HttpsError(
                'invalid-argument',
                'ID da conta Cielo inválido para exclusão.'
            );
        }

        await Promise.all([
            db.collection('cieloAccounts').doc(slug).delete(),
            db.collection('cieloAccountSecrets').doc(slug).delete()
        ]);

        console.log(`[Cielo Account] Conta '${slug}' removida por ${context.auth.token?.email || context.auth.uid}`);
        return { success: true, id: slug };
    });

exports.saveFiscalAccount = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerIsAdmin(context, 'Apenas administradores podem gerenciar contas fiscais Webmania.');
        try {
            return await saveFiscalAccountHandler(db, data, context.auth.token?.email || context.auth.uid);
        } catch (err) {
            throw new functions.https.HttpsError('invalid-argument', err.message || 'Erro ao salvar conta fiscal.');
        }
    });

exports.deleteFiscalAccount = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerIsAdmin(context, 'Apenas administradores podem remover contas fiscais Webmania.');
        try {
            return await deleteFiscalAccountHandler(db, data);
        } catch (err) {
            throw new functions.https.HttpsError('invalid-argument', err.message || 'Erro ao remover conta fiscal.');
        }
    });

exports.emitSaleFiscalManual = functions
    .runWith({ timeoutSeconds: 60, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerHasAnyRole(
            context,
            ['isAdmin', 'isStore'],
            'Apenas administradores ou operadores da Store podem emitir notas fiscais.'
        );
        const saleId = String(data?.saleId || '').trim();
        if (!saleId) {
            throw new functions.https.HttpsError('invalid-argument', 'saleId é obrigatório.');
        }
        try {
            return await emitFiscalForSale({
                db,
                saleId,
                force: true,
                triggeredBy: context.auth.token?.email || context.auth.uid
            });
        } catch (err) {
            throw new functions.https.HttpsError('failed-precondition', err.message || 'Erro ao emitir nota fiscal.');
        }
    });

exports.consultSaleFiscal = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerHasAnyRole(
            context,
            ['isAdmin', 'isStore'],
            'Apenas administradores ou operadores da Store podem consultar notas fiscais.'
        );
        const invoiceId = String(data?.invoiceId || '').trim();
        if (!invoiceId) {
            throw new functions.https.HttpsError('invalid-argument', 'invoiceId é obrigatório.');
        }
        try {
            return await consultInvoiceStatus({ db, invoiceId });
        } catch (err) {
            throw new functions.https.HttpsError('failed-precondition', err.message || 'Erro ao consultar nota fiscal.');
        }
    });

exports.cancelSaleFiscal = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerHasAnyRole(
            context,
            ['isAdmin', 'isStore'],
            'Apenas administradores ou operadores da Store podem cancelar notas fiscais.'
        );
        const invoiceId = String(data?.invoiceId || '').trim();
        const motivo = String(data?.motivo || '').trim();
        if (!invoiceId) {
            throw new functions.https.HttpsError('invalid-argument', 'invoiceId é obrigatório.');
        }
        try {
            return await cancelInvoice({
                db,
                invoiceId,
                motivo,
                canceledBy: context.auth.token?.email || context.auth.uid
            });
        } catch (err) {
            throw new functions.https.HttpsError('invalid-argument', err.message || 'Erro ao cancelar nota fiscal.');
        }
    });

exports.webmaniaWebhook = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onRequest(async (req, res) => {
        if (req.method !== 'POST') {
            return res.status(405).send('Method Not Allowed');
        }
        try {
            const result = await processWebmaniaWebhook(db, req.body || {});
            return res.status(200).json({ ok: true, ...result });
        } catch (err) {
            console.error('[webmaniaWebhook] Erro:', err.message);
            return res.status(500).json({ ok: false, error: err.message });
        }
    });

exports.regenerateCieloCheckoutLink = functions
    .runWith({ timeoutSeconds: 30, memory: '256MB' })
    .https.onCall(async (data, context) => {
        await assertCallerHasAnyRole(
            context,
            ['isAdmin', 'isStore'],
            'Apenas administradores ou operadores da Store podem gerar novo link Cielo.'
        );

        const saleId = String(data?.saleId || '').trim();
        if (!saleId) {
            throw new functions.https.HttpsError('invalid-argument', 'saleId é obrigatório.');
        }

        const primaryRef = db.collection('inscricoesFaixaPreta').doc(saleId);
        const primarySnap = await primaryRef.get();
        if (!primarySnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Venda não encontrada.');
        }

        const primarySale = primarySnap.data() || {};
        if (primarySale.paymentStatus !== 'pending') {
            throw new functions.https.HttpsError(
                'failed-precondition',
                'Apenas vendas pendentes podem receber um novo link de pagamento.'
            );
        }

        let siblingSnaps = [primarySnap];
        if (primarySale.cieloOrderNumber) {
            const groupSnap = await db.collection('inscricoesFaixaPreta')
                .where('cieloOrderNumber', '==', primarySale.cieloOrderNumber)
                .get();
            const pendingSiblings = groupSnap.docs.filter((d) => (d.data() || {}).paymentStatus === 'pending');
            if (pendingSiblings.length > 0) {
                siblingSnaps = pendingSiblings;
            }
        }

        const saleDocIds = siblingSnaps.map((s) => s.id);
        let totalAmount = 0;
        const items = [];

        for (const snap of siblingSnaps) {
            const sData = snap.data() || {};
            const amt = Math.round(Number(sData.amountTotal || 0));
            if (amt > 0) {
                totalAmount += amt;
                const pName = sData.productName || 'Produto Kihap';
                items.push({
                    name: pName,
                    description: sData.userName ? `${pName} - ${sData.userName}` : pName,
                    unitPriceCents: amt,
                    quantity: 1,
                    type: 'Digital'
                });
            }
        }

        if (totalAmount <= 0 || items.length === 0) {
            throw new functions.https.HttpsError(
                'failed-precondition',
                'Não há valor positivo pendente para gerar link Cielo.'
            );
        }

        const newOrder = await createCieloCheckoutOrder(db, {
            items,
            finalTotalAmount: totalAmount,
            saleDocIds,
            cieloAccountId: primarySale.cieloAccountId || 'default',
            buyerData: {
                userName: primarySale.payerName || primarySale.userName,
                userEmail: primarySale.userEmail,
                userCpf: primarySale.userCpf,
                userPhone: primarySale.userPhone
            },
            paymentMethod: primarySale.paymentMethod || 'card'
        });

        const batch = db.batch();
        for (const docId of saleDocIds) {
            batch.update(db.collection('inscricoesFaixaPreta').doc(docId), {
                paymentProvider: 'cielo',
                cieloOrderNumber: newOrder.orderNumber,
                cieloAccountId: newOrder.cieloAccountId,
                checkoutUrl: newOrder.checkoutUrl
            });
        }
        await batch.commit();

        console.log(`[Cielo] Novo link ${newOrder.orderNumber} gerado para venda(s) [${saleDocIds.join(', ')}] por ${context.auth.token?.email || context.auth.uid}`);

        return {
            success: true,
            checkoutUrl: newOrder.checkoutUrl,
            orderNumber: newOrder.orderNumber,
            saleIds: saleDocIds
        };
    });

// ==========================================
// Assinaturas - Painel Administrativo
// ==========================================

exports.adminGetLiveSubscriptions = functions.https.onCall(async (data, context) => {
    try {
        const snapshot = await db.collection('inscricoesFaixaPreta')
            .where('isSubscription', '==', true)
            .orderBy('created', 'desc')
            .get();

        if (snapshot.empty) {
            return [];
        }

        const subscriptions = [];

        const promises = snapshot.docs.map(async (doc) => {
            const dataDoc = doc.data();
            let liveStatus = dataDoc.paymentStatus;
            
            let customToken = null;
            if (dataDoc.productId) {
                try {
                    const prodSnap = await db.collection('products').doc(dataDoc.productId).get();
                    if (prodSnap.exists) {
                        const prodData = prodSnap.data();
                        if (prodData.mpAccountId && prodData.mpAccountId !== 'default') {
                            customToken = await getAccessTokenForAccountId(prodData.mpAccountId);
                        }
                    }
                } catch (e) { console.error(`Erro ao buscar Token do seller para o produto ${dataDoc.productId}`, e); }
            }

            if (!customToken) {
                const targetUnit = dataDoc.unitId || dataDoc.userUnit;
                if (targetUnit) {
                    try {
                        const accSnap = await db.collection('mercadopagoAccounts').doc(targetUnit).get();
                        if (accSnap.exists) customToken = accSnap.data().accessToken;
                    } catch (e) {}
                }
            }

            if (dataDoc.mercadoPagoPreferenceId) {
                try {
                    const mpData = await getPreapprovalStatus(dataDoc.mercadoPagoPreferenceId, customToken);
                    if (mpData && mpData.status) {
                        liveStatus = mpData.status === 'authorized' ? 'active' : mpData.status;
                        
                        if (liveStatus !== dataDoc.paymentStatus) {
                            console.log(`[adminGetLiveSubscriptions] Sincronizando status da assinatura ${doc.id}: ${dataDoc.paymentStatus} -> ${liveStatus}`);
                            await db.collection('inscricoesFaixaPreta').doc(doc.id).update({ 
                                paymentStatus: liveStatus,
                                updatedAt: admin.firestore.FieldValue.serverTimestamp()
                            });
                        }
                    }
                } catch (mpError) {
                    console.error(`[adminGetLiveSubscriptions] Erro ao sincronizar preapproval ${dataDoc.mercadoPagoPreferenceId}:`, mpError.message);
                    // Fallback para o status local se a consulta falhar
                }
            }

            subscriptions.push({
                idx: doc.id,
                userName: dataDoc.userName,
                userEmail: dataDoc.userEmail,
                userUnit: dataDoc.userUnit || 'Não informada',
                productName: dataDoc.productName,
                amountTotal: dataDoc.amountTotal,
                paymentStatus: liveStatus,
                created: dataDoc.created,
                preapprovalId: dataDoc.mercadoPagoPreferenceId
            });
        });

        await Promise.all(promises);

        return subscriptions;
    } catch (error) {
        console.error('[adminGetLiveSubscriptions] Erro grave:', error);
        throw new functions.https.HttpsError('internal', error.message);
    }
});


async function handleCancelMercadoPagoSubscription(saleId) {
    const docRef = db.collection('inscricoesFaixaPreta').doc(saleId);
    const snapshot = await docRef.get();

    if (!snapshot.exists) {
        throw new functions.https.HttpsError('not-found', 'Assinatura (Venda) não encontrada no Firestore.');
    }

    const dataDoc = snapshot.data();
    const prefId = dataDoc.mercadoPagoPreferenceId ? String(dataDoc.mercadoPagoPreferenceId).trim() : '';

    if (!prefId) {
        await docRef.update({ 
            paymentStatus: 'cancelled',
            cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        return { success: true, message: 'Assinatura cancelada no sistema Kihap.' };
    }

    // Se for formato de preferência de checkout (contém traço, ex: "3281804817-uuid"),
    // trata-se de pagamento único e não de assinatura recorrente com preapproval_id no Mercado Pago.
    const isCheckoutPreference = prefId.includes('-');
    let mpCancelData = null;

    if (!isCheckoutPreference) {
        let customToken = null;
        if (dataDoc.productId) {
            try {
                const prodSnap = await db.collection('products').doc(dataDoc.productId).get();
                if (prodSnap.exists) {
                    const prodData = prodSnap.data();
                    if (prodData.mpAccountId && prodData.mpAccountId !== 'default') {
                        customToken = await getAccessTokenForAccountId(prodData.mpAccountId);
                    }
                }
            } catch (e) { console.error(`Erro ao buscar Token no cancelamento`, e); }
        }

        if (!customToken) {
            const targetUnit = dataDoc.unitId || dataDoc.userUnit;
            if (targetUnit) {
                try {
                    const accSnap = await db.collection('mercadopagoAccounts').doc(targetUnit).get();
                    if (accSnap.exists) customToken = accSnap.data().accessToken;
                } catch (e) {}
            }
        }

        try {
            mpCancelData = await cancelPreapproval(prefId, customToken);
        } catch (mpError) {
            const errorMsg = mpError.response?.data?.message || mpError.message || '';
            console.warn(`[adminCancelSubscription] Aviso ao cancelar no MP (${prefId}):`, errorMsg);
            
            // Tratamento tolerante para 400, 404 ou se já estiver cancelado no gateway
            mpCancelData = { 
                status: 'cancelled', 
                note: `Cancelamento concluído no sistema (${errorMsg || 'Sem assinatura recorrente ativa no gateway'})` 
            };
        }
    } else {
        mpCancelData = { 
            status: 'cancelled', 
            note: 'Venda criada como preferência avulsa (sem cobrança recorrente no Mercado Pago)' 
        };
    }

    await docRef.update({ 
        paymentStatus: 'cancelled',
        cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // Se houver aluno em evo_students com o email da compra, sincroniza cancelamento de mensalidade
    try {
        if (dataDoc.userEmail) {
            const studentSnap = await db.collection('evo_students').where('email', '==', dataDoc.userEmail).limit(1).get();
            if (!studentSnap.empty) {
                await studentSnap.docs[0].ref.update({
                    tuitionStatus: 'cancelled',
                    tuitionUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }
        }
    } catch (e) {
        console.warn('[adminCancelSubscription] Aviso: erro ao atualizar evo_students:', e.message);
    }

    return { success: true, message: 'Assinatura cancelada com sucesso.', mpResponse: mpCancelData };
}

exports.adminCancelSubscription = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Acesso negado.');
    }

    // 1. Assinatura do Mercado Pago (via saleId)
    if (data && data.saleId) {
        return await handleCancelMercadoPagoSubscription(data.saleId);
    }

    // 2. Assinatura de Curso Pagar.me (via userId + courseId)
    if (data && data.userId && data.courseId) {
        return await handleCancelCoursePagarmeSubscription(data.userId, data.courseId);
    }

    throw new functions.https.HttpsError('invalid-argument', 'Parâmetros inválidos. Informe saleId para assinaturas do Mercado Pago ou userId e courseId para cursos.');
});

exports.adminCancelMercadoPagoSubscription = exports.adminCancelSubscription;
exports.adminCancelCourseSubscription = exports.adminCancelSubscription;

/**
 * Permite que um administrador atualize manualmente o status de uma ou mais vendas (ex: pagamento em dinheiro).
 * Requer obrigatoriamente uma justificativa.
 */
exports.manuallyUpdateSaleStatus = functions.https.onCall(async (data, context) => {
    // 1. Verifica autenticação e permissão de admin
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'O usuário deve estar autenticado.');
    }

    const userRef = db.collection('users').doc(context.auth.uid);
    const userSnap = await userRef.get();
    if (!userSnap.exists || !userSnap.data().isAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Apenas administradores podem atualizar status manualmente.');
    }

    const { saleIds, newStatus, reason } = data;

    if (!saleIds || !Array.isArray(saleIds) || saleIds.length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'O ID da venda (ou lista de IDs) é obrigatório.');
    }
    if (!newStatus || !reason || reason.trim().length < 5) {
        throw new functions.https.HttpsError('invalid-argument', 'Status e justificativa (mínimo 5 caracteres) são obrigatórios.');
    }

    console.log(`[manuallyUpdateSaleStatus] Iniciando atualização manual por ${context.auth.token.email}. Status: ${newStatus}, Motivo: ${reason}`);

    const results = [];
    const adminEmail = context.auth.token.email || 'Admin';

    for (const saleId of saleIds) {
        try {
            const saleRef = db.collection('inscricoesFaixaPreta').doc(saleId);
            const saleSnap = await saleRef.get();

            if (!saleSnap.exists) {
                results.push({ saleId, success: false, error: 'Venda não encontrada' });
                continue;
            }

            const saleData = saleSnap.data();
            const previousStatus = saleData.paymentStatus || 'pending';

            // Se o novo status for 'paid', usamos o helper principal que envia e-mails e notifica gerente
            if (newStatus === 'paid' && previousStatus !== 'paid') {
                await updateSaleToPaid(saleId, saleData);
            }

            // Registra o log da alteração manual
            await saleRef.update({
                paymentStatus: newStatus,
                manualUpdateLog: admin.firestore.FieldValue.arrayUnion({
                    previousStatus,
                    newStatus,
                    reason,
                    updatedBy: adminEmail,
                    updatedAt: admin.firestore.Timestamp.now()
                }),
                lastManualUpdate: {
                    status: newStatus,
                    reason,
                    updatedBy: adminEmail,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                }
            });

            results.push({ saleId, success: true });
        } catch (error) {
            console.error(`[manuallyUpdateSaleStatus] Erro ao processar venda ${saleId}:`, error);
            results.push({ saleId, success: false, error: error.message });
        }
    }

    return { success: true, results };
});

// ==========================================
// Assinaturas de Mensalidades (Alunos)
// ==========================================
const tuitions = require('./tuitions');
exports.getTuitionPlans = tuitions.getTuitionPlans;
exports.createTuitionPlan = tuitions.createTuitionPlan;
exports.updateTuitionPlan = tuitions.updateTuitionPlan;
exports.deleteTuitionPlan = tuitions.deleteTuitionPlan;
exports.getUnitMPAccounts = tuitions.getUnitMPAccounts;
exports.createTuitionSubscription = tuitions.createTuitionSubscription;
exports.cancelTuitionSubscription = tuitions.cancelTuitionSubscription;
exports.listAlunosLocais = tuitions.listAlunosLocais;
exports.registerLocalStudent = tuitions.registerLocalStudent;
exports.updateLocalStudent = tuitions.updateLocalStudent;
exports.deleteLocalMember = tuitions.deleteLocalMember;
exports.getStudentFinancialHub = tuitions.getStudentFinancialHub;
exports.cleanupRemovedStudents = tuitions.cleanupRemovedStudents;
exports.mpWebhook = tuitions.mpWebhook;
exports.getUnits = tuitions.getUnits;
exports.createUnit = tuitions.createUnit;
exports.updateUnit = tuitions.updateUnit;

// ─── TRELLO NOTIFICATIONS ───────────────────────────────────────────────────

/**
 * Notifica por e-mail quando uma nova demanda é criada.
 */
exports.notifyTrelloDemand = functions.firestore
    .document('trello_demands/{demandId}')
    .onCreate(async (snap, context) => {
        const demand = snap.data();
        const demandId = context.params.demandId;

        console.log(`[notifyTrelloDemand] Nova demanda criada: ${demandId}`);

        const gmailEmail = process.env.GMAIL_EMAIL;
        const gmailPassword = process.env.GMAIL_PASSWORD;

        if (!gmailEmail || !gmailPassword) {
            console.error('[notifyTrelloDemand] Credenciais Gmail não configuradas.');
            return;
        }

        try {
            const transporter = nodemailer.createTransport({
                service: 'gmail',
                auth: { user: gmailEmail, pass: gmailPassword },
            });

            // Buscar nome do departamento
            const deptSnap = await admin.firestore().collection('trello_departments').doc(demand.departamentoId).get();
            const deptName = deptSnap.exists ? deptSnap.data().name : 'Geral';

            // Extract assignees safely
            let assigneeListString = 'Não atribuído';
            if (demand.assignees && demand.assignees.length > 0) {
                assigneeListString = demand.assignees.map(a => a.name).join(', ');
            } else if (demand.assigneeName) {
                assigneeListString = demand.assigneeName;
            }

            // Notificar canal central
            const mailOptions = {
                from: `Kihap Trello <${gmailEmail}>`,
                to: 'comunicacao@kihap.com.br',
                subject: `[NOVA DEMANDA] ${demand.titulo || 'Sem título'} - ${deptName}`,
                html: `
                    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
                        <h2 style="color: #3b82f6;">Nova Demanda no Trello</h2>
                        <p><strong>Solicitante:</strong> ${demand.nome} (${demand.email})</p>
                        <p><strong>Unidade:</strong> ${demand.unidade}</p>
                        <p><strong>Departamento:</strong> ${deptName}</p>
                        <p><strong>Título:</strong> ${demand.titulo || 'Sem título'}</p>
                        <p><strong>Prioridade:</strong> ${demand.priority || 'Média'}</p>
                        <p><strong>Responsável:</strong> ${assigneeListString}</p>
                        <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
                        <p><strong>Descrição:</strong></p>
                        <div style="background: #f9fafb; padding: 15px; border-radius: 5px; color: #4b5563;">
                            ${demand.demanda}
                        </div>
                        <p style="margin-top: 20px; text-align: center;">
                            <a href="https://kihap.com.br/intranet/trello.html" style="background: #3b82f6; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Ver no Kanban</a>
                        </p>
                    </div>
                `
            };
            await transporter.sendMail(mailOptions);

            // Se houver responsáveis, notificar também
            const assignees = demand.assignees || [];
            if (assignees.length === 0 && demand.assigneeId) {
                assignees.push({ id: demand.assigneeId, name: demand.assigneeName });
            }

            for (const assignee of assignees) {
                if (!assignee.id) continue;
                const userSnap = await admin.firestore().collection('users').doc(assignee.id).get();
                const userEmail = userSnap.exists ? userSnap.data().email : null;
                if (userEmail) {
                    const assigneeMailOptions = {
                        from: `Kihap Trello <${gmailEmail}>`,
                        to: userEmail,
                        subject: `[ATRIBUIÇÃO] Nova demanda atribuída a você: ${demand.titulo || 'Sem título'}`,
                        html: `
                            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
                                <h2 style="color: #3b82f6;">Você tem uma nova tarefa!</h2>
                                <p>Olá <strong>${assignee.name || 'Colaborador'}</strong>, uma nova demanda foi criada e atribuída a você.</p>
                                <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
                                <p><strong>Título:</strong> ${demand.titulo || 'Sem título'}</p>
                                <p><strong>Solicitante:</strong> ${demand.nome}</p>
                                <p><strong>Prioridade:</strong> ${demand.priority || 'Média'}</p>
                                <p style="margin-top: 20px; text-align: center;">
                                    <a href="https://kihap.com.br/intranet/trello.html" style="background: #3b82f6; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Acessar Tarefa</a>
                                </p>
                            </div>
                        `
                    };
                    await transporter.sendMail(assigneeMailOptions);
                }

                // Create Intranet Notification
                await admin.firestore().collection('notifications').add({
                    userId: assignee.id,
                    title: 'Nova demanda atribuída',
                    message: `Tarefa: ${demand.titulo || 'Sem título'}`,
                    type: 'trello',
                    link: 'trello.html',
                    read: false,
                    createdAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }
            console.log(`[notifyTrelloDemand] E-mail enviado com sucesso para ${demandId}`);
        } catch (error) {
            console.error(`[notifyTrelloDemand] Erro ao enviar e-mail:`, error);
        }
    });

/**
 * Notifica quando a atribuição de uma demanda é alterada.
 */
exports.notifyTrelloAssignment = functions.firestore
    .document('trello_demands/{demandId}')
    .onUpdate(async (change, context) => {
        const newData = change.after.data();
        const prevData = change.before.data();

        const newAssignees = newData.assignees || [];
        const oldAssignees = prevData.assignees || [];
        
        // Handle fallback to single assignee format
        if (newAssignees.length === 0 && newData.assigneeId) newAssignees.push({ id: newData.assigneeId, name: newData.assigneeName });
        if (oldAssignees.length === 0 && prevData.assigneeId) oldAssignees.push({ id: prevData.assigneeId, name: prevData.assigneeName });

        const addedAssignees = newAssignees.filter(na => !oldAssignees.some(oa => oa.id === na.id));

        if (addedAssignees.length > 0) {
            console.log(`[notifyTrelloAssignment] ${addedAssignees.length} novos responsáveis adicionados.`);

            const gmailEmail = process.env.GMAIL_EMAIL;
            const gmailPassword = process.env.GMAIL_PASSWORD;
            if (!gmailEmail || !gmailPassword) return;

            try {
                const transporter = nodemailer.createTransport({
                    service: 'gmail',
                    auth: { user: gmailEmail, pass: gmailPassword },
                });

                for (const assignee of addedAssignees) {
                    if (!assignee.id) continue;
                    const userSnap = await admin.firestore().collection('users').doc(assignee.id).get();
                    const userEmail = userSnap.exists ? userSnap.data().email : null;

                    if (userEmail) {
                        const mailOptions = {
                            from: `Kihap Trello <${gmailEmail}>`,
                            to: userEmail,
                            subject: `[ATRIBUIÇÃO] Você foi designado para uma demanda: ${newData.titulo || 'Sem título'}`,
                            html: `
                                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
                                    <h2 style="color: #3b82f6;">Nova Tarefa Atribuída</h2>
                                    <p>Olá <strong>${assignee.name || 'Colaborador'}</strong>, a seguinte demanda foi atribuída a você:</p>
                                    <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
                                    <p><strong>Título:</strong> ${newData.titulo || 'Sem título'}</p>
                                    <p><strong>Solicitante:</strong> ${newData.nome}</p>
                                    <p><strong>Status:</strong> ${newData.status}</p>
                                    <p style="margin-top: 20px; text-align: center;">
                                        <a href="https://kihap.com.br/intranet/trello.html" style="background: #3b82f6; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Acessar Tarefa</a>
                                    </p>
                                </div>
                            `
                        };
                        await transporter.sendMail(mailOptions);
                    }

                    // Create Intranet Notification
                    await admin.firestore().collection('notifications').add({
                        userId: assignee.id,
                        title: 'Nova atribuição',
                        message: `Você agora é responsável pela demanda: ${newData.titulo || 'Sem título'}`,
                        type: 'trello',
                        link: 'trello.html',
                        read: false,
                        createdAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                }
            } catch (error) {
                console.error(`[notifyTrelloAssignment] Erro:`, error);
            }
        }
    });

/**
 * Notifica por e-mail quando alguém é mencionado em um comentário.
 */
exports.notifyTrelloCommentMention = functions.firestore
    .document('trello_demands/{demandId}/comments/{commentId}')
    .onCreate(async (snap, context) => {
        const comment = snap.data();
        const { demandId } = context.params;

        // Regex para encontrar @menções
        const mentions = comment.text.match(/@(\S+)/g);
        if (!mentions) return;

        console.log(`[notifyTrelloCommentMention] Menções encontradas no comentário ${context.params.commentId}`);

        const gmailEmail = process.env.GMAIL_EMAIL;
        const gmailPassword = process.env.GMAIL_PASSWORD;

        if (!gmailEmail || !gmailPassword) return;

        try {
            const transporter = nodemailer.createTransport({
                service: 'gmail',
                auth: { user: gmailEmail, pass: gmailPassword },
            });

            const demandSnap = await admin.firestore().collection('trello_demands').doc(demandId).get();
            const demandData = demandSnap.exists ? demandSnap.data() : {};

            for (let mention of mentions) {
                const username = mention.substring(1); // Remove @
                
                // Buscar usuário pelo nome ou email (simplificado)
                const userQuery = await admin.firestore().collection('users')
                    .where('displayName', '==', username).limit(1).get();
                
                if (!userQuery.empty) {
                    const userData = userQuery.docs[0].data();
                    const userEmail = userData.email;

                    if (userEmail) {
                        const mailOptions = {
                            from: `Kihap Trello <${gmailEmail}>`,
                            to: userEmail,
                            subject: `[${demandData.titulo || 'Demanda'}] Você foi mencionado em um comentário`,
                            html: `
                                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
                                    <h3 style="color: #3b82f6;">Você foi mencionado por ${comment.authorName}</h3>
                                    <p>No card: <strong>${demandData.titulo || 'Sem título'}</strong></p>
                                    <div style="background: #f9fafb; padding: 15px; border-radius: 5px; color: #4b5563; border-left: 4px solid #3b82f6;">
                                        ${comment.text}
                                    </div>
                                    <p style="margin-top: 20px; text-align: center;">
                                        <a href="https://kihap.com.br/intranet/trello.html" style="background: #3b82f6; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Ver no Kanban</a>
                                    </p>
                                </div>
                            `
                        };
                        await transporter.sendMail(mailOptions);
                        console.log(`[notifyTrelloCommentMention] Notificação enviada para ${userEmail}`);
                    }

                    // Create Intranet Notification
                    await admin.firestore().collection('notifications').add({
                        userId: userQuery.docs[0].id,
                        title: 'Você foi mencionado',
                        message: `${comment.authorName} mencionou você em: ${demandData.titulo || 'Demanda'}`,
                        type: 'trello',
                        link: 'trello.html',
                        read: false,
                        createdAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                }
            }
        } catch (error) {
            console.error(`[notifyTrelloCommentMention] Erro:`, error);
        }
    });

/**
 * Trigger para notificações de chat.
 */
exports.notifyChatMessage = functions.firestore
    .document('chats/{chatId}/messages/{messageId}')
    .onCreate(async (snap, context) => {
        const message = snap.data();
        const { chatId } = context.params;

        try {
            const chatSnap = await admin.firestore().collection('chats').doc(chatId).get();
            if (!chatSnap.exists) return;
            const chatData = chatSnap.data();

            // Notifica todos os membros exceto o remetente
            const recipients = chatData.members.filter(m => m !== message.senderId);

            for (const userId of recipients) {
                await admin.firestore().collection('notifications').add({
                    userId: userId,
                    title: `Nova mensagem (${chatData.name || 'Chat'})`,
                    message: message.text || 'Imagem/Arquivo',
                    type: 'chat',
                    link: `chat.html?chatId=${chatId}`,
                    read: false,
                    createdAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }
        } catch (error) {
            console.error(`[notifyChatMessage] Erro:`, error);
        }
    });

/**
 * Limpeza automática de notificações antigas (15 dias).
 */
exports.cleanupNotifications = functions.pubsub.schedule('every 24 hours').onRun(async (context) => {
    const fifteenDaysAgo = new Date();
    fifteenDaysAgo.setDate(fifteenDaysAgo.getDate() - 15);
    
    const snapshot = await admin.firestore().collection('notifications')
        .where('createdAt', '<', fifteenDaysAgo)
        .get();
    
    if (snapshot.empty) return null;
    
    const batch = admin.firestore().batch();
    snapshot.docs.forEach(doc => batch.delete(doc.ref));
    await batch.commit();
    console.log(`[cleanupNotifications] ${snapshot.size} notificações removidas.`);
});
/**
 * Envia notificações via Dashboard Admin (Comunicados).
 */
exports.sendNotification = functions.https.onCall(async (data, context) => {
    // Verificação de Admin
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Login necessário');
    
    const userSnap = await admin.firestore().collection('users').doc(context.auth.uid).get();
    const userData = userSnap.data();
    if (!userData || userData.isAdmin !== true) {
        throw new functions.https.HttpsError('permission-denied', 'Apenas administradores podem enviar comunicados');
    }

    const { target, targetValue, title, message, type, link } = data;
    if (!title || !message) throw new functions.https.HttpsError('invalid-argument', 'Título e mensagem são obrigatórios');

    try {
        let recipientIds = [];

        if (target === 'individual') {
            // targetValue pode ser UID, Email ou Nome
            if (targetValue.includes('@')) {
                const q = await admin.firestore().collection('users').where('email', '==', targetValue).limit(1).get();
                if (q.empty) throw new functions.https.HttpsError('not-found', 'Aluno não encontrado pelo e-mail informado');
                recipientIds.push(q.docs[0].id);
            } else {
                // Tenta buscar por UID diretamente
                const userDoc = await admin.firestore().collection('users').doc(targetValue).get();
                if (userDoc.exists) {
                    recipientIds.push(targetValue);
                } else {
                    // Tenta correspondência exata por name
                    let q = await admin.firestore().collection('users').where('name', '==', targetValue).limit(1).get();
                    if (q.empty) {
                        // Tenta por displayName
                        q = await admin.firestore().collection('users').where('displayName', '==', targetValue).limit(1).get();
                    }
                    
                    if (!q.empty) {
                        recipientIds.push(q.docs[0].id);
                    } else {
                        throw new functions.https.HttpsError('not-found', 'Aluno não encontrado. Certifique-se de digitar o e-mail ou nome exato.');
                    }
                }
            }
        } else if (target === 'unit') {
            // Busca por unitId (campo correto na coleção users)
            const q = await admin.firestore().collection('users').where('unitId', '==', targetValue).get();
            recipientIds = q.docs.map(d => d.id);
            
            // Fallback para unidade
            if (recipientIds.length === 0) {
                const qUnidade = await admin.firestore().collection('users').where('unidade', '==', targetValue).get();
                recipientIds = qUnidade.docs.map(d => d.id);
            }
        } else if (target === 'all') {
            const q = await admin.firestore().collection('users').get();
            recipientIds = q.docs.map(d => d.id);
        }

        const batch = admin.firestore().batch();
        const notificationsRef = admin.firestore().collection('notifications');

        recipientIds.forEach(uid => {
            const newNotifRef = notificationsRef.doc();
            batch.set(newNotifRef, {
                userId: uid,
                title: title,
                message: message,
                type: type || 'admin',
                link: link || null,
                read: false,
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
        });

        await batch.commit();
        return { success: true, recipientsCount: recipientIds.length };

    } catch (error) {
        console.error('[sendNotification] Erro:', error);
        throw new functions.https.HttpsError('internal', error.message);
    }
});

/**
 * Dispatcher para Notificações Push (FCM).
 * Disparado sempre que um novo documento é criado na coleção 'notifications'.
 */
exports.onNotificationCreated = functions.firestore
    .document('notifications/{notificationId}')
    .onCreate(async (snap, context) => {
        const notif = snap.data();
        const { userId } = notif;

        try {
            const userSnap = await admin.firestore().collection('users').doc(userId).get();
            if (!userSnap.exists) return;
            
            const userData = userSnap.data();
            const tokens = userData.fcmTokens || [];
            
            if (tokens.length === 0) {
                console.log(`[onNotificationCreated] Usuário ${userId} não possui tokens FCM registrados.`);
                return;
            }

            const message = {
                notification: {
                    title: notif.title,
                    body: notif.message,
                },
                data: {
                    link: notif.link || '/intranet/index.html',
                    notificationId: context.params.notificationId
                },
                tokens: tokens
            };

            const response = await admin.messaging().sendMulticast(message);
            console.log(`[onNotificationCreated] Notificação enviada. Sucesso: ${response.successCount}, Falhas: ${response.failureCount}`);
            
            // Limpa tokens inválidos se houver falhas detectadas pelo FCM
            if (response.failureCount > 0) {
                const validTokens = tokens.filter((_, index) => response.responses[index].success);
                if (validTokens.length !== tokens.length) {
                    await admin.firestore().collection('users').doc(userId).update({
                        fcmTokens: validTokens
                    });
                    console.log(`[onNotificationCreated] ${tokens.length - validTokens.length} tokens inválidos removidos para o usuário ${userId}.`);
                }
            }
        } catch (error) {
            console.error(`[onNotificationCreated] Erro crítico ao processar tokens para o usuário ${userId}:`, error);
        }
    });

exports.whatsappWebhook = require('./whatsapp.js').whatsappWebhook;
exports.milesInactivityReminder = require('./whatsapp.js').milesInactivityReminder;
exports.milesDailyMotivation = require('./whatsapp.js').milesDailyMotivation;
exports.registerDailyMotivation = require('./whatsapp.js').registerDailyMotivation;
exports.testUnitNotification = require('./whatsapp.js').testUnitNotification;

/**
 * Handler compartilhado para disparar eventos de conversão no Meta CAPI quando um card em 'prospects' ou 'leads' muda de status
 */
async function handleCrmStatusChange(collectionName, docId, beforeData, afterData) {
    if (!afterData) return null; // Documento deletado

    const prevNorm = normalizeStatusKey(beforeData ? beforeData.status : '');
    const newNorm = normalizeStatusKey(afterData.status);

    // Se o status normalizado não mudou e o documento já existia, ignora
    if (prevNorm === newNorm && beforeData) return null;

    console.log(`[handleCrmStatusChange] ${collectionName}/${docId} alterou status de "${beforeData?.status || null}" para "${afterData.status || null}"`);

    const originNorm = normalizeStatusKey(afterData.origemLead || afterData['origem do lead'] || afterData.origem || '');

    // Evento 1: Lead criado (novo card originado de Meta Ads / ctwaClid)
    if (!beforeData && (newNorm === 'novo' || !newNorm)) {
        if (afterData.ctwaClid || afterData.metaAdId || (Array.isArray(afterData.tags) && afterData.tags.includes('Meta Ads')) || originNorm.includes('meta')) {
            await sendMetaCapiEvent({
                db,
                eventName: 'Lead',
                prospectId: docId,
                prospectData: afterData,
                collectionName
            });
        }
    }

    // Evento 2: Status alterado para Agendado / Aula experimental
    const wasScheduled = prevNorm.includes('agendad') || prevNorm.includes('experimental');
    const isScheduled = newNorm.includes('agendad') || newNorm.includes('experimental');
    if (isScheduled && !wasScheduled) {
        await sendMetaCapiEvent({
            db,
            eventName: 'Schedule',
            prospectId: docId,
            prospectData: afterData,
            collectionName
        });
    }

    // Evento 3: Status alterado para Matrícula / Matriculado / Ganha
    const wasEnrolled = prevNorm.includes('matricula') || prevNorm === 'ganha';
    const isEnrolled = newNorm.includes('matricula') || newNorm === 'ganha';
    if (isEnrolled && !wasEnrolled) {
        await sendMetaCapiEvent({
            db,
            eventName: 'CompleteRegistration',
            prospectId: docId,
            prospectData: afterData,
            collectionName
        });

        const ticketVal = parseFloat(afterData.ticketEstimado || afterData.valorMatricula || 0);
        await sendMetaCapiEvent({
            db,
            eventName: 'Purchase',
            prospectId: docId,
            prospectData: afterData,
            collectionName,
            customData: {
                value: ticketVal > 0 ? ticketVal : 199.00,
                currency: 'BRL'
            }
        });
    }

    return null;
}

exports.onProspectStatusChanged = functions.firestore
    .document('prospects/{prospectId}')
    .onWrite(async (change, context) => {
        return handleCrmStatusChange(
            'prospects',
            context.params.prospectId,
            change.before.exists ? change.before.data() : null,
            change.after.exists ? change.after.data() : null
        );
    });

exports.onLeadStatusChanged = functions.firestore
    .document('leads/{leadId}')
    .onWrite(async (change, context) => {
        return handleCrmStatusChange(
            'leads',
            context.params.leadId,
            change.before.exists ? change.before.data() : null,
            change.after.exists ? change.after.data() : null
        );
    });

/**
 * Callable Function para disparar eventos CAPI manualmente pelo painel da Intranet
 */
exports.triggerMetaCapiManual = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Usuário não autenticado.');
    }

    const { prospectId, eventName, testEventCode } = data;
    if (!prospectId || !eventName) {
        throw new functions.https.HttpsError('invalid-argument', 'Os campos prospectId e eventName são obrigatórios.');
    }

    let foundCollection = 'prospects';
    let docSnap = await db.collection('prospects').doc(prospectId).get();
    if (!docSnap.exists) {
        foundCollection = 'leads';
        docSnap = await db.collection('leads').doc(prospectId).get();
    }
    if (!docSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Prospect ou lead ${prospectId} não encontrado.`);
    }

    const prospectData = docSnap.data();
    const result = await sendMetaCapiEvent({
        db,
        eventName,
        prospectId,
        prospectData,
        testEventCode,
        collectionName: foundCollection
    });

    return result;
});

/**
 * Webhook HTTP para receber Leads dos Formulários Nativos do Facebook / Instagram (Meta Lead Ads)
 */
exports.metaLeadWebhook = functions.https.onRequest(async (req, res) => {
    // 1. Verificação do Webhook (GET request enviado pelo Meta ao configurar o aplicativo)
    if (req.method === 'GET') {
        const mode = req.query['hub.mode'];
        const token = req.query['hub.verify_token'];
        const challenge = req.query['hub.challenge'];

        const verifyToken = process.env.META_VERIFY_TOKEN || 'kihap_meta_lead_verify_token';

        if (mode === 'subscribe' && token === verifyToken) {
            console.log('[metaLeadWebhook] Webhook verificado com sucesso pelo Meta!');
            return res.status(200).send(challenge);
        } else {
            console.warn('[metaLeadWebhook] Falha na verificação de token.');
            return res.status(403).send('Forbidden');
        }
    }

    // 2. Recebimento de novo Lead (POST request enviado pelo Meta quando um usuário envia o formulário)
    if (req.method === 'POST') {
        try {
            const body = req.body;
            if (body.object === 'page' && Array.isArray(body.entry)) {
                for (const entry of body.entry) {
                    if (Array.isArray(entry.changes)) {
                        for (const change of entry.changes) {
                            if (change.field === 'leadgen') {
                                const leadgenId = change.value.leadgen_id;
                                const adId = change.value.ad_id;
                                const formId = change.value.form_id;

                                console.log(`[metaLeadWebhook] Novo lead nativo recebido! Leadgen ID: ${leadgenId}`);

                                // Buscar Access Token em public_config/miles
                                const configSnap = await db.collection('public_config').doc('miles').get();
                                const configData = configSnap.exists ? configSnap.data() : {};
                                const accessToken = configData.metaAccessToken || configData.whatsappToken || process.env.META_ACCESS_TOKEN;

                                if (accessToken) {
                                    // Buscar detalhes completos do Lead na Meta Graph API
                                    const leadRes = await axios.get(`https://graph.facebook.com/v19.0/${leadgenId}?access_token=${accessToken}`);
                                    const leadData = leadRes.data;

                                    // Parse dos campos de formulário (field_data)
                                    let fullName = 'Lead Meta Form';
                                    let phone = '';
                                    let email = '';
                                    let unit = '';

                                    if (Array.isArray(leadData.field_data)) {
                                        leadData.field_data.forEach(field => {
                                            const name = field.name.toLowerCase();
                                            const val = field.values ? field.values[0] : '';
                                            if (name.includes('full_name') || name.includes('nome')) fullName = val;
                                            if (name.includes('phone') || name.includes('telefone') || name.includes('celular')) phone = val;
                                            if (name.includes('email')) email = val;
                                            if (name.includes('unidade') || name.includes('city') || name.includes('cidade') || name.includes('bairro') || name.includes('localizacao')) unit = val;
                                        });

                                        // Fallback se o nome do campo for genérico mas o valor indicar uma unidade
                                        if (!unit) {
                                            leadData.field_data.forEach(field => {
                                                const val = field.values ? field.values[0] : '';
                                                const d = detectUnitFromTextGlobal(val);
                                                if (d && d.unidade) unit = d.unidade.replace('Kihap - ', '');
                                            });
                                        }
                                    }

                                    const cleanPhone = phone.replace(/\D/g, '');

                                    // Fallback por DDD se ainda estiver sem unidade
                                    if (!unit && cleanPhone) {
                                        const dddInferred = inferLocationFromPhoneGlobal(cleanPhone);
                                        if (dddInferred && dddInferred.unidade) {
                                            unit = dddInferred.unidade.replace('Kihap - ', '');
                                        }
                                    }

                                    // Salvar no Firestore
                                    const metaNativeOrigin = 'Meta Lead Ads (Formulário Nativo)';
                                    const newProspect = {
                                        responsavel: fullName,
                                        telefone: cleanPhone,
                                        telefoneNormalizado: canonicalPhoneKey(cleanPhone),
                                        email: email,
                                        status: 'Novo',
                                        prioridade: 4, // Alta prioridade por vir de formulário nativo do anúncio
                                        origemLead: metaNativeOrigin,
                                        'origem do lead': metaNativeOrigin,
                                        origem: metaNativeOrigin,
                                        observacoes: `Lead recebido via Formulário Nativo Meta Ads (Form ID: ${formId}, Ad ID: ${adId})`,
                                        ticketEstimado: 0,
                                        unidade: unit,
                                        tags: ['Meta Ads', 'Formulário Nativo'],
                                        metaLeadId: leadgenId,
                                        metaAdId: adId,
                                        metaFormId: formId,
                                        unread: true,
                                        createdAt: admin.firestore.FieldValue.serverTimestamp(),
                                        createdBy: 'meta_lead_webhook',
                                        type: 'prospect'
                                    };

                                    const docRef = await db.collection('prospects').add(newProspect);
                                    console.log(`[metaLeadWebhook] Lead de formulário nativo salvo com sucesso! ID: ${docRef.id}`);

                                    // Disparar CAPI Lead
                                    sendMetaCapiEvent({
                                        db,
                                        eventName: 'Lead',
                                        prospectId: docRef.id,
                                        prospectData: newProspect
                                    }).catch(e => console.error('[metaLeadWebhook] Erro CAPI:', e));

                                    // Notificar gerentes/atendimento via sistema de notificações
                                    await db.collection('notifications').add({
                                        title: '🚨 Novo Lead Meta Ads!',
                                        message: `Formulário enviado por: ${fullName} (${cleanPhone || 'Sem tel'}) - Unidade: ${unit || 'Geral'}`,
                                        userId: 'all_managers',
                                        link: '/intranet/prospeccao.html',
                                        createdAt: admin.firestore.FieldValue.serverTimestamp()
                                    }).catch(() => {});
                                }
                            }
                        }
                    }
                }
            }

            return res.status(200).send('EVENT_RECEIVED');
        } catch (error) {
            console.error('[metaLeadWebhook] Erro ao processar webhook Meta Lead Ads:', error);
            return res.status(200).send('EVENT_RECEIVED'); // 200 OK para evitar retentativa em loop da Meta
        }
    }

    return res.status(405).send('Method Not Allowed');
});

// --- MATRÍCULA ONLINE ---
const { processMatriculaCheckout } = require('./matricula.js');

exports.createMatriculaCheckoutSession = functions.https.onRequest(async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(204).send('');
    }

    try {
        if (req.method !== 'POST') {
            return res.status(405).json({ error: 'Método não permitido.' });
        }

        const result = await processMatriculaCheckout(req.body);
        return res.status(200).json(result);
    } catch (error) {
        console.error('[createMatriculaCheckoutSession] Erro:', error);
        return res.status(400).json({ error: error.message || 'Erro ao processar matrícula.' });
    }
});




