// Claude по подписке: запросы идут на мост scripts/claude-bridge.mjs,
// который запускает Claude Code на компьютере пользователя или на этом же телефоне
// (Linux в omalauncher / Termux, адрес http://127.0.0.1:8787).

export interface BridgeConfig {
  url: string;
  token: string;
}

export const LOCAL_BRIDGE_URL = 'http://127.0.0.1:8787';

export function isLocalBridge(bridge: BridgeConfig): boolean {
  return /^(https?:\/\/)?(127\.0\.0\.1|localhost)(:|\/|$)/i.test(bridge.url.trim());
}

// peakwise://bridge?url=...&token=... — такую ссылку печатает мост, запущенный на телефоне.
export function parseBridgeLink(link: string): BridgeConfig | null {
  const m = /^peakwise:\/\/bridge\/?\?(.*)$/i.exec(link.trim());
  if (!m) return null;
  const params: Record<string, string> = {};
  for (const pair of m[1].split('&')) {
    const i = pair.indexOf('=');
    if (i < 0) continue;
    try {
      params[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '));
    } catch {}
  }
  const url = (params.url ?? '').trim();
  const token = (params.token ?? '').trim();
  return url && token ? { url, token } : null;
}

export interface BridgeHealth {
  ok: boolean;
  version?: string;
  authMethod?: string;
  subscription?: string | null;
  error?: string;
  features?: string[];
}

export function isBridgeConfigured(bridge: BridgeConfig): boolean {
  return !!bridge.url.trim() && !!bridge.token.trim();
}

function endpoint(bridge: BridgeConfig, path: string): string {
  let base = bridge.url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  return `${base}${path}`;
}

export class CancelledError extends Error {
  constructor() { super('Отменено'); this.name = 'CancelledError'; }
}

async function request(
  bridge: BridgeConfig, path: string, init: RequestInit = {}, timeoutMs: number, cancel?: AbortSignal,
): Promise<any> {
  if (!isBridgeConfigured(bridge)) {
    throw new Error('Подписка Claude не настроена — укажи адрес и токен моста в настройках.');
  }
  if (cancel?.aborted) throw new CancelledError();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onCancel = () => controller.abort();
  cancel?.addEventListener('abort', onCancel);
  let response: Response;
  try {
    response = await fetch(endpoint(bridge, path), {
      ...init,
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${bridge.token.trim()}`,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
  } catch (e: any) {
    if (cancel?.aborted) throw new CancelledError();
    if (e?.name === 'AbortError') throw new Error('Мост не ответил вовремя');
    throw new Error(isLocalBridge(bridge)
      ? 'Мост на телефоне не запущен. Открой Linux в omalauncher и запусти peakwise-bridge — его окно должно оставаться открытым.'
      : 'Мост недоступен. Проверь, что компьютер включён, bridge запущен и телефон в той же сети.');
  } finally {
    clearTimeout(timer);
    cancel?.removeEventListener('abort', onCancel);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data;
}

export async function claudeChat(
  bridge: BridgeConfig,
  prompt: string,
  systemPrompt?: string,
  model: 'haiku' | 'sonnet' | 'opus' = 'haiku',
): Promise<string> {
  const data = await request(bridge, '/chat', {
    method: 'POST',
    body: JSON.stringify({ system: systemPrompt, prompt, model }),
  }, 10 * 60 * 1000);
  return String(data.text ?? '');
}

export const OUTDATED_BRIDGE =
  'Мост устарел и не умеет разбирать видео. Обнови скрипт моста (git pull) и перезапусти его.';

// ── Фоновые задачи (разбор видео) ───────────────────────────────────────────

export interface VideoJob {
  id: string;
  status: 'uploading' | 'running' | 'done' | 'error';
  activity?: string;
  framesViewed?: number;
  elapsedMs?: number;
  result?: string;
  error?: string;
  thumb?: string | null;   // jpeg base64
}

export class JobNotFoundError extends Error {
  constructor(msg: string) { super(msg); this.name = 'JobNotFoundError'; }
}

export async function createVideoJob(
  bridge: BridgeConfig, prompt: string, systemPrompt: string, model: 'haiku' | 'sonnet' | 'opus',
  cancel?: AbortSignal,
): Promise<string> {
  try {
    const data = await request(bridge, '/video-jobs', {
      method: 'POST',
      body: JSON.stringify({ system: systemPrompt, prompt, model }),
    }, 60 * 1000, cancel);
    return String(data.id);
  } catch (e: any) {
    if (e?.message === 'Not found') throw new Error(OUTDATED_BRIDGE);
    throw e;
  }
}

export function videoUploadUrl(bridge: BridgeConfig, jobId: string): string {
  return endpoint(bridge, `/video-jobs/${jobId}/video`);
}

export function bridgeAuthHeaders(bridge: BridgeConfig): Record<string, string> {
  return { authorization: `Bearer ${bridge.token.trim()}` };
}

export async function getVideoJob(bridge: BridgeConfig, jobId: string, cancel?: AbortSignal): Promise<VideoJob> {
  try {
    return await request(bridge, `/video-jobs/${jobId}`, {}, 30 * 1000, cancel);
  } catch (e: any) {
    if (/не найдена/.test(e?.message ?? '')) throw new JobNotFoundError(e.message);
    throw e;
  }
}

export async function cancelVideoJob(bridge: BridgeConfig, jobId: string): Promise<void> {
  await request(bridge, `/video-jobs/${jobId}`, { method: 'DELETE' }, 15 * 1000).catch(() => {});
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

// CLI принимает один prompt, поэтому диалог передаётся стенограммой.
export async function claudeConversation(
  bridge: BridgeConfig,
  messages: ChatMessage[],
  systemPrompt: string,
  context = '',
  model: 'haiku' | 'sonnet' | 'opus' = 'sonnet',
): Promise<string> {
  const transcript = messages
    .map(m => `[${m.role === 'user' ? 'Пользователь' : 'Ты'}]\n${m.content}`)
    .join('\n\n');
  const prompt = [
    context,
    `<диалог>\n${transcript}\n</диалог>`,
    'Напиши свою следующую реплику — только её текст, без метки [Ты].',
  ].filter(Boolean).join('\n\n');
  return claudeChat(bridge, prompt, systemPrompt, model);
}

export async function checkBridge(bridge: BridgeConfig): Promise<BridgeHealth> {
  try {
    return await request(bridge, '/health?probe=1', {}, 60 * 1000);
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}
