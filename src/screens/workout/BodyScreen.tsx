import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, ScrollView, Modal, Alert,
  KeyboardAvoidingView, Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme, Colors } from '../../context/ThemeContext';
import { Icon } from '../../components/Icon';
import { HealthConnectCard } from '../../components/HealthConnectCard';
import { syncHealth } from '../../services/health';
import {
  BodyMeasurement, BodyValues, getBodyMeasurements, addManualMeasurement, updateMeasurement, deleteMeasurement,
} from '../../db/body';

type Field = keyof BodyValues;

const FIELDS: { key: Field; label: string; unit: string; min: number; max: number }[] = [
  { key: 'weight', label: 'Вес', unit: 'кг', min: 20, max: 400 },
  { key: 'body_fat', label: 'Жир', unit: '%', min: 2, max: 75 },
  { key: 'muscle_mass', label: 'Мышцы', unit: 'кг', min: 5, max: 200 },
  { key: 'water', label: 'Вода', unit: '%', min: 20, max: 85 },
  { key: 'visceral_fat', label: 'Висцеральный жир', unit: '', min: 0, max: 60 },
  { key: 'bone_mass', label: 'Кости', unit: 'кг', min: 0.5, max: 10 },
  { key: 'lean_mass', label: 'Без жира', unit: 'кг', min: 10, max: 300 },
  { key: 'bmr', label: 'Базовый обмен', unit: 'ккал', min: 500, max: 6000 },
];

const num = (x: number) => x.toLocaleString('ru-RU', { maximumFractionDigits: 1 });

export function BodyScreen() {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const insets = useSafeAreaInsets();
  const [list, setList] = useState<BodyMeasurement[]>([]);
  // id = null — новый замер
  const [edit, setEdit] = useState<{ id: string | null; values: Record<Field, string> } | null>(null);

  const load = useCallback(async () => setList(await getBodyMeasurements()), []);

  useEffect(() => {
    load();
    syncHealth(true).then(load);
  }, [load]);

  const open = (m: BodyMeasurement | null) => setEdit({
    id: m?.id ?? null,
    values: Object.fromEntries(FIELDS.map(f => [f.key, m?.[f.key] != null ? String(m[f.key]) : ''])) as Record<Field, string>,
  });

  const save = async () => {
    if (!edit) return;
    const values = {} as BodyValues;
    for (const f of FIELDS) {
      const raw = edit.values[f.key].trim().replace(',', '.');
      const v = raw ? Number(raw) : null;
      if (v != null && !(v >= f.min && v <= f.max)) {
        Alert.alert('Проверь число', `${f.label}: от ${f.min} до ${f.max} ${f.unit}`.trim());
        return;
      }
      values[f.key] = v;
    }
    if (values.weight == null) { Alert.alert('Укажи вес'); return; }
    if (edit.id) await updateMeasurement(edit.id, values);
    else await addManualMeasurement(values);
    setEdit(null);
    await load();
  };

  const remove = (m: BodyMeasurement) => Alert.alert('Удалить замер?', formatDate(m.measured_at), [
    { text: 'Отмена', style: 'cancel' },
    { text: 'Удалить', style: 'destructive', onPress: async () => { await deleteMeasurement(m.id); await load(); } },
  ]);

  // Изменение за ~4 недели: сравниваем с ближайшим замером не новее 3 недель назад
  const latest = list[0];
  const past = latest && list.find(m => latest.measured_at - m.measured_at >= 21 * 86400000);

  return (
    <View style={s.container}>
      <ScrollView contentContainerStyle={[s.content, { paddingBottom: insets.bottom + 90 }]}>
        <HealthConnectCard onSynced={load} />

        {latest && (
          <View style={s.hero}>
            <Text style={s.heroNum}>{latest.weight != null ? `${num(latest.weight)} кг` : '—'}</Text>
            <Text style={s.heroSub}>{formatDate(latest.measured_at)}</Text>
            {past && (
              <Text style={s.trend}>
                С {formatDate(past.measured_at)}: {[
                  delta('вес', latest.weight, past.weight, 'кг'),
                  delta('жир', latest.body_fat, past.body_fat, '%'),
                  delta('мышцы', latest.muscle_mass, past.muscle_mass, 'кг'),
                ].filter(Boolean).join(', ')}
              </Text>
            )}
          </View>
        )}

        <Text style={s.tip}>
          Взвешивайся раз в неделю в одних условиях: утром, после туалета, до еды и воды, не сразу после тренировки.
          Разница между двумя замерами — часто просто вода, смотри на месяц.
        </Text>

        {list.map((m, i) => {
          const prev = list[i + 1];
          return (
            <TouchableOpacity key={m.id} style={s.card} onPress={() => open(m)} onLongPress={() => remove(m)} activeOpacity={0.8}>
              <View style={s.cardHead}>
                <Text style={s.date}>{formatDate(m.measured_at)}</Text>
                <Text style={s.source}>{m.source === 'health' ? 'с весов' : 'вручную'}</Text>
              </View>
              <View style={s.values}>
                {FIELDS.filter(f => m[f.key] != null).map(f => {
                  const diff = prev?.[f.key] != null ? Math.round((m[f.key]! - prev[f.key]!) * 10) / 10 : 0;
                  return (
                    <View key={f.key} style={s.value}>
                      <Text style={s.valueLbl}>{f.label}</Text>
                      <Text style={s.valueNum}>
                        {num(m[f.key]!)} {f.unit}
                        {diff !== 0 && <Text style={s.valueDiff}>  {diff > 0 ? '+' : '−'}{num(Math.abs(diff))}</Text>}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </TouchableOpacity>
          );
        })}
        {list.length > 0 && <Text style={s.footHint}>Нажми на замер, чтобы дополнить, удерживай — чтобы удалить</Text>}
      </ScrollView>

      <TouchableOpacity style={[s.fab, { bottom: insets.bottom + 16 }]} onPress={() => open(null)} activeOpacity={0.85}>
        <Icon name="plus" size={16} color={colors.mint} strokeWidth={2.5} />
        <Text style={s.fabText}>Ввести вручную</Text>
      </TouchableOpacity>

      <Modal visible={!!edit} transparent animationType="slide" onRequestClose={() => setEdit(null)}>
        <KeyboardAvoidingView style={s.overlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={[s.modal, { paddingBottom: insets.bottom + 20 }]}>
            <Text style={s.modalTitle}>{edit?.id ? 'Замер' : 'Новый замер'}</Text>
            <Text style={s.tip}>Обязателен только вес, остальное — если весы показывают.</Text>
            <ScrollView style={{ maxHeight: 330 }} keyboardShouldPersistTaps="handled">
              <View style={s.form}>
                {FIELDS.map(f => (
                  <View key={f.key} style={s.formItem}>
                    <Text style={s.valueLbl}>{f.label}{f.unit ? `, ${f.unit}` : ''}</Text>
                    <TextInput
                      style={s.input}
                      value={edit?.values[f.key] ?? ''}
                      onChangeText={v => setEdit(p => p && { ...p, values: { ...p.values, [f.key]: v } })}
                      keyboardType="decimal-pad"
                      placeholder="—"
                      placeholderTextColor={colors.text4}
                    />
                  </View>
                ))}
              </View>
            </ScrollView>
            <View style={s.modalBtns}>
              <TouchableOpacity style={s.cancelBtn} onPress={() => setEdit(null)}>
                <Text style={s.cancelText}>Отмена</Text>
              </TouchableOpacity>
              <TouchableOpacity style={s.saveBtn} onPress={save}>
                <Text style={s.saveText}>Сохранить</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

function delta(label: string, now: number | null, was: number | null, unit: string): string | null {
  if (now == null || was == null) return null;
  const d = Math.round((now - was) * 10) / 10;
  return `${label} ${d > 0 ? '+' : d < 0 ? '−' : ''}${num(Math.abs(d))} ${unit}`;
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' });
}

const makeStyles = (c: Colors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  content: { padding: 16, gap: 10 },
  hero: { backgroundColor: c.mintSoft, borderRadius: 16, padding: 18, alignItems: 'center', gap: 4 },
  heroNum: { fontSize: 34, fontWeight: '800', color: c.text },
  heroSub: { fontSize: 13, color: c.text3 },
  trend: { fontSize: 13, fontWeight: '700', color: c.text2, textAlign: 'center', marginTop: 4 },
  tip: { fontSize: 12, color: c.text3, lineHeight: 17 },
  card: {
    backgroundColor: c.surface, borderRadius: 16, borderWidth: 1, borderColor: c.border, padding: 14, gap: 10,
  },
  cardHead: { flexDirection: 'row', justifyContent: 'space-between' },
  date: { fontSize: 14, fontWeight: '700', color: c.text },
  source: { fontSize: 12, color: c.text4 },
  values: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 8 },
  value: { width: '50%' },
  valueLbl: { fontSize: 12, color: c.text3 },
  valueNum: { fontSize: 15, fontWeight: '700', color: c.text },
  valueDiff: { fontSize: 12, fontWeight: '600', color: c.text3 },
  footHint: { fontSize: 11, color: c.text4, textAlign: 'center' },
  fab: {
    position: 'absolute', right: 16, backgroundColor: c.surface, borderRadius: 14, paddingHorizontal: 16, paddingVertical: 12,
    borderWidth: 1.5, borderColor: c.mint,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, elevation: 3,
  },
  fabText: { color: c.mint, fontWeight: '700', fontSize: 14 },
  overlay: { flex: 1, backgroundColor: c.overlay, justifyContent: 'flex-end' },
  modal: {
    backgroundColor: c.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20, gap: 12,
  },
  modalTitle: { fontSize: 18, fontWeight: '800', color: c.text },
  form: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 10 },
  formItem: { width: '48%', gap: 4 },
  input: {
    backgroundColor: c.inputBg, borderRadius: 12, padding: 12, color: c.text, fontSize: 16,
    borderWidth: 1, borderColor: c.border,
  },
  modalBtns: { flexDirection: 'row', gap: 10 },
  cancelBtn: { flex: 1, backgroundColor: c.surface2, borderRadius: 12, padding: 14, alignItems: 'center' },
  cancelText: { color: c.text3, fontWeight: '700' },
  saveBtn: { flex: 1, backgroundColor: c.mint, borderRadius: 12, padding: 14, alignItems: 'center' },
  saveText: { color: '#fff', fontWeight: '700' },
});
