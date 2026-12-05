import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import { DarkTheme, DefaultTheme, ThemeProvider } from '@react-navigation/native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { configureReanimatedLogger, ReanimatedLogLevel } from 'react-native-reanimated';
import '../global.css';

configureReanimatedLogger({
  level: ReanimatedLogLevel.warn,
  strict: false,
});

import { useColorScheme } from '@/hooks/use-color-scheme';

export const unstable_settings = {
  initialRouteName: '(tabs)',
};

import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { useRouter, useSegments } from 'expo-router';
import * as Notifications from 'expo-notifications';
import * as Updates from 'expo-updates';
import { registerForPushNotificationsAsync, clearNotificationBadgeAsync, trackPushNotificationEngagement } from '../src/services/notifications';
import { syncWidgetFromFirestore, clearKihapWidgetData } from '../src/services/widgetSync';

import { SafeAreaProvider } from 'react-native-safe-area-context';

function RootLayoutNav() {
  const { user, userData, loading } = useAuth();
  const segments = useSegments();
  const router = useRouter();
  const handledNotificationIdsRef = useRef<Set<string>>(new Set());
  const pendingDispatchTapRef = useRef<string | null>(null);
  const userUidRef = useRef<string | undefined>(user?.uid);

  useEffect(() => {
    userUidRef.current = user?.uid;
    if (user?.uid && pendingDispatchTapRef.current) {
      const pendingDispatchId = pendingDispatchTapRef.current;
      pendingDispatchTapRef.current = null;
      trackPushNotificationEngagement(pendingDispatchId, 'push_tap');
    }
  }, [user?.uid]);

  // Força verificação e aplicação de atualização OTA ao abrir o app
  useEffect(() => {
    async function checkAndApplyUpdates() {
      if (__DEV__) return;
      try {
        const update = await Updates.checkForUpdateAsync();
        if (update.isAvailable) {
          await Updates.fetchUpdateAsync();
          await Updates.reloadAsync();
        }
      } catch (e) {
        console.warn('Erro ao verificar atualização OTA:', e);
      }
    }
    checkAndApplyUpdates();
  }, []);

  // Registra Push Notifications quando o usuário estiver autenticado
  useEffect(() => {
    if (user?.uid) {
      registerForPushNotificationsAsync(user.uid);
    }
  }, [user?.uid]);

  // Limpa o badge de notificações e sincroniza o widget ao abrir ou retornar para primeiro plano
  useEffect(() => {
    clearNotificationBadgeAsync();
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        clearNotificationBadgeAsync();
        if (user && userData) {
          syncWidgetFromFirestore(user, userData);
        }
      }
    });
    return () => sub.remove();
  }, [user, userData]);

  // Sincroniza dados compartilhados do widget no login, troca de perfil ou logout
  useEffect(() => {
    if (loading) return;
    if (user && userData) {
      syncWidgetFromFirestore(user, userData);
    } else if (!user) {
      clearKihapWidgetData();
    }
  }, [
    loading,
    user,
    userData?.uid,
    userData?.evoMemberId,
    userData?.unitId,
    userData?.unidadeId,
    userData?.currentStreak,
    userData?.lastAttendanceDate,
  ]);

  // Listener para quando o usuário toca na notificação recebida (inclui abertura a frio)
  useEffect(() => {
    const handleNotificationResponse = (response: Notifications.NotificationResponse | null) => {
      if (!response) return;
      const requestId = response.notification?.request?.identifier;
      if (requestId && handledNotificationIdsRef.current.has(requestId)) {
        return;
      }
      if (requestId) {
        handledNotificationIdsRef.current.add(requestId);
      }

      clearNotificationBadgeAsync();
      const data = (response.notification?.request?.content?.data || {}) as Record<string, any>;
      const dispatchId = typeof data?.dispatchId === 'string' && data.dispatchId.trim()
        ? data.dispatchId.trim()
        : null;

      if (dispatchId) {
        if (userUidRef.current) {
          trackPushNotificationEngagement(dispatchId, 'push_tap');
        } else {
          pendingDispatchTapRef.current = dispatchId;
        }
      }

      if (data?.url) {
        try {
          router.push(data.url as any);
        } catch (e) {
          router.push('/(tabs)/notificacoes');
        }
      } else {
        router.push('/(tabs)/notificacoes');
      }
    };

    const subscription = Notifications.addNotificationResponseReceivedListener(handleNotificationResponse);

    if (Platform.OS !== 'web' && typeof Notifications.getLastNotificationResponseAsync === 'function') {
      Notifications.getLastNotificationResponseAsync()
        .then((response) => {
          if (response) {
            handleNotificationResponse(response);
          }
        })
        .catch(() => {});
    }

    return () => subscription.remove();
  }, [router]);

  useEffect(() => {
    if (loading) return;

    const inAuthGroup = segments[0] === '(auth)';

    if (!user && !inAuthGroup) {
      // Redirect to login if not authenticated and not in auth group
      router.replace('/(auth)/login');
    } else if (user && inAuthGroup) {
      // Redirect to home if authenticated and in auth group
      router.replace('/(tabs)');
    }
  }, [user, loading, segments]);

  return (
    <Stack initialRouteName="(tabs)" screenOptions={{ headerShown: false }}>
      <Stack.Screen name="(auth)/login" options={{ headerShown: false }} />
      <Stack.Screen name="(auth)/forgot-password" options={{ headerShown: false }} />
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="emblema/[id]" options={{ headerShown: false }} />
      <Stack.Screen name="store/[id]" options={{ headerShown: false }} />
      <Stack.Screen name="calendario" options={{ headerShown: false }} />
      <Stack.Screen name="cart" options={{ headerShown: false }} />
      <Stack.Screen name="checkout" options={{ headerShown: false }} />
      <Stack.Screen name="pedidos" options={{ headerShown: false }} />
      <Stack.Screen name="atividades" options={{ headerShown: false }} />
      <Stack.Screen name="checkin" options={{ headerShown: false }} />
      <Stack.Screen name="littles" options={{ headerShown: false }} />
      <Stack.Screen name="missoes" options={{ headerShown: false }} />
      <Stack.Screen name="clube-coins" options={{ headerShown: false }} />
      <Stack.Screen name="conexoes" options={{ headerShown: false }} />
      <Stack.Screen name="player" options={{ headerShown: false }} />
      <Stack.Screen name="intranet/aluno/[id]" options={{ headerShown: false }} />
      <Stack.Screen name="modal" options={{ presentation: 'modal', title: 'Modal' }} />
    </Stack>
  );
}

import { CartProvider } from '../src/context/CartContext';
import { useFonts } from 'expo-font';

export default function RootLayout() {
  const colorScheme = useColorScheme();

  const [fontsLoaded, fontError] = useFonts({
    'NeueMachina-Regular': require('../assets/fonts/NeueMachina-Regular.otf'),
    'NeueMachina-Ultrabold': require('../assets/fonts/NeueMachina-Ultrabold.otf'),
    'NeueMachina-Ultrabold_bold': require('../assets/fonts/NeueMachina-Ultrabold_bold.otf'),
    'NeueMachina-Regular_bold': require('../assets/fonts/NeueMachina-Regular_bold.otf'),
  });

  if (!fontsLoaded && !fontError) {
    return null;
  }

  return (
    <SafeAreaProvider>
      <AuthProvider>
        <CartProvider>
          <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
            <RootLayoutNav />
            <StatusBar style="auto" />
          </ThemeProvider>
        </CartProvider>
      </AuthProvider>
    </SafeAreaProvider>
  );
}
