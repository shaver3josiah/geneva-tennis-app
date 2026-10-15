import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Redirect, Stack, useRouter } from 'expo-router';
import { useSession } from '../src/session';
import { MAX_SCHEDULED, scheduleTeam, subscribeTemplates } from '../src/data';
import { HOME_COURTS, comingWeekday, planDates } from '../src/schedule';
import { DayStepper, TemplatePicker, TimeStrip, TypePicker } from '../src/pickers';
import { Chip, Field, FieldLabel } from '../src/match/form';
import type { WorkoutTemplate } from '../src/types';
import { Body, Button, Card, CardTitle, Screen, Stepper } from '../src/ui';
import { color, type, typesOf, type SessionType } from '../src/theme';

/** Monday first, the way a coach reads a week. The numbers are getDay()'s: 0 is Sunday. */
const WEEK: ReadonlyArray<[number, string]> = [
  [1, 'Mon'],
  [2, 'Tue'],
  [3, 'Wed'],
  [4, 'Thu'],
  [5, 'Fri'],
  [6, 'Sat'],
  [0, 'Sun'],
];

const short = (d: Date) => d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });

/**
 * A season of practices in one go: the days of the week, a time, and how many weeks.
 * Every practice is ONE team event (src/data.ts scheduleTeam) that the whole roster
 * reads, and the run shares a seriesId, so "Cancel them all" on the session editor
 * reaches the rest of the plan.
 */
export default function PracticePlan() {
  const { role } = useSession();
  const router = useRouter();

  const [templates, setTemplates] = useState<WorkoutTemplate[]>([]);
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4]);
  // The first day and the start time in one Date: DayStepper moves the day and keeps the
  // clock, TimeStrip moves the clock and keeps the day.
  const [start, setStart] = useState(() => {
    const d = comingWeekday(1);
    d.setHours(15, 30, 0, 0);
    return d;
  });
  const [duration, setDuration] = useState(120);
  const [weeks, setWeeks] = useState(8);
  const [name, setName] = useState('Team practice');
  const [types, setTypes] = useState<SessionType[]>(['skills', 'team']);
  const [location, setLocation] = useState(HOME_COURTS);
  const [template, setTemplate] = useState<WorkoutTemplate | null>(null);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (role !== 'coach') return;
    return subscribeTemplates(setTemplates);
  }, [role]);

  const dates = useMemo(() => planDates(start, weekdays, weeks), [start, weekdays, weeks]);
  const canSave = name.trim().length > 0 && dates.length > 0 && dates.length <= MAX_SCHEDULED;

  if (role !== 'coach') return <Redirect href="/(tabs)" />;

  function pickTemplate(t: WorkoutTemplate) {
    // A second tap takes it off again: the template is optional.
    if (template?.id === t.id) return setTemplate(null);
    setTemplate(t);
    setTypes(typesOf(t));
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await scheduleTeam(dates, {
        type: types[0],
        types,
        name,
        location,
        durationMin: duration,
        kind: 'coached',
        blocks: template?.blocks,
        notes,
        templateId: template?.id,
      });
      router.back();
    } catch (e) {
      setError(
        e instanceof Error && e.message.includes('limit')
          ? e.message
          : 'That did not save. Check your connection and try again.'
      );
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Stack.Screen options={{ title: 'Plan practices' }} />

      <Card>
        <CardTitle>When</CardTitle>
        <FieldLabel>Days</FieldLabel>
        <View style={s.wrap}>
          {WEEK.map(([n, label]) => (
            <Chip
              key={n}
              multi
              label={label}
              selected={weekdays.includes(n)}
              onPress={() => setWeekdays((w) => (w.includes(n) ? w.filter((x) => x !== n) : [...w, n]))}
            />
          ))}
        </View>
        <FieldLabel>Start</FieldLabel>
        <TimeStrip value={start} onChange={setStart} />
        <View style={s.gap} />
        <FieldLabel>How long</FieldLabel>
        <Stepper label="How long" value={duration} onChange={setDuration} min={30} max={240} step={15} />
        <View style={s.gap} />
        <FieldLabel>First day</FieldLabel>
        <DayStepper value={start} onChange={setStart} />
        <View style={s.gap} />
        <FieldLabel>Weeks</FieldLabel>
        <Stepper
          label="Weeks"
          value={weeks}
          onChange={setWeeks}
          min={1}
          max={16}
          step={1}
          suffix={weeks === 1 ? 'week' : 'weeks'}
        />
      </Card>

      <Card>
        <CardTitle>What</CardTitle>
        <Field label="Name" value={name} onChangeText={setName} placeholder="Team practice" autoCapitalize="sentences" />
        <FieldLabel>Type</FieldLabel>
        <TypePicker value={types} onChange={setTypes} />
        {templates.length > 0 && (
          <>
            <View style={s.gap} />
            <FieldLabel>Workout (optional)</FieldLabel>
            <TemplatePicker templates={templates} selected={template?.id} onPick={pickTemplate} />
          </>
        )}
        <View style={s.gap} />
        <Field label="Where" value={location} onChangeText={setLocation} placeholder={HOME_COURTS} />
        <Field
          label="Notes for the team"
          value={notes}
          onChangeText={setNotes}
          placeholder="Bring two rackets and water."
          multiline
          autoCorrect
        />
      </Card>

      <Card>
        <CardTitle>What this writes</CardTitle>
        {dates.length === 0 ? (
          <Body>Pick at least one day of the week.</Body>
        ) : (
          <>
            <Body>
              {dates.length} {dates.length === 1 ? 'practice' : 'practices'} for the whole team,{' '}
              {duration} min each{template ? `, each with ${template.name}` : ''}.
            </Body>
            <Text style={s.dates}>
              {dates.slice(0, 5).map(short).join(', ')}
              {dates.length > 5 ? ` and ${dates.length - 5} more, to ${short(dates[dates.length - 1])}` : ''}
            </Text>
          </>
        )}
        {dates.length > MAX_SCHEDULED && (
          <Text style={s.error}>That is more than {MAX_SCHEDULED} in one go. Plan fewer weeks.</Text>
        )}
      </Card>

      {error ? (
        <Text style={s.error} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}

      <Button
        label={dates.length === 1 ? 'Add 1 practice' : `Add ${dates.length} practices`}
        onPress={save}
        busy={busy}
        disabled={!canSave}
      />
    </Screen>
  );
}

const s = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14 },
  gap: { height: 14 },
  dates: { ...type.meta, fontSize: 12.5, lineHeight: 18, marginTop: 8 },
  error: { color: color.danger, fontSize: 13.5, lineHeight: 19, marginTop: 8, marginBottom: 12 },
});
