import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList,
  Alert, Modal, TextInput, ActivityIndicator,
  KeyboardAvoidingView, Platform,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useTheme, Colors } from '../../context/ThemeContext';
import { Icon } from '../../components/Icon';
import {
  Program, getPrograms, createProgram, deleteProgram, getProgramStats,
  WorkoutSession, getActiveSession,
} from '../../db/workout';
import { ProgramScreen } from './ProgramScreen';
import { DayScreen } from './DayScreen';
import { ActiveWorkoutScreen } from './ActiveWorkoutScreen';
import { ExerciseHistoryScreen } from './ExerciseHistoryScreen';
import { ProgramCoachScreen } from './ProgramCoachScreen';
import { TechniqueScreen } from './TechniqueScreen';
import { BodyScreen } from './BodyScreen';
import { BodyMeasurement, getBodyMeasurements } from '../../db/body';
import { syncHealth } from '../../services/health';

export type WorkoutParamList = {
  Programs: undefined;
  Program: { programId: string; programName: string };
  Day: { dayId: string; dayName: string; programId: string };
  ActiveWorkout: { sessionId: string; dayId: string; dayName: string; programId: string };
  ProgramCoach: { programId?: string; programName?: string } | undefined;
  ExerciseHistory: { exerciseName: string };
  Technique: { exerciseName: string };
  Body: undefined;
};

// Авто-возврат в незавершённую тренировку делаем один раз за запуск приложения
let resumeHandled = false;

const Stack = createNativeStackNavigator<WorkoutParamList>();

export function WorkoutScreen() {
  const { colors } = useTheme();
  return (
    <Stack.Navigator
      screenOptions={{
        headerStyle: { backgroundColor: colors.tabBg },
        headerTintColor: colors.text,
        contentStyle: { backgroundColor: colors.bg },
      }}
    >
      <Stack.Screen name="Programs" component={ProgramsListScreen} options={{ headerShown: false }} />
      <Stack.Screen
        name="Program"
        component={ProgramScreen}
        options={({ route }) => ({ title: (route.params as any).programName })}
      />
      <Stack.Screen
        name="Day"
        component={DayScreen}
        options={({ route }) => ({ title: (route.params as any).dayName })}
      />
      <Stack.Screen
        name="ActiveWorkout"
        component={ActiveWorkoutScreen}
        options={{ headerShown: false, gestureEnabled: false }}
      />
      <Stack.Screen
        name="ProgramCoach"
        component={ProgramCoachScreen}
        options={({ route }) => ({ title: (route.params as any)?.programId ? 'Анализ тренировок' : 'ИИ-тренер' })}
      />
      <Stack.Screen
        name="ExerciseHistory"
        component={ExerciseHistoryScreen}
        options={({ route }) => ({ title: (route.params as any).exerciseName })}
      />
      <Stack.Screen
        name="Technique"
        component={TechniqueScreen}
        options={({ route }) => ({ title: `Техника · ${(route.params as any).exerciseName}` })}
      />
      <Stack.Screen name="Body" component={BodyScreen} options={{ title: 'Вес и состав тела' }} />
    </Stack.Navigator>
  );
}

function ProgramsListScreen({ navigation }: any) {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const insets = useSafeAreaInsets();

  const [programs, setPrograms] = useState<Program[]>([]);
  const [statsMap, setStatsMap] = useState<Record<string, { sessionCount: number; lastDate: string | null }>>({});
  const [loading, setLoading] = useState(true);
  const [modalVisible, setModalVisible] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [active, setActive] = useState<WorkoutSession | null>(null);
  const [body, setBody] = useState<BodyMeasurement | null>(null);
  const loadedOnce = useRef(false);

  const resume = useCallback((session: WorkoutSession) => {
    navigation.navigate('ActiveWorkout', {
      sessionId: session.id, dayId: session.day_id!, dayName: session.day_name, programId: session.program_id ?? '',
    });
  }, [navigation]);

  const load = useCallback(async () => {
    if (!loadedOnce.current) setLoading(true);
    try {
      const activeSession = await getActiveSession();
      setActive(activeSession);
      if (activeSession && !resumeHandled) resume(activeSession);
      resumeHandled = true;
      const list = await getPrograms();
      setPrograms(list);
      const sm: typeof statsMap = {};
      await Promise.all(list.map(async p => { sm[p.id] = await getProgramStats(p.id); }));
      setStatsMap(sm);
      const loadBody = async () => setBody((await getBodyMeasurements(1))[0] ?? null);
      await loadBody();
      syncHealth().then(loadBody).catch(() => {});
    } finally {
      loadedOnce.current = true;
      setLoading(false);
    }
  }, [resume]);

  useEffect(() => {
    load();
    const unsub = navigation.addListener('focus', load);
    return unsub;
  }, [navigation, load]);

  const save = async () => {
    if (!newName.trim()) return;
    await createProgram(newName.trim(), newDesc.trim());
    setModalVisible(false);
    await load();
  };

  const remove = (p: Program) => {
    Alert.alert('Удалить программу', `Удалить "${p.name}" и все тренировки?`, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Удалить', style: 'destructive', onPress: async () => { await deleteProgram(p.id); await load(); } },
    ]);
  };

  const totalSessions = Object.values(statsMap).reduce((s, st) => s + st.sessionCount, 0);

  if (loading) {
    return <View style={s.center}><ActivityIndicator color={colors.accent} size="large" /></View>;
  }

  return (
    <SafeAreaView style={s.container} edges={['top']}>
      <LinearGradient
        colors={[colors.isDark ? '#1A2A1A' : '#EAF5EE', colors.isDark ? '#0F0D17' : '#FAF8F2']}
        style={s.hero}
        start={{ x: 0, y: 0 }} end={{ x: 0, y: 1 }}
      >
        <View style={s.heroRow}>
          <View>
            <Text style={s.heroTitle}>Тренировки</Text>
            <Text style={s.heroSub}>{programs.length} программ · {totalSessions} сессий</Text>
          </View>
          <View style={s.heroBadge}>
            <Icon name="dumbbell" size={18} color={colors.mint} strokeWidth={1.8} />
          </View>
        </View>
      </LinearGradient>

      <FlatList
        data={programs}
        keyExtractor={p => p.id}
        contentContainerStyle={s.list}
        ListHeaderComponent={<>
          {active && <TouchableOpacity style={s.resumeCard} onPress={() => resume(active)} activeOpacity={0.85}>
            <View style={s.resumeIcon}>
              <Icon name="play" size={16} color="#fff" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={s.resumeTitle}>Тренировка не завершена</Text>
              <Text style={s.resumeSub}>{active.day_name} · начата в {formatTime(active.started_at)}</Text>
            </View>
            <Text style={s.resumeAction}>Продолжить</Text>
          </TouchableOpacity>}
          <TouchableOpacity
            style={[s.card, weighInDue(body) && s.cardDue]}
            onPress={() => navigation.navigate('Body')}
            activeOpacity={0.8}
          >
            <View style={s.cardIcon}>
              <Icon name="body" size={20} color={colors.mint} strokeWidth={1.8} />
            </View>
            <View style={s.cardInfo}>
              <Text style={s.cardName}>{weighInDue(body) ? 'Пора взвеситься' : 'Вес и состав тела'}</Text>
              <Text style={s.cardMeta}>
                {body?.weight != null
                  ? `${body.weight.toLocaleString('ru-RU')} кг${body.body_fat != null ? ` · жир ${body.body_fat.toLocaleString('ru-RU')}%` : ''} · ${formatDate(new Date(body.measured_at).toISOString())}`
                  : 'Раз в неделю — тренер увидит, за счёт чего меняется вес'}
              </Text>
            </View>
            <Icon name="chevron-right" size={18} color={colors.text4} />
          </TouchableOpacity>
        </>}
        ListEmptyComponent={
          <View style={s.empty}>
            <Icon name="dumbbell" size={40} color={colors.text4} strokeWidth={1.5} />
            <Text style={s.emptyText}>Нет программ</Text>
            <Text style={s.emptyHint}>Создай свою первую программу тренировок</Text>
          </View>
        }
        renderItem={({ item }) => {
          const st = statsMap[item.id] ?? { sessionCount: 0, lastDate: null };
          return (
            <TouchableOpacity
              style={s.card}
              onPress={() => navigation.navigate('Program', { programId: item.id, programName: item.name })}
              onLongPress={() => remove(item)}
              activeOpacity={0.8}
            >
              <View style={s.cardIcon}>
                <Icon name="dumbbell" size={20} color={colors.mint} strokeWidth={1.8} />
              </View>
              <View style={s.cardInfo}>
                <Text style={s.cardName}>{item.name}</Text>
                {!!item.description && <Text style={s.cardDesc}>{item.description}</Text>}
                <Text style={s.cardMeta}>
                  {st.sessionCount > 0
                    ? `${st.sessionCount} тренировок · последняя ${formatDate(st.lastDate!)}`
                    : 'Ещё не тренировался'}
                </Text>
              </View>
              <Icon name="chevron-right" size={18} color={colors.text4} />
            </TouchableOpacity>
          );
        }}
      />

      <View style={s.fab}>
        <TouchableOpacity
          style={[s.fabBtn, s.fabBtnSecondary]}
          onPress={() => { setNewName(''); setNewDesc(''); setModalVisible(true); }}
          activeOpacity={0.85}
        >
          <Icon name="plus" size={18} color={colors.mint} strokeWidth={2.5} />
          <Text style={[s.fabText, { color: colors.mint }]}>Вручную</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[s.fabBtn, { flex: 1.4 }]}
          onPress={() => navigation.navigate('ProgramCoach')}
          activeOpacity={0.85}
        >
          <Icon name="wand" size={18} color="#fff" strokeWidth={2.5} />
          <Text style={s.fabText}>С ИИ-тренером</Text>
        </TouchableOpacity>
      </View>

      {/* Новая программа */}
      <Modal visible={modalVisible} transparent animationType="slide">
        <KeyboardAvoidingView style={s.overlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={[s.modal, { paddingBottom: insets.bottom + 20 }]}>
            <Text style={s.modalTitle}>Новая программа</Text>
            <TextInput
              style={s.input}
              placeholder="Название программы"
              placeholderTextColor={colors.text4}
              value={newName}
              onChangeText={setNewName}
              autoFocus
            />
            <TextInput
              style={[s.input, { minHeight: 60 }]}
              placeholder="Описание (необязательно)"
              placeholderTextColor={colors.text4}
              value={newDesc}
              onChangeText={setNewDesc}
              multiline
            />
            <View style={s.modalBtns}>
              <TouchableOpacity style={s.cancelBtn} onPress={() => setModalVisible(false)}>
                <Text style={s.cancelText}>Отмена</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[s.saveBtn, !newName.trim() && s.saveBtnDisabled]}
                onPress={save}
                disabled={!newName.trim()}
              >
                <Text style={s.saveText}>Создать</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

    </SafeAreaView>
  );
}

// Взвешиваемся в конце недели: напоминаем в выходные, если на этой неделе замера не было,
// а в будни — только если пропустили прошлую.
function weighInDue(last: BodyMeasurement | null): boolean {
  if (!last) return false;
  const days = (Date.now() - last.measured_at) / 86400000;
  const weekday = new Date().getDay();
  return days >= 8 || ((weekday === 0 || weekday === 6) && days >= 5);
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function formatDate(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}

const makeStyles = (c: Colors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: c.bg },
  hero: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 16 },
  heroRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  heroTitle: { fontSize: 28, fontWeight: '800', color: c.text, letterSpacing: -0.5 },
  heroSub: { fontSize: 13, color: c.text3, marginTop: 2 },
  heroBadge: {
    width: 44, height: 44, borderRadius: 12,
    backgroundColor: c.mintSoft,
    alignItems: 'center', justifyContent: 'center',
  },
  list: { padding: 16, paddingBottom: 100 },
  resumeCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: c.mintSoft, borderRadius: 16, padding: 14, marginBottom: 12,
    borderWidth: 1.5, borderColor: c.mint,
  },
  resumeIcon: {
    width: 36, height: 36, borderRadius: 10, backgroundColor: c.mint,
    alignItems: 'center', justifyContent: 'center',
  },
  resumeTitle: { fontSize: 15, fontWeight: '800', color: c.text },
  resumeSub: { fontSize: 12, color: c.text3, marginTop: 2 },
  resumeAction: { fontSize: 14, fontWeight: '800', color: c.mint },
  empty: { alignItems: 'center', paddingTop: 80, gap: 10 },
  emptyText: { fontSize: 18, fontWeight: '700', color: c.text },
  emptyHint: { fontSize: 14, color: c.text4, textAlign: 'center' },
  card: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: c.surface, borderRadius: 16, padding: 16,
    marginBottom: 10, borderWidth: 1, borderColor: c.border,
  },
  cardDue: { borderColor: c.mint, borderWidth: 1.5 },
  cardIcon: {
    width: 44, height: 44, borderRadius: 12,
    backgroundColor: c.mintSoft,
    alignItems: 'center', justifyContent: 'center',
  },
  cardInfo: { flex: 1 },
  cardName: { fontSize: 16, fontWeight: '700', color: c.text },
  cardDesc: { fontSize: 13, color: c.text3, marginTop: 2 },
  cardMeta: { fontSize: 12, color: c.text4, marginTop: 3 },
  fab: { position: 'absolute', bottom: 20, left: 16, right: 16, flexDirection: 'row', gap: 10 },
  fabBtnSecondary: {
    backgroundColor: c.surface, borderWidth: 1.5, borderColor: c.mint,
    shadowOpacity: 0, elevation: 0,
  },
  fabBtn: {
    flex: 1,
    backgroundColor: c.mint, borderRadius: 14, padding: 16,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    shadowColor: c.mint, shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.4, shadowRadius: 16,
    elevation: 8,
  },
  fabText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  overlay: { flex: 1, backgroundColor: c.overlay, justifyContent: 'flex-end' },
  modal: {
    backgroundColor: c.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24,
    padding: 20, gap: 12,
  },
  modalTitle: { fontSize: 18, fontWeight: '800', color: c.text },
  input: {
    backgroundColor: c.inputBg, borderRadius: 12, padding: 14,
    color: c.text, fontSize: 15, borderWidth: 1, borderColor: c.border,
  },
  modalBtns: { flexDirection: 'row', gap: 10 },
  cancelBtn: { flex: 1, backgroundColor: c.surface2, borderRadius: 12, padding: 14, alignItems: 'center' },
  cancelText: { color: c.text3, fontWeight: '700' },
  saveBtn: { flex: 1, backgroundColor: c.mint, borderRadius: 12, padding: 14, alignItems: 'center' },
  saveBtnDisabled: { opacity: 0.4 },
  saveText: { color: '#fff', fontWeight: '700' },
});
