#!/usr/bin/env node
// Мост между телефоном и подпиской Claude: запускает локальный `claude` CLI
// (Claude Code) так же, как это делает amanu, и отдаёт ответ по HTTP.
//
//   node scripts/claude-bridge.mjs            # порт 8787
//   PORT=9000 node scripts/claude-bridge.mjs
//   HOST=127.0.0.1 node scripts/claude-bridge.mjs   # мост на самом телефоне (Linux в omalauncher, Termux)
//
// Токен доступа создаётся при первом запуске в ~/.config/peakwise/bridge-token
// и печатается в консоль вместе с адресами — их нужно ввести в настройках приложения.

import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const PORT = Number(process.env.PORT ?? 8787);
// 0.0.0.0 — доступен из Wi-Fi (мост на компьютере); 127.0.0.1 — только с этого же устройства (мост на телефоне).
const HOST = process.env.HOST ?? '0.0.0.0';
const LOCAL = HOST === '127.0.0.1' || HOST === 'localhost';
const CLAUDE = process.env.CLAUDE_BIN ?? 'claude';
const TIMEOUT_MS = 10 * 60 * 1000;
const MAX_BODY = 2 * 1024 * 1024;

// Разбор видео — фоновая задача: телефон загружает видео и опрашивает статус,
// поэтому обрыв соединения (шторка, фон) не убивает разбор.
const JOBS_DIR = path.join(os.tmpdir(), 'peakwise-jobs');
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
const JOB_TIMEOUT_MS = 20 * 60 * 1000;
const JOB_KEEP_MS = 60 * 60 * 1000;          // сколько держим готовый результат
const UPLOAD_WAIT_MS = 15 * 60 * 1000;       // сколько ждём загрузку видео
const JOB_MAX_TURNS = '80';
const FFMPEG = process.env.FFMPEG_BIN ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE_BIN ?? 'ffprobe';

const tokenFile = path.join(os.homedir(), '.config', 'peakwise', 'bridge-token');

function loadToken() {
  try {
    const t = fs.readFileSync(tokenFile, 'utf8').trim();
    if (t) return t;
  } catch {}
  const t = crypto.randomBytes(18).toString('base64url');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, t + '\n', { mode: 0o600 });
  return t;
}

const TOKEN = loadToken();

// Без ANTHROPIC_API_KEY CLI идёт через вход claude.ai, то есть по подписке.
const childEnv = { ...process.env };
delete childEnv.ANTHROPIC_API_KEY;

function run(args, input, signal) {
  return new Promise(resolve => {
    const child = spawn(CLAUDE, args, { env: childEnv, cwd: os.tmpdir() });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    // Клиент отменил запрос — не тратим подписку дальше
    signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.code === 'ENOENT' ? `${CLAUDE} не найден в PATH` : err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

// Как в amanu: CLI работает как текстовое дополнение, а не агент —
// без инструментов, хуков, MCP, скиллов и истории сессий.
function claudeArgs(system, model) {
  const args = [
    '--print',
    '--output-format', 'json',
    '--tools', '',
    '--setting-sources', '',
    '--mcp-config', '{"mcpServers":{}}',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
  ];
  if (system) args.push('--system-prompt', system);
  if (model) args.push('--model', model);
  return args;
}

async function complete(system, prompt, model) {
  const { code, stdout, stderr } = await run(claudeArgs(system, model), prompt);
  let data = null;
  try { data = JSON.parse(stdout); } catch {}
  if (data && !data.is_error && code === 0) return { text: String(data.result ?? '') };
  const msg = (data?.result || stderr || stdout || `claude завершился с кодом ${code}`).trim();
  return { error: msg.slice(0, 500) };
}

async function health(probe) {
  const ver = await run(['--version']);
  if (ver.code !== 0) return { ok: false, error: (ver.stderr || 'claude CLI не запускается').trim() };
  const version = ver.stdout.trim();

  const auth = await run(['auth', 'status']);
  let status = null;
  try { status = JSON.parse(auth.stdout); } catch {}
  if (!status?.loggedIn) {
    return { ok: false, version, error: 'Claude Code не залогинен. Выполни там, где запущен мост: claude /login' };
  }
  const info = {
    version,
    authMethod: status.authMethod,
    subscription: status.subscriptionType ?? null,
  };
  if (status.authMethod !== 'claude.ai') {
    return { ok: false, ...info, error: `Claude Code вошёл через ${status.authMethod}, а не по подписке claude.ai` };
  }
  if (!probe) return { ok: true, ...info };

  const res = await complete('Ответь одним словом.', 'Скажи: ok', 'haiku');
  if (res.error) return { ok: false, ...info, error: res.error };
  return { ok: true, ...info };
}

// ── Разбор видео ─────────────────────────────────────────────────────────────
// Мост сам режет видео ffmpeg-ом на плотную сетку кадров (5 кадров/с, для длинных
// видео реже) и передаёт Claude Code их список: обзорные кадры на целых секундах и
// плотные вокруг любых моментов. Claude только читает кадры (Read) — запускать
// команды ему не нужно: в организациях с allowManagedPermissionRulesOnly флаг
// --allowedTools игнорируется, и любая команда в --print упирается в подтверждение.

const jobs = new Map();

function ffmpegAvailable() {
  const r = spawnSync(FFMPEG, ['-version'], { stdio: 'ignore' });
  return r.status === 0;
}

function videoJobArgs(system, model) {
  const args = [
    '--print',
    '--output-format', 'stream-json', '--verbose',
    '--tools', 'Read',
    '--max-turns', JOB_MAX_TURNS,
    '--setting-sources', '',
    '--mcp-config', '{"mcpServers":{}}',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
  ];
  if (system) args.push('--system-prompt', system);
  if (model) args.push('--model', model);
  return args;
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,              // uploading | running | done | error
    activity: job.activity,
    framesViewed: job.framesViewed,
    elapsedMs: Date.now() - (job.startedAt ?? job.createdAt),
    result: job.result,
    error: job.error,
    thumb: job.thumb,                // jpeg base64
  };
}

function finishJob(job, patch) {
  Object.assign(job, patch, { finishedAt: Date.now(), child: null });
  clearTimeout(job.timer);
  fs.rm(job.dir, { recursive: true, force: true }, () => {});
  const secs = Math.round((Date.now() - (job.startedAt ?? job.createdAt)) / 1000);
  console.log(`${new Date().toISOString()} video-job ${job.id} ${job.status} за ${secs}s, кадров просмотрено ${job.framesViewed}${job.error ? ' ERR ' + job.error : ''}`);
}

function makeThumb(job) {
  const out = path.join(job.dir, 'thumb.jpg');
  const r = spawnSync(FFMPEG, ['-loglevel', 'error', '-ss', '1', '-i', job.videoPath, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '5', '-y', out]);
  if (r.status !== 0) return null;
  try { return fs.readFileSync(out).toString('base64'); } catch { return null; }
}

const MAX_FRAMES = 360;
const FRAME_STEPS = [0.2, 0.5, 1, 2];        // шаг плотной сетки, с; имена кадров точные до 0.1 с
const OVERVIEW_MAX = 30;

function probeDuration(file) {
  const r = spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  const d = parseFloat(r.stdout);
  return Number.isFinite(d) && d > 0 ? d : null;
}

const frameName = t => `f_${t.toFixed(1).padStart(5, '0')}.jpg`;

// Режет всё видео одной сеткой кадров в ./frames/ и возвращает их описание для промпта.
function extractFrames(job) {
  return new Promise((resolve, reject) => {
    const duration = probeDuration(job.videoPath);
    const step = FRAME_STEPS.find(s => !duration || duration / s <= MAX_FRAMES) ?? Math.ceil(duration / MAX_FRAMES);
    const framesDir = path.join(job.dir, 'frames');
    const child = spawn(FFMPEG, [
      '-loglevel', 'error', '-i', job.videoPath,
      '-vf', `fps=${1 / step},scale='if(gt(iw,ih),768,-2)':'if(gt(iw,ih),-2,768)'`,
      '-frames:v', String(MAX_FRAMES), '-q:v', '4', path.join(framesDir, 'raw_%05d.jpg'),
    ]);
    job.child = child;
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => {
      job.child = null;
      const raw = fs.readdirSync(framesDir).filter(f => f.startsWith('raw_')).sort();
      if (code !== 0 || !raw.length) return reject(new Error(`ffmpeg не смог нарезать кадры: ${stderr.trim() || 'код ' + code}`.slice(0, 400)));
      const times = raw.map((f, i) => {
        const t = Math.round(i * step * 10) / 10;
        fs.renameSync(path.join(framesDir, f), path.join(framesDir, frameName(t)));
        return t;
      });
      resolve({ duration, step, times });
    });
  });
}

function framesNote({ duration, step, times }) {
  const last = times[times.length - 1];
  const whole = times.filter(t => Number.isInteger(t));
  const every = Math.max(1, Math.ceil(whole.length / OVERVIEW_MAX));
  const overview = whole.filter((_, i) => i % every === 0).map(t => `frames/${frameName(t)}`);
  return `[Сообщение моста] Видео уже нарезано на кадры — запускать ffmpeg/ffprobe и любые команды не нужно и нельзя, доступно только чтение файлов (Read). Если в инструкциях выше сказано резать видео самому — пропусти это, кадры ниже.
Видео: ${duration ? duration.toFixed(1) + ' с' : 'длительность неизвестна'}. Кадры (до 768 px): frames/f_SSS.S.jpg, где SSS.S — время в секундах; шаг ${step} с, от ${frameName(0)} до ${frameName(last)}, всего ${times.length}.
Обзор (смотри сначала): ${overview.join(', ')}
Потом открой плотные кадры вокруг нижней точки первого и последнего повторения и момента, где техника хуже всего (например frames/${frameName(Math.min(last, Math.round(12.4 / step) * step))}). Всего не больше 90 кадров, открывай по несколько за раз.

`;
}

async function startJob(job) {
  job.status = 'running';
  job.startedAt = Date.now();
  job.activity = 'Нарезает кадры';
  job.thumb = makeThumb(job);

  let note;
  try {
    note = framesNote(await extractFrames(job));
  } catch (e) {
    if (job.status === 'running') finishJob(job, { status: 'error', error: e instanceof Error ? e.message : String(e) });
    return;
  }
  if (job.status !== 'running') return; // отменили, пока резали
  job.activity = 'Запускаю тренера';

  const child = spawn(CLAUDE, videoJobArgs(job.system, job.model), { env: childEnv, cwd: job.dir });
  job.child = child;
  job.timer = setTimeout(() => {
    child.kill('SIGKILL');
    finishJob(job, { status: 'error', error: 'Разбор занял слишком много времени' });
  }, JOB_TIMEOUT_MS);

  let buf = '';
  let stderr = '';
  let final = null;
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'assistant') {
        for (const c of ev.message?.content ?? []) {
          if (c.type !== 'tool_use') continue;
          if (c.name === 'Read') { job.framesViewed++; job.activity = 'Смотрит кадры'; }
        }
      } else if (ev.type === 'result') {
        final = ev;
        job.activity = 'Пишет разбор';
      }
    }
  });
  child.stderr.on('data', d => { stderr += d; });
  child.on('error', err => {
    if (job.status !== 'running') return;
    finishJob(job, { status: 'error', error: err.code === 'ENOENT' ? `${CLAUDE} не найден в PATH` : err.message });
  });
  child.on('close', code => {
    if (job.status !== 'running') return; // отменено или таймаут
    if (final && !final.is_error && code === 0) finishJob(job, { status: 'done', result: String(final.result ?? '') });
    else finishJob(job, { status: 'error', error: (final?.result || stderr || `claude завершился с кодом ${code}`).trim().slice(0, 500) });
  });
  child.stdin.end(note + job.prompt);
}

function cancelJob(job) {
  if (job.child) job.child.kill('SIGKILL');
  if (job.status === 'uploading' || job.status === 'running') finishJob(job, { status: 'error', error: 'Отменено' });
  jobs.delete(job.id);
}

// Уборка: забытые загрузки и старые результаты
setInterval(() => {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.status === 'uploading' && now - job.createdAt > UPLOAD_WAIT_MS) cancelJob(job);
    else if (job.finishedAt && now - job.finishedAt > JOB_KEEP_MS) jobs.delete(job.id);
  }
}, 60 * 1000).unref();

function receiveVideo(req, job) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const out = fs.createWriteStream(job.videoPath);
    req.on('data', c => {
      size += c.length;
      if (size > MAX_VIDEO_BYTES) { req.destroy(); out.destroy(); reject(new Error('Видео больше 1 ГБ')); }
    });
    req.pipe(out);
    out.on('finish', () => resolve(size));
    out.on('error', reject);
    req.on('error', reject);
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('Слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function authorized(req) {
  const h = req.headers.authorization ?? '';
  const given = Buffer.from(h.replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(TOKEN);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!authorized(req)) return send(res, 401, { ok: false, error: 'Неверный токен моста' });

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      const h = await health(url.searchParams.get('probe') === '1');
      return send(res, 200, h);
    }
    if (req.method === 'POST' && url.pathname === '/chat') {
      const { system, prompt, model } = JSON.parse(await readBody(req));
      if (typeof prompt !== 'string' || !prompt.trim()) return send(res, 400, { error: 'Пустой prompt' });
      const started = Date.now();
      const out = await complete(system, prompt, model);
      console.log(`${new Date().toISOString()} /chat ${model ?? 'default'} ${Date.now() - started}ms ${out.error ? 'ERR ' + out.error : 'ok'}`);
      return send(res, out.error ? 502 : 200, out);
    }
    // 1) создать задачу; 2) PUT видео; 3) опрашивать GET; DELETE — отмена
    if (req.method === 'POST' && url.pathname === '/video-jobs') {
      const { system, prompt, model } = JSON.parse(await readBody(req));
      if (typeof prompt !== 'string' || !prompt.trim()) return send(res, 400, { error: 'Пустой prompt' });
      if (!ffmpegAvailable()) {
        return send(res, 503, { error: 'На устройстве с мостом нет ffmpeg. Установи его (Linux: apt install ffmpeg, Mac: brew install ffmpeg) и повтори.' });
      }
      const id = crypto.randomBytes(9).toString('base64url');
      const dir = path.join(JOBS_DIR, id);
      fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
      const job = {
        id, dir, system, prompt, model, createdAt: Date.now(),
        status: 'uploading', activity: 'Ждёт видео', framesViewed: 0,
        videoPath: path.join(dir, 'video.mp4'),
      };
      jobs.set(id, job);
      console.log(`${new Date().toISOString()} video-job ${id} создан (${model ?? 'default'})`);
      return send(res, 200, { id });
    }
    const jobMatch = /^\/video-jobs\/([\w-]+)(\/video)?$/.exec(url.pathname);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return send(res, 404, { error: 'Задача не найдена — мост мог перезапуститься' });
      if (req.method === 'PUT' && jobMatch[2]) {
        if (job.status !== 'uploading') return send(res, 409, { error: 'Видео уже загружено' });
        const size = await receiveVideo(req, job);
        console.log(`${new Date().toISOString()} video-job ${job.id} видео ${(size / 1024 / 1024).toFixed(1)} МБ`);
        startJob(job);
        return send(res, 200, publicJob(job));
      }
      if (req.method === 'GET' && !jobMatch[2]) return send(res, 200, publicJob(job));
      if (req.method === 'DELETE' && !jobMatch[2]) {
        cancelJob(job);
        console.log(`${new Date().toISOString()} video-job ${job.id} отменён`);
        return send(res, 200, { ok: true });
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});

server.listen(PORT, HOST, () => {
  const addrs = LOCAL
    ? [`http://127.0.0.1:${PORT}`]
    : Object.values(os.networkInterfaces()).flat()
      .filter(a => a && a.family === 'IPv4' && !a.internal)
      .map(a => `http://${a.address}:${PORT}`);
  console.log('Peakwise Claude bridge запущен');
  console.log('Адреса для приложения:');
  for (const a of addrs) console.log('  ' + a);
  console.log(`Токен: ${TOKEN}`);
  if (LOCAL) {
    // Открыв эту ссылку на телефоне, Peakwise сам сохранит адрес и токен.
    const link = `peakwise://bridge?url=${encodeURIComponent(addrs[0])}&token=${encodeURIComponent(TOKEN)}`;
    console.log(`Ссылка подключения: ${link}`);
    if (process.env.PEAKWISE_LINK_FILE) {
      try { fs.writeFileSync(process.env.PEAKWISE_LINK_FILE, link + '\n', { mode: 0o600 }); } catch {}
    }
  }
  console.log('Окно не закрывай, пока пользуешься ИИ в приложении. Остановить: Ctrl+C');
});
