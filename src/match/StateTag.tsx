import { StyleSheet, Text, View } from 'react-native';
import Animated, { css, useReducedMotion } from 'react-native-reanimated';
import { STATE_WORD, type MatchState } from '../matches';
import { EASE_OUT } from '../ui';
import { color, radius, squircle } from '../theme';

/**
 * A match's state as a word, always. "Live" also gets the optic-yellow dot with a ring
 * spreading off it, because a coach scanning six courts' worth of rows should find the
 * live ones without reading, but the word is still there for anyone who cannot see the dot
 * or the colour. The ring is honest: matchState only says live while the tracker is syncing.
 *
 * The other states are plain words, not outlined pills. A "Final" badge on every finished
 * row was a container around one word that the row's position already implied.
 */
export function StateTag({ state }: { state: MatchState }) {
  if (state === 'live') return <LiveBadge />;
  return <Text style={[s.word, state === 'final' && { color: color.textLede }]}>{STATE_WORD[state]}</Text>;
}

/** The ring grows and fades off the dot like a signal going out; the dot itself stays put,
 *  so nothing a reader is looking at blinks. */
const SIGNAL = css.keyframes({
  from: { opacity: 0.75, transform: [{ scale: 1 }] },
  to: { opacity: 0, transform: [{ scale: 2.4 }] },
});

function LiveBadge() {
  const reduce = useReducedMotion();
  return (
    <View style={[s.tag, s.live]} accessible accessibilityLabel="Live now">
      <View style={s.dotBox}>
        {!reduce && (
          <Animated.View
            style={[
              s.ring,
              {
                animationName: SIGNAL,
                animationDuration: 1800,
                animationIterationCount: 'infinite',
                animationTimingFunction: EASE_OUT,
              },
            ]}
          />
        )}
        <View style={s.dot} />
      </View>
      <Text style={s.liveText}>LIVE</Text>
    </View>
  );
}

const s = StyleSheet.create({
  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: radius.badge,
    ...squircle,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  live: { borderColor: 'rgba(221,245,74,0.55)', backgroundColor: 'rgba(221,245,74,0.10)' },
  dotBox: { width: 7, height: 7, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: color.ball },
  ring: { position: 'absolute', width: 7, height: 7, borderRadius: 4, backgroundColor: color.ball },
  liveText: { fontSize: 11, fontWeight: '700', letterSpacing: 0.5, color: color.ball },
  word: { fontSize: 12.5, fontWeight: '600', color: color.textDim },
});
