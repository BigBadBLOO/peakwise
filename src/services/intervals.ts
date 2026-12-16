// Чистые функции для промежутков времени, без зависимостей от React Native.
export interface Span { from: number; to: number }

// Объединяет пересекающиеся промежутки: приложения часов пишут один и тот же сон по нескольку раз
export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of spans.filter(x => x.to > x.from).sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ ...s });
  }
  return out;
}

export const totalSpan = (spans: Span[]) => mergeSpans(spans).reduce((sum, s) => sum + s.to - s.from, 0);

// Чистый сон: всё время сна минус пробуждения внутри него
export function sleepDuration(sleep: Span[], awake: Span[]): number {
  const inside = mergeSpans(sleep).flatMap(s => mergeSpans(awake)
    .map(a => ({ from: Math.max(a.from, s.from), to: Math.min(a.to, s.to) })));
  return totalSpan(sleep) - totalSpan(inside);
}
