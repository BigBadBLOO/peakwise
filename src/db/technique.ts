import { getDb } from './database';

export type IssueSeverity = 'high' | 'medium' | 'low';
export type IssueStatus = 'new' | 'persisting';

export interface TechniqueIssue {
  title: string;
  severity: IssueSeverity;
  status: IssueStatus;
  details: string;
  cue: string;
}

export interface TechniqueResult {
  verdict: string;
  score: number | null;           // 1–10
  issues: TechniqueIssue[];
  fixed: string[];                // ошибки из прошлых разборов, которых больше не видно
  good: string[];
  limitations: string;            // что не удалось оценить (ракурс, качество)
  progress: string;               // сравнение с прошлыми разборами
}

export type AnalysisStatus = 'pending' | 'done' | 'error';

export interface TechniqueAnalysis {
  id: string;
  exercise_name: string;
  session_id: string | null;
  created_at: number;
  status: AnalysisStatus;
  note: string;
  video_uri: string | null;     // копия видео до окончания разбора — для повтора
  job_id: string | null;        // задача на мосте — чтобы дождаться результата после перезапуска
  thumb_uri: string | null;
  result: TechniqueResult | null;
  error: string | null;
}

interface Row {
  id: string;
  exercise_name: string;
  session_id: string | null;
  created_at: number;
  status: AnalysisStatus;
  note: string | null;
  video_uri: string | null;
  job_id: string | null;
  thumb_uri: string | null;
  result: string | null;
  error: string | null;
}

function parse(row: Row): TechniqueAnalysis {
  let result: TechniqueResult | null = null;
  try { result = row.result ? JSON.parse(row.result) : null; } catch {}
  return {
    id: row.id, exercise_name: row.exercise_name, session_id: row.session_id, created_at: row.created_at,
    status: row.status, note: row.note ?? '', video_uri: row.video_uri, job_id: row.job_id,
    thumb_uri: row.thumb_uri, result, error: row.error,
  };
}

export function newAnalysisId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export async function createAnalysis(a: {
  id: string;
  exerciseName: string;
  sessionId: string | null;
  note: string;
  videoUri: string;
}): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO workout_technique_analyses
       (id, exercise_name, session_id, created_at, status, note, video_uri)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    a.id, a.exerciseName, a.sessionId, Date.now(), a.note, a.videoUri,
  );
}

export async function setAnalysisJob(id: string, jobId: string | null): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE workout_technique_analyses SET job_id = ? WHERE id = ?', jobId, id);
}

export async function markAnalysisPending(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE workout_technique_analyses SET status = 'pending', error = NULL WHERE id = ?`, id,
  );
}

export async function completeAnalysis(id: string, result: TechniqueResult, thumbUri: string | null): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE workout_technique_analyses
     SET status = 'done', result = ?, error = NULL, video_uri = NULL, job_id = NULL,
         thumb_uri = COALESCE(?, thumb_uri)
     WHERE id = ?`,
    JSON.stringify(result), thumbUri, id,
  );
}

// keepJob — задача на мосте, возможно, ещё идёт (мост был недоступен): «Повторить» дождётся её.
export async function failAnalysis(id: string, error: string, keepJob = false): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE workout_technique_analyses
     SET status = 'error', error = ?, job_id = CASE WHEN ? THEN job_id ELSE NULL END
     WHERE id = ?`,
    error, keepJob ? 1 : 0, id,
  );
}

export async function getAnalysis(id: string): Promise<TechniqueAnalysis | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<Row>('SELECT * FROM workout_technique_analyses WHERE id = ?', id);
  return row ? parse(row) : null;
}

export async function getAnalyses(exerciseName: string): Promise<TechniqueAnalysis[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Row>(
    'SELECT * FROM workout_technique_analyses WHERE exercise_name = ? ORDER BY created_at DESC',
    exerciseName,
  );
  return rows.map(parse);
}

export async function deleteAnalysis(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM workout_technique_analyses WHERE id = ?', id);
}
