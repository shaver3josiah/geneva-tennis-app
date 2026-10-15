# Geneva Tennis: design rules

The tokens are in `src/theme.ts` and the shared components in `src/ui.tsx`. This page covers
what the tokens cannot enforce. `npm run contrast` still decides every colour pairing.

## The four rules

1. **Continuous corners.** Spread `...squircle` next to every `borderRadius` on a rectangle,
   pill or card. It gives Apple's continuous curve on iOS; Android and web ignore it. Never
   put it on a circle (avatar, dot, knob).
2. **One motion language** (`motion` in theme, `EASE_OUT` in ui). These are Reanimated 4 CSS
   transitions and keyframes written as style, so they need no shared values.
   - Press: the surface sinks to 0.975 in 90 ms and lifts back over 320 ms. Use `PressCard`
     for a tappable card. Don't build your own Pressable with a background swap.
   - Arrival: pass `index` to `PressCard` or `Card` only when a list has just loaded. The
     stagger is 40 ms and stops after 6 cards.
   - State: switches slide, the segmented thumb slides, a live score flashes ball-yellow
     when it syncs. Nothing bounces.
   - Reduced motion removes all of this. It does not make it shorter.
3. **Type roles.** Use `type.display` and `type.title` for headings (tracked tight).
   `type.eyebrow` is for grouped-list section headers only: 12pt, caps, 0.6 tracking. Card
   titles are sentence-case headings. Button labels stay in sentence case as written.
4. **One filled gold button per screen**, for the thing the screen is for. Everything else
   uses `GhostButton`.

## Slop checklist (50 checks, October 2026 pass)

These come from the anti-slop pattern library (`mengto/skills`, no-ai-design-slop) and
were checked against the rendered app at 375pt and 390pt.

Key: **F** fixed in this pass · **C** checked, already clean · **K** kept on purpose

| # | Check | | Where / why |
|---|---|---|---|
| 1 | Surfaces that ignore the system | C | Every screen draws from one token set |
| 2 | Values outside the system | F | Radii are one continuous family; motion now has tokens |
| 3 | No single dominant action | F | Sign out was the only gold button on You and on Nearly there; it is now a ghost button |
| 4 | Clipped text | F | Tab labels showed "Messag…" and "Worko…" at 375pt; match tabs showed "Summ…" |
| 5 | Related items far apart, unrelated items crowded | C | |
| 6 | Same phrase on every row | F | "Geneva vs Westminster" moved from each line into the group header |
| 7 | Content touching the screen edge | C | 16pt gutters |
| 8 | Sticky layers covering content | C | |
| 9 | Everything in a card | C | Cards are only for tappable rows and grouped settings |
| 10 | Cards nested in cards | C | |
| 11 | The same icon tile on every row | F | Removed the Locker "HTML" tiles and submission check tiles |
| 12 | Corner radii that drift | F | All continuous; the segmented thumb is concentric (14 outside, 10 inside) |
| 13 | Border and shadow both drawing one edge | C | No shadows on the dark ground |
| 14 | Pills for content that isn't status | F | An outlined "Final" on every finished match is now a plain word |
| 15 | Stacked rings and borders | C | |
| 16 | Borders that make up for weak hierarchy | K | The 3:1 outline on anything pressable is the repo's outdoor-glare rule, checked by `npm run contrast` |
| 17 | Tracked caps everywhere | F | Tracking of 1.4–1.6 is now 0.6; 11 copied label styles now share one role |
| 18 | Extreme letter spacing | F | Same fix as 17 |
| 19 | Heading and label look alike | F | Card titles matched the field labels (11pt caps); they are now 17pt headings |
| 20 | Large type tracked positive | F | Display went from +0.4 to −0.5, titles to −0.2 |
| 21 | Buttons in all caps | F | "NEW MATCH" is now "New match" |
| 22 | One heavy weight for every role | F | 800 only for scores and display; titles 700, labels 600 |
| 23 | Functional text too small | F | Labels went from 10–10.5pt to 11–12pt |
| 24 | Monospace pretending to be technical | C | Mono only for the account id |
| 25 | A glyph standing in for an icon | F | The Locker "›" is now Ionicons `chevron-forward` |
| 26 | Labels that repeat each other | F | See 6 |
| 27 | Long centred paragraphs | C | |
| 28 | Mixed numeral styles | C | Scores use tabular figures |
| 29 | Gradients, glows, glass | C | None |
| 30 | Colour as the only signal | C | Every state is a word or an icon too |
| 31 | Contrast failures | C | `npm run contrast`: 0 failures after this pass |
| 32 | Greys that clash with the accent | K | The cool neutrals sit next to the iOS system greys |
| 33 | Decorative light or noise | C | |
| 34 | Mixed icon families | C | Ionicons only |
| 35 | Icon boxes heavier than content | F | See 11 |
| 36 | Fake activity counts | F | The Messages badge counted threads, not unread messages, so it never went down. Removed |
| 37 | A live dot that blinks for show | K | Shown only while the tracker is actually syncing. It changed from a blink to a ripple, and the dot stays still |
| 38 | Primary action weaker than a secondary one | F | See 3 |
| 39 | Missing pressed states | F | Every card and button uses the same sink-and-lift press |
| 40 | Same job, different interaction | F | Locker rows darkened when pressed and Messages rows lightened; both use one press now |
| 41 | A switch that jumps | F | The knob slides and the track colour cross-fades |
| 42 | A selection that snaps | F | The segmented thumb slides |
| 43 | Unclear disabled states | C | |
| 44 | Destructive actions that look routine | C | |
| 45 | One entrance animation on everything | F | Arrival runs only on lists that just loaded, capped at 6 cards |
| 46 | Bounce or elastic easing | C | Expo-out only, no overshoot |
| 47 | Timing with no system | F | `theme.motion` |
| 48 | Content hidden if an animation fails | C | `backwards` fill, so the resting style is always the final state |
| 49 | Reduced motion that only shortens | F | Arrivals, the ripple and the flash are removed |
| 50 | Motion that explains nothing | F | The score flash shows which line just changed |

Known and left alone: on web only, the calendar's session card nests its Copy button inside
the card's button. The DOM warns about it. Native apps are not affected.
