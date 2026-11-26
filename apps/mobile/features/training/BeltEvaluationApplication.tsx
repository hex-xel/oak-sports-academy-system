import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { OutlineButton } from "../../components/OutlineButton";
import { PrimaryButton } from "../../components/PrimaryButton";
import { RegistrationColors, Spacing } from "../../constants/theme";
import { api } from "../../lib/api";
import {useRouter} from "expo-router";
import {parseBeltApplicationStatus,type BeltApplicationStatus} from "./belt-application-status";

const path = "/student/training/belt-evaluation-application";

/**
 * Read and submit the signed-in student's belt evaluation application.
 * @param props Refresh token from Training and optional heading for the standalone card.
 * @returns The application action or current status.
 */
export function BeltEvaluationApplication({ refreshToken, standalone = false }: {
  refreshToken: number;
  standalone?: boolean;
}): React.JSX.Element {
  const [status, setStatus] = useState<BeltApplicationStatus | null>(null);
  const router=useRouter();
  const [activity, setActivity] = useState<"loading" | "submitting" | null>("loading");
  const [error, setError] = useState(false);
  const generation = useRef(0);
  const busy = useRef(false);

  const load = useCallback(async (submit = false) => {
    if (busy.current) return;
    busy.current = true;
    const request = ++generation.current;
    setActivity(submit ? "submitting" : "loading");
    setError(false);
    try {
      const raw = submit ? await api.request(path, "POST", {}) : await api.request(path, "GET");
      if (generation.current === request) setStatus(parseBeltApplicationStatus(raw));
    } catch {
      if (generation.current === request) setError(true);
    } finally {
      if (generation.current === request) {
        busy.current = false;
        setActivity(null);
      }
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { generation.current += 1; busy.current = false; };
  }, [load, refreshToken]);

  return (
    <View style={styles.content}>
      {standalone && <Text accessibilityRole="header" style={styles.heading}>Belt evaluation</Text>}
      <View accessibilityLiveRegion="polite" style={styles.content}>
        {activity === "loading" ? <Text style={styles.body}>Loading your application status…</Text>
          : error ? <>
            <Text style={styles.body}>Application status could not be confirmed.</Text>
            <OutlineButton label="Retry application status" onPress={() => { void load(); }} />
          </> : status?.pending ? <Text style={styles.body}>Application pending academy review.</Text>
          : status?.reviewed ? <>
            <Text style={styles.body}>Application reviewed by the academy. Check Schedule for a published evaluation appointment.</Text>
            <OutlineButton label="View Schedule" onPress={()=>router.push("/schedule")}/>
          </>
          : status?.eligible ? (
            <PrimaryButton label="Apply for evaluation" variant="gold"
              loading={activity === "submitting"} loadingLabel="Submitting application…"
              onPress={() => { void load(true); }} />
          ) : <Text style={styles.body}>Belt evaluation applications are currently unavailable for your account.</Text>}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { gap: Spacing.base },
  heading: { color: RegistrationColors.navy, fontSize: 16, fontWeight: "600" },
  body: { color: RegistrationColors.navy, fontSize: 14, lineHeight: 22 },
});
