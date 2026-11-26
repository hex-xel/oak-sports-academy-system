import React, { useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Ionicons, MaterialCommunityIcons } from "@expo/vector-icons";
import type { EnrollmentOffer, EnrollmentProgram } from "@oak/shared";
import { BorderRadius, Colors, RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";
import { PrimaryButton } from "../../components/PrimaryButton";
import { offersForFormat, type TrainingFormat } from "./offer-presentation";

/** Real navigation steps from training.png; payment is entered only after a server checkout. */
export type TrainingStage = "tracks" | "path" | "details";
/** Current server offers and safe Student preferences; contains no payment or entitlement authority. */
type TrainingChoicesProps = {
  stage: TrainingStage; offers: readonly EnrollmentOffer[]; selected: EnrollmentOffer | undefined;
  format: TrainingFormat; onFormat: (format: TrainingFormat) => void;
  frequency: 2 | 3; availability: "weekday" | "weekend"; program: EnrollmentProgram | null;
  disabled: boolean; canCheckout: boolean; destinationReady: boolean; checkoutBusy: boolean; retryCheckout: boolean;
  onStage: (stage: TrainingStage) => void; onOffer: (id: string) => void;
  onFrequency: (frequency: 2 | 3) => void; onAvailability: (availability: "weekday" | "weekend") => void;
  onProgram: (program: EnrollmentProgram) => void; onCheckout: () => void;
};
const money = (value: number) => `₱${(value / 100).toLocaleString("en-PH", { maximumFractionDigits: 2 })}`;
const modules = ["Introduction and Basic Fundamentals", "Taekwondo Principles and Training Development", "Evaluation and Belt Promotion"];

/** Approved compact metadata pill; text supplements color for status and package terms. */
function Tag({ children, gold = false }: { children: string; gold?: boolean }): React.JSX.Element {
  return <View style={[styles.tag, gold && styles.tagGold]}><Text style={[styles.tagText, gold && styles.tagGoldText]}>{children}</Text></View>;
}
/** Design-reference icon tile; only the existing approved icon font families are used. */
function IconTile({ name, selected = false }: { name: React.ComponentProps<typeof Ionicons>["name"]; selected?: boolean }): React.JSX.Element {
  return <View style={[styles.iconTile, selected && styles.iconSelected]}><Ionicons name={name} size={20} color={selected ? Colors.textOnDark : Palette.navy} /></View>;
}

/**
 * Render the approved Training screen sequence, with type-specific control order and icons.
 * @param props Current eligible server offers, controlled preferences and real navigation callbacks.
 * @returns Track selection, Module1 learning path or enabled Group/private details, never preview state.
 * @remarks Only enabled own-account server offers are actionable. Locked later modules remain
 * visible in design order without fabricated completion, prices, eligibility or schedules.
 */
export function TrainingChoices(props: TrainingChoicesProps): React.JSX.Element {
  const [trackSelected, setTrackSelected] = useState(false);
  const white = props.offers[0]?.studentType === "newly-white-belt";
  const moduleOne = props.offers.find(offer => offer.offerCode === "MODULE_1_GROUP");
  const visibleOffers = offersForFormat(props.offers,props.format);
  const regularAvailable = !white && offersForFormat(props.offers,"GROUP").length > 0;
  const eliteAvailable = !white && offersForFormat(props.offers,"ELITE").length > 0;
  const elite = !white && props.format === "ELITE";

  const schedule = <>
    <Text style={styles.section}>CHOOSE SCHEDULE</Text>
    <View style={styles.row}>{(["weekday", "weekend"] as const).map(value => {
      const selected = props.availability === value;
      return <TouchableOpacity key={value} style={[styles.option, selected && styles.selected]}
        disabled={props.disabled} onPress={() => props.onAvailability(value)} activeOpacity={0.8}
        accessibilityRole="radio" accessibilityState={{ checked: selected, disabled: props.disabled }}>
        <View style={styles.between}><IconTile name="calendar-outline" selected={selected} />
          {selected && <Ionicons name="checkmark-circle" size={18} color={Palette.forest} />}</View>
        <Text style={styles.optionTitle}>{value === "weekday" ? "Weekday" : "Weekend"}</Text>
        {!white && <Text style={styles.body}>{value === "weekday" ? "Weekday classes" : "Weekend classes"}</Text>}
      </TouchableOpacity>;
    })}</View>
  </>;
  const frequency = <>
    <Text style={styles.section}>TRAINING FREQUENCY</Text>
    <View style={styles.segment}>{([2, 3] as const).map(value => <TouchableOpacity key={value}
      style={[styles.segmentOption, props.frequency === value && styles.segmentSelected]} disabled={props.disabled}
      onPress={() => props.onFrequency(value)} activeOpacity={0.8} accessibilityRole="radio"
      accessibilityState={{ checked: props.frequency === value, disabled: props.disabled }}>
      <Text style={[styles.segmentLabel, props.frequency === value && styles.segmentTextSelected]}>{value === 2 ? "Twice a week" : "Thrice a week"}</Text>
    </TouchableOpacity>)}</View>
  </>;

  if (props.stage === "tracks") return <>
    {[
      { title: "Modules 1–3", icon: "people-outline" as const, available: white,
        detail: white ? "Group Classes. Start with Module 1 and complete each module in order." : "The Newly White Belt learning path is unavailable for this first Experienced enrollment.", tags: ["1.5 hr class", "8 + 2 free"] },
      { title: "Regular Training", icon: "people-outline" as const, available: regularAvailable,
        detail: white ? "Available to Experienced Students only." : "Group Classes. Choose Kyorugi, Poomsae, or Mixed.", tags: ["1.5 hr class", "8 + 2 free"] },
      { title: "Elite Training", icon: "person-outline" as const, available: eliteAvailable,
        detail: white ? "Available to approved Experienced Students only." : eliteAvailable ? "One-on-One Private Coaching. Choose Kyorugi, Poomsae, or Mixed." : "Elite Training is not currently available for enrollment.", tags: ["1 hr default", "8 + 2 free"] },
    ].map(track => <TouchableOpacity key={track.title} activeOpacity={0.8}
      disabled={!track.available || props.disabled} onPress={() => { props.onFormat(track.title === "Elite Training" ? "ELITE" : "GROUP"); setTrackSelected(true); }}
      accessibilityRole="radio" accessibilityState={{ checked: track.available && trackSelected && (track.title === "Elite Training" ? elite : !elite), disabled: !track.available || props.disabled }}
      style={[styles.card, !track.available && styles.locked, track.available && trackSelected && (track.title === "Elite Training" ? elite : !elite) && styles.selected]}>
      <View style={styles.between}><IconTile name={track.available ? track.icon : "lock-closed-outline"} />
        {!track.available && <View style={styles.lockBadge}><Ionicons name="lock-closed-outline" size={12} color={Colors.textSecondary} /><Text style={styles.caption}>Unavailable</Text></View>}
        {track.available && trackSelected && (track.title === "Elite Training" ? elite : !elite) && <Ionicons name="checkmark-circle" size={20} color={Palette.forest} />}</View>
      <Text style={styles.optionTitle}>{track.title}</Text><Text style={styles.body}>{track.detail}</Text>
      <View style={styles.tags}>{track.tags.map(tag => <Tag key={tag}>{tag}</Tag>)}</View>
    </TouchableOpacity>)}
    <PrimaryButton label="Continue" variant="gold" disabled={!trackSelected || !visibleOffers.length || props.disabled}
      onPress={() => props.onStage(white ? "path" : "details")} />
  </>;

  if (props.stage === "path") return <>
    <View style={styles.card}><Text style={styles.heading}>Recommended learning path</Text>
      {modules.map((title, index) => <View key={title} style={[styles.moduleCard, index === 0 && styles.selected]}>
        <View style={styles.moduleHeading}><View style={[styles.step, index > 0 && styles.stepLocked]}><Text style={styles.stepText}>{index + 1}</Text></View>
          <View style={styles.flex}><Text style={styles.optionTitleCompact}>Module {index + 1}</Text>
            <Text style={styles.caption}>{index === 0 ? "Recommended first" : index === 1 ? "Next in the path" : "Final step in the path"}</Text></View>
          <Tag gold={index === 0}>{index === 0 ? "Suggested" : "Locked"}</Tag></View>
        <Text style={styles.body}>Module {index + 1} — {title}</Text>
        <View style={styles.tags}>{index === 0 && moduleOne ? <>
          <Tag>1.5 hr class</Tag><Tag>{`${money(moduleOne.amountDueCentavos)} + uniform`}</Tag><Tag>8 + 2 free</Tag>
        </> : <Tag>{index === 2 ? "Set by Administrator" : "Purchase unavailable"}</Tag>}</View>
        {index > 0 && <View style={styles.inline}><Ionicons name="lock-closed-outline" size={14} color={Colors.textSecondary} />
          <Text style={styles.caption}>Later module purchase/evaluation is not available in this first-enrollment flow.</Text></View>}
      </View>)}
    </View>
    <PrimaryButton label="Continue" variant="gold" disabled={props.disabled || !moduleOne} onPress={() => props.onStage("details")} />
  </>;

  return <>
    {white ? <>
      <Text style={styles.section}>CHECK YOUR TRAINING DETAILS</Text>
      <View style={styles.card}><Text style={styles.heading}>Training information</Text><View style={styles.divider} />
        {[["Program", "Newly White Belt"], ["Module", "Module 1"], ["Focus", "Introduction & Basic Fundamentals"],
          ["Covers", "Basic stances, commands, footwork, basic kicking, blocking and punching techniques"]].map(([label, value]) =>
          <View key={label} style={styles.infoRow}><Text style={styles.infoLabel}>{label}</Text><Text style={styles.infoValue}>{value}</Text></View>)}
      </View>
    </> : <>
      <Text style={styles.section}>TRAINING PROGRAM</Text>
      <View style={styles.row}>{(["kyorugi", "poomsae", "mixed"] as const).map(value => {
        const selected = props.program === value;
        return <TouchableOpacity key={value} style={[styles.option, styles.programOption, selected && styles.selected]}
          disabled={props.disabled} onPress={() => props.onProgram(value)} activeOpacity={0.8}
          accessibilityRole="radio" accessibilityLabel={value === "mixed" ? "Mixed Program, both sparring and forms" : value === "kyorugi" ? "Kyorugi, sparring" : "Poomsae, forms"}
          accessibilityState={{ checked: selected, disabled: props.disabled }}>
          <View style={styles.between}>
            {value === "kyorugi" ? <View style={[styles.iconTile, selected && styles.iconSelected]}><MaterialCommunityIcons name="karate" size={20} color={selected ? Colors.textOnDark : Palette.navy} /></View>
              : <IconTile name={value === "poomsae" ? "shield-outline" : "layers-outline"} selected={selected} />}
            {selected && <Ionicons name="checkmark-circle" size={16} color={Palette.forest} />}
          </View>
          <Text style={styles.optionTitle}>{value === "kyorugi" ? "Kyorugi" : value === "poomsae" ? "Poomsae" : "Mixed Program"}</Text>
          <Text style={styles.body}>{value === "kyorugi" ? "Sparring" : value === "poomsae" ? "Forms" : "Both"}</Text>
        </TouchableOpacity>;
      })}</View>
      <Text style={styles.section}>SESSION TYPE</Text>
      <View style={[styles.card, styles.selected]}><IconTile name={elite ? "person-outline" : "people-outline"} selected /><Text style={styles.optionTitle}>{elite ? "One-on-One Private Coaching" : "Group Class"}</Text>
        <Text style={styles.body}>{elite ? "1-hour default; the academy sets the actual session interval." : "1.5-hour classes"}</Text><Text style={styles.caption}>Training dates and assignments will be set separately.</Text></View>
    </>}
    <Text style={styles.section}>{white ? "PACKAGE" : "CHOOSE PACKAGE"}</Text>
    {[...visibleOffers].sort((a, b) => Number(b.includesUniform) - Number(a.includesUniform)).map(offer => {
      const selected = props.selected?.id === offer.id;
      return <TouchableOpacity key={offer.id} style={[styles.card, selected && styles.selected]} activeOpacity={0.8}
        disabled={props.disabled} onPress={() => props.onOffer(offer.id)} accessibilityRole="radio"
        accessibilityState={{ checked: selected, disabled: props.disabled }}>
        <View style={styles.between}><View style={styles.inline}>{!white && <Ionicons name={selected ? "radio-button-on" : "radio-button-off"} size={20} color={Palette.forest} />}
          <Text style={styles.heading}>{money(offer.amountDueCentavos)}</Text></View><Tag gold>{offer.includesUniform ? "With uniform" : "Without uniform"}</Tag></View>
        <Text style={styles.body}>8 paid sessions + 2 FREE = 10 sessions</Text>
        <View style={styles.inline}><Ionicons name={offer.includesUniform ? "checkmark-circle" : "close-circle-outline"} size={18} color={Palette.forest} />
          <Text style={styles.body}>{offer.includesUniform ? "Premium uniform included" : "No uniform included"}</Text></View>
      </TouchableOpacity>;
    })}
    {white ? <>{schedule}{frequency}</> : <>{frequency}{schedule}</>}
    <View style={styles.rate}><Text style={styles.caption}>Package rate</Text><Text style={styles.rateValue}>{props.selected ? money(props.selected.amountDueCentavos) : "Select a package"}</Text></View>
    <Text style={styles.caption}>Schedule preferences do not assign a training date or time.</Text>
    {!props.destinationReady && <Text style={styles.warning} accessibilityLiveRegion="polite">Payment QR is unavailable. Refresh or contact the academy.</Text>}
    {!props.retryCheckout && <PrimaryButton label={white ? "Continue Payment" : "Continue"} variant="gold"
      loading={props.checkoutBusy} disabled={!props.canCheckout || (!white && !props.program)} onPress={props.onCheckout} style={styles.action} />}
  </>;
}

const styles = StyleSheet.create({
  flex: { flex: 1 }, card: { backgroundColor: Palette.card, padding: Spacing.base, borderRadius: BorderRadius.card, borderWidth: 1, borderColor: Palette.divider, marginBottom: Spacing.md },
  selected: { borderColor: Palette.forest, borderWidth: 1.5 }, locked: { backgroundColor: Palette.page },
  between: { flexDirection: "row", justifyContent: "space-between", gap: Spacing.sm, alignItems: "flex-start", flexWrap: "wrap" },
  inline: { flexDirection: "row", gap: Spacing.sm, alignItems: "center", flexShrink: 1, marginTop: Spacing.xs },
  iconTile: { width: 36, height: 36, borderRadius: BorderRadius.input, backgroundColor: Palette.page, alignItems: "center", justifyContent: "center" },
  iconSelected: { backgroundColor: Palette.forest }, lockBadge: { flexDirection: "row", gap: Spacing.xs, alignItems: "center" },
  heading: { color: Palette.navy, fontSize: Typography.fontSize.base, fontWeight: "700" },
  optionTitle: { color: Palette.navy, fontSize: Typography.fontSize.sm, fontWeight: "700", marginTop: Spacing.sm, flexShrink: 1 },
  optionTitleCompact: { color: Palette.navy, fontSize: Typography.fontSize.sm, fontWeight: "700" },
  body: { color: Colors.textSecondary, fontSize: Typography.fontSize.sm, lineHeight: Typography.lineHeight.normal, marginTop: Spacing.xs, flexShrink: 1 },
  caption: { color: Colors.textSecondary, fontSize: Typography.fontSize.xs, lineHeight: Typography.lineHeight.tight, flexShrink: 1 },
  section: { color: Colors.textSecondary, fontSize: Typography.fontSize.xs, fontWeight: "700", marginTop: Spacing.md, marginBottom: Spacing.sm },
  tags: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.xs, marginTop: Spacing.sm },
  tag: { borderRadius: BorderRadius.full, paddingHorizontal: Spacing.sm, paddingVertical: Spacing.xs, backgroundColor: Palette.page, alignSelf: "flex-start" },
  tagText: { color: Palette.navy, fontSize: 11, fontWeight: "600" }, tagGold: { backgroundColor: Palette.warningSurface }, tagGoldText: { color: Palette.warningText },
  moduleCard: { padding: Spacing.md, borderWidth: 1, borderColor: Palette.divider, borderRadius: BorderRadius.card, marginTop: Spacing.sm },
  moduleHeading: { flexDirection: "row", gap: Spacing.sm, alignItems: "flex-start" },
  step: { width: 25, height: 25, borderRadius: BorderRadius.full, alignItems: "center", justifyContent: "center", backgroundColor: Palette.forest },
  stepLocked: { backgroundColor: Colors.textSecondary }, stepText: { color: Colors.textOnDark, fontSize: Typography.fontSize.xs, fontWeight: "700" },
  divider: { height: 1, backgroundColor: Palette.divider, marginVertical: Spacing.md },
  infoRow: { flexDirection: "row", gap: Spacing.sm, marginBottom: Spacing.md },
  infoLabel: { flexBasis: "28%", color: Colors.textSecondary, fontSize: Typography.fontSize.sm },
  infoValue: { flex: 1, color: Palette.navy, fontSize: Typography.fontSize.sm, lineHeight: Typography.lineHeight.normal, fontWeight: "600" },
  row: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm, marginBottom: Spacing.sm },
  option: { flexGrow: 1, flexBasis: 125, padding: Spacing.md, backgroundColor: Palette.card, borderColor: Palette.divider, borderWidth: 1, borderRadius: BorderRadius.card, minHeight: 88 },
  programOption: { flexBasis: 84, minWidth: 84, flexShrink: 1 },
  segment: { flexDirection: "row", backgroundColor: Palette.card, padding: Spacing.xs, borderRadius: BorderRadius.input, marginBottom: Spacing.md },
  segmentOption: { flex: 1, paddingHorizontal: Spacing.sm, paddingVertical: Spacing.md, minHeight: 48, borderRadius: BorderRadius.input, alignItems: "center", justifyContent: "center" },
  segmentSelected: { backgroundColor: Palette.forest }, segmentLabel: { color: Colors.textSecondary, fontSize: Typography.fontSize.xs, fontWeight: "600" }, segmentTextSelected: { color: Colors.textOnDark },
  rate: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm, justifyContent: "space-between", padding: Spacing.base, backgroundColor: Palette.card, borderRadius: BorderRadius.input, marginTop: Spacing.md, marginBottom: Spacing.sm },
  rateValue: { color: Palette.forest, fontSize: Typography.fontSize.base, fontWeight: "700" },
  warning: { padding: Spacing.md, backgroundColor: Palette.warningSurface, color: Palette.warningText, lineHeight: Typography.lineHeight.normal, borderRadius: BorderRadius.input, marginVertical: Spacing.md },
  action: { marginTop: Spacing.md },
});
