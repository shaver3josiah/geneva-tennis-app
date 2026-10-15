import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, Stack, useRouter } from 'expo-router';
import { useSession } from '../../src/session';
import { FORMATS, type FormatPreset } from '../../src/tennis';
import { createMatch, dayKey, newMatchId } from '../../src/matches';
import { scheduleTeam } from '../../src/data';
import { HOME_COURTS, clockLabel, comingWeekday } from '../../src/schedule';
import { DayStepper, TimeStrip } from '../../src/pickers';
import { Chip, Field, FieldLabel } from '../../src/match/form';
import type { Match } from '../../src/types';
import { Body, Button, Card, CardTitle, Screen, Segmented } from '../../src/ui';
import { color, type } from '../../src/theme';

type Home = NonNullable<Match['home']>;

/** The strings app/match/new.tsx writes, so a scheduled line and a charted one group and sort alike. */
const LINES = [
  ...[1, 2, 3, 4, 5, 6].map((n) => ({ position: `#${n} Singles`, n, doubles: false })),
  ...[1, 2, 3].map((n) => ({ position: `#${n} Doubles`, n, doubles: true })),
];

/**
 * A dual match on the calendar before the day: one TEAM event the whole roster sees, and
 * one /matches document per lineup line the coach fills, written through createMatch so
 * the Matches tab, the tracker and the sheet sync treat them like any other match. The
 * opponent on each line is a placeholder ("Westminster #2") until lineups are exchanged
 * at the court; the match page's "Before play" card names them.
 */
export default function ScheduleMatch() {
  const { user, role, athletesById } = useSession();
  const router = useRouter();

  const [school, setSchool] = useState('');
  const [when, setWhen] = useState(() => {
    const d = comingWeekday(6);
    d.setHours(13, 0, 0, 0);
    return d;
  });
  const [home, setHome] = useState<Home>('home');
  // null until the coach types: until then the place follows Home / Away and the school.
  const [typedWhere, setTypedWhere] = useState<string | null>(null);
  const [formatId, setFormatId] = useState<FormatPreset['id']>('college');
  const [lineup, setLineup] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const roster = useMemo(
    () => Object.values(athletesById).sort((a, b) => a.playerName.localeCompare(b.playerName)),
    [athletesById]
  );
  const opp = school.trim();
  const where = typedWhere ?? (home === 'home' ? HOME_COURTS : home === 'away' && opp ? `at ${opp}` : '');
  const filled = LINES.map((l) => ({ ...l, ids: (lineup[l.position] ?? []).filter((id) => athletesById[id]) })).filter(
    (l) => l.ids.length === (l.doubles ? 2 : 1)
  );
  const half = LINES.filter((l) => l.doubles && (lineup[l.position] ?? []).length === 1);
  const format = FORMATS.find((f) => f.id === formatId) ?? FORMATS[0];

  if (role !== 'coach') return <Redirect href="/(tabs)" />;

  function pick(position: string, doubles: boolean, id: string) {
    setLineup((cur) => {
      const now = cur[position] ?? [];
      const next = now.includes(id)
        ? now.filter((x) => x !== id)
        : doubles
          ? [...now, id].slice(-2) // a third tap replaces the first pick, as on New match
          : [id];
      return { ...cur, [position]: next };
    });
  }

  async function save() {
    if (!user || !opp) return;
    setBusy(true);
    setError(null);
    const fixtureId = newMatchId();
    const startTime = clockLabel(when, 'team');
    const doublesFormat = FORMATS.find((f) => f.id === 'doubles') ?? format;
    try {
      await Promise.all([
        scheduleTeam([when], {
          type: 'team',
          types: ['team'],
          name: `vs ${opp} (${home})`,
          location: where,
          durationMin: 240,
          fixtureId,
        }),
        ...filled.map((l) => {
          const players = l.ids.map((id) => athletesById[id]);
          const f = l.doubles ? doublesFormat : format;
          return createMatch(
            newMatchId(),
            {
              names: [players.map((p) => p.playerName).join(' / '), `${opp} #${l.n}`],
              athleteId: l.doubles ? undefined : players[0].id,
              opponentSchool: opp,
              position: l.position,
              kind: l.doubles ? 'doubles' : 'singles',
              formatId: f.id,
              format: f.format,
              firstServer: 0,
              nearAtStart: 0,
              date: dayKey(when),
              fixtureId,
              startTime,
              home,
            },
            user.uid
          );
        }),
      ]);
      router.back();
    } catch {
      setError('That did not save. Check your connection and try again.');
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Stack.Screen options={{ title: 'Schedule a match' }} />

      <Card>
        <CardTitle>Opponent</CardTitle>
        <Field label="School" value={school} onChangeText={setSchool} placeholder="Westminster" autoCapitalize="words" />
        <FieldLabel>Venue</FieldLabel>
        <Segmented
          label="Venue"
          value={home}
          onChange={(v) => {
            setHome(v);
            setTypedWhere(null);
          }}
          options={[
            { value: 'home', label: 'Home' },
            { value: 'away', label: 'Away' },
            { value: 'neutral', label: 'Neutral' },
          ]}
        />
        <View style={s.gap} />
        <Field
          label="Where"
          value={where}
          onChangeText={setTypedWhere}
          placeholder={home === 'neutral' ? 'Courts and town' : HOME_COURTS}
        />
      </Card>

      <Card>
        <CardTitle>When</CardTitle>
        <FieldLabel>Day</FieldLabel>
        <DayStepper value={when} onChange={setWhen} />
        <View style={s.gap} />
        <FieldLabel>Start</FieldLabel>
        <TimeStrip value={when} onChange={setWhen} />
      </Card>

      <Card>
        <CardTitle>Lineup</CardTitle>
        <FieldLabel>Singles format</FieldLabel>
        <View style={s.wrap} accessibilityRole="radiogroup" accessibilityLabel="Singles format">
          {FORMATS.map((f) => (
            <Chip key={f.id} label={f.label} selected={f.id === formatId} onPress={() => setFormatId(f.id)} />
          ))}
        </View>
        <Text style={s.hint}>{format.hint}. Doubles lines use college doubles.</Text>
        <View style={s.gap} />
        {roster.length === 0 ? (
          <Body>Nobody is on the roster yet. The match still goes on the calendar.</Body>
        ) : (
          LINES.map((l) => {
            const on = lineup[l.position] ?? [];
            return (
              <View key={l.position} style={s.line}>
                <FieldLabel>{l.position}</FieldLabel>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={s.row}
                  accessibilityRole={l.doubles ? undefined : 'radiogroup'}
                  accessibilityLabel={l.position}
                >
                  {roster.map((a) => (
                    <Chip
                      key={a.id}
                      multi={l.doubles}
                      label={a.playerName}
                      spoken={`${a.playerName}, ${l.position}`}
                      selected={on.includes(a.id)}
                      onPress={() => pick(l.position, l.doubles, a.id)}
                    />
                  ))}
                </ScrollView>
              </View>
            );
          })
        )}
        <Text style={s.hint}>
          Each line you fill becomes a match on the Matches tab. Their player is named at the court, on the
          match page, when lineups are exchanged.
        </Text>
      </Card>

      {half.length > 0 && (
        <Text style={s.error}>
          {half.map((l) => l.position).join(', ')} {half.length === 1 ? 'needs' : 'need'} a second player, or
          none.
        </Text>
      )}
      {error ? (
        <Text style={s.error} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}

      <Button label="Schedule the match" onPress={save} busy={busy} disabled={!opp || half.length > 0} />
      <Text style={[s.hint, { textAlign: 'center' }]}>
        {opp
          ? `${filled.length} ${filled.length === 1 ? 'line' : 'lines'} filled, plus the day on everyone's calendar.`
          : 'Add the opponent school to schedule the match.'}
      </Text>
    </Screen>
  );
}

const s = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  row: { flexDirection: 'row', gap: 8, paddingBottom: 2 },
  line: { marginBottom: 12 },
  gap: { height: 14 },
  hint: { ...type.meta, lineHeight: 17, marginTop: 8 },
  error: { color: color.danger, fontSize: 13.5, lineHeight: 19, marginBottom: 12 },
});
