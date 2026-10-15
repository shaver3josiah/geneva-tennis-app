import React, { useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type AccessibilityState,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, { css, cubicBezier, useReducedMotion } from 'react-native-reanimated';
import Ionicons from '@expo/vector-icons/Ionicons';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import {
  SESSION_TYPES,
  color,
  motion,
  radius,
  roleTint,
  semantic,
  squircle,
  type,
  type IconName,
  type SessionType,
} from './theme';
import type { Role } from './types';

/* ------------------------------------------------------------------ motion ---
 * Reanimated 4 runs CSS transitions and keyframe animations on the UI thread, so these
 * are declared as style, the way a web card would be, and need no shared values.
 * Module-level constants on purpose: a keyframe object rebuilt every render would be
 * re-parsed every render.                                                       */

/** Expo-out. Starts at full speed, spends its time arriving. */
export const EASE_OUT = cubicBezier(0.22, 1, 0.36, 1);

/** A card arriving: a short rise into place. Opacity starts above zero so a card is never
 *  fully invisible, even for the one frame before the animation attaches. */
const ARRIVE = css.keyframes({
  from: { opacity: 0.001, transform: [{ translateY: 10 }] },
  to: { opacity: 1, transform: [{ translateY: 0 }] },
});

/**
 * Entrance for the n-th card in a list that just loaded. `backwards` fill holds the
 * first frame during the stagger delay and then hands back to the real style, so if the
 * animation never runs the card simply sits where it belongs. Reduced motion skips it.
 */
export function useArrive(index?: number) {
  const reduce = useReducedMotion();
  if (reduce || index === undefined) return null;
  return {
    animationName: ARRIVE,
    animationDuration: motion.enter,
    animationDelay: Math.min(index, motion.staggerMax) * motion.stagger,
    animationTimingFunction: EASE_OUT,
    animationFillMode: 'backwards' as const,
  };
}

/** The press: the surface sinks a little under the finger and lifts back slowly. Fast in,
 *  slow out, which is what makes it feel physical rather than toggled. */
export const pressMotion = (down: boolean) => (down ? m.pressIn : m.pressOut);

/**
 * A card you tap. The Pressable owns the hit area and the accessibility; the Animated.View
 * inside it owns the look, so the press can scale the surface without moving the target.
 * Pass `index` for a card in a freshly loaded list and it arrives in step with its siblings.
 */
export function PressCard({
  children,
  style,
  onPress,
  index,
  disabled,
  accessibilityLabel,
  accessibilityState,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  onPress: () => void;
  index?: number;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityState?: AccessibilityState;
}) {
  const arrive = useArrive(index);
  return (
    <Animated.View style={arrive}>
      <Pressable
        onPress={onPress}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={accessibilityState}
      >
        {({ pressed }) => (
          <Animated.View
            style={[style, pressed && !disabled && { backgroundColor: color.inkHover }, pressMotion(pressed && !disabled)]}
          >
            {children}
          </Animated.View>
        )}
      </Pressable>
    </Animated.View>
  );
}

/**
 * Page scaffold: night ground, consistent gutters.
 *
 * The scroller is KeyboardAwareScrollView rather than a plain ScrollView, so a field
 * near the bottom of a long form is scrolled INTO VIEW when it takes focus. Padding
 * alone cannot do that: it makes room under the keyboard but never moves the form, so
 * the last field on a page stays exactly where it was, underneath it.
 *
 * KEYBOARD_GAP is the distance the library keeps between the keyboard and the CARET,
 * not the bottom of the field. That distinction is the whole reason it is 80 and not
 * the 24 it shipped with. On a multiline box the caret starts on the first line, so a
 * 24dp gap scrolled the box until its first line peeked over the keyboard and left the
 * other two thirds of it underneath: the form moved, visibly, and still looked broken.
 * That is exactly what showed up on "Notes for the players" (minHeight 88).
 * 80 clears that box with room to spare, and on a single-line field it just sits a
 * little higher than flush, which reads as intentional.
 *
 * Harmless on the screens here that hold no input at all: it only reacts to focus.
 */
const KEYBOARD_GAP = 80;

export function Screen({
  children,
  scroll = true,
  contentStyle,
}: {
  children: React.ReactNode;
  scroll?: boolean;
  contentStyle?: StyleProp<ViewStyle>;
}) {
  if (!scroll) return <View style={[s.page, s.pad, contentStyle]}>{children}</View>;
  return (
    <KeyboardAwareScrollView
      style={s.page}
      contentContainerStyle={[s.pad, contentStyle]}
      bottomOffset={KEYBOARD_GAP}
      keyboardShouldPersistTaps="handled"
    >
      {children}
    </KeyboardAwareScrollView>
  );
}

/**
 * The scroller for a screen that is a form and brings its own styles, where `Screen`'s
 * fixed gutters do not fit. Same component `Screen` uses underneath, so the gap left
 * above the keyboard is decided in one place rather than drifting across five files.
 *
 * There is deliberately no keyboard-avoiding wrapper exported from here any more. Every
 * screen is either a form, which scrolls its field into view through this or `Screen`,
 * or the message thread, whose composer sticks to the keyboard with the library's own
 * KeyboardStickyView. Two attempts at a padding wrapper looked right in the diff and
 * came out short on a real phone; see app/thread/[id].tsx for the reasoning.
 */
export function KeyboardForm({
  children,
  style,
  contentContainerStyle,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
}) {
  return (
    <KeyboardAwareScrollView
      style={style}
      contentContainerStyle={contentContainerStyle}
      bottomOffset={KEYBOARD_GAP}
      keyboardShouldPersistTaps="handled"
    >
      {children}
    </KeyboardAwareScrollView>
  );
}

export const Eyebrow = ({ children, style }: { children: React.ReactNode; style?: StyleProp<ViewStyle> }) => (
  <View style={[{ marginTop: 18, marginBottom: 8 }, style]}>
    <Text style={type.eyebrow}>{children}</Text>
  </View>
);

/**
 * The banner tones carry real weight in this app — `watch` is how a player and a
 * parent are told, in plain words, that the conversation is visible. It is deliberately
 * loud rather than a footnote: silent monitoring of a minor is both an ethics problem
 * and an App Review problem. `danger` is for the one-way doors (deleting an account).
 */
export function Banner({
  tone,
  title,
  children,
}: {
  tone: 'watch' | 'lock' | 'ok' | 'danger';
  title: string;
  children: React.ReactNode;
}) {
  const tint = {
    watch: { bg: 'rgba(98,176,232,0.10)', line: color.courtBlue, ic: 'eye-outline' as IconName, fg: color.courtBlue },
    lock: { bg: color.goldTint, line: color.gold, ic: 'lock-closed-outline' as IconName, fg: color.goldHot },
    danger: { bg: 'rgba(255,90,90,0.10)', line: color.danger, ic: 'warning-outline' as IconName, fg: color.danger },
    ok: { bg: 'rgba(244,241,234,0.06)', line: color.slate, ic: 'information-circle-outline' as IconName, fg: color.chalk },
  }[tone];
  return (
    <View style={[s.banner, { backgroundColor: tint.bg, borderColor: tint.line }]}>
      <Ionicons name={tint.ic} size={16} color={tint.fg} style={s.bannerIcon} />
      <View style={{ flex: 1 }}>
        <Text style={[s.bannerTitle, { color: tint.fg }]}>{title}</Text>
        <Text style={s.bannerBody}>{children}</Text>
      </View>
    </View>
  );
}

export function Avatar({ name, role, size = 40 }: { name: string; role: Role; size?: number }) {
  const tint = roleTint[role];
  const ini = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: tint.bg,
        borderWidth: 1,
        borderColor: tint.border,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ color: tint.fg, fontWeight: '700', fontSize: size * 0.36 }}>{ini}</Text>
    </View>
  );
}

/** A static card. `index` makes it arrive like a list card, for one that appears on demand. */
export function Card({ children, style, index }: { children: React.ReactNode; style?: StyleProp<ViewStyle>; index?: number }) {
  const arrive = useArrive(index);
  return <Animated.View style={[s.card, style, arrive]}>{children}</Animated.View>;
}

export const CardTitle = ({ children }: { children: React.ReactNode }) => (
  <Text style={s.cardTitle}>{children}</Text>
);

export const Body = ({ children }: { children: React.ReactNode }) => (
  <Text style={type.body}>{children}</Text>
);

export function Tag({
  tone,
  icon,
  children,
}: {
  tone: 'mon' | 'ro' | 'muted';
  icon?: IconName;
  children: React.ReactNode;
}) {
  const tint = {
    mon: { bg: 'rgba(98,176,232,0.14)', fg: color.courtBlue, bd: color.courtBlue },
    ro: { bg: 'rgba(255,255,255,0.06)', fg: color.textDim, bd: color.chalk2 },
    // Same fill as ro on purpose: the word is the difference, not the colour.
    muted: { bg: 'rgba(255,255,255,0.06)', fg: color.textDim, bd: color.chalk2 },
  }[tone];
  return (
    <View style={[s.tag, { backgroundColor: tint.bg, borderColor: tint.bd }]}>
      {icon ? <Ionicons name={icon} size={10.5} color={tint.fg} /> : null}
      <Text style={{ color: tint.fg, fontSize: 11, fontWeight: '700', letterSpacing: 0.2 }}>
        {children}
      </Text>
    </View>
  );
}

/**
 * A settings row with a switch. Uses a Pressable rather than RN's Switch so the whole
 * row is the target — a 44pt hit area, per the design system's own minimum.
 */
export function Setting({
  title,
  description,
  value,
  onChange,
  disabled,
  first,
  tone = 'gold',
}: {
  title: string;
  description: string;
  value: boolean;
  onChange?: (next: boolean) => void;
  disabled?: boolean;
  /** First row in its group: the hairline is a DIVIDER between siblings, so the top
   *  one drops it rather than drawing a line across the top of the card it opens. */
  first?: boolean;
  tone?: 'gold' | 'blue';
}) {
  const on = tone === 'blue' ? color.courtBlue : color.gold;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: !!disabled }}
      accessibilityLabel={title}
      accessibilityHint={description}
      disabled={disabled || !onChange}
      onPress={() => onChange?.(!value)}
      style={[s.setting, first && { borderTopWidth: 0, paddingTop: 2 }, disabled && { opacity: 0.65 }]}
    >
      <View style={{ flex: 1, paddingRight: 12 }}>
        <Text style={s.settingTitle}>{title}</Text>
        <Text style={s.settingDesc}>{description}</Text>
      </View>
      <Animated.View
        style={[
          s.track,
          { backgroundColor: value ? on : 'rgba(255,255,255,0.14)' },
          // Its own fill is 1.42 against a card, so when the switch is off the outline
          // IS the control boundary. borderStrong is only 2.15 against that fill. The
          // width stays when on (transparent over the fill) so the knob's travel is constant.
          !value && { borderColor: color.textDim },
          m.switch,
        ]}
      >
        {/* Night when on, not bone: white on gold is 2.8:1 and on court blue 2.4:1, an
            invisible knob on the one setting a parent cannot turn off. It slides rather
            than jumps, so the change of state is seen happening, not just its result. */}
        <Animated.View
          style={[s.knob, value ? s.knobOn : s.knobOff, { transform: [{ translateX: value ? KNOB_TRAVEL : 0 }] }, m.switch]}
        />
      </Animated.View>
    </Pressable>
  );
}

/** An empty state says what is missing and who fills it. The mark above it is a real
 *  drawn icon, not a box-drawing character standing in for one. */
export const Empty = ({ icon, children }: { icon: IconName; children: React.ReactNode }) => (
  <View style={s.empty}>
    <Ionicons name={icon} size={30} color={color.textFaint} style={{ marginBottom: 10 }} />
    <Text style={[type.body, { textAlign: 'center', color: color.textDim }]}>{children}</Text>
  </View>
);

export const Loading = ({ label }: { label?: string }) => (
  <View style={[s.page, { alignItems: 'center', justifyContent: 'center', padding: 40 }]}>
    <ActivityIndicator color={color.goldHot} />
    {label ? <Text style={[type.meta, { marginTop: 12 }]}>{label}</Text> : null}
  </View>
);

export function Button({
  label,
  onPress,
  disabled,
  busy,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  // Pressed goes LIGHTER, not darker: the label is night, and night on goldDeep is 2.3:1.
  // Night is 7.0:1 on gold and 11.1:1 on goldHot.
  const off = disabled || busy;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: !!off, busy: !!busy }} disabled={off} onPress={onPress}>
      {({ pressed }) => (
        <Animated.View
          style={[s.btn, { backgroundColor: pressed ? color.goldHot : color.gold }, pressMotion(pressed), off && { opacity: 0.5 }]}
        >
          {/* Sentence case, as written. Shouting every label in tracked caps made the one
              primary action on a screen look like every other piece of chrome. */}
          {busy ? <ActivityIndicator color={color.night} /> : <Text style={s.btnLabel}>{label}</Text>}
        </Animated.View>
      )}
    </Pressable>
  );
}

/**
 * The selected option's fill is one thumb that slides between options, the way the
 * platform's own segmented control moves. Until the row has been measured the selected
 * option paints its own fill, so the first frame is already correct.
 */
const SEG_PAD = 3;
const SEG_GAP = 3;

/**
 * A choice between two to four options, always visible. A picker would hide the
 * options behind a tap and a sheet; these sets are short enough that showing them
 * costs one row and saves the coach a round trip on every single session.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: T; label: string; icon?: IconName }[];
  value: T;
  onChange: (v: T) => void;
  label?: string;
}) {
  // Inner width: the row minus its 1px border and the padding on both sides.
  const [inner, setInner] = useState(0);
  const n = options.length;
  const segW = inner > 0 ? (inner - SEG_GAP * (n - 1)) / n : 0;
  const at = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <View
      style={s.segWrap}
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      onLayout={(e) => setInner(e.nativeEvent.layout.width - 2 - SEG_PAD * 2)}
    >
      {segW > 0 && (
        <Animated.View
          pointerEvents="none"
          style={[s.segThumb, { width: segW, transform: [{ translateX: at * (segW + SEG_GAP) }] }, m.thumb]}
        />
      )}
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: on }}
            accessibilityLabel={o.label}
            onPress={() => onChange(o.value)}
            style={({ pressed }) => [
              s.seg,
              on && segW === 0 && s.segOn,
              pressed && !on && { backgroundColor: color.inkHover },
            ]}
          >
            {o.icon ? (
              <Ionicons name={o.icon} size={14} color={on ? color.night : color.textDim} />
            ) : null}
            <Text style={[s.segLabel, on && s.segLabelOn]} numberOfLines={1}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Minutes, mostly. Typing a number on a phone means summoning a keypad and
 * dismissing it again; a coach setting 45 minutes wants two taps. The value is still
 * announced as text so a screen reader user is not left guessing.
 */
export function Stepper({
  value,
  onChange,
  step = 5,
  min = 0,
  max = 240,
  suffix = 'min',
  label,
}: {
  value: number;
  onChange: (n: number) => void;
  step?: number;
  min?: number;
  max?: number;
  suffix?: string;
  label: string;
}) {
  const clamp = (n: number) => Math.min(max, Math.max(min, n));
  return (
    <View style={s.stepWrap} accessibilityLabel={`${label}: ${value} ${suffix}`}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Less ${label.toLowerCase()}`}
        disabled={value <= min}
        onPress={() => onChange(clamp(value - step))}
        style={({ pressed }) => [s.stepBtn, pressed && { backgroundColor: color.inkHover }, value <= min && { opacity: 0.35 }]}
      >
        <Ionicons name="remove" size={18} color={color.chalk} />
      </Pressable>
      <Text style={s.stepValue}>
        {value}
        <Text style={s.stepSuffix}> {suffix}</Text>
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`More ${label.toLowerCase()}`}
        disabled={value >= max}
        onPress={() => onChange(clamp(value + step))}
        style={({ pressed }) => [s.stepBtn, pressed && { backgroundColor: color.inkHover }, value >= max && { opacity: 0.35 }]}
      >
        <Ionicons name="add" size={18} color={color.chalk} />
      </Pressable>
    </View>
  );
}

/** The session type, as an icon and a word. Never the colour on its own: four of the six
 *  types are neighbouring greys, and some players cannot separate gold from them. */
export function TypeChip({ type, compact }: { type: SessionType; compact?: boolean }) {
  const t = SESSION_TYPES[type];
  return (
    <View style={[s.chip, compact && { paddingVertical: 2 }]}>
      <Ionicons name={t.icon} size={compact ? 11 : 13} color={t.color} />
      <Text style={[s.chipText, { color: t.color }, compact && { fontSize: 10 }]}>{t.label}</Text>
    </View>
  );
}

/** A quiet action. The filled gold Button is for the one thing a screen is for; a
 *  screen with six gold buttons has no primary action at all. */
export function GhostButton({
  label,
  icon,
  onPress,
  disabled,
  tone = 'default',
}: {
  label: string;
  icon?: IconName;
  onPress: () => void;
  disabled?: boolean;
  tone?: 'default' | 'danger';
}) {
  const fg = tone === 'danger' ? color.danger : color.chalk;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}>
      {({ pressed }) => (
        <Animated.View
          style={[s.ghost, pressed && { backgroundColor: color.inkHover }, pressMotion(pressed), disabled && { opacity: 0.4 }]}
        >
          {icon ? <Ionicons name={icon} size={15} color={fg} /> : null}
          <Text style={[s.ghostLabel, { color: fg }]}>{label}</Text>
        </Animated.View>
      )}
    </Pressable>
  );
}

/** Track 46 wide, a 1px border and 3px of padding each side, a 22px knob: 46 - 8 - 22. */
const KNOB_TRAVEL = 16;
const m = css.create({
  pressIn: {
    transform: [{ scale: 0.975 }],
    transitionProperty: ['transform', 'backgroundColor'],
    transitionDuration: motion.press,
    transitionTimingFunction: EASE_OUT,
  },
  pressOut: {
    transform: [{ scale: 1 }],
    transitionProperty: ['transform', 'backgroundColor'],
    transitionDuration: motion.settle,
    transitionTimingFunction: EASE_OUT,
  },
  switch: {
    transitionProperty: ['transform', 'backgroundColor', 'borderColor'],
    transitionDuration: motion.settle,
    transitionTimingFunction: EASE_OUT,
  },
  thumb: {
    transitionProperty: ['transform', 'width'],
    transitionDuration: motion.settle,
    transitionTimingFunction: EASE_OUT,
  },
});

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: semantic.surfacePage },
  pad: { padding: 16, paddingBottom: 32 },

  banner: {
    flexDirection: 'row',
    gap: 10,
    borderWidth: 1,
    borderRadius: radius.card,
    ...squircle,
    padding: 12,
    marginBottom: 12,
  },
  bannerIcon: { fontSize: 15, marginTop: 1 },
  bannerTitle: { fontSize: 13.5, fontWeight: '700', marginBottom: 3 },
  bannerBody: { fontSize: 13, lineHeight: 18.5, color: color.textBody },

  card: {
    backgroundColor: semantic.surfaceCard,
    borderWidth: 1,
    borderColor: semantic.border,
    borderRadius: radius.cardLg,
    ...squircle,
    padding: 14,
    marginBottom: 12,
  },
  // A card's heading is a heading: sentence case and chalk, a step above the small-caps
  // field labels inside it. Both used to be the same 11pt tracked caps, so a card read as
  // a list of labels with no title.
  cardTitle: { ...type.title, color: color.chalk, marginBottom: 10 },

  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    borderWidth: 1,
    borderRadius: radius.badge,
    ...squircle,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },

  setting: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: semantic.border,
  },
  settingTitle: { fontSize: 14, fontWeight: '700', color: color.chalk, marginBottom: 2 },
  settingDesc: { fontSize: 12.5, lineHeight: 17, color: color.textDim },
  track: {
    width: 46,
    height: 28,
    borderRadius: 14,
    ...squircle,
    borderWidth: 1,
    borderColor: 'transparent',
    padding: 3,
    justifyContent: 'center',
  },
  knob: { width: 22, height: 22, borderRadius: 11 },
  knobOn: { backgroundColor: color.night },
  knobOff: { backgroundColor: color.bone },

  empty: { alignItems: 'center', paddingVertical: 34 },

  btn: {
    minHeight: 50,
    borderRadius: radius.pill,
    ...squircle,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
  },
  btnLabel: { color: color.night, fontWeight: '700', fontSize: 16, letterSpacing: -0.1 },

  segWrap: {
    flexDirection: 'row',
    backgroundColor: semantic.surfaceInput,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    borderRadius: radius.card,
    ...squircle,
    padding: SEG_PAD,
    gap: SEG_GAP,
  },
  seg: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 44,
    borderRadius: radius.chip,
    ...squircle,
    paddingHorizontal: 6,
  },
  segOn: { backgroundColor: color.gold },
  // Concentric with the row: 14 outside, less 1 border and 3 padding, is 10 inside.
  segThumb: {
    position: 'absolute',
    left: SEG_PAD,
    top: SEG_PAD,
    bottom: SEG_PAD,
    borderRadius: radius.chip,
    ...squircle,
    backgroundColor: color.gold,
  },
  segLabel: { fontSize: 13, fontWeight: '600', color: color.textDim },
  segLabelOn: { color: color.night },

  stepWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: semantic.surfaceInput,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    borderRadius: radius.card,
    ...squircle,
    padding: 3,
    gap: 2,
  },
  stepBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.chip,
    ...squircle,
  },
  stepValue: { minWidth: 74, textAlign: 'center', fontSize: 15, fontWeight: '800', color: color.chalk },
  stepSuffix: { fontSize: 12, fontWeight: '600', color: color.textDim },

  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    paddingVertical: 3,
  },
  chipText: { fontSize: 11, fontWeight: '700', letterSpacing: 0.4, textTransform: 'uppercase' },

  ghost: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: radius.pill,
    ...squircle,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    backgroundColor: semantic.surfaceCard,
  },
  ghostLabel: { fontSize: 14.5, fontWeight: '600' },
});
