// Часы и умные весы через Android Health Connect: туда пишут приложения часов (Samsung Health,
// Mi Fitness, Zepp, Garmin, Fitbit…) и весов. Peakwise только читает.
import { Platform } from 'react-native';
import {
  initialize, getSdkStatus, requestPermission, getGrantedPermissions, readRecords,
  openHealthConnectSettings, SdkAvailabilityStatus, SleepStageType,
} from 'react-native-health-connect';
import type { Permission, RecordType, RecordResult } from 'react-native-health-connect';
import { getRecentSessions, getSessionsForHealthSync, getSessionLogs, saveSessionHealth } from '../db/workout';
import { upsertHealthMeasurement } from '../db/body';
import { HrSample, computeSetHr, densestSource, summarizeHr } from './heartRate';
import { Reading, groupWeighIns } from './weighIn';
import { sleepDuration } from './intervals';

const WATCH_TYPES = ['HeartRate', 'RestingHeartRate', 'SleepSession'] as const;
const SCALE_TYPES = [
  'Weight', 'BodyFat', 'LeanBodyMass', 'BodyWaterMass', 'BoneMass', 'BasalMetabolicRate',
] as const;

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Без отдельного разрешения Health Connect отдаёт данные не старше 30 дней до подключения
const HISTORY = 29 * DAY;

export interface HealthStatus {
  state: 'unavailable' | 'needs-update' | 'disconnected' | 'connected';
  watch: boolean;    // разрешён пульс
  scale: boolean;    // разрешён вес
  partial: boolean;  // разрешено не всё
}

const OFF: HealthStatus = { state: 'unavailable', watch: false, scale: false, partial: false };

async function grantedTypes(): Promise<Set<string>> {
  const granted = await getGrantedPermissions();
  return new Set(granted.filter(p => p.accessType === 'read').map(p => p.recordType as string));
}

function toStatus(types: Set<string>): HealthStatus {
  const watch = types.has('HeartRate');
  const scale = types.has('Weight');
  const partial = [...WATCH_TYPES, ...SCALE_TYPES].some(t => !types.has(t));
  return { state: watch || scale ? 'connected' : 'disconnected', watch, scale, partial };
}

export async function getHealthStatus(): Promise<HealthStatus> {
  if (Platform.OS !== 'android') return OFF;
  try {
    const sdk = await getSdkStatus();
    if (sdk === SdkAvailabilityStatus.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED) return { ...OFF, state: 'needs-update' };
    if (sdk !== SdkAvailabilityStatus.SDK_AVAILABLE || !(await initialize())) return OFF;
    return toStatus(await grantedTypes());
  } catch {
    return OFF;
  }
}

// Показывает системный диалог Health Connect
export async function connectHealth(): Promise<HealthStatus> {
  const status = await getHealthStatus();
  if (status.state === 'unavailable' || status.state === 'needs-update') return status;
  const permissions: Permission[] = [...WATCH_TYPES, ...SCALE_TYPES]
    .map(recordType => ({ accessType: 'read', recordType }));
  await requestPermission(permissions);
  return getHealthStatus();
}

export function openHealthSettings(): void {
  openHealthConnectSettings();
}

async function readAll<T extends RecordType>(recordType: T, from: number, to: number): Promise<RecordResult<T>[]> {
  const out: RecordResult<T>[] = [];
  let pageToken: string | undefined;
  do {
    const page = await readRecords(recordType, {
      timeRangeFilter: {
        operator: 'between', startTime: new Date(from).toISOString(), endTime: new Date(to).toISOString(),
      },
      pageToken,
    });
    out.push(...page.records);
    pageToken = page.pageToken || undefined;
  } while (pageToken);
  return out;
}

const sourceOf = (r: { metadata?: { dataOrigin?: string } }) => r.metadata?.dataOrigin ?? '';

function groupBySource<R extends { metadata?: { dataOrigin?: string } }, V>(
  records: R[], values: (r: R) => V[],
): Map<string, V[]> {
  const map = new Map<string, V[]>();
  for (const r of records) {
    const key = sourceOf(r);
    const list = map.get(key) ?? [];
    for (const v of values(r)) list.push(v);
    map.set(key, list);
  }
  return map;
}

async function readHeartRate(from: number, to: number): Promise<HrSample[]> {
  // Часы пишут тренировку одной длинной записью, и начинается она раньше, чем сессия в Peakwise.
  // Health Connect отбирает записи по их началу, поэтому берём с запасом, а замеры фильтруем сами.
  const records = await readAll('HeartRate', from - 6 * HOUR, to);
  return densestSource(groupBySource(records, r => r.samples
    .map(x => ({ t: Date.parse(x.time), bpm: x.beatsPerMinute }))
    .filter(x => x.t >= from && x.t <= to)));
}

// Сон за сутки до тренировки, без пробуждений
async function readSleepMinutes(before: number): Promise<number | null> {
  const records = await readAll('SleepSession', before - DAY, before);
  const span = (x: { startTime: string; endTime: string }) => ({ from: Date.parse(x.startTime), to: Date.parse(x.endTime) });
  const sources = new Set(records.map(sourceOf));
  const best = Math.max(0, ...[...sources].map(source => {
    const own = records.filter(r => sourceOf(r) === source);
    const awake = own.flatMap(r => r.stages ?? [])
      .filter(st => st.stage === SleepStageType.AWAKE || st.stage === SleepStageType.OUT_OF_BED);
    return sleepDuration(own.map(span), awake.map(span));
  }));
  return best > 0 ? Math.round(best / MIN) : null;
}

async function readRestingHr(before: number): Promise<number | null> {
  const records = await readAll('RestingHeartRate', before - DAY, before);
  const last = records.sort((a, b) => Date.parse(b.time) - Date.parse(a.time))[0];
  return last ? Math.round(last.beatsPerMinute) : null;
}

async function syncWorkouts(types: Set<string>): Promise<void> {
  const now = Date.now();
  for (const session of await getSessionsForHealthSync(now - HISTORY, now - 2 * DAY)) {
    const start = session.started_at;
    const end = session.finished_at!;
    // +2 минуты — чтобы увидеть восстановление после последнего подхода
    const samples = await readHeartRate(start, end + 2 * MIN);
    const summary = summarizeHr(samples.filter(x => x.t <= end));
    const sleep = types.has('SleepSession') ? await readSleepMinutes(start) : null;
    const resting = types.has('RestingHeartRate') ? await readRestingHr(start) : null;
    if (!summary && sleep == null && resting == null) continue;
    const sets = summary ? computeSetHr(samples, await getSessionLogs(session.id), start) : null;
    await saveSessionHealth(session.id, {
      hr_avg: summary?.avg ?? null, hr_max: summary?.max ?? null, sleep_minutes: sleep, resting_hr: resting,
    }, sets);
  }
}

const round1 = (x: number) => Math.round(x * 10) / 10;

async function syncScale(types: Set<string>): Promise<void> {
  const now = Date.now();
  // Одна недоступная запись не должна мешать остальным
  const read = async <T extends RecordType>(type: T, value: (r: RecordResult<T>) => number): Promise<Reading[]> => {
    if (!types.has(type)) return [];
    try {
      // До завтра: некоторые приложения путают часовой пояс и пишут время в будущем
      const records = await readAll(type, now - HISTORY, now + DAY);
      return records.map(r => ({ t: Date.parse((r as unknown as { time: string }).time), value: value(r) }));
    } catch (e) {
      console.warn('health:', type, e);
      return [];
    }
  };

  const [weights, body_fat, lean_mass, water_mass, bone_mass, bmr] = await Promise.all([
    read('Weight', r => r.weight.inKilograms),
    read('BodyFat', r => r.percentage),
    read('LeanBodyMass', r => r.mass.inKilograms),
    read('BodyWaterMass', r => r.mass.inKilograms),
    read('BoneMass', r => r.mass.inKilograms),
    read('BasalMetabolicRate', r => r.basalMetabolicRate.inKilocaloriesPerDay),
  ]);

  for (const m of groupWeighIns(weights, { body_fat, lean_mass, water_mass, bone_mass, bmr })) {
    await upsertHealthMeasurement(m.t, Math.min(m.t, now), {
      weight: m.weight != null ? round1(m.weight) : null,
      body_fat: m.body_fat != null ? round1(m.body_fat) : null,
      muscle_mass: null,     // в Health Connect нет таких типов — только вручную
      visceral_fat: null,
      water: m.water_mass != null && m.weight ? round1((m.water_mass / m.weight) * 100) : null,
      bone_mass: m.bone_mass != null ? round1(m.bone_mass) : null,
      lean_mass: m.lean_mass != null ? round1(m.lean_mass) : null,
      bmr: m.bmr != null ? Math.round(m.bmr) : null,
    });
  }
}

export interface HealthReportRow {
  label: string;
  granted: boolean;
  count: number;
  last: number | null;
  sources: string[];      // пакеты приложений, которые записали данные
  error: string | null;
  text?: string;          // готовый текст вместо счётчика
}

const REPORT_TYPES: { type: RecordType; label: string; period: number }[] = [
  { type: 'Weight', label: 'Вес', period: HISTORY },
  { type: 'BodyFat', label: 'Жир', period: HISTORY },
  { type: 'LeanBodyMass', label: 'Без жира', period: HISTORY },
  { type: 'BodyWaterMass', label: 'Вода', period: HISTORY },
  { type: 'BoneMass', label: 'Кости', period: HISTORY },
  { type: 'BasalMetabolicRate', label: 'Базовый обмен', period: HISTORY },
  { type: 'HeartRate', label: 'Пульс за сутки', period: DAY },
];

// Что на самом деле лежит в Health Connect — видно, передаёт ли данные приложение часов и весов
export async function getHealthReport(): Promise<HealthReportRow[]> {
  const types = await grantedTypes();
  const now = Date.now();
  const rows = await Promise.all(REPORT_TYPES.map(async ({ type, label, period }) => {
    const row: HealthReportRow = { label, granted: types.has(type), count: 0, last: null, sources: [], error: null };
    if (!row.granted) return row;
    try {
      const sources = new Set<string>();
      for (const r of await readAll(type, now - period, now + DAY) as any[]) {
        const times: string[] = r.samples ? r.samples.map((x: any) => x.time) : [r.time];
        row.count += times.length;
        for (const t of times) row.last = Math.max(row.last ?? 0, Date.parse(t));
        if (sourceOf(r)) sources.add(sourceOf(r));
      }
      row.sources = [...sources];
    } catch (e: any) {
      row.error = e?.message ?? String(e);
    }
    return row;
  }));

  // Дошёл ли пульс до подходов
  const [session] = await getRecentSessions(1);
  if (session) {
    const sets = await getSessionLogs(session.id);
    rows.push({
      label: 'Последняя тренировка', granted: true, count: 0, last: null, sources: [], error: null,
      text: session.hr_avg == null
        ? 'пульса нет'
        : `пульс ${session.hr_avg}, максимум ${session.hr_max}\nподходов с пульсом: ${sets.filter(x => x.hr_max != null).length} из ${sets.length}`,
    });
  }
  return rows;
}

let running: Promise<void> | null = null;
let lastSync = 0;

// Подтягивает новые данные. Никогда не бросает: без часов и весов всё остальное должно работать.
export function syncHealth(force = false): Promise<void> {
  if (running) return running;
  if (!force && Date.now() - lastSync < MIN) return Promise.resolve();
  running = (async () => {
    try {
      const status = await getHealthStatus();
      if (status.state !== 'connected') return;
      const types = await grantedTypes();
      if (status.watch) await syncWorkouts(types).catch(e => console.warn('health: workouts', e));
      if (SCALE_TYPES.some(t => types.has(t))) await syncScale(types).catch(e => console.warn('health: scale', e));
      lastSync = Date.now();
    } catch (e) {
      console.warn('health', e);
    } finally {
      running = null;
    }
  })();
  return running;
}
