/**
 * npm run seed — fill the LOCAL Firebase emulators with the demo accounts and their
 * data, so the app runs end to end with no cloud project at all: a coach and two college
 * players (every athlete on the team is 18+).
 *
 * It is also how cross-device messaging is proven: sign in as a player on one client
 * and the coach on another, both pointed at this emulator, and a message sent in one
 * appears in the other through the same realtime listener the shipped app uses.
 *
 * ---------------------------------------------------------------------------
 * WHY PLAIN fetch() AND NOT firebase-admin
 * ---------------------------------------------------------------------------
 * firebase-admin is not a dependency of this project (see package.json) and pulling in
 * ~40 transitive packages to write 30 documents is not a trade worth making. The
 * `firebase` client SDK IS installed, but it goes through firestore.rules — and the
 * seed deliberately writes things the rules forbid: back-dated message timestamps
 * (the rule pins `createdAt == request.time`) and a thread the coach cannot author
 * alone. So this talks to the emulators' REST APIs with Node's built-in fetch and the
 * emulator's `Bearer owner` token, the documented rules-bypass. No new dependency, and
 * no rules to fight.
 *
 * ---------------------------------------------------------------------------
 * WHY SEEDING PRODUCTION IS IMPOSSIBLE, NOT MERELY UNLIKELY
 * ---------------------------------------------------------------------------
 * Every URL below is a literal 127.0.0.1 emulator address. There is no code path that
 * resolves *.googleapis.com, so no credential — real or stolen — can send this script's
 * writes anywhere but a loopback emulator. The guards under `refuse()` are the second
 * line: a real credential in the environment or a project id that is not a demo id
 * hard-exits before the first request, because their presence means the operator
 * believes they are somewhere they are not.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { workflowDocs } from './workflow-docs.mjs';
import { FORMATS } from '../src/tennis/score.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// --- guards ----------------------------------------------------------------

const PROJECT = process.env.FB_PROJECT ?? 'geneva-tennis-dev';
const AUTH_HOST = '127.0.0.1:9099'; // ports come from firebase/firebase.json
const FS_HOST = '127.0.0.1:8080';

// Set, never read. Anything else in this process that speaks Firebase is pinned to the
// emulator too, whatever the ambient environment says.
process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
process.env.FIRESTORE_EMULATOR_HOST = FS_HOST;

const refuse = (why) => {
  console.error(`\n  REFUSING TO SEED: ${why}\n`);
  console.error('  This script only ever writes to a local emulator. If you meant to');
  console.error('  touch a real project, that is a deploy, not a seed.\n');
  process.exit(1);
};

for (const k of [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CREDENTIALS',
  'FIREBASE_TOKEN',
  'FIREBASE_SERVICE_ACCOUNT',
]) {
  if (process.env[k]) refuse(`${k} is set — that is a real credential.`);
}

// demo-* is Firebase's own reserved "this is not a real project" prefix; the
// -dev/-demo/-test suffixes cover the ids this repo already uses.
if (!/^demo-|-(dev|demo|test)$/.test(PROJECT)) {
  refuse(`project id "${PROJECT}" does not look like a demo/emulator project.`);
}

// --- emulator REST ---------------------------------------------------------

const OWNER = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };

async function call(url, init = {}) {
  let res;
  try {
    res = await fetch(url, { ...init, headers: { ...OWNER, ...(init.headers ?? {}) } });
  } catch (e) {
    console.error(`\n  Cannot reach ${new URL(url).host} — are the emulators running?\n`);
    console.error('    npm run emulators      (needs a JDK 21+ on PATH)\n');
    console.error(`  (${e.message})\n`);
    process.exit(1);
  }
  const body = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${url}\n${body}`);
  return body ? JSON.parse(body) : {};
}

/** Proves we are talking to an emulator, not to something answering on its port. */
async function assertEmulators() {
  // .catch(): the very next thing this script does is DELETE every account and every
  // document. A squatter on 9099 that answers 200 with non-JSON is exactly the case
  // this function exists to catch, so it must reach refuse() rather than die in
  // JSON.parse with a stack trace. (call() already exits on a connection failure.)
  const auth = await call(`http://${AUTH_HOST}/`).catch(() => null);
  if (!auth || !auth.authEmulator) {
    refuse(`${AUTH_HOST} answered, but it is not the Auth emulator.`);
  }
  const fs = await fetch(`http://${FS_HOST}/`).catch(() => null);
  if (!fs || !fs.ok) refuse(`${FS_HOST} is not answering — start the Firestore emulator.`);
}

// Firestore's REST API wants typed values. Small enough to hand-roll; the alternative
// is dragging in an SDK for a type tag.
const val = (v) =>
  v === null
    ? { nullValue: null }
    : v instanceof Date
      ? { timestampValue: v.toISOString() }
      : typeof v === 'string'
        ? { stringValue: v }
        : typeof v === 'boolean'
          ? { booleanValue: v }
          : typeof v === 'number'
            ? Number.isInteger(v)
              ? { integerValue: String(v) }
              : { doubleValue: v }
            : Array.isArray(v)
              ? { arrayValue: { values: v.map(val) } }
              : { mapValue: { fields: fields(v) } };

const fields = (o) =>
  Object.fromEntries(
    Object.entries(o)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, val(v)])
  );

// The REST *URL* and the resource *name* Firestore wants inside a write are not the
// same string: `update.name` is a bare `projects/.../documents/...` path, and passing
// the URL there comes back as an opaque `lacks "projects" at index 0`.
const DOC_PATH = `projects/${PROJECT}/databases/(default)/documents`;
const DOCS = `http://${FS_HOST}/v1/${DOC_PATH}`;
const CLEAR_DB = `http://${FS_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;

/** One commit for the whole seed: it either all lands or none of it does. */
const commit = (docs) =>
  call(`${DOCS}:commit`, {
    method: 'POST',
    body: JSON.stringify({
      writes: docs.map(([path, data]) => ({
        update: { name: `${DOC_PATH}/${path}`, fields: fields(data) },
      })),
    }),
  });

// --- the demo cast ---------------------------------------------------------

// Fixed uids so they survive a reseed: any already-signed-in client keeps pointing at the
// same people, and the coach document below is keyed by the coach's uid.
const COACH = 'coach_demo_uid';
const PLAYER = 'player_demo_uid'; //   Jordan's login
const PLAYER2 = 'player2_demo_uid'; // Riley's login
const JORDAN = 'athlete_jordan'; //    their athlete records
const RILEY = 'athlete_riley';
const T_JORDAN = 'thread_coach_jordan';
const T_RILEY = 'thread_coach_riley';

// [athlete id, thread id, uid, address, name, age]. Every athlete on the team is 18+.
const PLAYERS = [
  [JORDAN, T_JORDAN, PLAYER, 'player@genevatennis.test', 'Jordan Pierce', 19],
  [RILEY, T_RILEY, PLAYER2, 'player2@genevatennis.test', 'Riley Chen', 20],
];

// The team's coach code, for THIS emulator only. Its SHA-256 names the coachKeys document
// and what the rules compare a claim against. A real project sets its own, long and random,
// with `npm run set-coach-code`.
const COACH_CODE = 'GENEVA-DEMO';

// Demo password on a local emulator that listens on loopback only. It is not a secret,
// it is a label — nothing shaped like this ever reaches a real project.
const PASSWORD = 'geneva123';

const USERS = [
  { localId: COACH, email: 'coach@genevatennis.test', displayName: 'Coach Morgan' },
  { localId: PLAYER, email: 'player@genevatennis.test', displayName: 'Jordan Pierce' },
  { localId: PLAYER2, email: 'player2@genevatennis.test', displayName: 'Riley Chen' },
];

const now = new Date();
const daysAgo = (d, h = 9, m = 0) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() - d, h, m);

/**
 * Seed conversation, in the voice of the demo copy. Both players are 18+ and their
 * consent is already on, which is what the app writes for them at first sign-in, so
 * each answers the coach straight away.
 */
const MESSAGES = [
  [T_JORDAN, 'm01', COACH, 'Jordan, welcome to Geneva Tennis. This is where I will send the week: practice times, lineups and the film from the weekend.', daysAgo(6, 17, 12)],
  [T_JORDAN, 'm02', PLAYER, 'Thanks coach. Anything I should bring Thursday?', daysAgo(6, 18, 40)],
  [T_JORDAN, 'm03', COACH, 'Two rackets and water. Court 3 at 4pm, and we are on serve plus one.', daysAgo(6, 19, 2)],
  [T_JORDAN, 'm04', PLAYER, 'Got it. See you there.', daysAgo(5, 7, 55)],

  [T_RILEY, 'm01', COACH, 'Riley, welcome to Geneva Tennis. Saw the film from Saturday: your first step off the return is quicker. That is the work showing up.', daysAgo(4, 8, 41)],
  [T_RILEY, 'm02', PLAYER2, 'Thanks coach. It finally feels automatic.', daysAgo(4, 12, 5)],
  [T_RILEY, 'm03', COACH, 'I put the 4-week serve and return block in the Locker. Start with week one.', daysAgo(2, 19, 3)],
  [T_RILEY, 'm04', PLAYER2, 'On it. Where are the Thursday sessions?', daysAgo(1, 7, 55)],
  [T_RILEY, 'm05', COACH, 'The Geneva College tennis courts, 4pm. Bring water and a spare grip.', daysAgo(1, 8, 30)],
];
const MESSAGE_COUNTS = { [T_JORDAN]: 4, [T_RILEY]: 5 };

const COURTS = 'Geneva College tennis courts';

/** Thirteen sessions spread across the CURRENT month, one canceled. */
const SESSIONS = [
  ['skills', 'Technique: Forehand Depth', COURTS, 16, 0, '4:00 PM'],
  ['shoot', 'Serve + 1 Patterns', COURTS, 16, 0, '4:00 PM'],
  ['team', 'Match Play: Doubles Lineups', COURTS, 18, 30, '6:30 PM'],
  ['rest', 'Rest Day', 'Home', 9, 0, ''],
  ['handle', 'Footwork: Split Step and Recover', COURTS, 16, 0, '4:00 PM'],
  ['shoot', 'Return of Serve Block', COURTS, 16, 0, '4:00 PM'],
  ['rest', 'Film Review with Coach', 'Video call', 9, 0, ''],
  ['skills', 'Technique: Backhand Slice', COURTS, 16, 0, '4:00 PM'],
  ['team', 'Match Play: Singles Ladder', COURTS, 18, 30, '6:30 PM'],
  ['cond', 'Conditioning: Court Sprints', 'Fieldhouse', 15, 0, '3:00 PM'],
  ['skills', 'Technique: Volleys at the Net', COURTS, 16, 0, '4:00 PM'],
  ['rest', 'Rest Day', 'Home', 9, 0, ''],
  ['team', 'Match Play: Practice Match', COURTS, 18, 30, '6:30 PM'],
];
const CANCELED = 8; // courts flooded — renders struck through with the word "Canceled"

/** Three more, on Riley's calendar, so a second player's view has something to show. */
const RILEY_SESSIONS = [
  ['skills', 'Technique: Serve Toss', COURTS, 16, 0, '4:00 PM'],
  ['handle', 'Footwork: Ladder Drills', COURTS, 16, 0, '4:00 PM'],
  ['shoot', 'Return of Serve Block', COURTS, 16, 0, '4:00 PM'],
];

const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

const eventsFor = (athleteId, prefix, sessions) =>
  sessions.map(([type, name, location, h, m, timeLabel], i) => {
    // Even spread, so this is valid in February and in a 31-day month alike.
    const day = Math.max(1, Math.round(((i + 1) * daysInMonth) / (sessions.length + 1)));
    return [
      `events/${prefix}_${String(i + 1).padStart(2, '0')}`,
      {
        athleteId,
        type,
        name,
        location,
        startsAt: new Date(now.getFullYear(), now.getMonth(), day, h, m),
        timeLabel,
        ...(prefix === 'ev' && i === CANCELED ? { canceled: true } : {}),
      },
    ];
  });

/** The next weekday (0 is Sunday) strictly after today, as src/schedule.ts comingWeekday. */
const coming = (dow, h, m) => {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
  d.setDate(d.getDate() + ((dow - d.getDay() + 7) % 7 || 7));
  return d;
};

// Team events, the shape scheduleTeam in src/data.ts writes: no athlete on them, and every
// roster member reads them. A practice plan, Mon-Thu 3:30 PM for three weeks, one series.
const monday = coming(1, 15, 30);
const PRACTICES = [0, 1, 2].flatMap((w) =>
  [0, 1, 2, 3].map((k) => {
    const d = new Date(monday);
    d.setDate(d.getDate() + w * 7 + k);
    return d;
  })
);
const teamEvents = PRACTICES.map((d, i) => [
  `events/practice_${String(i + 1).padStart(2, '0')}`,
  {
    audience: 'team',
    type: 'skills',
    types: ['skills', 'team'],
    name: 'Team practice',
    location: COURTS,
    startsAt: d,
    timeLabel: '3:30 PM',
    durationMin: 120,
    kind: 'coached',
    seriesId: 'series_practice_demo',
  },
]);

// A home fixture on the coming Saturday: the team's calendar day, and the two singles lines
// the coach filled, as app/match/schedule.tsx writes them through createMatch.
const SATURDAY = coming(6, 13, 0);
const FIXTURE = 'fixture_westminster';
const SAT_KEY = `${SATURDAY.getFullYear()}-${String(SATURDAY.getMonth() + 1).padStart(2, '0')}-${String(SATURDAY.getDate()).padStart(2, '0')}`;
const college = FORMATS.find((f) => f.id === 'college');
teamEvents.push([
  `events/${FIXTURE}`,
  {
    audience: 'team',
    type: 'team',
    types: ['team'],
    name: 'vs Westminster (home)',
    location: COURTS,
    startsAt: SATURDAY,
    timeLabel: '1:00 PM',
    durationMin: 240,
    fixtureId: FIXTURE,
  },
]);
const matches = [
  [1, JORDAN, 'Jordan Pierce'],
  [2, RILEY, 'Riley Chen'],
].map(([n, athleteId, name]) => [
  `matches/${FIXTURE}_s${n}`,
  {
    title: 'Geneva vs Westminster',
    date: SAT_KEY,
    kind: 'singles',
    position: `#${n} Singles`,
    names: [name, `Westminster #${n}`],
    athleteId,
    opponentSchool: 'Westminster',
    formatId: college.id,
    format: college.format,
    firstServer: 0,
    nearAtStart: 0,
    status: 'live',
    scoreLine: '',
    pointCount: 0,
    createdBy: COACH,
    createdAt: daysAgo(1),
    updatedAt: daysAgo(1),
    fixtureId: FIXTURE,
    startTime: '1:00 PM',
    home: 'home',
  },
]);

const events = [
  ...eventsFor(JORDAN, 'ev', SESSIONS),
  ...eventsFor(RILEY, 'evr', RILEY_SESSIONS),
  ...teamEvents,
];

// --- run -------------------------------------------------------------------

console.log(`\nGeneva Tennis — seeding emulator project "${PROJECT}"`);
await assertEmulators();

// Wipe first, so a reseed is a reseed and not a merge on top of yesterday's demo.
await call(`http://${AUTH_HOST}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
await call(CLEAR_DB, { method: 'DELETE' });
console.log('  cleared  auth users and firestore documents');

for (const u of USERS) {
  await call(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts`, {
    method: 'POST',
    body: JSON.stringify({ ...u, password: PASSWORD, emailVerified: true }),
  });
}
console.log(`  created  ${USERS.length} auth users with fixed uids`);

const CODE_SHA256 = createHash('sha256').update(COACH_CODE, 'utf8').digest('hex');

await commit([
  // The coach role is a document the rules check with exists(). Written here the way the
  // claim flow would write it, so the demo coach can sign straight in.
  [`coaches/${COACH}`, { name: 'Coach Morgan', email: 'coach@genevatennis.test', createdAt: daysAgo(10) }],
  // The lowercase SHA-256 of the coach code, which the rules compare a claim against. Sign
  // up a new account in the app and claim coach access with GENEVA-DEMO to try the flow.
  // The key the app's claim must name: a document called by the code's digest.
  [`coachKeys/${CODE_SHA256}`, { createdAt: 1 }],
  ...PLAYERS.flatMap(([aid, tid, uid, email, name, age]) => [
    [
      `athletes/${aid}`,
      {
        // The shape inviteAthlete writes: the player named in both slots, both claimed by
        // the same uid (a VERIFIED account at that address claims each empty slot; these
        // are pre-claimed so the demo signs straight in). Consent is already on, which is
        // what the app writes on the player's behalf the first time they sign in.
        guardianUid: uid,
        playerUid: uid,
        guardianEmail: email,
        playerEmail: email,
        playerName: name,
        guardianName: name,
        adult: true,
        age,
        joinedAt: daysAgo(8),
        consentGrantedAt: daysAgo(8, 10),
      },
    ],
    [
      `threads/${tid}`,
      {
        athleteId: aid,
        participants: [COACH, uid],
        // The rules want the guardian slot among the readers; it is the player's own uid,
        // so it is listed once.
        readers: [COACH, uid],
        kind: 'coach-player',
        title: `Coach Morgan ↔ ${name.split(' ')[0]}`,
      },
    ],
  ]),
  ...MESSAGES.map(([tid, mid, senderUid, text, createdAt]) => [
    `threads/${tid}/messages/${mid}`,
    { senderUid, text, createdAt },
  ]),
  ...events,
  ...matches,
  ...workflowDocs().map((w) => [
    `workflows/${w.id}`,
    {
      name: w.name,
      html: w.html,
      publishedBy: 'Coach Morgan',
      publishedAt: daysAgo(5, 11, 0),
      sizeBytes: w.sizeBytes,
      // Decides whether a save overwrites or files a new submission. A weekly match
      // evaluation and a quarterly report each need their own document or they destroy
      // the previous one.
      cadence: w.cadence,
    },
  ]),
]);
console.log(
  `  wrote    1 coach, ${PLAYERS.length} athletes, ${PLAYERS.length} threads, ${MESSAGES.length} messages, ${events.length} events ` +
    `(${PRACTICES.length} team practices, 1 fixture), ${matches.length} matches, ${workflowDocs().length} workflows`
);

// --- read back -------------------------------------------------------------
// A seed that prints "done" without looking is how you demo an empty app.

const count = async (path) => ((await call(`${DOCS}/${path}?pageSize=100`)).documents ?? []).length;

let ok = true;
const fail = (msg) => {
  ok = false;
  console.error(`  FAIL     ${msg}`);
};

for (const [path, want] of [
  ['coaches', 1],
  ['athletes', PLAYERS.length],
  ['threads', PLAYERS.length],
  ...Object.entries(MESSAGE_COUNTS).map(([tid, n]) => [`threads/${tid}/messages`, n]),
  ['events', events.length],
  ['matches', matches.length],
  ['workflows', workflowDocs().length],
]) {
  const got = await count(path);
  if (got !== want) fail(`${path}: expected ${want} docs, read back ${got}`);
}
for (const [aid] of PLAYERS) {
  const f = (await call(`${DOCS}/athletes/${aid}`)).fields;
  if (!('consentGrantedAt' in f)) fail(`${aid} has no consent on record`);
  if (!f.guardianUid?.stringValue || f.guardianUid.stringValue !== f.playerUid?.stringValue) {
    fail(`${aid} does not hold one uid in both slots`);
  }
}
// Team events name no athlete and say audience 'team', or no player's calendar shows them.
const listed = (await call(`${DOCS}/events?pageSize=100`)).documents ?? [];
const team = listed.filter((d) => d.fields?.audience?.stringValue === 'team');
if (team.length !== teamEvents.length) fail(`expected ${teamEvents.length} team events, read back ${team.length}`);
if (team.some((d) => 'athleteId' in d.fields)) fail('a team event carries an athleteId');
if (team.filter((d) => d.fields.fixtureId?.stringValue === FIXTURE).length !== 1) fail('the fixture event is missing');
const keyDoc = await call(`${DOCS}/coachKeys/${CODE_SHA256}`);
if (!keyDoc?.name) fail('coachKeys/<digest of the demo code> was not written');

// Every workflow must carry a cadence. Without one the app treats it as 'once', so a
// weekly match evaluation would overwrite last week's instead of filing a new one — the
// exact data loss the submission work exists to prevent, and silent if unchecked.
const published = (await call(`${DOCS}/workflows?pageSize=100`)).documents ?? [];
for (const d of published) {
  const id = d.name.split('/').pop();
  const cadence = d.fields?.cadence?.stringValue;
  if (!cadence) fail(`workflow ${id} has no cadence`);
  else if (!['once', 'daily', 'weekly', 'quarterly'].includes(cadence))
    fail(`workflow ${id} has an unknown cadence "${cadence}"`);
}
console.log(
  `  cadences ${published
    .map((d) => `${d.name.split('/').pop()}:${d.fields?.cadence?.stringValue ?? '??'}`)
    .sort()
    .join('  ')}`
);
if (!ok) process.exit(1);
console.log(
  '  verified coach + code, both players 18+ in both slots with consent on, ' +
    `${PRACTICES.length} team practices + 1 fixture with ${matches.length} lines, counts match`
);

// --- point the app at all this ---------------------------------------------
// Expo loads .env.local itself, so the next command below is one line and not three
// PowerShell $env: assignments the operator has to get right.
//
// The project id line is not optional. Expo loads .env too, and a real .env names the real
// project; the emulator serves whatever project id a client asks for, so without this the
// app reads an empty namespace inside this same emulator and the seeded coach lands on
// "Nearly there" with nothing on screen naming why.

const MARK = '# written by npm run seed';
const ENV = join(ROOT, '.env.local');
const envBody =
  `${MARK} — local emulator demo. Delete this file to point the app at a real project.\n` +
  `EXPO_PUBLIC_USE_EMULATOR=1\n` +
  `EXPO_PUBLIC_FIREBASE_PROJECT_ID=${PROJECT}\n`;
// Never clobber an .env.local somebody else wrote; it may hold a real project's config.
const envIsOurs = !existsSync(ENV) || readFileSync(ENV, 'utf8').startsWith(MARK);
if (envIsOurs) writeFileSync(ENV, envBody, 'utf8');

// That guard watches .env.local and misses the case that actually bites: a real .env
// exists, and the .env.local just written SHADOWS it, because Expo loads .env.local
// first. The app then points at an emulator that stops when this script does, and the
// only symptom is a connection failure that names nothing. Say so, loudly.
const REAL_ENV = join(ROOT, '.env');
const realProject = existsSync(REAL_ENV)
  ? (readFileSync(REAL_ENV, 'utf8').match(/^EXPO_PUBLIC_FIREBASE_PROJECT_ID=(.+)$/m)?.[1] ?? '').trim()
  : '';
const shadowed = envIsOurs && realProject;

const L = (s = '') => console.log(s);
L('\n' + '-'.repeat(72));
L(`  SIGN IN — same password for all ${USERS.length}`);
L();
for (const u of USERS) L(`    ${u.email.padEnd(28)} ${PASSWORD}   ${u.displayName}`);
L();
if (shadowed) {
  L();
  L('  ' + '!'.repeat(68));
  L(`  THE APP NOW POINTS AT THE EMULATOR, NOT ${realProject}.`);
  L('  .env.local shadows .env, and it outlives this emulator. When the emulator');
  L('  stops, the app fails to connect and nothing on screen says why.');
  L();
  L('      npm run use-cloud     <- switch back when you are done demoing');
  L('  ' + '!'.repeat(68));
}
L();
L('  COACHES: a coach is whoever has a /coaches/{uid} document. The seed wrote one for');
L('  coach@genevatennis.test. To try the claim flow, sign up a new account, confirm it,');
L(`  and claim coach access on the "Nearly there" screen with the code ${COACH_CODE}.`);
L('  A real project sets its own code:  npm run set-coach-code -- "<a long random code>"');
if (!envIsOurs) {
  L();
  L('  .env.local exists and is not mine — left alone. Add these lines:');
  L('    EXPO_PUBLIC_USE_EMULATOR=1');
  L(`    EXPO_PUBLIC_FIREBASE_PROJECT_ID=${PROJECT}`);
}
L();
L('  NEXT (leave the emulators running in their own window):');
L('    ...but `npm run test:rules` starts its OWN firestore emulator on 8080, so');
L('    stop this one first or it fails with a bare "port taken".');
L();
L('    npm run web');
L();
L('  For the cross-device proof, open it twice: sign in as a player in one window');
L('  and the coach in the other. Both hit this one emulator, so a message sent in');
L('  either shows up in the other with no refresh.');
L('-'.repeat(72) + '\n');
