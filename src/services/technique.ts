// Разбор техники по видео подхода.
// Видео целиком уходит на мост, там мост режет его ffmpeg-ом на плотную сетку кадров, а
// Claude Code смотрит сначала обзорные, потом плотные вокруг ключевых моментов. Разбор — фоновая задача на мосте:
// телефон загружает видео и опрашивает статус, поэтому обрыв связи или сворачивание
// приложения не убивают разбор. В промпт добавляется история прошлых разборов упражнения.

import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import {
  BridgeConfig, CancelledError, JobNotFoundError, VideoJob,
  bridgeAuthHeaders, cancelVideoJob, createVideoJob, getVideoJob, videoUploadUrl,
} from './claude';
import { getExerciseHistory, FEELING_LABELS } from '../db/workout';
import {
  TechniqueAnalysis, TechniqueIssue, TechniqueResult,
  createAnalysis, completeAnalysis, failAnalysis, getAnalyses, getAnalysis, markAnalysisPending,
  newAnalysisId, deleteAnalysis, setAnalysisJob,
} from '../db/technique';

const HISTORY_FOR_PROMPT = 5;
const POLL_MS = 3000;
// Сколько терпим недоступность моста во время опроса (шторка, фон, моргнул Wi-Fi)
const POLL_GIVE_UP_MS = 5 * 60 * 1000;
const ROOT_DIR = `${FileSystem.documentDirectory}technique/`;

class BridgeUnreachableError extends Error {}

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

// ── Запуск ──────────────────────────────────────────────────────────────────

export interface RunInfo {
  startedAt: number;
  stage: 'upload' | 'job';
  uploadProgress: number;     // 0..1
  job: VideoJob | null;
  abort: AbortController;
  upload: FileSystem.UploadTask | null;
}

// Разборы, которые прямо сейчас идут в этом процессе
const running = new Map<string, RunInfo>();
const listeners = new Set<() => void>();

export function isAnalysisRunning(id: string): boolean {
  return running.has(id);
}

export function getRunInfo(id: string): RunInfo | undefined {
  return running.get(id);
}

export function subscribeAnalyses(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function notify() {
  listeners.forEach(fn => fn());
}

// Отмена: загрузка обрывается, задача на мосте останавливается, разбор удаляется.
export function cancelAnalysis(id: string): void {
  const run = running.get(id);
  if (!run) return;
  run.abort.abort();
  run.upload?.cancelAsync().catch(() => {});
}

export async function startAnalysis(
  bridge: BridgeConfig,
  exerciseName: string,
  video: PickedVideo,
  note: string,
): Promise<string> {
  const id = newAnalysisId();
  await FileSystem.makeDirectoryAsync(ROOT_DIR, { intermediates: true }).catch(() => {});
  // Своя копия видео: файл из галереи может исчезнуть из кэша, а он нужен для повтора
  const ext = /\.(\w{2,4})(?:\?|$)/.exec(video.uri)?.[1] ?? 'mp4';
  const videoUri = `${ROOT_DIR}video_${id}.${ext}`;
  await FileSystem.copyAsync({ from: video.uri, to: videoUri });

  const [last] = await getExerciseHistory(exerciseName, 1);
  await createAnalysis({ id, exerciseName, sessionId: last?.session_id ?? null, note: note.trim(), videoUri });
  notify();
  runAnalysis(bridge, id);
  return id;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

async function uploadVideo(bridge: BridgeConfig, jobId: string, videoUri: string, run: RunInfo): Promise<void> {
  const task = FileSystem.createUploadTask(
    videoUploadUrl(bridge, jobId),
    videoUri,
    {
      httpMethod: 'PUT',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { ...bridgeAuthHeaders(bridge), 'content-type': 'application/octet-stream' },
    },
    p => {
      run.uploadProgress = p.totalBytesExpectedToSend > 0 ? p.totalBytesSent / p.totalBytesExpectedToSend : 0;
      notify();
    },
  );
  run.upload = task;
  let res: FileSystem.FileSystemUploadResult | null | undefined;
  try {
    res = await task.uploadAsync();
  } catch (e: any) {
    if (run.abort.signal.aborted) throw new CancelledError();
    throw new Error(`Не удалось загрузить видео на мост: ${e?.message ?? e}`);
  } finally {
    run.upload = null;
  }
  if (run.abort.signal.aborted || !res) throw new CancelledError();
  if (res.status !== 200) {
    let msg = `HTTP ${res.status}`;
    try { msg = JSON.parse(res.body).error ?? msg; } catch {}
    throw new Error(msg);
  }
}

async function pollJob(bridge: BridgeConfig, jobId: string, run: RunInfo): Promise<VideoJob> {
  let failingSince: number | null = null;
  while (true) {
    if (run.abort.signal.aborted) throw new CancelledError();
    let job: VideoJob | null = null;
    try {
      job = await getVideoJob(bridge, jobId, run.abort.signal);
    } catch (e: any) {
      if (e instanceof CancelledError || run.abort.signal.aborted) throw new CancelledError();
      if (e instanceof JobNotFoundError) {
        throw new Error('Мост был перезапущен, и разбор потерялся. Нажми «Повторить».');
      }
      // Мост временно недоступен (шторка, фон, моргнула сеть) — разбор на нём продолжается, ждём
      failingSince ??= Date.now();
      if (Date.now() - failingSince > POLL_GIVE_UP_MS) {
        throw new BridgeUnreachableError(
          `Мост не отвечает больше 5 минут: ${e?.message ?? e}. Нажми «Повторить», когда он снова будет доступен.`,
        );
      }
    }
    if (job) {
      failingSince = null;
      run.job = job;
      notify();
      if (job.status === 'done') return job;
      if (job.status === 'error') throw new Error(job.error ?? 'Ошибка разбора на мосте');
    }
    await sleep(POLL_MS, run.abort.signal);
  }
}

export async function runAnalysis(bridge: BridgeConfig, id: string): Promise<void> {
  if (running.has(id)) return;
  const run: RunInfo = {
    startedAt: Date.now(), stage: 'upload', uploadProgress: 0, job: null,
    abort: new AbortController(), upload: null,
  };
  running.set(id, run);
  await markAnalysisPending(id);
  notify();

  let jobId: string | null = null;
  try {
    const analysis = await getAnalysis(id);
    if (!analysis) return;
    jobId = analysis.job_id;

    // После перезапуска приложения задача на мосте может быть ещё жива — просто ждём её
    if (jobId) {
      try {
        run.job = await getVideoJob(bridge, jobId, run.abort.signal);
        if (run.job.status === 'uploading') jobId = null; // загрузка оборвалась — начнём заново
      } catch (e) {
        if (e instanceof JobNotFoundError) jobId = null;
        else if (e instanceof CancelledError) throw e;
        // мост недоступен — пусть с этим разбирается опрос
      }
    }

    if (!jobId) {
      if (!analysis.video_uri || !(await FileSystem.getInfoAsync(analysis.video_uri)).exists) {
        throw new Error('Видео этого разбора удалено — загрузи его заново');
      }
      const history = (await getAnalyses(analysis.exercise_name))
        .filter(a => a.id !== id && a.status === 'done' && a.result && a.created_at < analysis.created_at)
        .slice(0, HISTORY_FOR_PROMPT);
      const prompt = await buildPrompt(analysis, history);
      jobId = await createVideoJob(bridge, prompt, SYSTEM_PROMPT, 'opus', run.abort.signal);
      await setAnalysisJob(id, jobId);
      await uploadVideo(bridge, jobId, analysis.video_uri, run);
    }

    run.stage = 'job';
    notify();
    const job = await pollJob(bridge, jobId, run);
    const result = parseResult(job.result ?? '');

    let thumbUri: string | null = null;
    if (job.thumb) {
      thumbUri = `${ROOT_DIR}thumb_${id}.jpg`;
      await FileSystem.writeAsStringAsync(thumbUri, job.thumb, { encoding: FileSystem.EncodingType.Base64 })
        .catch(() => { thumbUri = null; });
    }
    await completeAnalysis(id, result, thumbUri);
    if (analysis.video_uri) await FileSystem.deleteAsync(analysis.video_uri, { idempotent: true }).catch(() => {});
  } catch (e: any) {
    if (run.abort.signal.aborted || e instanceof CancelledError) {
      if (jobId) await cancelVideoJob(bridge, jobId);
      const a = await getAnalysis(id);
      if (a) await removeAnalysisFiles(a);
      await deleteAnalysis(id);
    } else {
      await failAnalysis(id, e?.message ?? String(e), e instanceof BridgeUnreachableError);
    }
  } finally {
    running.delete(id);
    notify();
  }
}

export async function removeAnalysisFiles(a: TechniqueAnalysis): Promise<void> {
  if (a.video_uri) await FileSystem.deleteAsync(a.video_uri, { idempotent: true }).catch(() => {});
  if (a.thumb_uri) await FileSystem.deleteAsync(a.thumb_uri, { idempotent: true }).catch(() => {});
}

// ── Промпт ──────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `Ты — опытный тренер по силовым тренировкам и биомеханике. Твоя задача — честный, конкретный разбор техники одного подхода по видео, чтобы атлет в следующем подходе сделал лучше и не травмировался.

Видео уже нарезано на кадры в ./frames/: в начале сообщения будет их сетка времени и список обзорных кадров. Инструмент — только чтение файлов (Read), запускать команды не нужно. Открывай по несколько кадров за раз.

Как смотреть:
1. Обзорные кадры (примерно раз в секунду): убедись, что на видео названное упражнение, определи ракурс (сбоку, спереди, сзади, под углом), посчитай повторения и найди фазы каждого (старт, опускание, нижняя точка, подъём, локаут).
2. Перед разбором назови себе контрольные точки именно этого упражнения (для приседа, например: глубина, колени относительно стоп, вес на стопе, наклон корпуса, нейтральность поясницы внизу, траектория грифа, темп) и решай, какие из них видно с этого ракурса.
3. Плотные кадры: открой нижнюю точку и переход в подъём у первого рабочего повторения и у последнего (или самого тяжёлого) — техника обычно ломается к концу подхода. Добавь моменты, где на обзорных кадрах что-то выглядело не так.
4. Всего не больше 90 кадров.

Разбор:
- Только то, что видно. Каждую ошибку подтверждай временем («на 12.4 с») и тем, что именно видно. Что с этого ракурса не оценить — в "limitations", не угадывай.
- Если атлет оставил комментарий (вес, самочувствие, боль) — проверь, что в технике может это объяснять, и скажи об этом в соответствующей ошибке или в "limitations".
- Не выдумывай ошибки ради списка: не больше 4, от самой важной. Если техника хорошая — "issues" пустой, это нормально.
- Отличай ошибку от индивидуальной особенности (например, наклон корпуса при низком грифе — норма, а не ошибка).
- "cue" — одна короткая телесная подсказка, выполнимая в следующем подходе («колени в стороны над мизинцами», а не «следи за коленями»).
- "good" — 1–3 конкретные сильные стороны, без общих слов.

Оценка "score": 9–10 — чисто, только шлифовка; 7–8 — мелкие ошибки; 5–6 — заметные ошибки, но безопасно; 3–4 — ошибки с риском травмы или сильно теряется эффективность; 1–2 — опасно, вес надо снижать.

Сравнение с прошлыми разборами (если они есть):
- Прошлая ошибка исправлена → её название в "fixed"; всё ещё есть → в "issues" со "status": "persisting" и тем же названием; с этого ракурса не оценить → упомяни в "limitations" и НЕ считай исправленной.
- Новые ошибки — "status": "new".
- В "progress" одним-двумя предложениями: стало лучше, хуже или так же. Если разборов не было — пустая строка.

Если разобрать нельзя (кадры не открываются, на видео другое упражнение или атлета не видно) — не ставь оценку и не пиши, что ошибок нет. Верни только {"error": "что помешало и как переснять"}.

Пиши по-русски; кавычки внутри текста — только «ёлочки». Последнее сообщение — только JSON без markdown и текста вокруг:
{
  "verdict": "итог одним предложением",
  "score": 1-10,
  "issues": [
    { "title": "короткое название ошибки", "severity": "high|medium|low", "status": "new|persisting", "details": "что видно и на какой секунде", "cue": "как исправить" }
  ],
  "fixed": ["название прошлой ошибки"],
  "good": ["что получается хорошо"],
  "limitations": "ракурс и что с него не удалось оценить",
  "progress": "сравнение с прошлыми разборами"
}
severity: high — риск травмы или сильно крадёт эффективность; medium — заметная ошибка; low — шлифовка.`;

async function buildPrompt(a: TechniqueAnalysis, history: TechniqueAnalysis[]): Promise<string> {
  const parts: string[] = [`Упражнение: ${a.exercise_name}`];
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

  parts.push('Посмотри кадры из ./frames/, разбери технику и верни JSON.');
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
  if (typeof data.error === 'string' && data.error.trim()) throw new Error(`Разбор не сделан: ${data.error.trim()}`);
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

function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}
