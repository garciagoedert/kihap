import { Platform } from 'react-native';

export interface KihapWidgetPayload {
  isLoggedIn: boolean;
  studentName: string;
  unitName: string;
  currentStreak: number;
  isCheckedInToday: boolean;
  checkedInDate: string | null;
  snapshotDate: string;
  hasClassToday: boolean;
  todayClassName: string | null;
  todayClassTime: string | null;
  eligibleTodayCount: number;
  nextClassDayLabel: string | null;
  nextClassDateLabel: string | null;
  nextClassName: string | null;
  nextClassTime: string | null;
  updatedAt: string;
}

interface NativeKihapWidgetModule {
  setWidgetData: (jsonPayload: string) => Promise<boolean>;
  clearWidgetData: () => Promise<boolean>;
}

function getNativeWidgetModule(): NativeKihapWidgetModule | null {
  if (Platform.OS === 'web') {
    return null;
  }
  try {
    const { requireOptionalNativeModule } = require('expo-modules-core');
    if (typeof requireOptionalNativeModule === 'function') {
      return requireOptionalNativeModule('KihapWidget') as NativeKihapWidgetModule | null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Grava o resumo do aluno/aula no storage compartilhado (App Group no iOS / SharedPreferences no Android)
 * e força a atualização imediata dos widgets da tela inicial.
 */
export async function syncKihapWidget(payload: KihapWidgetPayload): Promise<boolean> {
  const nativeModule = getNativeWidgetModule();
  if (!nativeModule || typeof nativeModule.setWidgetData !== 'function') {
    return false;
  }
  try {
    return await nativeModule.setWidgetData(JSON.stringify(payload));
  } catch (err) {
    console.warn('[KihapWidget] Falha ao sincronizar widget:', err);
    return false;
  }
}

/**
 * Limpa os dados compartilhados do widget (ex.: no logout) e recarrega a timeline nativa.
 */
export async function clearKihapWidget(): Promise<boolean> {
  const nativeModule = getNativeWidgetModule();
  if (!nativeModule || typeof nativeModule.clearWidgetData !== 'function') {
    return false;
  }
  try {
    return await nativeModule.clearWidgetData();
  } catch (err) {
    console.warn('[KihapWidget] Falha ao limpar widget:', err);
    return false;
  }
}
