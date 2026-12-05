import { User } from 'firebase/auth';
import {
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { KihapWidgetPayload, clearKihapWidget, syncKihapWidget } from '../../modules/kihap-widget';
import { getLocalDateStr, normalizeUnitDisplay, publishAchievementIfPublic } from '../utils/engagement';
import { db } from './firebase';

export interface ClassTemplateItem {
  id: string;
  name?: string;
  time?: string;
  unitId?: string;
  daysOfWeek?: number[];
  students?: Array<string | number>;
  [key: string]: any;
}

export interface ClassInstanceItem {
  id: string;
  templateId?: string;
  date?: string;
  unitId?: string;
  presentStudents?: Array<string | number>;
  [key: string]: any;
}

export interface ClassScheduleSnapshot {
  todayDateStr: string;
  todayClasses: ClassTemplateItem[];
  eligibleTodayClasses: ClassTemplateItem[];
  isCheckedInToday: boolean;
  attendedClassTemplate: ClassTemplateItem | null;
  upcomingNextClass: ClassTemplateItem | null;
  upcomingDayLabel: string;
  upcomingDateLabel: string;
}

export function resolveStudentId(user: User | null, userData: any): string | number | null {
  return userData?.evoMemberId || user?.uid || null;
}

export function resolveEffectiveUnit(userData: any): string {
  const rawUnit = String(userData?.unitId || userData?.unidadeId || '').toLowerCase().trim();
  if (!rawUnit || rawUnit === 'staff' || rawUnit === 'todos') {
    return 'centro';
  }
  return rawUnit;
}

function includesStudentId(
  list: Array<string | number> | undefined,
  studentId: string | number | null
): boolean {
  if (!studentId || !Array.isArray(list)) return false;
  return list.includes(studentId.toString()) || list.includes(Number(studentId));
}

export function computeClassScheduleSnapshot(
  classTemplates: ClassTemplateItem[],
  todayInstances: ClassInstanceItem[],
  studentId: string | number | null,
  today: Date = new Date()
): ClassScheduleSnapshot {
  const todayDay = today.getDay();
  const todayDateStr = getLocalDateStr(today);

  const todayClasses = classTemplates.filter(
    (t) => Array.isArray(t.daysOfWeek) && t.daysOfWeek.includes(todayDay)
  );

  const studentAttendedInstanceToday = todayInstances.find((inst) =>
    includesStudentId(inst.presentStudents, studentId)
  );
  const isCheckedInToday = !!studentAttendedInstanceToday;

  const attendedClassTemplate = studentAttendedInstanceToday
    ? classTemplates.find((t) => t.id === studentAttendedInstanceToday.templateId) || null
    : null;

  const enrolledTodayClasses = todayClasses.filter((t) => includesStudentId(t.students, studentId));
  const eligibleTodayClasses = enrolledTodayClasses.length > 0 ? enrolledTodayClasses : todayClasses;

  let upcomingNextClass: ClassTemplateItem | null = null;
  let upcomingDayLabel = '';
  let upcomingDateLabel = '';

  for (let offset = 1; offset <= 7; offset++) {
    const nextD = new Date(today);
    nextD.setDate(today.getDate() + offset);
    const nextDayNum = nextD.getDay();

    const classesOnNextDay = classTemplates.filter(
      (t) => Array.isArray(t.daysOfWeek) && t.daysOfWeek.includes(nextDayNum)
    );
    if (classesOnNextDay.length > 0) {
      const enrolledOnNextDay = classesOnNextDay.filter((t) =>
        includesStudentId(t.students, studentId)
      );
      upcomingNextClass = enrolledOnNextDay.length > 0 ? enrolledOnNextDay[0] : classesOnNextDay[0];

      if (offset === 1) {
        upcomingDayLabel = 'Amanhã';
      } else {
        const rawWd = nextD.toLocaleDateString('pt-BR', { weekday: 'long' });
        upcomingDayLabel = rawWd.charAt(0).toUpperCase() + rawWd.slice(1);
      }
      upcomingDateLabel = nextD.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
      break;
    }
  }

  return {
    todayDateStr,
    todayClasses,
    eligibleTodayClasses,
    isCheckedInToday,
    attendedClassTemplate,
    upcomingNextClass,
    upcomingDayLabel,
    upcomingDateLabel,
  };
}

export function buildWidgetPayload(
  user: User | null,
  userData: any,
  effectiveUnit: string,
  snapshot: ClassScheduleSnapshot,
  today: Date = new Date(),
  overrideStreak?: number
): KihapWidgetPayload {
  const todayStr = getLocalDateStr(today);
  const primaryTodayClass = snapshot.attendedClassTemplate || snapshot.eligibleTodayClasses[0] || null;
  const hasClassToday = !snapshot.isCheckedInToday && snapshot.eligibleTodayClasses.length > 0;
  const studentName = String(
    userData?.name || userData?.fullName || userData?.displayName || 'Aluno'
  ).trim();
  const streak =
    typeof overrideStreak === 'number'
      ? Math.max(0, overrideStreak)
      : Math.max(0, Number(userData?.currentStreak || 0));

  return {
    isLoggedIn: !!(user && userData),
    studentName: studentName || 'Aluno',
    unitName: normalizeUnitDisplay(effectiveUnit),
    currentStreak: streak,
    isCheckedInToday: snapshot.isCheckedInToday,
    checkedInDate: snapshot.isCheckedInToday ? todayStr : null,
    snapshotDate: todayStr,
    hasClassToday,
    todayClassName: primaryTodayClass?.name ? String(primaryTodayClass.name) : null,
    todayClassTime: primaryTodayClass?.time ? String(primaryTodayClass.time) : null,
    eligibleTodayCount: snapshot.eligibleTodayClasses.length,
    nextClassDayLabel: snapshot.upcomingDayLabel || null,
    nextClassDateLabel: snapshot.upcomingDateLabel || null,
    nextClassName: snapshot.upcomingNextClass?.name ? String(snapshot.upcomingNextClass.name) : null,
    nextClassTime: snapshot.upcomingNextClass?.time ? String(snapshot.upcomingNextClass.time) : null,
    updatedAt: new Date().toISOString(),
  };
}

export async function updateStudentStreak(
  user: User,
  userData: any,
  studentId: string | number
): Promise<number> {
  const userRef = doc(db, 'users', user.uid);
  const instancesCol = collection(db, 'classInstances');
  const qNum = query(instancesCol, where('presentStudents', 'array-contains', Number(studentId)));
  const qStr = query(instancesCol, where('presentStudents', 'array-contains', studentId.toString()));

  const [snapNum, snapStr] = await Promise.all([getDocs(qNum), getDocs(qStr)]);
  const uniqueDates = new Set<string>();
  snapNum.forEach((d) => {
    const dateVal = d.data()?.date;
    if (dateVal) uniqueDates.add(dateVal);
  });
  snapStr.forEach((d) => {
    const dateVal = d.data()?.date;
    if (dateVal) uniqueDates.add(dateVal);
  });

  const sortedDates = Array.from(uniqueDates).sort();
  let currentStreak = 0;
  let longestStreak = 0;
  let lastAttendanceDate: string | null = null;

  if (sortedDates.length > 0) {
    let current = 0;
    let longest = 0;
    let prevDateStr: string | null = null;
    let shieldsPool = Number(userData?.streakShields || 0);
    const existingShielded = new Set<string>(
      Array.isArray(userData?.shieldedDates) ? userData.shieldedDates : []
    );
    const newlyShielded: string[] = [];

    for (const dateStr of sortedDates) {
      if (!prevDateStr) {
        current = 1;
      } else {
        const prev = new Date(`${prevDateStr}T12:00:00`);
        const curr = new Date(`${dateStr}T12:00:00`);
        const diffTime = Math.abs(curr.getTime() - prev.getTime());
        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        if (diffDays <= 5) {
          current += 1;
        } else if (diffDays <= 10 && existingShielded.has(dateStr)) {
          current += 1;
        } else if (diffDays <= 10 && shieldsPool > 0) {
          shieldsPool -= 1;
          newlyShielded.push(dateStr);
          current += 1;
        } else {
          current = 1;
        }
      }
      if (current > longest) longest = current;
      prevDateStr = dateStr;
    }

    const lastDateStr = sortedDates[sortedDates.length - 1];
    const lastDate = new Date(`${lastDateStr}T12:00:00`);
    const todayStr = getLocalDateStr(new Date());
    const todayDate = new Date(`${todayStr}T12:00:00`);
    const diffTimeToday = todayDate.getTime() - lastDate.getTime();
    const diffDaysToday = Math.floor(diffTimeToday / (1000 * 60 * 60 * 24));

    currentStreak = current;
    if (diffDaysToday > 5) {
      if (diffDaysToday <= 10 && existingShielded.has(todayStr)) {
        // Protegido previamente pelo escudo
      } else if (diffDaysToday <= 10 && shieldsPool > 0) {
        shieldsPool -= 1;
        newlyShielded.push(todayStr);
      } else {
        currentStreak = 0;
      }
    }
    longestStreak = longest;
    lastAttendanceDate = lastDateStr;

    const streakUpdates: any = {
      currentStreak,
      longestStreak,
      lastAttendanceDate,
    };
    if (newlyShielded.length > 0) {
      streakUpdates.streakShields = shieldsPool;
      streakUpdates.shieldedDates = arrayUnion(...newlyShielded);
    }

    await updateDoc(userRef, streakUpdates);

    if ([5, 10, 20, 30, 50, 100].includes(currentStreak)) {
      publishAchievementIfPublic(user, userData, {
        type: 'streak_milestone',
        title: 'Marco de Ofensiva!',
        subtitle: `Completou ${currentStreak} aulas em sequência com a chama acesa!`,
        icon: '🔥',
        metricValue: `${currentStreak} dias`,
        dedupeKey: `streak_${currentStreak}`,
      });
    }
    return currentStreak;
  }

  await updateDoc(userRef, {
    currentStreak,
    longestStreak,
    lastAttendanceDate,
  });
  return currentStreak;
}

export async function performClassCheckin(
  user: User,
  userData: any,
  targetClass: ClassTemplateItem,
  effectiveUnit: string,
  classTemplates: ClassTemplateItem[] = []
): Promise<{ currentStreak: number; dateString: string }> {
  const studentId = resolveStudentId(user, userData);
  if (!studentId) {
    throw new Error('Seu cadastro não possui identificador de aluno configurado.');
  }
  const dateString = getLocalDateStr(new Date());
  const instanceId = `${targetClass.id}_${dateString}`;
  const instanceRef = doc(db, 'classInstances', instanceId);

  const instanceDoc = await getDoc(instanceRef);
  const studentIdToSave = studentId.toString();

  if (instanceDoc.exists()) {
    await updateDoc(instanceRef, {
      presentStudents: arrayUnion(studentIdToSave),
    });
  } else {
    await setDoc(instanceRef, {
      templateId: targetClass.id,
      date: dateString,
      unitId: effectiveUnit,
      presentStudents: [studentIdToSave],
    });
  }

  const currentStreak = await updateStudentStreak(user, userData, studentId);

  const templatesForSnapshot = classTemplates.length > 0 ? classTemplates : [targetClass];
  const snapshot = computeClassScheduleSnapshot(
    templatesForSnapshot,
    [{ id: instanceId, templateId: targetClass.id, date: dateString, unitId: effectiveUnit, presentStudents: [studentIdToSave] }],
    studentId
  );
  const payload = buildWidgetPayload(user, userData, effectiveUnit, snapshot, new Date(), currentStreak);
  await syncKihapWidget(payload);

  return { currentStreak, dateString };
}

export async function syncWidgetFromFirestore(user: User | null, userData: any): Promise<boolean> {
  if (!user || !userData) {
    return clearKihapWidget();
  }
  try {
    const studentId = resolveStudentId(user, userData);
    const effectiveUnit = resolveEffectiveUnit(userData);
    const today = new Date();
    const todayStr = getLocalDateStr(today);

    const templatesQ = query(collection(db, 'classTemplates'), where('unitId', '==', effectiveUnit));
    const instancesQ = query(
      collection(db, 'classInstances'),
      where('unitId', '==', effectiveUnit),
      where('date', '==', todayStr)
    );

    const [templatesSnap, instancesSnap] = await Promise.all([getDocs(templatesQ), getDocs(instancesQ)]);

    const classTemplates: ClassTemplateItem[] = templatesSnap.docs
      .map((d) => ({ id: d.id, ...(d.data() as any) }))
      .sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));

    const todayInstances: ClassInstanceItem[] = instancesSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as any),
    }));

    const snapshot = computeClassScheduleSnapshot(classTemplates, todayInstances, studentId, today);
    const payload = buildWidgetPayload(user, userData, effectiveUnit, snapshot, today);
    return syncKihapWidget(payload);
  } catch (err) {
    console.warn('[KihapWidget] Erro ao sincronizar widget com Firestore:', err);
    return false;
  }
}

export async function clearKihapWidgetData(): Promise<boolean> {
  return clearKihapWidget();
}
