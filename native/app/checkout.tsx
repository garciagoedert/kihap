import React, { useState, useEffect } from 'react';
import { View, Text, ScrollView, TouchableOpacity, TextInput, ActivityIndicator } from 'react-native';
import { useCart } from '../src/context/CartContext';
import { useAuth } from '../src/context/AuthContext';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { useRouter, Stack } from 'expo-router';
import { ArrowLeft, CheckCircle2, Lock, ChevronRight, CreditCard, QrCode, Clock, Armchair } from 'lucide-react-native';
import { StatusBar } from 'expo-status-bar';
import * as WebBrowser from 'expo-web-browser';
import * as Linking from 'expo-linking';
import { httpsCallable } from 'firebase/functions';
import { functions, db } from '../src/services/firebase';
import { doc, getDoc, onSnapshot } from 'firebase/firestore';
import { formatKitSelectionLines } from '../src/utils/pricing';

export default function CheckoutScreen() {
  const { total, items, clearCart, subtotal, discount, coupon } = useCart();
  const { userData } = useAuth();
  
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [primarySaleId, setPrimarySaleId] = useState<string | null>(null);
  const [paymentProvider, setPaymentProvider] = useState<string | null>(null);
  const [paymentConfirmed, setPaymentConfirmed] = useState(false);
  const [units, setUnits] = useState<string[]>([]);
  const [paymentSettings, setPaymentSettings] = useState<{ pixDiscountEnabled?: boolean; pixDiscountPercentage?: number }>({});
  const [paymentMethod, setPaymentMethod] = useState<'pix' | 'credit_card'>('pix');
  
  // Form fields
  const [name, setName] = useState(userData?.name || '');
  const [email, setEmail] = useState(userData?.email || '');
  const [phone, setPhone] = useState(userData?.phoneNumber || '');
  const [cpf, setCpf] = useState(userData?.cpf || '');
  const [unit, setUnit] = useState(userData?.unit || '');
  
  // Address fields for NF-e / Delivery
  const [cep, setCep] = useState(userData?.address?.cep || '');
  const [logradouro, setLogradouro] = useState(userData?.address?.logradouro || '');
  const [numero, setNumero] = useState(userData?.address?.numero || '');
  const [complemento, setComplemento] = useState(userData?.address?.complemento || '');
  const [bairro, setBairro] = useState(userData?.address?.bairro || '');
  const [cidade, setCidade] = useState(userData?.address?.cidade || '');
  const [estado, setEstado] = useState(userData?.address?.estado || '');

  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const router = useRouter();

  // Reserva de assentos: Timer de 15 minutos
  const hasSeatReservation = items.some((item: any) => item.hasSeatMap || (item.selectedSeats && item.selectedSeats.length > 0));
  const [timeLeft, setTimeLeft] = useState(15 * 60);

  useEffect(() => {
    if (!success || !primarySaleId || paymentConfirmed) return;
    const unsub = onSnapshot(
      doc(db, 'inscricoesFaixaPreta', primarySaleId),
      (snap) => {
        if (snap.exists() && snap.data()?.paymentStatus === 'paid') {
          setPaymentConfirmed(true);
        }
      },
      (err) => {
        console.warn('[Checkout] Listener de confirmação de pagamento falhou:', err?.message || err);
      }
    );
    return () => unsub();
  }, [success, primarySaleId, paymentConfirmed]);

  useEffect(() => {
    if (!hasSeatReservation) return;
    const interval = setInterval(() => {
      setTimeLeft(prev => {
        if (prev <= 1) {
          clearInterval(interval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [hasSeatReservation]);

  const formatTimer = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  useEffect(() => {
    const fetchUnits = async () => {
      try {
        const getPublicEvoUnits = httpsCallable(functions, 'getPublicEvoUnits');
        const result: any = await getPublicEvoUnits();
        setUnits(result.data || []);
      } catch (error) {
        console.error("Error fetching units:", error);
      }
    };
    const fetchPaymentSettings = async () => {
      try {
        const snap = await getDoc(doc(db, 'settings', 'payment'));
        if (snap.exists()) {
          setPaymentSettings(snap.data() as any);
        }
      } catch (error) {
        console.warn("Error fetching payment settings:", error);
      }
    };
    fetchUnits();
    fetchPaymentSettings();
  }, []);

  const handleCepChange = async (text: string) => {
    setCep(text);
    const cleanCep = text.replace(/\D/g, '');
    if (cleanCep.length === 8) {
      try {
        const res = await fetch(`https://viacep.com.br/ws/${cleanCep}/json/`);
        const data = await res.json();
        if (!data.erro) {
          setLogradouro(data.logradouro || '');
          setBairro(data.bairro || '');
          setCidade(data.localidade || '');
          setEstado(data.uf || '');
        }
      } catch (e) {
        console.warn('ViaCEP Error:', e);
      }
    }
  };

  const [paymentUrl, setPaymentUrl] = useState<string | null>(null);

  const calculatePixDiscount = () => {
    let pixDisc = 0;
    let hasExplicit = false;
    const globalPct = (paymentSettings.pixDiscountEnabled && Number(paymentSettings.pixDiscountPercentage) > 0)
      ? Number(paymentSettings.pixDiscountPercentage)
      : 0;

    items.forEach((item: any) => {
      if (item.formDataList && Array.isArray(item.formDataList)) {
        item.formDataList.forEach((form: any) => {
          const priceData = form.priceData;
          const amount = (priceData && typeof priceData.amount === 'number') ? priceData.amount : (item.totalAmount / item.formDataList.length);
          if (priceData?.pixAmount && Number(priceData.pixAmount) > 0 && Number(priceData.pixAmount) < amount) {
            hasExplicit = true;
            pixDisc += (amount - Number(priceData.pixAmount));
          } else if (globalPct > 0) {
            pixDisc += Math.round(amount * (globalPct / 100));
          }
        });
      }
      if (item.recommendedItems && Array.isArray(item.recommendedItems)) {
        item.recommendedItems.forEach((rec: any) => {
          if (globalPct > 0) {
            pixDisc += Math.round(rec.amount * (globalPct / 100));
          }
        });
      }
    });

    return { discount: pixDisc, hasExplicitPixPrice: hasExplicit };
  };

  const { discount: pixDiscountAmount, hasExplicitPixPrice } = calculatePixDiscount();

  const handlePayment = async () => {
    if (!name || !email || !phone || !cpf || !unit || !cep || !logradouro || !numero || !bairro || !cidade || !estado) {
      alert('Por favor, preencha todos os campos obrigatórios (incluindo o endereço completo para nota fiscal).');
      return;
    }

    setLoading(true);

    const globalUserData = {
      userName: name,
      userEmail: email,
      userPhone: phone,
      userCpf: cpf,
      userUnit: unit,
      userId: userData?.uid || null,
      userAddress: {
        cep: cep.replace(/\D/g, ''),
        logradouro: logradouro.trim(),
        numero: numero.trim(),
        complemento: complemento.trim(),
        bairro: bairro.trim(),
        cidade: cidade.trim(),
        estado: estado.trim().toUpperCase()
      }
    };

    try {
      const isPix = paymentMethod === 'pix';
      const hasPixDiscount = isPix && pixDiscountAmount > 0;
      const finalTotal = Math.max(0, total - (isPix ? pixDiscountAmount : 0));

      const isFree = finalTotal <= 0;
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
          paymentMethod: paymentMethod,
          isPixDiscountApplied: hasPixDiscount,
          couponCode: coupon ? coupon.code : null
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Erro ao processar o checkout.');
      }

      const data = await response.json();
      
      if (isFree && data.status === 'success') {
        setPaymentConfirmed(true);
        setSuccess(true);
        clearCart();
        // Redirect home after a delay
        setTimeout(() => router.replace('/(tabs)'), 3000);
      } else if (data.checkoutUrl) {
        setPaymentUrl(data.checkoutUrl);
        setPaymentProvider(data.provider || null);
        setPrimarySaleId(Array.isArray(data.saleIds) && data.saleIds.length > 0 ? data.saleIds[0] : null);
        setPaymentConfirmed(false);
        setSuccess(true);
        clearCart();
        
        // Attempt automatic redirect
        try {
          await WebBrowser.openBrowserAsync(data.checkoutUrl);
        } catch (e) {
          Linking.openURL(data.checkoutUrl);
        }
      } else {
        throw new Error('Resposta inválida do servidor.');
      }
    } catch (error: any) {
      console.error('Checkout Error:', error);
      alert(error.message);
    } finally {
      setLoading(false);
    }
  };

  if (success) {
    const gatewayLabel = paymentProvider === 'cielo' ? 'a Cielo' : paymentProvider === 'mercadopago' ? 'o Mercado Pago' : 'o ambiente de pagamento seguro';
    return (
      <View className="flex-1 bg-white dark:bg-[#050505] items-center justify-center p-10">
        <StatusBar style={isDark ? 'light' : 'dark'} />
        <View className={`w-24 h-24 rounded-full items-center justify-center mb-8 ${paymentConfirmed ? 'bg-emerald-500/15' : 'bg-blue-500/10'}`}>
          {paymentConfirmed ? (
            <CheckCircle2 size={60} color="#10b981" />
          ) : (
            <Clock size={56} color="#014fa4" />
          )}
        </View>
        <Text className="text-3xl font-black text-gray-900 dark:text-white text-center uppercase tracking-tighter">
          {paymentConfirmed ? 'Compra Confirmada!' : 'Pedido Gerado!'}
        </Text>
        <Text className="text-gray-400 text-center mt-4 mb-10 leading-relaxed">
          {paymentConfirmed
            ? 'Seu pagamento foi aprovado com sucesso! Enviamos a confirmação e os detalhes do seu pedido por e-mail.'
            : `Seu pedido foi registrado. Conclua o pagamento n${gatewayLabel} — assim que o pagamento for confirmado, esta tela atualizará automaticamente.`}
        </Text>
        
        {!paymentConfirmed && paymentUrl && (
          <TouchableOpacity 
            onPress={() => Linking.openURL(paymentUrl)}
            className="bg-[#014fa4] py-4 px-8 rounded-2xl w-full items-center mb-4"
          >
            <Text className="text-white font-bold uppercase">Ir para Pagamento</Text>
          </TouchableOpacity>
        )}

        <TouchableOpacity 
          onPress={() => router.replace('/(tabs)')}
          className={`py-4 px-8 rounded-2xl w-full items-center ${paymentConfirmed ? 'bg-[#014fa4]' : 'border border-gray-100 dark:border-white/10'}`}
        >
          <Text className={paymentConfirmed ? 'text-white font-bold uppercase' : 'text-gray-500 font-bold uppercase'}>Voltar para o Início</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-gray-50 dark:bg-[#050505]">
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <Stack.Screen options={{ headerShown: false }} />

      <ScrollView className="flex-1" showsVerticalScrollIndicator={false}>
        {/* Header */}
        <View 
          style={{ paddingTop: insets.top || 50 }}
          className="bg-white dark:bg-[#0a0a0a] border-b border-gray-100 dark:border-white/5"
        >
          <View className="flex-row items-center px-6 pb-4 pt-2">
            <TouchableOpacity onPress={() => router.back()} className="mr-4">
              <ArrowLeft size={24} color={isDark ? '#fff' : '#333'} />
            </TouchableOpacity>
            <Text className="text-2xl font-black text-gray-900 dark:text-white uppercase tracking-tighter">Pagamento</Text>
          </View>
        </View>

        <View className="p-6">
          {/* Banner de Reserva de Assentos */}
          {hasSeatReservation && (
            <View className="mb-6 p-4 bg-amber-500/10 border border-amber-500/30 rounded-2xl flex-row items-center gap-3">
              <View className="w-10 h-10 rounded-xl bg-amber-500/20 items-center justify-center">
                <Clock size={20} color="#f59e0b" />
              </View>
              <View className="flex-1">
                <Text className="text-xs font-black text-amber-600 dark:text-amber-400 uppercase tracking-wider">
                  Cadeiras Reservadas
                </Text>
                <Text className="text-[11px] text-gray-600 dark:text-gray-300 mt-0.5">
                  Conclua o pagamento em <Text className="font-black text-amber-500">{formatTimer(timeLeft)}</Text> para garantir seus lugares.
                </Text>
              </View>
            </View>
          )}

          {/* Order Summary */}
          <View className="bg-white dark:bg-[#1a1a1a] rounded-3xl p-6 border border-gray-100 dark:border-white/5 mb-6">
            <Text className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-4">Resumo do Pedido</Text>
            {items.map((item: any) => (
              <View key={item.cartId} className="mb-4 last:mb-0">
                <View className="flex-row justify-between items-start">
                  <View className="flex-1 mr-4">
                    <Text className="text-gray-900 dark:text-white text-sm font-bold" numberOfLines={1}>{item.productName}</Text>
                    {item.locationName && (
                      <Text className="text-[10px] font-bold text-blue-600 dark:text-blue-400 mt-0.5">
                        📍 {item.locationName}{item.locationVenue ? ` - ${item.locationVenue}` : ''}
                      </Text>
                    )}
                    {item.sessionLabel && (
                      <Text className="text-[10px] font-bold text-yellow-600 dark:text-yellow-400 mt-0.5">
                        📅 {item.sessionLabel}
                      </Text>
                    )}
                    {item.formDataList && item.formDataList.map((form: any, idx: number) => {
                      const variantStr = form.priceData?.variantName ? ` | Opção: ${form.priceData.variantName}` : '';
                      const seatStr = form.seatId
                        ? ` | Cadeira ${form.seatId}${form.sessionName ? ` (${form.sessionName})` : ''}`
                        : ((form.sessionLabel || form.sessionName) ? ` | ${form.sessionLabel || form.sessionName}` : '');
                      const roleBadge = form.isExtraTicket ? ' [Acompanhante]' : (form.isMainParticipant ? ' [Graduando]' : '');
                      const kitLines = formatKitSelectionLines(form);
                      return (
                        <View key={idx} className="mt-0.5">
                          <Text className="text-[10px] text-gray-400">
                            {form.userName || 'Participante'}{roleBadge}{seatStr} {form.userSize ? `| Tam: ${form.userSize}` : ''}{variantStr}
                          </Text>
                          {kitLines.map((line: string, kIdx: number) => (
                            <Text key={kIdx} className="text-[10px] text-amber-600 dark:text-amber-400 ml-2">
                              - {line}
                            </Text>
                          ))}
                        </View>
                      );
                    })}
                  </View>
                  <Text className="text-gray-900 dark:text-white text-sm font-black">
                    {(item.totalAmount / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                  </Text>
                </View>
              </View>
            ))}
            <View className="h-[1px] bg-gray-100 dark:bg-white/5 my-4" />
            <View className="flex-row justify-between items-center mb-2">
              <Text className="text-[10px] font-black text-gray-400 uppercase">Subtotal</Text>
              <Text className="text-sm font-black text-gray-500">
                {(subtotal / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
              </Text>
            </View>
            {discount > 0 && (
              <View className="flex-row justify-between items-center mb-2">
                <Text className="text-[10px] font-black text-green-500 uppercase">Desconto {coupon ? `(${coupon.code})` : ''}</Text>
                <Text className="text-sm font-black text-green-500">
                  - {(discount / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                </Text>
              </View>
            )}
            {paymentMethod === 'pix' && pixDiscountAmount > 0 && (
              <View className="flex-row justify-between items-center mb-2">
                <Text className="text-[10px] font-black text-green-500 uppercase">
                  ⚡ Desconto Pix {hasExplicitPixPrice ? '(Preço Especial)' : `(${paymentSettings.pixDiscountPercentage}%)`}
                </Text>
                <Text className="text-sm font-black text-green-500">
                  - {(pixDiscountAmount / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                </Text>
              </View>
            )}
            <View className="flex-row justify-between items-center mt-2 pt-2 border-t border-gray-100 dark:border-white/5">
              <Text className="text-sm font-black text-gray-900 dark:text-white uppercase">Total</Text>
              <Text className="text-xl font-black text-yellow-600 dark:text-yellow-500">
                {((paymentMethod === 'pix' 
                  ? Math.max(0, total - pixDiscountAmount) 
                  : total) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
              </Text>
            </View>
          </View>

          {/* Forma de Pagamento */}
          <Text className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-4 ml-2">Forma de Pagamento</Text>
          <View className="flex-row gap-3 mb-6">
            {/* Pix Card */}
            <TouchableOpacity
              onPress={() => setPaymentMethod('pix')}
              activeOpacity={0.8}
              className={`flex-1 p-4 rounded-3xl border ${paymentMethod === 'pix' ? 'bg-green-500/10 border-green-500' : 'bg-white dark:bg-[#1a1a1a] border-gray-100 dark:border-white/5'}`}
            >
              <View className="flex-row items-center justify-between mb-2">
                <View className="w-9 h-9 rounded-2xl bg-green-500/20 items-center justify-center">
                  <QrCode size={18} color="#22c55e" />
                </View>
                {(hasExplicitPixPrice || (paymentSettings.pixDiscountEnabled && Number(paymentSettings.pixDiscountPercentage) > 0)) && (
                  <View className="bg-green-500 px-2 py-0.5 rounded-full">
                    <Text className="text-[9px] font-black text-black uppercase tracking-wider">
                      {hasExplicitPixPrice ? 'Preço Especial' : `-${paymentSettings.pixDiscountPercentage}%`}
                    </Text>
                  </View>
                )}
              </View>
              <Text className={`font-black text-sm uppercase ${paymentMethod === 'pix' ? 'text-green-500' : 'text-gray-900 dark:text-white'}`}>
                Pix
              </Text>
              <Text className="text-[10px] text-gray-400 mt-0.5">Aprovação imediata</Text>
            </TouchableOpacity>

            {/* Credit Card Card */}
            <TouchableOpacity
              onPress={() => setPaymentMethod('credit_card')}
              activeOpacity={0.8}
              className={`flex-1 p-4 rounded-3xl border ${paymentMethod === 'credit_card' ? 'bg-blue-500/10 border-blue-500' : 'bg-white dark:bg-[#1a1a1a] border-gray-100 dark:border-white/5'}`}
            >
              <View className="flex-row items-center justify-between mb-2">
                <View className="w-9 h-9 rounded-2xl bg-blue-500/20 items-center justify-center">
                  <CreditCard size={18} color="#3b82f6" />
                </View>
              </View>
              <Text className={`font-black text-sm uppercase ${paymentMethod === 'credit_card' ? 'text-blue-500' : 'text-gray-900 dark:text-white'}`}>
                Cartão
              </Text>
              <Text className="text-[10px] text-gray-400 mt-0.5">Crédito parcelado</Text>
            </TouchableOpacity>
          </View>

          {/* User Data */}
          <Text className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-4 ml-2">Dados do Comprador</Text>
          
          <View className="bg-white dark:bg-[#1a1a1a] rounded-3xl p-6 border border-gray-100 dark:border-white/5 space-y-4 mb-6">
            <View>
              <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">Nome Completo</Text>
              <TextInput 
                value={name}
                onChangeText={setName}
                placeholder="Seu nome"
                placeholderTextColor="#999"
                className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
              />
            </View>

            <View>
              <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">CPF</Text>
              <TextInput 
                value={cpf}
                onChangeText={setCpf}
                placeholder="000.000.000-00"
                placeholderTextColor="#999"
                keyboardType="numeric"
                className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
              />
            </View>

            <View>
              <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">Unidade Kihap</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-row py-2">
                {units.map((u) => (
                  <TouchableOpacity 
                    key={u}
                    onPress={() => setUnit(u)}
                    className={`mr-2 px-4 py-3 rounded-xl border ${unit === u ? 'bg-[#014fa4] border-[#014fa4]' : 'bg-gray-50 dark:bg-[#050505] border-gray-100 dark:border-white/5'}`}
                  >
                    <Text className={`text-xs font-bold ${unit === u ? 'text-white' : 'text-gray-500'}`}>{u}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>

            <View>
              <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">WhatsApp</Text>
              <TextInput 
                value={phone}
                onChangeText={setPhone}
                placeholder="(00) 00000-0000"
                placeholderTextColor="#999"
                keyboardType="phone-pad"
                className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
              />
            </View>
          </View>

          {/* Address for NF-e / Delivery */}
          <Text className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-4 ml-2">Endereço (Nota Fiscal & Entrega)</Text>
          
          <View className="bg-white dark:bg-[#1a1a1a] rounded-3xl p-6 border border-gray-100 dark:border-white/5 space-y-4 mb-6">
            <View>
              <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">CEP</Text>
              <TextInput 
                value={cep}
                onChangeText={handleCepChange}
                placeholder="00000-000"
                placeholderTextColor="#999"
                keyboardType="numeric"
                maxLength={9}
                className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white font-mono"
              />
            </View>

            <View>
              <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">Rua / Endereço</Text>
              <TextInput 
                value={logradouro}
                onChangeText={setLogradouro}
                placeholder="Ex: Av. Paulista"
                placeholderTextColor="#999"
                className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
              />
            </View>

            <View className="flex-row gap-2">
              <View className="flex-1">
                <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">Número</Text>
                <TextInput 
                  value={numero}
                  onChangeText={setNumero}
                  placeholder="Ex: 100"
                  placeholderTextColor="#999"
                  className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
                />
              </View>
              <View className="flex-1">
                <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">Complemento</Text>
                <TextInput 
                  value={complemento}
                  onChangeText={setComplemento}
                  placeholder="Apto 101"
                  placeholderTextColor="#999"
                  className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
                />
              </View>
            </View>

            <View>
              <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">Bairro</Text>
              <TextInput 
                value={bairro}
                onChangeText={setBairro}
                placeholder="Bairro"
                placeholderTextColor="#999"
                className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
              />
            </View>

            <View className="flex-row gap-2">
              <View className="flex-[2]">
                <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">Cidade</Text>
                <TextInput 
                  value={cidade}
                  onChangeText={setCidade}
                  placeholder="Cidade"
                  placeholderTextColor="#999"
                  className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white"
                />
              </View>
              <View className="flex-1">
                <Text className="text-[9px] font-bold text-gray-400 uppercase mb-1 ml-1">UF</Text>
                <TextInput 
                  value={estado}
                  onChangeText={setEstado}
                  placeholder="DF"
                  placeholderTextColor="#999"
                  maxLength={2}
                  className="bg-gray-50 dark:bg-[#050505] p-4 rounded-2xl border border-gray-100 dark:border-white/5 text-gray-900 dark:text-white uppercase font-mono"
                />
              </View>
            </View>
          </View>

          <View className="items-center mb-10">
            <View className="flex-row items-center bg-gray-100 dark:bg-white/5 px-4 py-2 rounded-full">
              <Lock size={12} color="#999" />
              <Text className="ml-2 text-[10px] font-bold text-gray-400 uppercase tracking-widest">Pagamento 100% Seguro</Text>
            </View>
          </View>
        </View>
      </ScrollView>

      {/* Action Button */}
      <View 
        style={{ paddingBottom: Math.max(insets.bottom, 24) }}
        className="px-6 pt-6 bg-white dark:bg-[#0a0a0a] border-t border-gray-100 dark:border-white/5 shadow-2xl"
      >
        <TouchableOpacity 
          onPress={handlePayment}
          disabled={loading}
          className={`py-5 rounded-2xl items-center justify-center flex-row shadow-lg ${loading ? 'bg-gray-400' : 'bg-[#014fa4] shadow-blue-500/20'}`}
          activeOpacity={0.8}
        >
          {loading ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <>
              <Text className="text-white font-black uppercase tracking-widest text-base">
                Ir para Pagamento
              </Text>
              <ChevronRight size={20} color="#fff" strokeWidth={3} className="ml-2" />
            </>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}
