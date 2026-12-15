// Привязка пульса с часов к подходам. Чистые функции без зависимостей от React Native.
//
// Начало подхода приложение не знает — только момент, когда нажали «Записать» (logged_at),
// обычно через несколько секунд после последнего повторения. Поэтому рабочее окно подхода
// оцениваем по числу повторений и отсчитываем назад от logged_at.

export interface HrSample { t: number; bpm: number }

export interface SetTiming { id: string; logged_at: number; reps: number | null }

export interface SetHr {
  avg: number | null;       // средний за подход
  max: number | null;       // пик: пульс запаздывает, поэтому ищем и сразу после подхода
  before: number | null;    // до скольких успел опуститься за отдых перед подходом
  recovery: number | null;  // на сколько ударов упал за минуту после пика
}

const SEC = 1000;
const SECONDS_PER_REP = 4;
const LOG_DELAY = 30 * SEC;        // запас на то, что записывают не сразу
const PEAK_LAG = 20 * SEC;
const REST_LOOKBACK = 180 * SEC;
const MIN_SAMPLES = 3;             // в обычном режиме часы меряют раз в несколько минут — этого мало
const BATCH_GAP = 20 * SEC;        // подходы записаны пачкой — время не настоящее

const EMPTY: SetHr = { avg: null, max: null, before: null, recovery: null };

function workMs(reps: number | null): number {
  if (!reps) return 40 * SEC;
  return Math.min(90, Math.max(20, reps * SECONDS_PER_REP)) * SEC;
}

const mean = (xs: HrSample[]) => Math.round(xs.reduce((s, x) => s + x.bpm, 0) / xs.length);

export function computeSetHr(
  samples: HrSample[], sets: SetTiming[], sessionStart: number,
): Map<string, SetHr> {
  const hr = [...samples].sort((a, b) => a.t - b.t);
  const order = [...sets].sort((a, b) => a.logged_at - b.logged_at);
  const between = (from: number, to: number) => hr.filter(x => x.t >= from && x.t <= to);
  const out = new Map<string, SetHr>();

  order.forEach((set, i) => {
    const at = set.logged_at;
    const prev = i > 0 ? order[i - 1].logged_at : sessionStart;
    const next = order[i + 1];
    if (i > 0 && at - prev < BATCH_GAP) { out.set(set.id, EMPTY); return; }

    const from = Math.max(prev, at - workMs(set.reps) - LOG_DELAY);
    const work = between(from, Math.min(at + PEAK_LAG, next?.logged_at ?? Infinity));
    if (work.length < MIN_SAMPLES) { out.set(set.id, EMPTY); return; }
    const peak = work.reduce((m, x) => (x.bpm > m.bpm ? x : m));

    // Точное начало подхода неизвестно, поэтому минимум ищем вплоть до пика
    const rest = between(Math.max(prev, from - REST_LOOKBACK), peak.t);
    const before = Math.min(...rest.map(x => x.bpm));
    const effort = work.filter(x => x.t >= at - workMs(set.reps));

    // Восстановление считаем, только если через минуту человек ещё отдыхал
    const nextStart = next ? next.logged_at - workMs(next.reps) : Infinity;
    const after = peak.t + 70 * SEC <= nextStart ? between(peak.t + 50 * SEC, peak.t + 70 * SEC) : [];

    out.set(set.id, {
      avg: mean(effort.length ? effort : work),
      max: peak.bpm,
      before,
      recovery: after.length ? peak.bpm - mean(after) : null,
    });
  });
  return out;
}

export function summarizeHr(samples: HrSample[]): { avg: number; max: number } | null {
  if (samples.length < MIN_SAMPLES) return null;
  return { avg: mean(samples), max: Math.max(...samples.map(x => x.bpm)) };
}

// Пульс могут писать сразу несколько приложений (часы, Strava…) — берём самый подробный источник,
// а не смесь.
export function densestSource<T>(bySource: Map<string, T[]>): T[] {
  let best: T[] = [];
  for (const list of bySource.values()) if (list.length > best.length) best = list;
  return best;
}
