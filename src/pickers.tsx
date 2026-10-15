import { useMemo, useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { SESSION_TYPES, color, radius, semantic, squircle, typesOf, type SessionType } from './theme';
import type { WorkoutTemplate } from './types';

/**
 * The scheduling screens' shared inputs: app/schedule.tsx, app/practice-plan.tsx and
 * app/match/schedule.tsx all pick a day, a time and (two of them) categories the same way.
 */

/**
 * Every quarter hour from 6am to 9pm, as taps. A wheel picker is a native module this
 * project does not carry, and a text field makes a coach summon a keypad to type a
 * time he picks from the same six slots every week. The list scrolls to where he
 * already is.
 */
export function TimeStrip({ value, onChange }: { value: Date; onChange: (d: Date) => void }) {
  const slots = useMemo(() => {
    const out: { h: number; m: number; label: string }[] = [];
    for (let h = 6; h <= 21; h++) {
      for (const m of [0, 15, 30, 45]) {
        const d = new Date(2000, 0, 1, h, m);
        out.push({ h, m, label: d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) });
      }
    }
    return out;
  }, []);

  // Open on the chosen time. Starting at 6:00 AM left a 3:30 PM default off-screen, so the
  // one thing this control exists to show was the one thing it hid. Once, on first layout,
  // so it never fights a finger already scrolling.
  const scroller = useRef<ScrollView>(null);
  const placed = useRef(false);
  return (
    <ScrollView ref={scroller} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.wrapRow}>
      {slots.map((t) => {
        const on = value.getHours() === t.h && value.getMinutes() === t.m;
        return (
          <Pressable
            key={t.label}
            onLayout={
              on
                ? (e) => {
                    if (placed.current) return;
                    placed.current = true;
                    scroller.current?.scrollTo({ x: Math.max(0, e.nativeEvent.layout.x - 24), animated: false });
                  }
                : undefined
            }
            accessibilityRole="radio"
            accessibilityState={{ selected: on }}
            accessibilityLabel={t.label}
            onPress={() => {
              const d = new Date(value);
              d.setHours(t.h, t.m, 0, 0);
              onChange(d);
            }}
            style={({ pressed }) => [
              s.time,
              on && s.timeOn,
              pressed && !on && { backgroundColor: color.inkHover },
            ]}
          >
            <Text style={[s.timeText, on && { color: color.night }]}>{t.label}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** One day back or forward, keeping the time of day. setDate, so a step across a
 *  daylight-saving change does not also move the clock an hour. */
export function DayStepper({ value, onChange }: { value: Date; onChange: (d: Date) => void }) {
  const shift = (by: number) => {
    const d = new Date(value);
    d.setDate(d.getDate() + by);
    onChange(d);
  };
  return (
    <View style={s.dayRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Previous day"
        onPress={() => shift(-1)}
        style={({ pressed }) => [s.dayBtn, pressed && { backgroundColor: color.inkHover }]}
      >
        <Ionicons name="chevron-back" size={18} color={color.chalk} />
      </Pressable>
      <Text style={s.dayText} accessibilityLiveRegion="polite">
        {value.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Next day"
        onPress={() => shift(1)}
        style={({ pressed }) => [s.dayBtn, pressed && { backgroundColor: color.inkHover }]}
      >
        <Ionicons name="chevron-forward" size={18} color={color.chalk} />
      </Pressable>
    </View>
  );
}

/** Every category a session covers. Never empty: the first pick is written as the
 *  document's primary `type`, which the calendar tints a day with and the rules validate. */
export function TypePicker({
  value,
  onChange,
}: {
  value: SessionType[];
  onChange: (next: SessionType[]) => void;
}) {
  return (
    <View style={s.typeRow}>
      {(Object.keys(SESSION_TYPES) as SessionType[]).map((k) => {
        const t = SESSION_TYPES[k];
        const on = value.includes(k);
        const last = on && value.length === 1;
        return (
          <Pressable
            key={k}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: on, disabled: last }}
            accessibilityLabel={t.label}
            accessibilityHint={last ? 'A session keeps at least one type' : undefined}
            onPress={() =>
              // The last one standing stays on: a session with no category has no
              // primary `type` to write, and the calendar has nothing to tint with.
              // A new pick is appended, so the first one stays the primary.
              onChange(on ? (value.length === 1 ? value : value.filter((x) => x !== k)) : [...value, k])
            }
            style={({ pressed }) => [
              s.typeBtn,
              on && { borderColor: t.color, backgroundColor: color.inkHover },
              pressed && !on && { backgroundColor: color.inkHover },
            ]}
          >
            {/* Four of the six categories are greys, so the tick carries the on state
                rather than the colour, and the category's own icon stays put. */}
            {on ? <Ionicons name="checkmark-circle" size={13} color={t.color} style={s.typeTick} /> : null}
            <Ionicons name={t.icon} size={17} color={on ? t.color : color.textDim} />
            <Text style={[s.typeLabel, on && { color: color.chalk }]} numberOfLines={2}>
              {t.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** The Workout Builder's library as one row of taps. What a tap does is the screen's call. */
export function TemplatePicker({
  templates,
  selected,
  onPick,
}: {
  templates: WorkoutTemplate[];
  selected?: string;
  onPick: (t: WorkoutTemplate) => void;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.wrapRow}>
      {templates.map((t) => (
        <Pressable
          key={t.id}
          accessibilityRole="button"
          accessibilityLabel={`Use ${t.name}`}
          accessibilityState={{ selected: selected === t.id }}
          onPress={() => onPick(t)}
          style={({ pressed }) => [s.tpl, selected === t.id && s.tplOn, pressed && { backgroundColor: color.inkHover }]}
        >
          {typesOf(t).map((k) => (
            <Ionicons key={k} name={SESSION_TYPES[k].icon} size={14} color={SESSION_TYPES[k].color} />
          ))}
          <Text style={s.tplName} numberOfLines={1}>
            {t.name}
          </Text>
          {/* A workout of nothing but reps totals zero minutes, so the block
              count stands in rather than a misleading "0 min". */}
          <Text style={s.tplMin}>
            {t.totalMinutes > 0
              ? `${t.totalMinutes} min`
              : `${t.blocks.length} ${t.blocks.length === 1 ? 'block' : 'blocks'}`}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  wrapRow: { flexDirection: 'row', gap: 7, flexWrap: 'wrap' },

  time: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    ...squircle,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    backgroundColor: semantic.surfaceCard,
  },
  timeOn: { backgroundColor: color.gold, borderColor: color.gold },
  timeText: { fontSize: 13, fontWeight: '700', color: color.textBody },

  dayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: semantic.surfaceInput,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    borderRadius: radius.card,
    ...squircle,
    padding: 3,
  },
  dayBtn: { width: 48, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.chip, ...squircle },
  dayText: { flex: 1, textAlign: 'center', fontSize: 15, fontWeight: '800', color: color.chalk },

  // Six categories will not sit across a phone in one row, so they wrap three at a
  // time. flexBasis rather than a width, so the last row still fills the space.
  typeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  typeBtn: {
    flexGrow: 1,
    flexBasis: '30%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minHeight: 64,
    paddingHorizontal: 4,
    borderRadius: radius.card,
    ...squircle,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    backgroundColor: semantic.surfaceInput,
  },
  typeTick: { position: 'absolute', top: 5, right: 5 },
  typeLabel: { fontSize: 10.5, fontWeight: '700', color: color.textDim, textAlign: 'center' },

  tpl: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 44,
    maxWidth: 220,
    paddingHorizontal: 12,
    borderRadius: radius.card,
    ...squircle,
    borderWidth: 1,
    borderColor: semantic.borderStrong,
    backgroundColor: semantic.surfaceCard,
  },
  tplOn: { borderColor: color.goldHot },
  tplName: { fontSize: 13.5, fontWeight: '700', color: color.chalk, flexShrink: 1 },
  tplMin: { fontSize: 11.5, color: color.textDim },
});
