import { getDb } from './database';

// Взвешивания и состав тела: с умных весов через Health Connect или вручную.
export interface BodyMeasurement {
  id: string;
  measured_at: number;
  source: 'health' | 'manual';
  weight: number | null;         // кг
  body_fat: number | null;       // %
  muscle_mass: number | null;    // кг
  water: number | null;          // %
  bone_mass: number | null;      // кг
  visceral_fat: number | null;   // уровень по шкале весов
  lean_mass: number | null;      // кг, безжировая масса
  bmr: number | null;            // ккал/день
}

export type BodyValues = Omit<BodyMeasurement, 'id' | 'measured_at' | 'source'>;

const FIELDS = [
  'weight', 'body_fat', 'muscle_mass', 'water', 'bone_mass', 'visceral_fat', 'lean_mass', 'bmr',
] as const satisfies ReadonlyArray<keyof BodyValues>;

export async function getBodyMeasurements(limit = 100): Promise<BodyMeasurement[]> {
  const db = await getDb();
  return db.getAllAsync<BodyMeasurement>(
    `SELECT id, measured_at, source, ${FIELDS.join(', ')} FROM body_measurements
     WHERE hidden = 0 ORDER BY measured_at DESC LIMIT ?`,
    limit,
  );
}

export async function addManualMeasurement(values: BodyValues): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  await db.runAsync(
    `INSERT INTO body_measurements (id, measured_at, source, ${FIELDS.join(', ')})
     VALUES (?, ?, 'manual', ${FIELDS.map(() => '?').join(', ')})`,
    `manual:${now}`, now, ...FIELDS.map(f => values[f]),
  );
}

export async function updateMeasurement(id: string, values: BodyValues): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE body_measurements SET ${FIELDS.map(f => `${f} = ?`).join(', ')} WHERE id = ?`,
    ...FIELDS.map(f => values[f]), id,
  );
}

// Замер с весов: состав тела может прийти позже веса, поэтому дополняем пустые поля,
// но не затираем то, что уже есть (в том числе введённое руками).
export async function upsertHealthMeasurement(key: number, measuredAt: number, values: BodyValues): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO body_measurements (id, measured_at, source, ${FIELDS.join(', ')})
     VALUES (?, ?, 'health', ${FIELDS.map(() => '?').join(', ')})
     ON CONFLICT(id) DO UPDATE SET ${FIELDS.map(f => `${f} = COALESCE(${f}, excluded.${f})`).join(', ')}`,
    `health:${key}`, measuredAt, ...FIELDS.map(f => values[f]),
  );
}

// Прячем, а не удаляем: иначе следующая синхронизация вернёт замер обратно.
export async function deleteMeasurement(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE body_measurements SET hidden = 1 WHERE id = ?', id);
}

export interface ExportedBodyMeasurement {
  date: string;
  [field: string]: number | string;
}

// Для тренера: по одному замеру в день, только заполненные поля, свежие первыми.
// Замер с весов важнее ручного; чего в нём нет, берём из других замеров этого дня.
export async function exportBodyMeasurements(limit = 16): Promise<ExportedBodyMeasurement[]> {
  const days = new Map<string, BodyMeasurement>();
  const all = await getBodyMeasurements(200);
  for (const m of [...all.filter(x => x.source === 'health'), ...all.filter(x => x.source === 'manual')]) {
    const d = new Date(m.measured_at);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const day = days.get(date);
    if (!day) { days.set(date, { ...m }); continue; }
    for (const f of FIELDS) day[f] ??= m[f];
  }
  const sorted = [...days.entries()].sort(([a], [b]) => b.localeCompare(a)).slice(0, limit);
  return sorted.map(([date, m]) => {
    const row: ExportedBodyMeasurement = { date };
    if (m.weight != null) row.weight_kg = m.weight;
    if (m.body_fat != null) row.body_fat_percent = m.body_fat;
    if (m.weight != null && m.body_fat != null) row.fat_mass_kg = Math.round(m.weight * m.body_fat) / 100;
    if (m.lean_mass != null) row.lean_mass_kg = m.lean_mass;
    if (m.muscle_mass != null) row.muscle_mass_kg = m.muscle_mass;
    if (m.water != null) row.water_percent = m.water;
    if (m.bone_mass != null) row.bone_mass_kg = m.bone_mass;
    if (m.visceral_fat != null) row.visceral_fat_level = m.visceral_fat;
    if (m.bmr != null) row.bmr_kcal = m.bmr;
    return row;
  });
}
