# Match data: the contract between the tracker, the app and the spreadsheet

`src/tennis/index.d.ts` is the authoritative type file. This page is the prose around it:
where each piece lives, and the messages that move a point from the fence-mounted phone
to the coach's spreadsheet.

## Pieces

| Piece | Where | Runs in |
|---|---|---|
| Scoring, stats, trends, xlsx/csv writer, sheet layout | `src/tennis/*.js` (plain ES modules, no deps) | Hermes (app), any browser (inlined into the tracker), node (tests) |
| Match tracker (camera, pose, ball, physics, charting UI) | `tracker/*.js` + `tracker/shell.html`, built by `scripts/build-tracker.mjs` into `scripts/worksheets/match-tracker.html` | WebView in the app; also a standalone page/demo |
| Match screens, Firestore sync, export, email | `app/(tabs)/matches.tsx`, `app/match/*`, `src/matches.ts` | the app |
| Google Sheets connector | `sheets-connector/Code.gs` (Apps Script, pasted once by the coach) | the coach's Google account |

## Firestore

```
matches/{matchId}
  title, date ('YYYY-MM-DD'), kind ('singles' | 'doubles'), position (e.g. '#1 Singles')
  names: [ours, theirs]            // display names, index = PlayerIdx
  athleteId?: string               // our player's roster record, when charted for one
  opponentSchool?: string
  formatId, format: MatchFormat
  firstServer: 0 | 1, nearAtStart: 0 | 1
  status: 'live' | 'final'
  scoreLine: '6-4 3-2 30-15'       // denormalised for the list
  pointCount: number
  summary: { ... }                 // a small subset of MatchStats for the list rows
  sheetUrl?: string, sheetId?: string   // the linked Google Sheet
  createdBy: uid, createdAt, updatedAt, lastSyncAt
matches/{matchId}/points/{nnnn}    // PointRecord, id = n zero-padded to 4 ('0007')
matches/{matchId}/clips/{clipId}   // a trend's body-shape animation, as pose keyframes (no video)
  alertId, title, who, fps, frames: string (compact JSON), createdAt, createdBy
team/settings                      // coach-written, member-read
  sheetsUrl?: string, sheetsToken?: string, coachEmail?: string
```

Read: the coach and any roster member. Write points/matches: the coach and roster members
(the student charting the match is a member). Delete: the coach, or whoever created it.

## Sync cadence

The tracker batches. It posts a `gt:points` message **every 3 points and at the end of every
game, whichever comes first**, plus once on "End match". The host writes the batch in one
Firestore `writeBatch` and, when the team has a Google Sheets connector, pushes the same rows
to it. So the coach's spreadsheet is never more than 3 points (or one game) behind.

## Bridge messages (tracker page ⇄ app)

App → page, injected after load:

```js
window.__gtInit({
  mode: 'app',
  matchId, title, names: ['Ours', 'Theirs'], format, formatId,
  firstServer: 0, nearAtStart: 0,
  points: [/* PointRecord[] already saved, to resume */],
  syncEvery: 3,
})
```

Page → app, `window.ReactNativeWebView.postMessage(JSON.stringify(msg))`:

| `type` | Payload | Host does |
|---|---|---|
| `gt:ready` | — | inject `__gtInit` |
| `gt:points` | `{ points: PointRecord[], removed: number[], scoreLine, final: boolean, summary }` | batch-write points, delete `removed`, update match doc, push to Sheets |
| `gt:alert` | `{ alert: TrendAlert }` | store on the match (`alerts` array, capped at 60) |
| `gt:clip` | `{ clip: { id, alertId, title, who, fps, frames } }` | write `clips/{id}` (frames capped at 180 KB) |
| `gt:file` | `{ name, mime, base64 }` | write to cache, open the share sheet |
| `gt:email` | `{ subject, body, name?, mime?, base64? }` | open the mail composer with the attachment |
| `gt:close` | — | navigate back |

In a plain browser (no `ReactNativeWebView`) the page does all of this itself: it keeps the
match in `localStorage`, downloads files with a Blob link, opens `mailto:` for email, and
posts to the Google Sheets connector URL directly.

## Google Sheets connector protocol

`POST <web app URL>` with `Content-Type: text/plain;charset=utf-8` (no CORS preflight) and a
JSON body. Every request carries the `token` the coach set in the script.

| action | body | returns |
|---|---|---|
| `ping` | `{}` | `{ ok: true, owner }` |
| `createMatch` | `{ match: { id, title, date, names } }` | `{ ok: true, sheetId, url }` — a NEW spreadsheet in the coach's Drive, formatted |
| `pushPoints` | `{ match: { id, title, sheetId }, header: [...], rows: [[...]], summary: [[...]] }` | `{ ok: true, written, url }` — rows are upserted by point number |

## How a point is decided

The camera sees hits and bounces. The score comes from three layers, each in `src/tennis/` and
shared by the tracker page and the tests:

1. **Camera scoring** (`umpire.js`) turns hits and bounces into points by the Rules of Tennis. A point
   starts with an overhead contact from behind a baseline after a lull, or with a ball landing
   in a service box after a lull, if the contact itself was missed. It ends when a ball bounces
   twice, lands out, dies in the net, or nothing happens for a while. It reports **evidence**,
   never a score. That evidence is which end served, from which half, how the last ball landed
   (margin from the line and the camera's error at that distance), and how likely an ace or a
   double fault is. It sees ends, not names.
2. **Reconciler** (`reconcile.js`) decodes the score the players are playing. Tennis scoring is a
   state machine, so this is a hidden Markov model. Viterbi gives the single most likely history
   (the scoreboard), and forward-backward gives each point's posterior (`conf`). It uses the same
   method as Kolonias, Christmas and Kittler, *Tracking the evolution of a tennis match using
   HMMs* (2004), here applied to one fence camera. Missed points and phantom points (lets,
   warm-up balls) are insertion and deletion edges. The anchors are the players' own conduct:
   - who serves and from which half (deuce or ad gives the parity of points in the game);
   - who is at the camera end (shirt colour, `PlayerReId`);
   - a change of ends;
   - how long they paused (90 s at a changeover, 120 s at a set break).
3. **The players' call stands.** The camera's line read is evidence about who won the point, never
   a ruling. When the decoded score says the players called a ball the other way from a
   confident camera read, the point is noted ("Players' call stands. The camera read this ball
   in by about 18 cm.") and the note goes to the sheet's Note column.

**When the score changes.** Each new point is decided at once against the history already shown.
The history is only revisited at an **anchor**, a moment the players' conduct pins the score:
- the players change ends;
- the serve moves to the other end (a new game);
- a changeover-length pause.

That is when a questionable call is resolved and earlier points are readjusted, with a toast that
says which and why. A shown call is kept unless evidence moves it.

**A person is never overruled.** A point entered on the pad, confirmed or fixed is a hard
constraint. If confirmed points cannot all be true under the rules (a mis-tap, the wrong format),
the reconciler says so and changes none of them.

**Hands-free off** (the default for the camera): the calls the reconciler is sure of save
themselves, and only the doubtful ones (posterior under 0.9) wait for Confirm. **Hands-free on**:
everything saves, and the doubtful ones carry their confidence in the sheet.

Records: `conf` is the posterior (absent on points a person decided). `src: 'inferred'` with
`outcome: 'unseen'` is a point the camera missed that the rules say was played. It counts toward
points won, never toward serve or rally statistics.

## Measuring accuracy

`npm run test:reconcile` runs two benches, and `node scripts/check-reconcile.mjs --report` prints
the full table. The figures below are what the benches measure today.

| Bench | What it isolates | Result |
|---|---|---|
| Evidence: camera, rules, pauses | the reconciler, given stated camera error rates | 94.2% of all points (camera alone 88.6%); the 80% it is sure of are 99.5% right; final score right in 26 of 30 matches |
| Evidence: plus the server's spoken score | what the strongest anchor adds | 97.4% of all points; the 90% it is sure of are 99.6% right |
| Tracker: physics simulation, through camera scoring, 3% of hits and 4% of bounces dropped | the whole logic chain | scoreboard right after 95.6% of games (65.5% for the raw calls); 94.3% of points as the app shows them; the 89% it is sure of are 99.1% right |

What gets to 99% is not a better line read. Nothing a ball camera sees says who won a game, so
the decisive anchors are the server's spoken score (ITA rules require it before every point;
recognising it on the phone is the next step and needs an on-device speech module) and a person
answering the few points the reconciler flags.

Neither bench measures pixels. To measure the real camera, chart a match by hand on one phone
while the tracker runs on the fence. Then compare the two point logs point by point (the `n`
column) and game by game (`scoreBefore`). Report three figures: points right, points flagged,
and games right.
