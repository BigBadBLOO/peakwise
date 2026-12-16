import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Alert, AppState } from 'react-native';
import { useTheme, Colors } from '../context/ThemeContext';
import { Icon } from './Icon';
import {
  HealthReportRow, HealthStatus, connectHealth, getHealthReport, getHealthStatus, openHealthSettings, syncHealth,
} from '../services/health';

// Подключение часов и умных весов через Health Connect
export function HealthConnectCard({ onSynced }: { onSynced?: () => void }) {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const [status, setStatus] = useState<HealthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<HealthReportRow[] | null>(null);

  useEffect(() => {
    const refresh = () => { getHealthStatus().then(setStatus); };
    refresh();
    // Разрешения могли поменять в настройках Android
    const sub = AppState.addEventListener('change', st => { if (st === 'active') refresh(); });
    return () => sub.remove();
  }, []);

  const connect = useCallback(async () => {
    setBusy(true);
    try {
      const next = await connectHealth();
      setStatus(next);
      if (next.state === 'connected') {
        await syncHealth(true);
        onSynced?.();
      } else if (next.state === 'disconnected') {
        // После двух отказов Android больше не показывает диалог — только настройки
        Alert.alert('Доступ не выдан', 'Разреши Peakwise читать пульс и вес в Health Connect.', [
          { text: 'Отмена', style: 'cancel' },
          { text: 'Открыть Health Connect', onPress: openHealthSettings },
        ]);
      }
    } catch (e: any) {
      Alert.alert('Не удалось подключить', e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }, [onSynced]);

  const check = async () => {
    setBusy(true);
    try {
      await syncHealth(true);
      setReport(await getHealthReport());
      onSynced?.();
    } catch (e: any) {
      Alert.alert('Не удалось прочитать Health Connect', e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!status) return null;
  const connected = status.state === 'connected';
  const text = {
    unavailable: 'На этом телефоне нет Health Connect. Вес можно записывать вручную.',
    'needs-update': 'Обнови приложение Health Connect в Google Play и вернись сюда.',
    disconnected: 'Пульс привяжется к подходам, а взвешивания — к прогрессу. Тренер учтёт их при разборе.',
    connected: [
      status.watch ? '✓ пульс с часов' : '✗ пульс не разрешён',
      status.scale ? '✓ вес и состав тела' : '✗ вес не разрешён',
    ].join('   '),
  }[status.state];

  return (
    <View style={s.card}>
      <View style={s.head}>
        <View style={s.icon}><Icon name="heart" size={16} color="#fff" /></View>
        <View style={{ flex: 1 }}>
          <Text style={s.title}>Часы и весы</Text>
          <Text style={s.sub}>через Health Connect</Text>
        </View>
        {busy && <ActivityIndicator size="small" color={colors.text3} />}
      </View>
      <Text style={s.text}>{text}</Text>
      <Text style={s.hint}>
        1. В приложении часов и в приложении весов включи синхронизацию с Health Connect.{'\n'}
        2. Перед занятием запускай на часах режим тренировки («Силовая») — иначе они меряют пульс раз в несколько минут,
        и к подходам его не привязать.
      </Text>
      {(status.state === 'disconnected' || (connected && status.partial)) && (
        <TouchableOpacity style={s.btn} onPress={connect} disabled={busy}>
          <Text style={s.btnText}>{connected ? 'Разрешить остальное' : 'Подключить'}</Text>
        </TouchableOpacity>
      )}
      {connected && (
        <TouchableOpacity style={s.btn} onPress={check} disabled={busy}>
          <Text style={s.btnText}>{busy ? 'Считываю…' : 'Считать с весов и часов'}</Text>
        </TouchableOpacity>
      )}
      {report && (
        <View style={s.report}>
          {report.map(r => (
            <View key={r.label} style={s.reportRow}>
              <Text style={s.reportLabel}>{r.label}</Text>
              <Text style={s.reportValue}>{describe(r)}</Text>
            </View>
          ))}
          <Text style={s.hint}>
            «Нет данных» — приложение часов или весов не записало этот показатель в Health Connect.
          </Text>
        </View>
      )}
      {connected && (
        <TouchableOpacity style={s.link} onPress={openHealthSettings}>
          <Text style={s.linkText}>Открыть Health Connect</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

function describe(r: HealthReportRow): string {
  if (r.text) return r.text;
  if (!r.granted) return 'не разрешено';
  if (r.error) return `ошибка: ${r.error}`;
  if (!r.count || r.last == null) return 'нет данных';
  const when = new Date(r.last).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `${r.count} шт., последнее ${when}\n${r.sources.join(', ')}`;
}

const makeStyles = (c: Colors) => StyleSheet.create({
  card: {
    backgroundColor: c.surface, borderRadius: 16, borderWidth: 1, borderColor: c.border,
    padding: 14, gap: 10, marginBottom: 20,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  icon: {
    width: 32, height: 32, borderRadius: 8, backgroundColor: c.rateForgot,
    alignItems: 'center', justifyContent: 'center',
  },
  title: { fontSize: 14, fontWeight: '700', color: c.text },
  sub: { fontSize: 11, color: c.text4 },
  text: { fontSize: 13, color: c.text2, lineHeight: 19 },
  hint: { fontSize: 12, color: c.text3, lineHeight: 17 },
  btn: { backgroundColor: c.accent, borderRadius: 12, padding: 13, alignItems: 'center' },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  report: { gap: 8 },
  reportRow: { flexDirection: 'row', gap: 10 },
  reportLabel: { width: 110, fontSize: 13, fontWeight: '700', color: c.text },
  reportValue: { flex: 1, fontSize: 12, color: c.text2, lineHeight: 17 },
  link: { alignItems: 'center', paddingVertical: 4 },
  linkText: { color: c.accent, fontWeight: '700', fontSize: 13 },
});
