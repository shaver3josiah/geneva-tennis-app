import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { Redirect, Stack, useRouter } from 'expo-router';
import { useSession } from '../src/session';
import { createThreadsFor, inviteAthlete, subscribeThreads } from '../src/data';
import type { Athlete, Thread } from '../src/types';
import { Banner, Body, Button, Card, CardTitle, Eyebrow, GhostButton, Screen, Tag } from '../src/ui';
import { color, radius, semantic, type, squircle } from '../src/theme';

/**
 * The coach's roster: invite a player, watch them sign up, open their thread.
 *
 * All of this used to be hand-entry in the Firebase console — including a `readers`
 * array the rules reject if you get it wrong. Typing that by hand for every player was
 * the single most error-prone step in the whole setup.
 *
 * Every player is 18+ and is invited on their own address, which fills both slots on
 * the record (see inviteAthlete in src/data.ts).
 */
export default function Roster() {
  const { role, user, athletesById, coaches } = useSession();
  const [threads, setThreads] = useState<Thread[]>([]);

  useEffect(() => {
    if (!user) return;
    return subscribeThreads(user.uid, setThreads);
  }, [user?.uid]);

  const threadedAthleteIds = useMemo(
    () => new Set(threads.map((t) => t.athleteId)),
    [threads]
  );

  if (role !== 'coach') return <Redirect href="/(tabs)" />;

  const athletes = Object.values(athletesById);
  // Every coach goes on a thread so each can post in it. The signed-in coach is always
  // there even if the coaches listener has not answered yet.
  const coachUids = Array.from(new Set([user?.uid ?? '', ...coaches.map((c) => c.id)].filter(Boolean)));

  return (
    <Screen>
      <Stack.Screen options={{ title: 'Roster' }} />

      <Banner tone="ok" title="How this works">
        Invite a player by email. They create their own account with that address, confirm it, and
        the app connects them automatically. Open their thread once they have.
      </Banner>

      <Eyebrow>Players</Eyebrow>
      {athletes.length === 0 ? (
        <Body>Nobody yet. Invite your first player below.</Body>
      ) : (
        athletes.map((a) => (
          <AthleteCard
            key={a.id}
            athlete={a}
            hasThreads={threadedAthleteIds.has(a.id)}
            coachUids={coachUids}
          />
        ))
      )}

      <Eyebrow style={{ marginTop: 22 }}>Invite a player</Eyebrow>
      <InviteForm />
    </Screen>
  );
}

function AthleteCard({
  athlete,
  hasThreads,
  coachUids,
}: {
  athlete: Athlete;
  hasThreads: boolean;
  coachUids: string[];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  // One person in two slots, so the thread waits for both: opening it half claimed would
  // write a thread nobody can be put on.
  const ready = Boolean(athlete.guardianUid && athlete.playerUid);

  async function open() {
    setBusy(true);
    setError(null);
    try {
      await createThreadsFor(athlete, coachUids);
    } catch {
      setError('Could not open the thread. Check the rules are deployed, then try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <View style={s.head}>
        <Text style={s.name}>
          {athlete.playerName}
          {athlete.age ? ` · ${athlete.age}` : ''}
        </Text>
        <Tag tone={ready ? 'mon' : 'ro'}>{ready ? 'Signed up' : 'Invited'}</Tag>
      </View>
      <Text style={type.meta}>{athlete.playerEmail}</Text>

      <View style={s.foot}>
        {hasThreads ? (
          <View style={s.footRow}>
            <Text style={s.ok}>Thread open</Text>
            <GhostButton
              label="Schedule"
              icon="calendar-outline"
              onPress={() =>
                router.push({ pathname: '/athlete', params: { athleteId: athlete.id } })
              }
            />
          </View>
        ) : ready ? (
          <Button label={busy ? 'Opening…' : 'Open thread'} onPress={open} busy={busy} />
        ) : (
          <Text style={s.waiting}>
            Waiting for {athlete.playerName.split(' ')[0]} to sign up. A thread needs a real
            account to point at.
          </Text>
        )}
      </View>
      {error ? <Text style={s.error}>{error}</Text> : null}
    </Card>
  );
}

function InviteForm() {
  const [playerName, setPlayerName] = useState('');
  const [playerEmail, setPlayerEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const ready = !!playerName.trim() && !!playerEmail.trim();

  async function submit() {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await inviteAthlete({ playerName, playerEmail });
      setDone(`${playerName.trim()} added. Tell them to sign up with ${playerEmail.trim().toLowerCase()}.`);
      setPlayerName('');
      setPlayerEmail('');
    } catch {
      setError('Could not add them. Check the rules are deployed, then try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardTitle>New player</CardTitle>

      <Field label="Player's name" value={playerName} onChange={setPlayerName} placeholder="Jordan Ellis" />
      <Field
        label="Player's email"
        value={playerEmail}
        onChange={setPlayerEmail}
        placeholder="jordan@example.com"
        keyboardType="email-address"
      />
      <Text style={s.hint}>
        This is the address the player signs up with. A different address creates an account that
        matches nothing, so use the one they actually gave you.
      </Text>

      {error ? <Text style={s.error}>{error}</Text> : null}
      {done ? (
        <Text style={s.ok} accessibilityLiveRegion="polite">
          {done}
        </Text>
      ) : null}

      <View style={{ height: 14 }} />
      <Button label="Add player" onPress={submit} busy={busy} disabled={!ready} />
    </Card>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  keyboardType,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  keyboardType?: 'email-address';
}) {
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={s.label}>{label}</Text>
      <TextInput
        style={s.input}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={color.textFaint}
        accessibilityLabel={label}
        autoCapitalize={keyboardType === 'email-address' ? 'none' : 'words'}
        autoCorrect={false}
        keyboardType={keyboardType}
      />
    </View>
  );
}

const s = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 2 },
  name: { flex: 1, fontSize: 16, fontWeight: '800', color: color.chalk },
  footRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  foot: { marginTop: 12 },
  waiting: { ...type.meta, lineHeight: 17 },
  ok: { color: color.win, fontSize: 13.5, fontWeight: '700', marginTop: 10 },
  error: { color: color.danger, fontSize: 13, marginTop: 10, lineHeight: 18 },
  hint: { ...type.meta, marginTop: 4, lineHeight: 17 },
  label: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    color: color.textFaint,
    marginBottom: 5,
  },
  input: {
    backgroundColor: semantic.surfaceInput,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    borderRadius: radius.input,
    ...squircle,
    color: color.chalk,
    fontSize: 15,
    minHeight: 44,
    paddingHorizontal: 12,
  },
});
