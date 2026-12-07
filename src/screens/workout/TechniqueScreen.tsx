import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, TextInput, Image,
  ActivityIndicator, Alert,
} from 'react-native';
import { useTheme, Colors } from '../../context/ThemeContext';
import { useSettings } from '../../context/SettingsContext';
import { Icon } from '../../components/Icon';
import { isBridgeConfigured } from '../../services/claude';
import {
  pickVideo, startAnalysis, runAnalysis, isAnalysisRunning, subscribeAnalyses, removeAnalysisFiles,
  getRunInfo, cancelAnalysis,
} from '../../services/technique';
import {
  TechniqueAnalysis, TechniqueIssue, getAnalyses, deleteAnalysis, failAnalysis,
} from '../../db/technique';

// Разбор, который «висит» дольше этого, считаем прерванным (приложение выгрузили во время запроса)
const STALE_PENDING_MS = 12 * 60 * 1000;

const SEVERITY_LABEL: Record<TechniqueIssue['severity'], string> = {
  high: 'важно', medium: 'заметно', low: 'мелочь',
};

interface Props {
  navigation: any;
  route: { params: { exerciseName: string } };
}

export function TechniqueScreen({ route }: Props) {
  const { exerciseName } = route.params;
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const { settings } = useSettings();
  const bridgeReady = isBridgeConfigured(settings.bridge);

  const [items, setItems] = useState<TechniqueAnalysis[]>([]);
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState('');
  const [extracting, setExtracting] = useState<{ done: number; total: number } | null>(null);
  // null — раскрыт самый свежий разбор
  const [expanded, setExpanded] = useState<string | null>(null);
  const extractAbort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const list = await getAnalyses(exerciseName);
    // Прерванные запросы (процесс убит) переводим в ошибку, чтобы можно было повторить
    for (const a of list) {
      if (a.status === 'pending' && !isAnalysisRunning(a.id) && Date.now() - a.created_at > STALE_PENDING_MS) {
        a.status = 'error';
        a.error = 'Анализ прервался — приложение было закрыто';
        await failAnalysis(a.id, a.error);
      }
    }
    setItems(list);
    setLoading(false);
  }, [exerciseName]);

  useEffect(() => {
    load();
    return subscribeAnalyses(load);
  }, [load]);

  // Секундомер для идущих разборов
  const hasPending = items.some(a => a.status === 'pending');
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!hasPending) return;
    const t = setInterval(() => setTick(x => x + 1), 1000);
    return () => clearInterval(t);
  }, [hasPending]);

  const upload = async () => {
    if (!bridgeReady) {
      Alert.alert('Claude не подключён', 'Открой Настройки → AI Provider и укажи адрес и токен моста.');
      return;
    }
    try {
      const video = await pickVideo();
      if (!video) return;
      const abort = new AbortController();
      extractAbort.current = abort;
      setExtracting({ done: 0, total: 1 });
      const id = await startAnalysis(settings.bridge, exerciseName, video, note, (done, total) => {
        if (!abort.signal.aborted) setExtracting({ done, total });
      }, abort.signal);
      if (id) {
        setNote('');
        setExpanded(id);
      }
    } catch (e: any) {
      if (!extractAbort.current?.signal.aborted) Alert.alert('Ошибка', e?.message ?? String(e));
    } finally {
      extractAbort.current = null;
      setExtracting(null);
    }
  };

  const cancelExtract = () => {
    extractAbort.current?.abort();
    setExtracting(null);
  };

  const cancelPending = (a: TechniqueAnalysis) => {
    Alert.alert('Отменить разбор?', 'Запрос к тренеру будет остановлен, видео придётся загрузить заново.', [
      { text: 'Нет', style: 'cancel' },
      {
        text: 'Отменить разбор', style: 'destructive',
        onPress: async () => {
          if (isAnalysisRunning(a.id)) {
            cancelAnalysis(a.id); // сервис сам удалит разбор, когда запрос оборвётся
          } else {
            await removeAnalysisFiles(a);
            await deleteAnalysis(a.id);
            await load();
          }
        },
      },
    ]);
  };

  const remove = (a: TechniqueAnalysis) => {
    Alert.alert('Удалить разбор?', 'Он перестанет учитываться при следующих анализах.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Удалить', style: 'destructive',
        onPress: async () => {
          await removeAnalysisFiles(a);
          await deleteAnalysis(a.id);
          await load();
        },
      },
    ]);
  };

  const openId = expanded ?? items[0]?.id;
  const done = items.filter(a => a.status === 'done' && a.result);
  const scores = [...done].reverse().map(a => a.result!.score).filter((x): x is number => x != null);

  return (
    <ScrollView style={s.container} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      {/* Загрузка видео */}
      <View style={s.uploadCard}>
        <Text style={s.uploadTitle}>Разбор техники по видео</Text>
        <Text style={s.uploadHint}>
          Один подход, всё тело в кадре, лучше сбоку или под 45°. Тренер сравнит с прошлыми разборами
          и скажет, что исправлено, а что появилось нового.
        </Text>
        <TextInput
          style={s.noteInput}
          value={note}
          onChangeText={setNote}
          placeholder="Комментарий (необязательно): 3-й подход, 100 кг, тянуло поясницу"
          placeholderTextColor={colors.text4}
          multiline
          editable={!extracting}
        />
        <TouchableOpacity
          style={[s.uploadBtn, (!!extracting || !bridgeReady) && s.uploadBtnOff]}
          onPress={upload}
          disabled={!!extracting}
          activeOpacity={0.85}
        >
          {extracting ? (
            <>
              <ActivityIndicator color="#fff" size="small" />
              <Text style={s.uploadBtnText}>
                {extracting.total > 1 ? `Нарезаю кадры ${extracting.done}/${extracting.total}` : 'Проверяю мост…'}
              </Text>
            </>
          ) : (
            <>
              <Icon name="video" size={18} color="#fff" />
              <Text style={s.uploadBtnText}>Выбрать видео подхода</Text>
            </>
          )}
        </TouchableOpacity>
        {extracting && (
          <TouchableOpacity style={s.cancelBtn} onPress={cancelExtract}>
            <Icon name="close" size={14} color={colors.text3} />
            <Text style={s.cancelText}>Отменить</Text>
          </TouchableOpacity>
        )}
        {!bridgeReady && (
          <Text style={s.warn}>Claude не подключён — настрой мост в Настройках.</Text>
        )}
      </View>

      {/* Динамика оценок */}
      {scores.length >= 2 && (
        <View style={s.trendCard}>
          <Text style={s.sectionTitle}>Динамика оценки</Text>
          <View style={s.trendRow}>
            {scores.map((sc, i) => (
              <View key={i} style={s.trendCol}>
                <View style={[s.trendBar, {
                  height: 6 + sc * 5,
                  backgroundColor: i === scores.length - 1 ? colors.mint : colors.mintSoft,
                }]} />
                <Text style={s.trendNum}>{sc}</Text>
              </View>
            ))}
          </View>
        </View>
      )}

      {/* История */}
      <Text style={s.sectionTitle}>История разборов</Text>
      {loading ? (
        <ActivityIndicator color={colors.accent} style={{ marginTop: 24 }} />
      ) : items.length === 0 ? (
        <View style={s.empty}>
          <Icon name="video" size={36} color={colors.text4} />
          <Text style={s.emptyText}>Пока нет разборов</Text>
          <Text style={s.emptyHint}>Загрузи видео подхода — разбор появится здесь</Text>
        </View>
      ) : (
        items.map(a => (
          <AnalysisCard
            key={a.id}
            a={a}
            open={openId === a.id}
            onToggle={() => setExpanded(openId === a.id ? '' : a.id)}
            onRetry={() => runAnalysis(settings.bridge, a.id)}
            onDelete={() => remove(a)}
            onCancel={() => cancelPending(a)}
            s={s}
            colors={colors}
          />
        ))
      )}
    </ScrollView>
  );
}

function AnalysisCard({ a, open, onToggle, onRetry, onDelete, onCancel, s, colors }: {
  a: TechniqueAnalysis;
  open: boolean;
  onToggle: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onCancel: () => void;
  s: ReturnType<typeof makeStyles>;
  colors: Colors;
}) {
  const r = a.result;
  const pending = a.status === 'pending';
  const sevColor = (sev: TechniqueIssue['severity']) =>
    sev === 'high' ? colors.rateForgot : sev === 'medium' ? colors.rateHard : colors.text3;

  return (
    <TouchableOpacity style={s.card} onPress={onToggle} onLongPress={onDelete} activeOpacity={0.9}>
      <View style={s.cardHead}>
        {a.thumb_uri
          ? <Image source={{ uri: a.thumb_uri }} style={s.thumb} />
          : <View style={[s.thumb, s.thumbEmpty]}><Icon name="video" size={18} color={colors.text4} /></View>}
        <View style={{ flex: 1 }}>
          <Text style={s.cardDate}>{formatDateTime(a.created_at)}</Text>
          {pending && <Text style={s.cardSub}>{pendingText(a)}</Text>}
          {a.status === 'error' && <Text style={[s.cardSub, { color: colors.rateForgot }]} numberOfLines={2}>{a.error}</Text>}
          {r && <Text style={s.cardVerdict} numberOfLines={open ? undefined : 2}>{r.verdict}</Text>}
          {r && !open && r.issues.length > 0 && (
            <Text style={s.cardSub}>
              {r.issues.length} замеч. · {r.issues.filter(i => i.status === 'new').length} нов.
              {r.fixed.length ? ` · исправлено ${r.fixed.length}` : ''}
            </Text>
          )}
        </View>
        {pending && <ActivityIndicator color={colors.mint} />}
        {r?.score != null && (
          <View style={[s.score, { borderColor: scoreColor(r.score, colors) }]}>
            <Text style={[s.scoreText, { color: scoreColor(r.score, colors) }]}>{r.score}</Text>
          </View>
        )}
      </View>

      {pending && (
        <View style={s.actionsRow}>
          <TouchableOpacity style={s.retryBtn} onPress={onCancel}>
            <Icon name="close" size={14} color={colors.rateForgot} />
            <Text style={[s.retryText, { color: colors.rateForgot }]}>Отменить</Text>
          </TouchableOpacity>
        </View>
      )}

      {a.status === 'error' && (
        <View style={s.actionsRow}>
          {a.frames_dir && (
            <TouchableOpacity style={s.retryBtn} onPress={onRetry}>
              <Icon name="rotate" size={14} color={colors.text} />
              <Text style={s.retryText}>Повторить</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={s.retryBtn} onPress={onDelete}>
            <Icon name="trash" size={14} color={colors.rateForgot} />
            <Text style={[s.retryText, { color: colors.rateForgot }]}>Удалить</Text>
          </TouchableOpacity>
        </View>
      )}

      {open && r && (
        <View style={s.body}>
          {!!a.note && <Text style={s.note}>«{a.note}»</Text>}

          {!!r.progress && (
            <View style={s.progressBox}>
              <Text style={s.progressText}>{r.progress}</Text>
            </View>
          )}

          {r.fixed.length > 0 && (
            <View style={s.block}>
              <Text style={[s.blockTitle, { color: colors.mint }]}>Исправлено</Text>
              {r.fixed.map((f, i) => (
                <View key={i} style={s.lineRow}>
                  <Icon name="check" size={13} color={colors.mint} />
                  <Text style={s.lineText}>{f}</Text>
                </View>
              ))}
            </View>
          )}

          {r.issues.length > 0 ? (
            <View style={s.block}>
              <Text style={s.blockTitle}>Что поправить</Text>
              {r.issues.map((iss, i) => (
                <View key={i} style={[s.issue, { borderLeftColor: sevColor(iss.severity) }]}>
                  <View style={s.issueHead}>
                    <Text style={s.issueTitle}>{iss.title}</Text>
                    <View style={[s.tag, iss.status === 'new' ? s.tagNew : s.tagOld]}>
                      <Text style={[s.tagText, iss.status === 'new' ? s.tagNewText : s.tagOldText]}>
                        {iss.status === 'new' ? 'новое' : 'снова'}
                      </Text>
                    </View>
                    <Text style={[s.sev, { color: sevColor(iss.severity) }]}>{SEVERITY_LABEL[iss.severity]}</Text>
                  </View>
                  {!!iss.details && <Text style={s.issueDetails}>{iss.details}</Text>}
                  {!!iss.cue && (
                    <View style={s.cueRow}>
                      <Icon name="lightning" size={12} color={colors.accent} />
                      <Text style={s.cueText}>{iss.cue}</Text>
                    </View>
                  )}
                </View>
              ))}
            </View>
          ) : (
            <Text style={[s.lineText, { color: colors.mint }]}>Ошибок не видно — так держать.</Text>
          )}

          {r.good.length > 0 && (
            <View style={s.block}>
              <Text style={s.blockTitle}>Хорошо</Text>
              {r.good.map((g, i) => <Text key={i} style={s.lineText}>• {g}</Text>)}
            </View>
          )}

          {!!r.limitations && (
            <View style={s.limits}>
              <Icon name="alert" size={12} color={colors.text4} />
              <Text style={s.limitsText}>{r.limitations}</Text>
            </View>
          )}
        </View>
      )}
    </TouchableOpacity>
  );
}

function pendingText(a: TechniqueAnalysis): string {
  const run = getRunInfo(a.id);
  if (!run) return 'Ожидает…';
  if (!run.frames) return 'Готовлю кадры…';
  const secs = Math.floor((Date.now() - run.startedAt) / 1000);
  const mb = (run.bytes / 1024 / 1024).toFixed(1);
  return `Тренер смотрит ${run.frames} кадров (${mb} МБ) · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

function scoreColor(score: number, c: Colors): string {
  return score >= 8 ? c.mint : score >= 5 ? c.rateHard : c.rateForgot;
}

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}

const makeStyles = (c: Colors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  content: { padding: 16, paddingBottom: 40, gap: 12 },

  uploadCard: {
    backgroundColor: c.surface, borderRadius: 16, padding: 16, gap: 10,
    borderWidth: 1, borderColor: c.border,
  },
  uploadTitle: { fontSize: 17, fontWeight: '800', color: c.text },
  uploadHint: { fontSize: 13, color: c.text3, lineHeight: 18 },
  noteInput: {
    backgroundColor: c.inputBg, borderRadius: 12, padding: 12, minHeight: 44,
    color: c.text, fontSize: 14, borderWidth: 1, borderColor: c.border,
  },
  uploadBtn: {
    backgroundColor: c.mint, borderRadius: 12, padding: 14,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
  },
  uploadBtnOff: { opacity: 0.5 },
  uploadBtnText: { color: '#fff', fontWeight: '800', fontSize: 15 },
  cancelBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    backgroundColor: c.surface2, borderRadius: 12, padding: 12,
  },
  cancelText: { color: c.text3, fontWeight: '700', fontSize: 14 },
  warn: { fontSize: 12, color: c.rateForgot, fontWeight: '600' },

  sectionTitle: { fontSize: 13, fontWeight: '800', color: c.text2, letterSpacing: 0.5, textTransform: 'uppercase', marginTop: 4 },

  trendCard: { backgroundColor: c.surface, borderRadius: 16, padding: 14, borderWidth: 1, borderColor: c.border, gap: 10 },
  trendRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 6, minHeight: 60 },
  trendCol: { flex: 1, alignItems: 'center', gap: 4, maxWidth: 32 },
  trendBar: { width: '100%', borderRadius: 4 },
  trendNum: { fontSize: 11, fontWeight: '700', color: c.text3 },

  empty: { alignItems: 'center', paddingTop: 30, gap: 8 },
  emptyText: { fontSize: 16, fontWeight: '700', color: c.text },
  emptyHint: { fontSize: 13, color: c.text4, textAlign: 'center' },

  card: { backgroundColor: c.surface, borderRadius: 16, borderWidth: 1, borderColor: c.border, overflow: 'hidden' },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 },
  thumb: { width: 52, height: 52, borderRadius: 10, backgroundColor: c.surface2 },
  thumbEmpty: { alignItems: 'center', justifyContent: 'center' },
  cardDate: { fontSize: 12, fontWeight: '700', color: c.text4 },
  cardVerdict: { fontSize: 14, fontWeight: '700', color: c.text, marginTop: 2 },
  cardSub: { fontSize: 12, color: c.text3, marginTop: 2 },
  score: {
    width: 40, height: 40, borderRadius: 20, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center',
  },
  scoreText: { fontSize: 16, fontWeight: '800' },

  actionsRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 12, paddingBottom: 12 },
  retryBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: c.surface2, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6,
  },
  retryText: { color: c.text, fontSize: 13, fontWeight: '700' },

  body: { borderTopWidth: 1, borderTopColor: c.border, padding: 12, gap: 12 },
  note: { fontSize: 13, color: c.text3, fontStyle: 'italic' },
  progressBox: { backgroundColor: c.accentSurface, borderRadius: 10, padding: 10 },
  progressText: { fontSize: 13, color: c.text, lineHeight: 18 },
  block: { gap: 6 },
  blockTitle: { fontSize: 12, fontWeight: '800', color: c.text2, textTransform: 'uppercase', letterSpacing: 0.4 },
  lineRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  lineText: { fontSize: 14, color: c.text2, lineHeight: 20, flexShrink: 1 },

  issue: { borderLeftWidth: 3, paddingLeft: 10, paddingVertical: 2, gap: 4 },
  issueHead: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  issueTitle: { fontSize: 14, fontWeight: '800', color: c.text, flexShrink: 1 },
  tag: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 },
  tagNew: { backgroundColor: c.rateForgotSoft },
  tagOld: { backgroundColor: c.rateHardSoft },
  tagText: { fontSize: 10, fontWeight: '800', textTransform: 'uppercase' },
  tagNewText: { color: c.rateForgot },
  tagOldText: { color: c.rateHard },
  sev: { fontSize: 11, fontWeight: '700' },
  issueDetails: { fontSize: 13, color: c.text3, lineHeight: 18 },
  cueRow: { flexDirection: 'row', gap: 6, alignItems: 'flex-start' },
  cueText: { fontSize: 13, color: c.text, fontWeight: '600', lineHeight: 18, flexShrink: 1 },

  limits: { flexDirection: 'row', gap: 6, alignItems: 'flex-start' },
  limitsText: { fontSize: 12, color: c.text4, lineHeight: 17, flexShrink: 1 },
});
