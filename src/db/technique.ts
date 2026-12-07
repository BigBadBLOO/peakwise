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
  frames_dir: string | null;
  frame_times: number[];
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
  frames_dir: string | null;
  frame_times: string | null;
  thumb_uri: string | null;
  result: string | null;
  error: string | null;
}

function parse(row: Row): TechniqueAnalysis {
  let result: TechniqueResult | null = null;
  let frameTimes: number[] = [];
  try { result = row.result ? JSON.parse(row.result) : null; } catch {}
  try { frameTimes = row.frame_times ? JSON.parse(row.frame_times) : []; } catch {}
  return { ...row, note: row.note ?? '', frame_times: frameTimes, result };
}

export function newAnalysisId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export async function createAnalysis(a: {
  id: string;
  exerciseName: string;
  sessionId: string | null;
  note: string;
  framesDir: string;
  frameTimes: number[];
  thumbUri: string | null;
}): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO workout_technique_analyses
       (id, exercise_name, session_id, created_at, status, note, frames_dir, frame_times, thumb_uri)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    a.id, a.exerciseName, a.sessionId, Date.now(), a.note, a.framesDir, JSON.stringify(a.frameTimes), a.thumbUri,
  );
}

export async function markAnalysisPending(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE workout_technique_analyses SET status = 'pending', error = NULL WHERE id = ?`, id,
  );
}

export async function completeAnalysis(id: string, result: TechniqueResult): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE workout_technique_analyses SET status = 'done', result = ?, error = NULL, frames_dir = NULL WHERE id = ?`,
    JSON.stringify(result), id,
  );
}

export async function failAnalysis(id: string, error: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE workout_technique_analyses SET status = 'error', error = ? WHERE id = ?`, error, id,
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
