// Часы и умные весы через Android Health Connect: туда пишут приложения часов (Samsung Health,
// Mi Fitness, Zepp, Garmin, Fitbit…) и весов. Peakwise только читает.
import { Platform } from 'react-native';
import {
  initialize, getSdkStatus, requestPermission, getGrantedPermissions, readRecords,
  openHealthConnectSettings, SdkAvailabilityStatus, SleepStageType,
} from 'react-native-health-connect';
import type { Permission, RecordType, RecordResult } from 'react-native-health-connect';
import { getSessionsForHealthSync, getSessionLogs, saveSessionHealth } from '../db/workout';
import { upsertHealthMeasurement } from '../db/body';
import { HrSample, computeSetHr, densestSource, summarizeHr } from './heartRate';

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
}

const OFF: HealthStatus = { state: 'unavailable', watch: false, scale: false };

async function grantedTypes(): Promise<Set<string>> {
  const granted = await getGrantedPermissions();
  return new Set(granted.filter(p => p.accessType === 'read').map(p => p.recordType as string));
}

function toStatus(types: Set<string>): HealthStatus {
  const watch = types.has('HeartRate');
  const scale = types.has('Weight');
  return { state: watch || scale ? 'connected' : 'disconnected', watch, scale };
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
  const records = await readAll('HeartRate', from, to);
  return densestSource(groupBySource(records, r => r.samples
    .map(x => ({ t: Date.parse(x.time), bpm: x.beatsPerMinute }))
    .filter(x => x.t >= from && x.t <= to)));
}

// Сон за сутки до тренировки, без пробуждений
async function readSleepMinutes(before: number): Promise<number | null> {
  const records = await readAll('SleepSession', before - DAY, before);
  const perSource = groupBySource(records, r => {
    const awake = (r.stages ?? [])
      .filter(st => st.stage === SleepStageType.AWAKE || st.stage === SleepStageType.OUT_OF_BED)
      .reduce((sum, st) => sum + Date.parse(st.endTime) - Date.parse(st.startTime), 0);
    return [Date.parse(r.endTime) - Date.parse(r.startTime) - awake];
  });
  const totals = [...perSource.values()].map(list => list.reduce((a, b) => a + b, 0));
  const best = Math.max(0, ...totals);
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
const SAME_WEIGHING = 5 * MIN;

async function syncScale(types: Set<string>): Promise<void> {
  const to = Date.now();
  const from = to - HISTORY;
  const read = <T extends RecordType>(type: T) =>
    (types.has(type) ? readAll(type, from, to) : Promise.resolve([] as RecordResult<T>[]));

  const weights = (await read('Weight'))
    .map(r => ({ t: Date.parse(r.time), kg: r.weight.inKilograms }))
    .sort((a, b) => a.t - b.t);
  if (!weights.length) return;
  const [fat, lean, water, bone, bmr] = await Promise.all([
    read('BodyFat'), read('LeanBodyMass'), read('BodyWaterMass'), read('BoneMass'), read('BasalMetabolicRate'),
  ]);

  // Показатели одного взвешивания приходят отдельными записями — собираем по времени
  const near = <R extends { time: string }>(list: R[], t: number): R | undefined => list
    .filter(r => Math.abs(Date.parse(r.time) - t) <= SAME_WEIGHING)
    .sort((a, b) => Math.abs(Date.parse(a.time) - t) - Math.abs(Date.parse(b.time) - t))[0];

  let last = -Infinity;
  for (const w of weights) {
    if (w.t - last <= SAME_WEIGHING) continue;   // повторное взвешивание или копия из другого приложения
    last = w.t;
    const waterKg = near(water, w.t)?.mass.inKilograms;
    const fatPct = near(fat, w.t)?.percentage;
    const leanKg = near(lean, w.t)?.mass.inKilograms;
    const boneKg = near(bone, w.t)?.mass.inKilograms;
    const kcal = near(bmr, w.t)?.basalMetabolicRate.inKilocaloriesPerDay;
    await upsertHealthMeasurement(w.t, {
      weight: round1(w.kg),
      body_fat: fatPct != null ? round1(fatPct) : null,
      muscle_mass: null,     // в Health Connect нет таких типов — только вручную
      visceral_fat: null,
      water: waterKg != null ? round1((waterKg / w.kg) * 100) : null,
      bone_mass: boneKg != null ? round1(boneKg) : null,
      lean_mass: leanKg != null ? round1(leanKg) : null,
      bmr: kcal != null ? Math.round(kcal) : null,
    });
  }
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
      if (status.scale) await syncScale(types).catch(e => console.warn('health: scale', e));
      lastSync = Date.now();
    } catch (e) {
      console.warn('health', e);
    } finally {
      running = null;
    }
  })();
  return running;
}
