// Сборка взвешивания из отдельных записей Health Connect. Чистые функции без React Native.

export interface Reading { t: number; value: number }

export type Composition = 'body_fat' | 'lean_mass' | 'water_mass' | 'bone_mass' | 'bmr';

export interface WeighIn extends Partial<Record<Composition, number>> {
  t: number;
  weight?: number;
}

const SAME_WEIGHING = 5 * 60 * 1000;

const dayOf = (t: number) => new Date(t).toDateString();

// Вес и каждый показатель приходят отдельными записями, иногда с разным временем.
// Показатель относим к ближайшему взвешиванию того же дня; если веса в этот день нет,
// сохраняем состав тела отдельным замером.
export function groupWeighIns(
  weights: Reading[], composition: Partial<Record<Composition, Reading[]>>,
): WeighIn[] {
  const out: WeighIn[] = [];
  for (const w of [...weights].sort((a, b) => a.t - b.t)) {
    // повторное взвешивание или копия того же замера из другого приложения
    if (out.length && w.t - out[out.length - 1].t <= SAME_WEIGHING) continue;
    out.push({ t: w.t, weight: w.value });
  }
  for (const key of Object.keys(composition) as Composition[]) {
    const distance = new Map<WeighIn, number>();
    for (const r of composition[key] ?? []) {
      let target = out
        .filter(m => dayOf(m.t) === dayOf(r.t))
        .sort((a, b) => Math.abs(a.t - r.t) - Math.abs(b.t - r.t))[0];
      if (!target) {
        target = { t: r.t };
        out.push(target);
      }
      const d = Math.abs(target.t - r.t);
      if (d < (distance.get(target) ?? Infinity)) {
        distance.set(target, d);
        target[key] = r.value;
      }
    }
  }
  return out.sort((a, b) => a.t - b.t);
}
