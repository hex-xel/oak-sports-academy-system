import {SubmittedValidId} from "./SubmittedValidId";
import { useEffect, useRef, useState, type ElementRef } from "react";
import { useRouter } from "expo-router";
import { ActivityIndicator, Keyboard, Linking, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { StudentProfileContact, StudentProfileSnapshot } from "@oak/shared";
import { OutlineButton } from "../../components/OutlineButton";
import { PrimaryButton } from "../../components/PrimaryButton";
import { BorderRadius, RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";
import { api, ApiClientError } from "../../lib/api";
import { InlineNotice } from "../registration/components/InlineNotice";
import { RegistrationTextField } from "../registration/components/RegistrationTextField";
import { SectionCard } from "../registration/components/SectionCard";
import { SelectField } from "../registration/components/SelectField";
import { GENDER_OPTIONS, RELATIONSHIP_OPTIONS, toRelationship, type GuardianDraft, type RegistrationErrors } from "../registration/types";
import { formatMobileNational, mobileDigits, MOBILE_NUMBER_MAX_LENGTH, validateContactDetails } from "../registration/validation";
import { ProfileDetailHeader } from "./ProfileDetailHeader";
import { ProfilePhotoEditor } from "./ProfilePhotoEditor";

type Profile = NonNullable<StudentProfileSnapshot["profile"]>;
type Draft = Omit<StudentProfileContact, "guardian"> & { guardian: GuardianDraft };
type LoadState = { status: "loading" } | { status: "error"; message: string; denied: boolean } |
  { status: "loaded"; profile: Profile | null };

const addressFields = [
  { key: "houseAndLot", label: "House and Lot", limit: 255 },
  { key: "barangay", label: "Barangay", limit: 100 },
  { key: "municipality", label: "Municipality", limit: 100 },
  { key: "province", label: "Province", limit: 100 },
] as const;

function readProfile(raw: unknown, studentId: string): Profile | null {
  const response = raw as Partial<StudentProfileSnapshot> | null;
  if (response?.studentId !== studentId) throw new ApiClientError("INVALID_RESPONSE");
  const profile = response.profile;
  if (profile === null) return null;
  if (!profile || !Number.isInteger(profile.age) || profile.age < 0 ||
    ![profile.firstName, profile.surname, profile.gender, profile.dateOfBirth, profile.mobile,
      ...addressFields.map(field => profile[field.key])].every(value => typeof value === "string") ||
    !/^\d{4}-\d{2}-\d{2}$/.test(profile.dateOfBirth) || !Number.isFinite(Date.parse(profile.dateOfBirth)) ||
    (profile.middleName !== null && typeof profile.middleName !== "string") ||
    (profile.guardian !== undefined && (!profile.guardian ||
      !toRelationship(profile.guardian.relationship) ||
      ![profile.guardian.name, profile.guardian.occupation, profile.guardian.contact]
        .every(value => typeof value === "string")))) throw new ApiClientError("INVALID_RESPONSE");
  return profile;
}

function draftFrom(profile: Profile): Draft {
  const { mobile, houseAndLot, barangay, municipality, province, guardian } = profile;
  return { mobile, houseAndLot, barangay, municipality, province,
    guardian: guardian ?? { name: "", relationship: null, occupation: "", contact: "" } };
}

function failureMessage(error: unknown, saving: boolean): string {
  if (error instanceof ApiClientError) {
    if (error.status === 403) return "Your account does not have access to this profile action.";
    if (error.code === "NETWORK_ERROR" || error.code === "TIMEOUT") return error.message;
    if (error.code === "VALIDATION_ERROR") return "Review your contact and guardian details before saving again.";
  }
  return saving ? "Unable to save your changes. Please try again." : "Unable to load your profile. Please try again.";
}

/**
 * Displays the Student's submitted profile and edits their permitted contact fields.
 * @param props Verified Student ID. The parent keys this screen by account.
 * @returns A protected detail screen with explicit load, edit and save states.
 * @remarks Drafts stay in memory. Saves commit through the authenticated API.
 */
export function ProfileManagement({ studentId }: { studentId: string }): React.JSX.Element {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<RegistrationErrors>({});
  const [feedback, setFeedback] = useState<{ tone: "error" | "success"; message: string }>();
  const [saving, setSaving] = useState(false);
  const [photoLocked,setPhotoLocked] = useState(false);
  const scroll = useRef<ElementRef<typeof ScrollView>>(null);
  const sectionY = useRef({ contact: 0, guardian: 0 });
  const inFlight = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    void api.request("/student/profile", "GET").then(raw => {
      const profile = readProfile(raw, studentId);
      if (active) setLoad({ status: "loaded", profile });
    }).catch((error: unknown) => {
      if (active) setLoad({ status: "error", message: failureMessage(error, false),
        denied: error instanceof ApiClientError && error.status === 403 });
    });
    return () => { active = false; mounted.current = false; };
  }, [attempt, studentId]);

  const profile = load.status === "loaded" ? load.profile : null;
  const minor = profile !== null && profile.age < 18;
  const values = draft ?? (profile && draftFrom(profile));
  const editable = draft !== null && !saving;

  const change = (key: keyof RegistrationErrors, update: (previous: Draft) => Draft) => {
    if (inFlight.current) return;
    setDraft(previous => previous && update(previous));
    setErrors(previous => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setFeedback(undefined);
  };

  const leaveEdit = () => {
    if (inFlight.current) return;
    Keyboard.dismiss();
    setDraft(null);
    setErrors({});
    setFeedback(undefined);
  };

  const save = async () => {
    if (!draft || !profile || inFlight.current || photoLocked) return;
    const issues = validateContactDetails({ ...draft, dateOfBirth: profile.dateOfBirth }, minor);
    setErrors(issues);
    if (Object.keys(issues).length) {
      const contactInvalid = issues.mobile || addressFields.some(({ key }) => issues[key]);
      const section = contactInvalid ? "contact" : "guardian";
      scroll.current?.scrollTo({ y: sectionY.current[section], animated: true });
      setFeedback({ tone: "error", message: "Check the highlighted fields before saving." });
      return;
    }
    const { guardian, ...rest } = draft;
    const contact: StudentProfileContact = {
      ...rest, mobile: mobileDigits(draft.mobile), houseAndLot: draft.houseAndLot.trim(), barangay: draft.barangay.trim(),
      municipality: draft.municipality.trim(), province: draft.province.trim(),
      ...(minor && guardian.relationship && { guardian: { ...guardian, relationship: guardian.relationship,
        name: guardian.name.trim(), occupation: guardian.occupation.trim(), contact: mobileDigits(guardian.contact) } }),
    };
    Keyboard.dismiss();
    inFlight.current = true;
    setSaving(true);
    setFeedback(undefined);
    try {
      const updated = readProfile(await api.request("/student/profile", "PATCH", { expectedStudentId: studentId, contact }), studentId);
      if (!updated) throw new ApiClientError("INVALID_RESPONSE");
      if (mounted.current) {
        setLoad({ status: "loaded", profile: updated });
        setDraft(null);
        setFeedback({ tone: "success", message: "Profile saved." });
        scroll.current?.scrollTo({ y: 0, animated: true });
      }
    } catch (error) {
      if (mounted.current) setFeedback({ tone: "error", message: failureMessage(error, true) });
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  return (
    <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ProfileDetailHeader title="Profile Management" disabled={saving || photoLocked}
        onBack={() => router.dismissTo("/profile")} />
      <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={{
        paddingTop: Spacing.md, paddingLeft: insets.left + Spacing.base, paddingRight: insets.right + Spacing.base,
        paddingBottom: insets.bottom + Spacing.xl,
      }}>
        {load.status === "loading" && <SectionCard>
          <ActivityIndicator color={Palette.forest} />
          <Text style={styles.status} accessibilityLiveRegion="polite">Loading your profile…</Text>
        </SectionCard>}
        {load.status === "error" && <SectionCard>
          <InlineNotice tone="error" message={load.message} />
          {!load.denied && <OutlineButton label="Try again" onPress={() => {
            setLoad({ status: "loading" });
            setAttempt(previous => previous + 1);
          }} />}
        </SectionCard>}
        {load.status === "loaded" && !profile && <SectionCard title="No profile on file">
          <Text style={styles.status}>Contact the academy if you have already submitted your registration.</Text>
        </SectionCard>}
        {profile && values && <>
          {feedback?.tone === "success" && <InlineNotice {...feedback} />}
          <SectionCard title="Photo & Valid ID">
            <ProfilePhotoEditor studentId={studentId} name={`${profile.firstName} ${profile.surname}`} disabled={saving} onLock={setPhotoLocked} />
            <SubmittedValidId key={studentId} studentId={studentId} />
          </SectionCard>
          <SectionCard title="Personal Information">
            <InlineNotice tone="info" message="Email the academy to request a correction to your name, gender or date of birth. Include your registered email and the field you need corrected." />
            <Text selectable style={styles.status}>contact@example.org</Text>
            <OutlineButton label="Email the academy" style={{ marginTop: Spacing.md }} disabled={saving} onPress={() => {
              void Linking.openURL("mailto:contact@example.org?subject=Profile%20correction%20request").catch(() => {
                // The address is selectable for devices without an email handler.
              });
            }} />
            <ReadField label="First Name" value={profile.firstName} />
            <ReadField label="Middle Name" value={profile.middleName || "—"} />
            <ReadField label="Surname" value={profile.surname} />
            <View style={styles.row}>
              <View style={styles.column}><ReadField label="Gender" value={GENDER_OPTIONS.find(option => option.value === profile.gender)?.label ?? profile.gender} /></View>
              <View style={styles.column}><ReadField label="Date of Birth" value={formatBirthDate(profile.dateOfBirth)} /></View>
            </View>
            <ReadField label="Age" value={String(profile.age)} />
          </SectionCard>
          <View onLayout={event => { sectionY.current.contact = event.nativeEvent.layout.y; }}><SectionCard title="Contact Details">
            <RegistrationTextField label="Mobile Number" prefix="+63" keyboardType="phone-pad"
              maxLength={MOBILE_NUMBER_MAX_LENGTH}
              value={formatMobileNational(values.mobile)} disabled={!editable} error={errors.mobile ?? ""}
              onChangeText={text => change("mobile", old => ({ ...old, mobile: formatMobileNational(text) }))} />
            <Text accessibilityRole="header" style={styles.addressHeading}>Address</Text>
            {addressFields.map(({ key, label, limit }) => <RegistrationTextField key={key} label={label}
              value={values[key]} disabled={!editable} maxLength={limit} error={errors[key] ?? ""}
              onChangeText={text => change(key, old => ({ ...old, [key]: text }))} />)}
          </SectionCard></View>
          {minor && <View onLayout={event => { sectionY.current.guardian = event.nativeEvent.layout.y; }}><SectionCard title="Parent / Guardian Information">
            <InlineNotice tone="warning" message="Guardian details are required for students under 18." />
            <RegistrationTextField label="Parent / Guardian Name" value={values.guardian.name} disabled={!editable}
              maxLength={200} error={errors.guardianName ?? ""} onChangeText={text =>
                change("guardianName", old => ({ ...old, guardian: { ...old.guardian, name: text } }))} />
            {editable ? <SelectField label="Relationship to Student" value={values.guardian.relationship}
              placeholder="Select relationship" options={RELATIONSHIP_OPTIONS} error={errors.guardianRelationship}
              onChange={value => change("guardianRelationship", old => ({ ...old, guardian: { ...old.guardian,
                relationship: toRelationship(value) } }))} /> : <ReadField label="Relationship to Student"
              value={RELATIONSHIP_OPTIONS.find(option => option.value === values.guardian.relationship)?.label ?? "—"} />}
            <RegistrationTextField label="Parent / Guardian Occupation" value={values.guardian.occupation} disabled={!editable}
              maxLength={100} error={errors.guardianOccupation ?? ""} onChangeText={text =>
                change("guardianOccupation", old => ({ ...old, guardian: { ...old.guardian, occupation: text } }))} />
            <RegistrationTextField label="Parent / Guardian Contact Number" prefix="+63" keyboardType="phone-pad"
              maxLength={MOBILE_NUMBER_MAX_LENGTH}
              value={formatMobileNational(values.guardian.contact)} disabled={!editable} error={errors.guardianContact ?? ""}
              onChangeText={text => change("guardianContact", old => ({ ...old, guardian: { ...old.guardian,
                contact: formatMobileNational(text) } }))} />
          </SectionCard></View>}
          {draft ? <View style={styles.actions}>
            {feedback?.tone === "error" && <InlineNotice {...feedback} />}
            <OutlineButton label="Cancel" disabled={saving || photoLocked} onPress={leaveEdit} />
            <PrimaryButton label="Save changes" variant="gold" loading={saving} disabled={photoLocked} loadingLabel="Saving changes…" onPress={() => void save()} />
          </View> : <PrimaryButton label="Edit" variant="forest" disabled={photoLocked} onPress={() => {
            setFeedback(undefined);
            setDraft(draftFrom(profile));
          }} />}
        </>}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function ReadField({ label, value }: { label: string; value: string }) {
  return <View style={styles.readField} accessible accessibilityLabel={`${label}, ${value}`}>
    <Text style={styles.label}>{label}</Text>
    <Text style={styles.readValue}>{value}</Text>
  </View>;
}

function formatBirthDate(iso: string): string {
  return new Intl.DateTimeFormat("en-PH", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(iso));
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Palette.page },
  status: { fontSize: Typography.fontSize.sm, color: Palette.navy, marginTop: Spacing.sm },
  addressHeading: { color: Palette.navy, fontWeight: Typography.fontWeight.semibold, marginBottom: Spacing.md },
  row: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.md },
  column: { flexGrow: 1, flexBasis: 120 },
  readField: { marginBottom: Spacing.md, gap: Spacing.xs },
  label: { color: Palette.navy, fontSize: Typography.fontSize.sm, fontWeight: Typography.fontWeight.medium },
  readValue: { color: Palette.navy, backgroundColor: Palette.page, borderRadius: BorderRadius.input,
    borderColor: Palette.divider, borderWidth: 1, padding: Spacing.md, fontSize: Typography.fontSize.base },
  actions: { gap: Spacing.sm },
});
