// Разбор техники по видео подхода.
// Видео режется на кадры прямо на телефоне (expo-video-thumbnails), кадры уходят на мост,
// мост передаёт их в Claude Code. В промпт добавляется история прошлых разборов этого
// упражнения — так тренер видит, исправлены ли старые ошибки и не появились ли новые.

import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import * as VideoThumbnails from 'expo-video-thumbnails';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { BridgeConfig, CancelledError, claudeVision, ensureBridgeFeature, VisionImage } from './claude';
import { getExerciseHistory, FEELING_LABELS } from '../db/workout';
import {
  TechniqueAnalysis, TechniqueIssue, TechniqueResult,
  createAnalysis, completeAnalysis, failAnalysis, getAnalyses, getAnalysis, markAnalysisPending,
  newAnalysisId, deleteAnalysis,
} from '../db/technique';

// На Android кадр берётся из ближайшего опорного кадра видео (обычно раз в ~1 с),
// поэтому чаще 1 кадра в секунду брать бессмысленно — получатся дубли.
const MAX_FRAMES = 30;
const MIN_FRAMES = 8;
const FRAMES_PER_SECOND = 1;
// Длинная сторона кадра: позу видно, а запрос в разы легче, чем кадры 1080p/4K
const FRAME_LONG_EDGE = 768;
const UNKNOWN_DURATION_STEP_MS = 2000;
const HISTORY_FOR_PROMPT = 5;
const ROOT_DIR = `${FileSystem.documentDirectory}technique/`;

export interface PickedVideo {
  uri: string;
  durationMs: number | null;
}

export async function pickVideo(): Promise<PickedVideo | null> {
  const res = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['videos'],
    quality: 1,
  });
  if (res.canceled || !res.assets?.length) return null;
  const a = res.assets[0];
  return { uri: a.uri, durationMs: a.duration ?? null };
}

function frameTimes(durationMs: number): number[] {
  const count = Math.max(MIN_FRAMES, Math.min(MAX_FRAMES, Math.round((durationMs / 1000) * FRAMES_PER_SECOND)));
  // Последний кадр чуть раньше конца — на самом конце декодер часто возвращает ошибку
  const end = Math.max(0, durationMs - 250);
  return Array.from({ length: count }, (_, i) => Math.round((end * i) / Math.max(1, count - 1)));
}

async function extractFrames(
  video: PickedVideo,
  dir: string,
  onProgress?: (done: number, total: number) => void,
  cancel?: AbortSignal,
): Promise<{ uris: string[]; times: number[] }> {
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const plan = video.durationMs
    ? frameTimes(video.durationMs)
    : Array.from({ length: MAX_FRAMES }, (_, i) => i * UNKNOWN_DURATION_STEP_MS);
  const uris: string[] = [];
  const times: number[] = [];
  let lastMd5: string | undefined;
  for (let i = 0; i < plan.length; i++) {
    if (cancel?.aborted) throw new CancelledError();
    onProgress?.(i, plan.length);
    try {
      const thumb = await VideoThumbnails.getThumbnailAsync(video.uri, { time: plan[i], quality: 0.9 });
      const ctx = ImageManipulator.manipulate(thumb.uri);
      if (Math.max(thumb.width, thumb.height) > FRAME_LONG_EDGE) {
        ctx.resize(thumb.width >= thumb.height ? { width: FRAME_LONG_EDGE } : { height: FRAME_LONG_EDGE });
      }
      const rendered = await ctx.renderAsync();
      const saved = await rendered.saveAsync({ compress: 0.7, format: SaveFormat.JPEG });
      FileSystem.deleteAsync(thumb.uri, { idempotent: true }).catch(() => {});

      // Соседние метки могут попасть в один опорный кадр — такой дубль не отправляем
      const info = await FileSystem.getInfoAsync(saved.uri, { md5: true });
      const md5 = info.exists ? info.md5 : undefined;
      if (md5 && md5 === lastMd5) {
        FileSystem.deleteAsync(saved.uri, { idempotent: true }).catch(() => {});
        continue;
      }
      lastMd5 = md5;

      const target = `${dir}frame_${String(i).padStart(2, '0')}.jpg`;
      await FileSystem.moveAsync({ from: saved.uri, to: target });
      uris.push(target);
      times.push(plan[i]);
    } catch {
      // Без известной длительности идём, пока видео не кончится
      if (!video.durationMs && uris.length > 0) break;
    }
  }
  onProgress?.(plan.length, plan.length);
  if (uris.length < 3) throw new Error('Не удалось извлечь кадры из видео');
  return { uris, times };
}

async function listFrames(dir: string): Promise<string[]> {
  const names = await FileSystem.readDirectoryAsync(dir);
  return names.filter(n => n.startsWith('frame_') && n.endsWith('.jpg')).sort().map(n => dir + n);
}

// ── Запуск ──────────────────────────────────────────────────────────────────

// Разборы, которые прямо сейчас идут в этом процессе (чтобы экран не предлагал «Повторить»).
export interface RunInfo {
  startedAt: number;
  frames: number;
  bytes: number;      // размер запроса — видно, если тормозит отправка
  abort: AbortController;
}
const running = new Map<string, RunInfo>();
const listeners = new Set<() => void>();

export function isAnalysisRunning(id: string): boolean {
  return running.has(id);
}

export function getRunInfo(id: string): RunInfo | undefined {
  return running.get(id);
}

// Отмена идущего разбора: запрос обрывается (мост при этом останавливает Claude),
// а сам разбор удаляется вместе с кадрами.
export function cancelAnalysis(id: string): void {
  running.get(id)?.abort.abort();
}

export function subscribeAnalyses(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function notify() {
  listeners.forEach(fn => fn());
}

export async function startAnalysis(
  bridge: BridgeConfig,
  exerciseName: string,
  video: PickedVideo,
  note: string,
  onProgress?: (done: number, total: number) => void,
  cancel?: AbortSignal,
): Promise<string | null> {
  // Проверяем мост до нарезки — иначе ошибка про старый мост всплывёт только в конце
  await ensureBridgeFeature(bridge, 'vision');
  if (cancel?.aborted) return null;
  const id = newAnalysisId();
  const dir = `${ROOT_DIR}${id}/`;
  let frames: { uris: string[]; times: number[] };
  try {
    frames = await extractFrames(video, dir, onProgress, cancel);
  } catch (e) {
    await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
    if (e instanceof CancelledError) return null;
    throw e;
  }
  if (cancel?.aborted) {
    await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
    return null;
  }

  const thumbUri = `${ROOT_DIR}thumb_${id}.jpg`;
  await FileSystem.copyAsync({ from: frames.uris[Math.floor(frames.uris.length / 2)], to: thumbUri });

  const [last] = await getExerciseHistory(exerciseName, 1);
  await createAnalysis({
    id, exerciseName, sessionId: last?.session_id ?? null, note: note.trim(),
    framesDir: dir, frameTimes: frames.times, thumbUri,
  });
  notify();
  runAnalysis(bridge, id);
  return id;
}

export async function runAnalysis(bridge: BridgeConfig, id: string): Promise<void> {
  if (running.has(id)) return;
  const abort = new AbortController();
  running.set(id, { startedAt: Date.now(), frames: 0, bytes: 0, abort });
  await markAnalysisPending(id);
  notify();
  try {
    const analysis = await getAnalysis(id);
    if (!analysis) return;
    if (!analysis.frames_dir) throw new Error('Кадры этого видео удалены — загрузи видео заново');

    const uris = await listFrames(analysis.frames_dir);
    const images: VisionImage[] = await Promise.all(uris.map(async (uri, i) => ({
      label: `Кадр ${i + 1} — ${formatSec(analysis.frame_times[i])}`,
      base64: await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 }),
    })));

    const history = (await getAnalyses(analysis.exercise_name))
      .filter(a => a.id !== id && a.status === 'done' && a.result && a.created_at < analysis.created_at)
      .slice(0, HISTORY_FOR_PROMPT);
    const prompt = await buildPrompt(analysis, history, images.length);
    if (abort.signal.aborted) throw new CancelledError();
    running.set(id, {
      startedAt: Date.now(),
      frames: images.length,
      bytes: images.reduce((n, img) => n + img.base64.length, 0),
      abort,
    });
    notify();
    const raw = await claudeVision(bridge, prompt, images, SYSTEM_PROMPT, 'opus', abort.signal);
    const result = parseResult(raw);

    await completeAnalysis(id, result);
    await FileSystem.deleteAsync(analysis.frames_dir, { idempotent: true }).catch(() => {});
  } catch (e: any) {
    if (abort.signal.aborted || e instanceof CancelledError) {
      const a = await getAnalysis(id);
      if (a) await removeAnalysisFiles(a);
      await deleteAnalysis(id);
    } else {
      await failAnalysis(id, e?.message ?? String(e));
    }
  } finally {
    running.delete(id);
    notify();
  }
}

export async function removeAnalysisFiles(a: TechniqueAnalysis): Promise<void> {
  if (a.frames_dir) await FileSystem.deleteAsync(a.frames_dir, { idempotent: true }).catch(() => {});
  if (a.thumb_uri) await FileSystem.deleteAsync(a.thumb_uri, { idempotent: true }).catch(() => {});
}

// ── Промпт ──────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `Ты — опытный тренер по силовым тренировкам и биомеханике. Тебе присылают кадры из видео одного подхода упражнения: кадры идут равномерно по времени, у каждого есть номер и отметка времени.

Задача — разобрать технику:
- Опирайся только на то, что видно на кадрах, и ссылайся на номера кадров. Не выдумывай.
- Если ракурс, освещение или обрезка кадра не позволяют оценить какой-то аспект — честно напиши об этом в "limitations", а не угадывай.
- Учитывай, что между кадрами есть пропуски — не делай выводов о скорости там, где их не видно.
- Подсказки ("cue") — короткие, телесные, выполнимые прямо в следующем подходе.

Сравнение с прошлыми разборами (если они есть):
- Для каждой прошлой ошибки реши: она исправлена → добавь её название в "fixed"; она всё ещё есть → добавь в "issues" со "status": "persisting" и тем же названием; с этого ракурса её не оценить → упомяни в "limitations" и НЕ считай исправленной.
- Ошибки, которых раньше не было, — "status": "new".
- В "progress" одним-двумя предложениями: стало лучше, хуже или так же по сравнению с прошлыми разборами. Если разборов не было — пустая строка.

Пиши по-русски. Ответ — только JSON без markdown и текста вокруг:
{
  "verdict": "итог одним предложением",
  "score": 1-10,
  "issues": [
    { "title": "короткое название ошибки", "severity": "high|medium|low", "status": "new|persisting", "details": "что видно, на каких кадрах", "cue": "как исправить" }
  ],
  "fixed": ["название прошлой ошибки"],
  "good": ["что получается хорошо"],
  "limitations": "что не удалось оценить",
  "progress": "сравнение с прошлыми разборами"
}
severity: high — риск травмы или сильно крадёт эффективность; medium — заметная ошибка; low — шлифовка.`;

async function buildPrompt(a: TechniqueAnalysis, history: TechniqueAnalysis[], frameCount: number): Promise<string> {
  const parts: string[] = [`Упражнение: ${a.exercise_name}`, `Кадров: ${frameCount}`];
  if (a.note) parts.push(`Комментарий атлета к видео: ${a.note}`);

  const [last] = await getExerciseHistory(a.exercise_name, 1);
  if (last) {
    const sets = last.sets
      .map(s => `  подход ${s.set_number}: ${s.reps ?? '—'} повт × ${s.weight != null ? `${s.weight} кг` : 'без веса'}, ${FEELING_LABELS[s.feeling]?.toLowerCase() ?? ''}`)
      .join('\n');
    parts.push(`Последняя тренировка с этим упражнением (${last.date}):\n${sets}`);
  }

  if (history.length) {
    const lines = history.map(h => {
      const r = h.result!;
      const issues = r.issues.length
        ? r.issues.map(i => `  - ${i.title} [${i.severity}]: ${i.details}`).join('\n')
        : '  ошибок не найдено';
      const fixed = r.fixed.length ? `\n  исправлено к тому разбору: ${r.fixed.join('; ')}` : '';
      return `${formatDate(h.created_at)} — ${r.verdict}${r.score != null ? ` (оценка ${r.score}/10)` : ''}\n${issues}${fixed}`;
    });
    parts.push(`Прошлые разборы (от новых к старым):\n${lines.join('\n\n')}`);
  } else {
    parts.push('Прошлых разборов этого упражнения нет — это первый.');
  }

  parts.push('Разбери технику на присланных кадрах и верни JSON.');
  return parts.join('\n\n');
}

// ── Разбор ответа ───────────────────────────────────────────────────────────

const SEVERITIES = ['high', 'medium', 'low'] as const;

function parseResult(raw: string): TechniqueResult {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Тренер ответил не в том формате. Попробуй ещё раз.');
  let data: any;
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch {
    throw new Error('Не удалось разобрать ответ тренера. Попробуй ещё раз.');
  }
  const strList = (v: any) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
  const issues: TechniqueIssue[] = (Array.isArray(data.issues) ? data.issues : []).map((i: any) => ({
    title: String(i?.title ?? '').trim() || 'Без названия',
    severity: SEVERITIES.includes(i?.severity) ? i.severity : 'medium',
    status: i?.status === 'persisting' ? 'persisting' : 'new',
    details: String(i?.details ?? ''),
    cue: String(i?.cue ?? ''),
  }));
  const score = Number(data.score);
  return {
    verdict: String(data.verdict ?? '').trim(),
    score: Number.isFinite(score) ? Math.max(1, Math.min(10, Math.round(score))) : null,
    issues,
    fixed: strList(data.fixed),
    good: strList(data.good),
    limitations: String(data.limitations ?? ''),
    progress: String(data.progress ?? ''),
  };
}

function formatSec(ms: number | undefined): string {
  return `${((ms ?? 0) / 1000).toFixed(1)} с`;
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}
