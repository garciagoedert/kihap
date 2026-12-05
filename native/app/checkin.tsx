import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  ScrollView,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { ArrowLeft, Calendar, CheckCircle2, Clock } from 'lucide-react-native';
import { useAuth } from '../src/context/AuthContext';
import { db } from '../src/services/firebase';
import {
  ClassInstanceItem,
  ClassTemplateItem,
  buildWidgetPayload,
  computeClassScheduleSnapshot,
  performClassCheckin,
  resolveEffectiveUnit,
  resolveStudentId,
} from '../src/services/widgetSync';
import { syncKihapWidget } from '../modules/kihap-widget';
import { getLocalDateStr, normalizeUnitDisplay } from '../src/utils/engagement';

type CheckinScreenState =
  | 'loading'
  | 'submitting'
  | 'confirmed'
  | 'choose-class'
  | 'no-class-today'
  | 'error';

export default function CheckinDeepLinkScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { user, userData, loading: authLoading } = useAuth();

  const [screenState, setScreenState] = useState<CheckinScreenState>('loading');
  const [eligibleClasses, setEligibleClasses] = useState<ClassTemplateItem[]>([]);
  const [allTemplates, setAllTemplates] = useState<ClassTemplateItem[]>([]);
  const [confirmedClass, setConfirmedClass] = useState<ClassTemplateItem | null>(null);
  const [streakCount, setStreakCount] = useState<number>(0);
  const [nextClassInfo, setNextClassInfo] = useState<{
    name: string;
    dayLabel: string;
    dateLabel: string;
    time?: string;
  } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const didRunAutoCheckinRef = useRef(false);

  const effectiveUnit = resolveEffectiveUnit(userData);
  const unitDisplayName = normalizeUnitDisplay(effectiveUnit);

  const runCheckinForClass = useCallback(
    async (targetClass: ClassTemplateItem, templatesList: ClassTemplateItem[]) => {
      if (!user || !userData) return;
      setScreenState('submitting');
      try {
        const result = await performClassCheckin(
          user,
          userData,
          targetClass,
          effectiveUnit,
          templatesList
        );
        setConfirmedClass(targetClass);
        setStreakCount(result.currentStreak);
        setScreenState('confirmed');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      } catch (err: any) {
        setErrorMessage(err?.message || 'Não foi possível confirmar sua presença agora.');
        setScreenState('error');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      }
    },
    [user, userData, effectiveUnit]
  );

  const loadAndProcessCheckin = useCallback(async () => {
    if (!user || !userData) return;

    setScreenState('loading');
    try {
      const today = new Date();
      const todayStr = getLocalDateStr(today);
      const studentId = resolveStudentId(user, userData);

      const templatesQ = query(
        collection(db, 'classTemplates'),
        where('unitId', '==', effectiveUnit)
      );
      const instancesQ = query(
        collection(db, 'classInstances'),
        where('unitId', '==', effectiveUnit),
        where('date', '==', todayStr)
      );

      const [templatesSnap, instancesSnap] = await Promise.all([
        getDocs(templatesQ),
        getDocs(instancesQ),
      ]);

      const templates: ClassTemplateItem[] = templatesSnap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));

      const instances: ClassInstanceItem[] = instancesSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as any),
      }));

      setAllTemplates(templates);
      const snapshot = computeClassScheduleSnapshot(templates, instances, studentId, today);

      await syncKihapWidget(buildWidgetPayload(user, userData, effectiveUnit, snapshot, today));

      if (snapshot.isCheckedInToday) {
        setConfirmedClass(snapshot.attendedClassTemplate || snapshot.eligibleTodayClasses[0] || null);
        setStreakCount(Number(userData?.currentStreak || 0));
        setScreenState('confirmed');
        return;
      }

      if (snapshot.eligibleTodayClasses.length === 1) {
        await runCheckinForClass(snapshot.eligibleTodayClasses[0], templates);
        return;
      }

      if (snapshot.eligibleTodayClasses.length > 1) {
        setEligibleClasses(snapshot.eligibleTodayClasses);
        setScreenState('choose-class');
        return;
      }

      if (snapshot.upcomingNextClass) {
        setNextClassInfo({
          name: snapshot.upcomingNextClass.name || 'Próxima aula',
          dayLabel: snapshot.upcomingDayLabel,
          dateLabel: snapshot.upcomingDateLabel,
          time: snapshot.upcomingNextClass.time,
        });
      } else {
        setNextClassInfo(null);
      }
      setStreakCount(Number(userData?.currentStreak || 0));
      setScreenState('no-class-today');
    } catch (err: any) {
      setErrorMessage(err?.message || 'Erro ao carregar horários de check-in.');
      setScreenState('error');
    }
  }, [user, userData, effectiveUnit, runCheckinForClass]);

  useEffect(() => {
    if (authLoading || !user || !userData) return;
    if (didRunAutoCheckinRef.current) return;
    didRunAutoCheckinRef.current = true;
    loadAndProcessCheckin();
  }, [authLoading, user, userData, loadAndProcessCheckin]);

  const handleSelectClass = async (item: ClassTemplateItem) => {
    Haptics.selectionAsync().catch(() => {});
    await runCheckinForClass(item, allTemplates);
  };

  return (
    <View
      style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      className="flex-1 bg-[#111111]"
    >
      <View className="px-5 py-4 flex-row items-center justify-between border-b border-white/10">
        <TouchableOpacity
          onPress={() => router.replace('/(tabs)')}
          activeOpacity={0.75}
          className="flex-row items-center gap-2 py-1 pr-3"
        >
          <ArrowLeft size={20} color="#FACC15" />
          <Text
            style={{ fontFamily: 'NeueMachina-Ultrabold' }}
            className="text-xs uppercase tracking-wider text-white"
          >
            Início
          </Text>
        </TouchableOpacity>
        <Text
          style={{ fontFamily: 'NeueMachina-Ultrabold' }}
          className="text-xs uppercase tracking-widest text-[#FACC15]"
        >
          {unitDisplayName}
        </Text>
      </View>

      <ScrollView
        contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24 }}
        showsVerticalScrollIndicator={false}
      >
        {(screenState === 'loading' || screenState === 'submitting') && (
          <View className="items-center">
            <View className="w-24 h-24 rounded-full bg-[#1C1915] border-2 border-[#FACC15]/50 items-center justify-center mb-6">
              <Image
                source={require('../assets/images/notification-icon.png')}
                style={{ width: 54, height: 54, tintColor: '#FACC15' }}
                resizeMode="contain"
              />
            </View>
            <ActivityIndicator size="large" color="#FACC15" />
            <Text
              style={{ fontFamily: 'NeueMachina-Ultrabold' }}
              className="text-white text-lg uppercase text-center mt-5"
            >
              {screenState === 'submitting' ? 'Confirmando presença...' : 'Buscando sua aula...'}
            </Text>
            <Text className="text-gray-400 text-sm text-center mt-2">
              Conectando seu check-in na unidade {unitDisplayName}
            </Text>
          </View>
        )}

        {screenState === 'confirmed' && (
          <View className="items-center">
            <View className="w-28 h-28 rounded-full bg-[#2E260A] border-2 border-[#FACC15] items-center justify-center mb-6">
              <Image
                source={require('../assets/images/notification-icon.png')}
                style={{ width: 64, height: 64, tintColor: '#FACC15' }}
                resizeMode="contain"
              />
            </View>

            <View className="flex-row items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#2E260A] border border-[#FACC15]/60 mb-4">
              <CheckCircle2 size={14} color="#FACC15" />
              <Text
                style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                className="text-[11px] uppercase tracking-wider text-[#FACC15]"
              >
                Presença Confirmada
              </Text>
            </View>

            <Text
              style={{ fontFamily: 'NeueMachina-Ultrabold' }}
              className="text-white text-2xl uppercase text-center"
            >
              {confirmedClass?.name || 'Check-in Realizado'}
            </Text>

            {confirmedClass?.time ? (
              <Text className="text-gray-300 text-sm mt-2">
                Horário: {confirmedClass.time} • {unitDisplayName}
              </Text>
            ) : null}

            <View className="w-full mt-7 p-5 rounded-2xl bg-[#1C1915] border border-white/10 items-center">
              <Text
                style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                className="text-3xl text-[#FACC15]"
              >
                {streakCount} {streakCount === 1 ? 'aula' : 'aulas'}
              </Text>
              <Text className="text-xs uppercase tracking-widest text-gray-400 mt-1">
                Ofensiva Atual • Widget Atualizado
              </Text>
            </View>

            <View className="w-full mt-7 gap-3">
              <TouchableOpacity
                onPress={() => router.replace('/(tabs)/notificacoes')}
                activeOpacity={0.85}
                className="w-full py-4 rounded-2xl bg-[#eab308] items-center justify-center"
              >
                <Text
                  style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                  className="text-black text-xs uppercase tracking-wider"
                >
                  Ver Ofensiva Completa
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                onPress={() => router.replace('/(tabs)')}
                activeOpacity={0.8}
                className="w-full py-3.5 rounded-2xl bg-[#1C1915] border border-white/15 items-center justify-center"
              >
                <Text
                  style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                  className="text-white text-xs uppercase tracking-wider"
                >
                  Ir para o Início
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {screenState === 'choose-class' && (
          <View>
            <View className="items-center mb-6">
              <View className="w-20 h-20 rounded-full bg-[#1C1915] border border-[#FACC15]/50 items-center justify-center mb-4">
                <Image
                  source={require('../assets/images/notification-icon.png')}
                  style={{ width: 46, height: 46, tintColor: '#F8F7F4' }}
                  resizeMode="contain"
                />
              </View>
              <Text
                style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                className="text-white text-xl uppercase text-center"
              >
                Escolha sua aula de hoje
              </Text>
              <Text className="text-gray-400 text-sm text-center mt-1.5">
                Toque no horário que você vai treinar para confirmar seu check-in.
              </Text>
            </View>

            <View className="gap-3">
              {eligibleClasses.map((item) => (
                <TouchableOpacity
                  key={item.id}
                  onPress={() => handleSelectClass(item)}
                  activeOpacity={0.82}
                  className="p-4 rounded-2xl bg-[#1C1915] border border-white/15 flex-row items-center justify-between"
                >
                  <View className="flex-1 pr-3">
                    <Text
                      style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                      className="text-white text-base uppercase"
                    >
                      {item.name || 'Aula Kihap'}
                    </Text>
                    <View className="flex-row items-center gap-1.5 mt-1">
                      <Clock size={13} color="#FACC15" />
                      <Text className="text-[#FACC15] text-xs font-bold">
                        {item.time || 'Horário de hoje'}
                      </Text>
                    </View>
                  </View>

                  <View className="px-3.5 py-2 rounded-xl bg-[#eab308]">
                    <Text
                      style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                      className="text-black text-[11px] uppercase tracking-wider"
                    >
                      Check-in
                    </Text>
                  </View>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        )}

        {screenState === 'no-class-today' && (
          <View className="items-center">
            <View className="w-24 h-24 rounded-full bg-[#1C1915] border border-white/15 items-center justify-center mb-6">
              <Image
                source={require('../assets/images/notification-icon.png')}
                style={{ width: 52, height: 52, tintColor: '#F8F7F4' }}
                resizeMode="contain"
              />
            </View>
            <Text
              style={{ fontFamily: 'NeueMachina-Ultrabold' }}
              className="text-white text-xl uppercase text-center"
            >
              Sem aula programada hoje
            </Text>
            {nextClassInfo ? (
              <View className="w-full mt-5 p-4 rounded-2xl bg-[#1C1915] border border-white/10 items-center">
                <View className="flex-row items-center gap-1.5 mb-1">
                  <Calendar size={14} color="#FACC15" />
                  <Text
                    style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                    className="text-[11px] uppercase tracking-wider text-[#FACC15]"
                  >
                    Próxima Aula
                  </Text>
                </View>
                <Text
                  style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                  className="text-white text-base uppercase text-center"
                >
                  {nextClassInfo.name}
                </Text>
                <Text className="text-gray-300 text-xs mt-1">
                  {nextClassInfo.dayLabel} ({nextClassInfo.dateLabel})
                  {nextClassInfo.time ? ` às ${nextClassInfo.time}` : ''}
                </Text>
              </View>
            ) : (
              <Text className="text-gray-400 text-sm text-center mt-2">
                O check-in fica disponível no dia de cada aula da sua unidade.
              </Text>
            )}

            <View className="w-full mt-7 gap-3">
              <TouchableOpacity
                onPress={() => router.replace('/atividades')}
                activeOpacity={0.85}
                className="w-full py-4 rounded-2xl bg-[#eab308] items-center justify-center"
              >
                <Text
                  style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                  className="text-black text-xs uppercase tracking-wider"
                >
                  Ver Grade Completa
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => router.replace('/(tabs)')}
                activeOpacity={0.8}
                className="w-full py-3.5 rounded-2xl bg-[#1C1915] border border-white/15 items-center justify-center"
              >
                <Text
                  style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                  className="text-white text-xs uppercase tracking-wider"
                >
                  Voltar ao Início
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {screenState === 'error' && (
          <View className="items-center">
            <Text
              style={{ fontFamily: 'NeueMachina-Ultrabold' }}
              className="text-white text-xl uppercase text-center"
            >
              Não foi possível concluir
            </Text>
            <Text className="text-gray-400 text-sm text-center mt-2">
              {errorMessage || 'Verifique sua conexão e tente novamente.'}
            </Text>
            <View className="w-full mt-6 gap-3">
              <TouchableOpacity
                onPress={() => {
                  didRunAutoCheckinRef.current = false;
                  loadAndProcessCheckin();
                }}
                activeOpacity={0.85}
                className="w-full py-4 rounded-2xl bg-[#eab308] items-center justify-center"
              >
                <Text
                  style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                  className="text-black text-xs uppercase tracking-wider"
                >
                  Tentar Novamente
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => router.replace('/(tabs)/notificacoes')}
                activeOpacity={0.8}
                className="w-full py-3.5 rounded-2xl bg-[#1C1915] border border-white/15 items-center justify-center"
              >
                <Text
                  style={{ fontFamily: 'NeueMachina-Ultrabold' }}
                  className="text-white text-xs uppercase tracking-wider"
                >
                  Abrir Ofensivas
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}
      </ScrollView>
    </View>
  );
}
