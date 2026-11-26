"use client";

import { AdminProgress } from "../AdminProgress";
import { useEffect, useRef, useState } from "react";
import type { AdminTrainingSession, AdminSchedulePage, AdminSchedulingWorkspace, SchedulingResource, SchedulingAvailability, SchedulingBand, SchedulingCandidatePage } from "@shared/scheduling";
import { ScheduleSetup } from "./ScheduleSetup";
import { Module3Planner } from "./Module3Planner";
import { TimeField } from "./TimeField";
import { checkAssessmentConflicts } from "./assessment-conflicts";
import { singleAcademyCoach } from "./single-coach";
import { ScheduleFailure, scheduleRequest, manilaDate, manilaTime, manilaInstant, formatManilaTime, clock12, sessionInterval, scheduleBounds, trainingTitle, schedulingReceiptMatches, type ScheduleAction } from "./schedule-client";
import "./schedule.css";

type Page<T> = { items: T[]; nextCursor: string | null };
type Fields = { date: string; time: string; endDate: string; endTime: string; ageBandId: string; coachId: string; areaId: string; studentType: string; module: string; classType: "GROUP" | "ELITE"; program: string; capacity: string };
const blank = (): Fields => ({ date: manilaDate(), time: "", endDate: manilaDate(), endTime: "", ageBandId: "", coachId: "", areaId: "", studentType: "newly-white-belt", module: "1", classType: "GROUP", program: "", capacity: "10" });
function fieldsFor(row: AdminTrainingSession): Fields { return { date: manilaDate(row.startsAt), time: manilaTime(row.startsAt), endDate: manilaDate(row.endsAt), endTime: manilaTime(row.endsAt), ageBandId: row.ageBand.id,
  coachId: row.coach.id, areaId: row.area.id, studentType: row.trainingKind === "module-1-group" || row.trainingKind === "module-2-group" ? "newly-white-belt" : "experienced", module: row.module === 1 ? "1" : row.module === 2 || row.trainingKind === "module-2-group" ? "2" : "", classType: row.trainingKind === "experienced-elite" ? "ELITE" : "GROUP", program: row.program ?? "", capacity: String(row.capacity) }; }
function eligibilityReason(reason: string | null): string {
  const reasons: Record<string, string> = { AGE_BAND: "Outside this session's age group.", TRAINING_TYPE: "Package module or program does not match this class.",
    PAID_VALIDITY: "No current paid package covers the full session.", PREFERENCE: "The class does not match the package's weekday/weekend preference.",
    WEEKLY_LIMIT: "Weekly class limit reached.", RESERVATION_BUDGET: "No unreserved package sessions remain.", OVERLAP: "Already assigned to another class at this time." };
  return reason ? reasons[reason] ?? "Not available for this saved session." : "Not available for this saved session.";
}
const unique = <T extends { id: string }>(old: readonly T[], added: readonly T[]): T[] => [...new Map([...old, ...added].map(row => [row.id, row])).values()];

/**
 * Approved Admin Daily/Weekly Schedule, versioned Draft roster editor, configuration and explicit publication review.
 * @returns Accessible real-data UI with bounded reads and locked original-operation recovery.
 * @remarks No auto-retry, private browser persistence, attendance or later-module activation.
 * Server rechecks every choice; cached candidates and the visual roster never grant scheduling authority.
 */
export function ScheduleManager(): React.JSX.Element {
  const [eliteAvailable, setEliteAvailable] = useState(false);
  const [evaluationLocked, setEvaluationLocked] = useState(false);
  const [evaluationPlanRequest,setEvaluationPlanRequest] = useState(0);
  const [date, setDate] = useState(manilaDate()); const [weekly, setWeekly] = useState(false);
  const [stateFilter, setStateFilter] = useState(""); const [coachFilter, setCoachFilter] = useState(""); const [areaFilter, setAreaFilter] = useState(""); const [bandFilter, setBandFilter] = useState("");
  const [sessions, setSessions] = useState<readonly AdminTrainingSession[]>([]); const [listCursor, setListCursor] = useState<string | null>(null);
  const [coaches, setCoaches] = useState<SchedulingResource[]>([]); const [areas, setAreas] = useState<SchedulingResource[]>([]);
  const [bands, setBands] = useState<SchedulingBand[]>([]); const [windows, setWindows] = useState<SchedulingAvailability[]>([]);
  const [cursors, setCursors] = useState({ coach: null as string | null, area: null as string | null, availability: null as string | null });
  const [mode, setMode] = useState<"list" | "editor" | "setup">("list"); const [detail, setDetail] = useState<AdminTrainingSession | null>(null);
  const [fields, setFields] = useState<Fields>(blank); const [selected, setSelected] = useState<string[]>([]);
  const [candidates, setCandidates] = useState<SchedulingCandidatePage>({ items: [], nextCursor: null }); const [search, setSearch] = useState(""); const [showUnavailable, setShowUnavailable] = useState(false);
  const [loading, setLoading] = useState(true); const [reading, setReading] = useState(false); const [ready, setReady] = useState(false);
  const [stale, setStale] = useState(false); const [progress, setProgress] = useState(""); const busy = Boolean(progress); const [offline, setOffline] = useState(false);
  const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [denied, setDenied] = useState<number | null>(null);
  const [review, setReview] = useState<ScheduleAction | null>(null); const [pending, setPending] = useState<ScheduleAction | null>(null);
  const [reviewReason, setReviewReason] = useState(""); const [reasonError, setReasonError] = useState("");
  const reasonInput = useRef<HTMLTextAreaElement>(null);
  const [unknown, setUnknown] = useState(false); const [setupKey, setSetupKey] = useState(0);
  const [retryAt, setRetryAt] = useState(0); const [, tick] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null); const cancel = useRef<HTMLButtonElement>(null); const reviewButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null); const errorNode = useRef<HTMLDivElement>(null); const mounted = useRef(true);
  const epoch = useRef(0); const rangeGeneration = useRef(0); const detailGeneration = useRef(0); const candidateGeneration = useRef(0);
  const windowGeneration = useRef(0); const viewGeneration = useRef(0); const candidateNames = useRef(new Map<string, string>());
  const opener = useRef<HTMLElement | null>(null);
  const lastView = useRef(`${date}/${weekly}/${stateFilter}/${coachFilter}/${areaFilter}/${bandFilter}`);
  const inFlight = useRef(false); const pendingRef = useRef<ScheduleAction | null>(null);
  const bounds = scheduleBounds(date, weekly); const retrySeconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
  const cooling = retrySeconds > 0; const retryLabel = `${Math.floor(retrySeconds / 60)}m ${String(retrySeconds % 60).padStart(2, "0")}s`;
  const [checkingConflict, setCheckingConflict] = useState(false);
  const checkingRef = useRef(false);
  const academyCoach = singleAcademyCoach(coaches, !!cursors.coach);
  const locked = evaluationLocked || checkingConflict || busy || loading || !!pending || stale || !ready || offline || !!denied || cooling;
  const detailsChanged = !!detail && JSON.stringify(fields) !== JSON.stringify(fieldsFor(detail));
  const rosterChanged = !!detail && [...selected].sort().join() !== detail.roster.map(row => row.studentId).sort().join();
  const dirty = detailsChanged || rosterChanged; const future = !detail || Date.parse(detail.startsAt) > Date.now();
  const editable = !detail || detail.status !== "Cancelled" && future;
  const canPlan = bands.length > 0 && !!academyCoach && areas.some(row => row.active);
  const elite = fields.classType === "ELITE"; const minimumRoster = elite ? 1 : 3;
  const eliteUnavailable = elite && !eliteAvailable;
  const proposedKind = elite ? "experienced-elite" : fields.studentType === "newly-white-belt" ? fields.module === "2" ? "module-2-group" : "module-1-group" : "experienced-group";
  let duration: number | null = null;
  try { duration = sessionInterval(fields.date, fields.time, fields.endDate, fields.endTime).minutes; } catch { /* Incomplete fields stay editable until validated on save. */ }
  const bandTitle = (id: string) => { const row = bands.find(item => item.id === id); return row ? `${row.minAge}${row.maxAge === null ? "+" : `–${row.maxAge}`} years` : "Choose an age group"; };

  function report(failure: unknown) {
    if (!mounted.current) return;
    const status = failure instanceof ScheduleFailure ? failure.status : 0;
    if (failure instanceof ScheduleFailure && status === 429) setRetryAt(old => Math.max(old, Date.now() + (failure.retryAfterSeconds ?? 60) * 1000));
    if (status === 401 || status === 403) {
      epoch.current++; detailGeneration.current++; candidateGeneration.current++; setDenied(status);
      setSessions([]); setCoaches([]); setAreas([]); setBands([]); setWindows([]); setDetail(null); setSelected([]); setFields(blank()); setEliteAvailable(false);
      setCandidates({ items: [], nextCursor: null }); setReview(null); setPending(null); pendingRef.current = null; setUnknown(false); dialog.current?.close();
      candidateNames.current.clear(); setSearch(""); setNotice(""); setReviewReason(""); setReasonError("");
    }
    setError(failure instanceof Error ? failure.message : "Could not load scheduling data. Please retry.");
  }
  async function loadRange(cursor?: string, interactive = false) {
    if (!cursor) windowGeneration.current++;
    const generation = ++rangeGeneration.current; const current = epoch.current;
    const query = new URLSearchParams({ ...bounds, limit: "20", ...(stateFilter ? { state: stateFilter } : {}), ...(coachFilter ? { coachId: coachFilter } : {}),
      ...(bandFilter ? { ageBandId: bandFilter } : {}), ...(areaFilter ? { areaId: areaFilter } : {}), ...(cursor ? { cursor } : {}), ...(interactive ? { activity: "interactive" } : {}) });
    const result = cursor ? await scheduleRequest<AdminSchedulePage>(`sessions?${query}`) : await scheduleRequest<AdminSchedulingWorkspace>(`workspace?${query}`);
    if (!mounted.current || current !== epoch.current || generation !== rangeGeneration.current) return;
    const page = "sessions" in result ? result.sessions : result;
    if ("sessions" in result) {
      setEliteAvailable(result.eliteSchedulingAvailable === true);
      setCoaches([...result.coaches.items]); setAreas([...result.areas.items]); setBands([...result.bands]); setWindows([...result.windows.items]);
      setCursors({ coach: result.coaches.nextCursor, area: result.areas.nextCursor, availability: result.windows.nextCursor }); setReady(true);
    }
    setSessions(old => cursor ? unique(old, page.items) : page.items); setListCursor(page.nextCursor);
  }
  async function loadWindows(cursor?: string) {
    const current = epoch.current; const generation = ++windowGeneration.current;
    const page = await scheduleRequest<Page<SchedulingAvailability>>(`config?${new URLSearchParams({ kind: "availability", ...bounds, limit: "50", ...(cursor ? { cursor } : {}) })}`);
    if (!mounted.current || current !== epoch.current || generation !== windowGeneration.current) return;
    setWindows(old => cursor ? unique(old, page.items) : page.items); setCursors(old => ({ ...old, availability: page.nextCursor }));
  }
  async function loadCandidates(id: string, cursor?: string, term = search, interactive = false, includeUnavailable = showUnavailable) {
    const generation = ++candidateGeneration.current; const current = epoch.current;
    const page = await scheduleRequest<SchedulingCandidatePage>(`eligible-students?${new URLSearchParams({ sessionId: id, limit: "20", eligibleOnly: includeUnavailable ? "false" : "true", ...(term.trim() ? { search: term.trim() } : {}), ...(cursor ? { cursor } : {}), ...(interactive ? { activity: "interactive" } : {}) })}`);
    if (!mounted.current || current !== epoch.current || generation !== candidateGeneration.current) return;
    page.items.forEach(row => candidateNames.current.set(row.studentId, row.studentName));
    setCandidates(old => ({ items: cursor ? [...new Map([...old.items, ...page.items].map(row => [row.studentId, row])).values()] : page.items, nextCursor: page.nextCursor }));
  }
  async function openSession(id: string, preserve = false, interactive = false) {
    const generation = ++detailGeneration.current; const current = epoch.current; setReading(true);
    try {
      const row = await scheduleRequest<AdminTrainingSession>(`sessions/${id}${interactive ? "?activity=interactive" : ""}`);
      if (!mounted.current || current !== epoch.current || generation !== detailGeneration.current) return;
      setDetail(row); setMode("editor"); setCoaches(old => unique(old, [row.coach])); setAreas(old => unique(old, [row.area]));
      if (!preserve || row.status === "Cancelled") { setReviewReason(""); setReasonError(""); setFields(fieldsFor(row)); setSelected(row.roster.map(item => item.studentId)); setSearch(""); setShowUnavailable(false); candidateNames.current.clear(); row.roster.forEach(item => candidateNames.current.set(item.studentId, item.studentName)); }
      setCandidates({ items: [], nextCursor: null }); if (row.status !== "Cancelled" && Date.parse(row.startsAt) > Date.now()) await loadCandidates(row.id, undefined, preserve ? search : "", false, preserve ? showUnavailable : false);
    } catch (failure) { if (mounted.current && generation === detailGeneration.current) setStale(true); throw failure; }
    finally { if (mounted.current && generation === detailGeneration.current) setReading(false); }
  }
  async function reload() {
    if (inFlight.current || pendingRef.current || cooling) return; setLoading(true); setError("");
    try { await loadRange(undefined, true); if (detail) await openSession(detail.id, true); if (mounted.current) setStale(false); }
    catch (failure) { setStale(true); report(failure); } finally { if (mounted.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true; setOffline(!navigator.onLine);
    const off = () => setOffline(true); const on = () => setOffline(false);
    window.addEventListener("offline", off); window.addEventListener("online", on);
    return () => { mounted.current = false; epoch.current++; window.removeEventListener("offline", off); window.removeEventListener("online", on); };
  }, []);
  useEffect(() => {
    if (denied) return; setLoading(true); setError("");
    const current = ++viewGeneration.current;
    const key = `${date}/${weekly}/${stateFilter}/${coachFilter}/${areaFilter}/${bandFilter}`; const interactive = key !== lastView.current; lastView.current = key;
    void loadRange(undefined, interactive).catch(failure => { if (current === viewGeneration.current) { setStale(true); report(failure); } }).finally(() => { if (mounted.current && current === viewGeneration.current) setLoading(false); });
  }, [date, weekly, stateFilter, coachFilter, areaFilter, bandFilter]);
  useEffect(() => { const timer = window.setInterval(() => tick(value => value + 1), 30_000); return () => window.clearInterval(timer); }, []);
  useEffect(() => { if (review) { dialog.current?.showModal(); cancel.current?.focus(); } }, [review]);
  useEffect(() => { if (error) errorNode.current?.focus(); }, [error]);
  useEffect(() => {
    if (retryAt <= Date.now()) return;
    const timer = window.setInterval(() => { tick(value => value + 1); if (Date.now() >= retryAt) window.clearInterval(timer); }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  useEffect(() => {
    if (!pending) return; const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);

  async function finished(action: ScheduleAction, receipt: unknown) {
    if (!mounted.current) return;
    if (!schedulingReceiptMatches(action, receipt)) {
      setUnknown(true); setError("The response could not confirm the original operation. Check its result before making another change."); return;
    }
    pendingRef.current = null; setPending(null); setUnknown(false); setError(""); setReviewReason(""); setReasonError("");
    const value = receipt as { targetId?: string; status?: string; warnings?: unknown[] };
    setNotice(`${action.kind === "config" ? action.path === "availability-pair" ? "Coach and training area availability saved." : "Schedule setup saved." : action.intent === "cancel" ? "Class cancelled. History retained; future reservations released." : action.intent === "revise" ? "Schedule change saved." : value.status === "Published" ? "Class published." : "Draft saved."}${value.warnings?.length ? " Some Students are below their selected weekly frequency; review the remaining week." : ""}`);
    try {
      if (action.kind === "config") { setSetupKey(old => old + 1); await loadRange(); }
      else {
        // Adopt the committed identity/version before refreshing auxiliary lists. A failed
        // list refresh must never leave a saved new class looking like an unsaved form.
        const id = value.targetId ?? action.targetId; if (id) await openSession(id);
        await loadRange();
      }
      setStale(false);
    } catch (failure) { setStale(true); report(failure); }
  }
  async function commit(action: ScheduleAction, replay = false) {
    if (inFlight.current || (!replay && pendingRef.current)) return;
    inFlight.current = true;
    setProgress(action.intent === "cancel" ? "Cancelling session…" : action.path.endsWith("/publish") ? "Publishing session…" : action.kind === "config" ? "Saving schedule setup…" : "Saving session changes…");
    setReview(null); dialog.current?.close(); setError("");
    pendingRef.current = action; setPending(action); setUnknown(false);
    let result: unknown; let succeeded = false;
    try { result = await scheduleRequest(action.path, action.method, action.body); succeeded = true; }
    catch (failure) {
      if (replay && failure instanceof ScheduleFailure && failure.status === 429) {
        setUnknown(true); report(failure);
      } else if (failure instanceof ScheduleFailure && (failure.status === 0 || failure.status >= 500)) {
        setUnknown(true); setError("The save result is unknown. Keep this page open and check the original operation. Do not submit a new change.");
      } else {
        pendingRef.current = null; setPending(null);
        if (failure instanceof ScheduleFailure && failure.status === 409) {
          setStale(true);
          try {
            if (action.targetId) await openSession(action.targetId, true);
            await loadRange(); setStale(false);
            if (action.kind === "config") {
              setNotice("Current setup records refreshed. Your availability or resource changes were not saved.");
              report(failure);
            } else setNotice("Current records refreshed. Your changes were not saved; review the latest session and your choices before saving again.");
          } catch (refreshFailure) { report(refreshFailure); }
        } else report(failure);
      }
    }
    try { if (succeeded) await finished(action, result); }
    finally { inFlight.current = false; if (mounted.current) setProgress(""); }
  }
  async function reconcile() {
    const action = pendingRef.current; if (!action || inFlight.current) return;
    inFlight.current = true; setProgress("Checking the original schedule operation…");
    try {
      const value = await scheduleRequest<{ found: boolean; receipt?: unknown }>(`operations/${String(action.body.operationId)}`);
      if (value.found) await finished(action, value.receipt);
      else setError("No recorded result yet. Keep the original choices locked. You may explicitly retry the original operation.");
    } catch (failure) { report(failure); }
    finally { inFlight.current = false; if (mounted.current) setProgress(""); }
  }
  function plan() { detailGeneration.current++; candidateGeneration.current++; candidateNames.current.clear(); setDetail(null); setFields({ ...blank(), date: date < manilaDate() ? manilaDate() : date, coachId: academyCoach?.id ?? "" }); setSelected([]); setCandidates({ items: [], nextCursor: null }); setSearch(""); setMode("editor"); setNotice(""); }
  function change(key: keyof Fields, value: string) {
    if (key === "classType" && (detail || (value === "ELITE" && !eliteAvailable))) return;
    if (key === "classType" || key === "studentType" || key === "module") { setSelected([]); setCandidates({items:[],nextCursor:null}); }
    setFields(old => {
      const next: Fields = { ...old, [key]: value };
      if (key === "studentType") next.module = value === "newly-white-belt" ? "1" : "";
      if (key === "classType") { next.classType = value === "ELITE" ? "ELITE" : "GROUP"; next.capacity = next.classType === "ELITE" ? "1" : "10"; }
      if (key === "studentType" && value === "newly-white-belt" && old.classType === "ELITE") { next.classType = "GROUP"; next.capacity = "10"; }
      if (next.classType !== old.classType) {
        next.endDate = next.date; next.endTime = "";
        try { const end = new Date(Date.parse(manilaInstant(next.date,next.time)) + (next.classType === "ELITE" ? 60 : 90)*60_000).toISOString(); next.endDate = manilaDate(end); next.endTime = manilaTime(end); }
        catch { /* Complete the start fields before calculating the default end. */ }
      }
      if (key === "date" || key === "time") {
        let minutes: number | null = old.endTime ? null : old.classType === "ELITE" ? 60 : 90;
        try { minutes = sessionInterval(old.date, old.time, old.endDate, old.endTime).minutes; } catch { /* Preserve an explicitly invalid end for correction. */ }
        if (minutes !== null) try {
          const end = new Date(Date.parse(manilaInstant(next.date, next.time)) + minutes * 60_000).toISOString();
          next.endDate = manilaDate(end); next.endTime = manilaTime(end);
        } catch { /* Wait until start fields are complete. */ }
      }
      return next;
    });
  }
  function openReview(action: ScheduleAction) { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setReasonError(""); setReview(action); }
  async function saveDraft(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (locked || !editable) return;
    if (checkingRef.current) return;
    checkingRef.current = true; setCheckingConflict(true);
    try {
      if (!academyCoach) throw new Error("Exactly one active academy coach must be configured before scheduling.");
      if (eliteUnavailable) throw new Error("Elite Training is not currently available for new sessions. Refresh the schedule or choose Group training.");
      const interval = sessionInterval(fields.date, fields.time, fields.endDate, fields.endTime);
      const startsAt = detail && fields.date === manilaDate(detail.startsAt) && fields.time === manilaTime(detail.startsAt) ? detail.startsAt : interval.startsAt;
      const endsAt = detail && fields.endDate === manilaDate(detail.endsAt) && fields.endTime === manilaTime(detail.endsAt) ? detail.endsAt : interval.endsAt;
      if (new Date(startsAt).getTime() <= Date.now()) throw new Error("Choose a future start in Manila time.");
      await checkAssessmentConflicts(startsAt, endsAt, "training");
      if (!mounted.current) return;
      const action: ScheduleAction = { path: `sessions${detail ? `/${detail.id}` : ""}`, method: detail ? "PATCH" : "POST", kind: "session",
        ...(detail ? { targetId: detail.id } : {}), title: "Draft", summary: "Save the complete details and eligible roster as a private Draft.",
        body: { operationId: crypto.randomUUID(), ...(detail ? { expectedVersion: detail.version } : {}), startsAt, endsAt, ageBandId: fields.ageBandId,
          coachId: academyCoach.id, areaId: fields.areaId, studentType: fields.studentType, ...(fields.studentType === "experienced" ? { program: fields.program } : {}),
          ...(elite ? { classType: "ELITE" } : {}), ...(fields.studentType === "newly-white-belt" && fields.module ? {module:Number(fields.module)} : {}), capacity: elite ? 1 : Number(fields.capacity), studentIds: selected } };
      if (detail?.status === "Published") {
        if (selected.length < minimumRoster || selected.length > Number(fields.capacity)) throw new Error(elite ? "A Published private session must retain exactly one eligible Student." : "A Published class must retain 3 to capacity Students. Cancel and replan if needed.");
        openReview({ ...action, intent: "revise", title: "Save this schedule change?", body: { ...action.body, confirmed: true },
          previousSummary: `${trainingTitle(detail.trainingKind, detail.program)} · ${manilaDate(detail.startsAt)} ${formatManilaTime(detail.startsAt)} – ${manilaDate(detail.endsAt)} ${formatManilaTime(detail.endsAt)} · ${detail.coachName} · ${detail.areaName} · ${detail.roster.length}/${detail.capacity} Students`,
          summary: `${trainingTitle(proposedKind,fields.program || null)} · ${fields.date} ${clock12(fields.time)} – ${fields.endDate} ${clock12(fields.endTime)} (Manila) · ${coaches.find(row => row.id === fields.coachId)?.displayName ?? "Coach"} · ${areas.find(row => row.id === fields.areaId)?.displayName ?? "Area"} · ${bandTitle(fields.ageBandId)} · ${selected.length}/${fields.capacity} Students. Eligibility is rechecked before commit.`,
          affectedStudents: detail.roster.map(row => row.studentName), proposedStudents: selected.map(id => candidateNames.current.get(id) ?? detail.roster.find(row => row.studentId === id)?.studentName ?? "Selected Student") });
      } else void commit(action);
    } catch (failure) { report(failure); }
    finally { checkingRef.current = false; if (mounted.current) setCheckingConflict(false); }
  }
  function reviewPublication() {
    if (!detail || detail.status !== "Draft" || locked || eliteUnavailable || dirty || reading || detail.roster.length < minimumRoster) return;
    openReview({ path: `sessions/${detail.id}/publish`, method: "POST", targetId: detail.id, kind: "session", title: elite ? "Publish this private session?" : "Publish this Group class?",
      body: { operationId: crypto.randomUUID(), expectedVersion: detail.version, confirmed: true },
      summary: `${trainingTitle(detail.trainingKind, detail.program)} · ${manilaDate(detail.startsAt)} ${formatManilaTime(detail.startsAt)} – ${manilaDate(detail.endsAt)} ${formatManilaTime(detail.endsAt)} (Manila), ${detail.coachName}, ${detail.areaName}. Publish for ${detail.roster.length}/${detail.capacity} saved Students. Package sessions are reserved, not deducted.` });
  }
  function reviewCancellation() {
    if (!detail || detail.status === "Cancelled" || !future || locked || reading) return;
    openReview({ path: `sessions/${detail.id}/cancel`, method: "POST", targetId: detail.id, kind: "session", intent: "cancel", title: "Cancel this session?",
      body: { operationId: crypto.randomUUID(), expectedVersion: detail.version, confirmed: true },
      summary: `${trainingTitle(detail.trainingKind, detail.program)} · ${manilaDate(detail.startsAt)} ${formatManilaTime(detail.startsAt)} – ${manilaDate(detail.endsAt)} ${formatManilaTime(detail.endsAt)} (Manila) · ${detail.coachName} · ${detail.areaName}. Cancel the saved class and release future reservations. History is retained. No refund, attendance deduction or make-up credit. ${detail.status === "Published" ? "Currently assigned Students receive an in-app cancellation update." : "This Draft was never confirmed to Students."}${dirty ? " Unsaved edits will not be applied." : ""}`,
      affectedStudents: detail.roster.map(row => row.studentName) });
  }
  function confirmReview() {
    if (!review || busy || cooling || offline) return;
    if (review.intent && (!reviewReason.trim() || reviewReason.trim().length > 300)) {
      setReasonError("Enter a reason using 1 to 300 characters."); reasonInput.current?.focus(); return;
    }
    void commit(review.intent ? { ...review, body: { ...review.body, reason: reviewReason.trim() } } : review);
  }
  async function more(kind: "coach" | "area" | "availability") {
    if (locked || reading) return; setReading(true); const current = epoch.current;
    try {
      if (kind === "availability") { if (cursors.availability) await loadWindows(cursors.availability); }
      else if (cursors[kind]) {
        const page = await scheduleRequest<Page<SchedulingResource>>(`config?${new URLSearchParams({ kind, limit: "50", cursor: cursors[kind]! })}`);
        if (!mounted.current || current !== epoch.current) return;
        if (kind === "coach") setCoaches(old => unique(old, page.items)); else setAreas(old => unique(old, page.items));
        setCursors(old => ({ ...old, [kind]: page.nextCursor }));
      }
    } catch (failure) { report(failure); } finally { setReading(false); }
  }

  return <div className="schedule-manager"><header className="schedule-top"><div><p className="muted">Administrator / Schedule</p><h1 ref={heading} tabIndex={-1}>Training schedule</h1>
    <p>{eliteAvailable ? "Group and private training" : "Group training"} · all dates and times use Asia/Manila (UTC+08:00).</p></div><div className="actions"><button className="secondary" disabled={locked} onClick={() => setMode(mode === "setup" ? "list" : "setup")}>{mode === "setup" ? "Back to schedule" : "Manage coaches & areas"}</button>
      <button className="gold" disabled={locked || !canPlan} onClick={plan}>Plan a session</button></div></header>
    {offline && <p className="notice warning" role="status">You are offline. Saved information may be out of date. Reconnect, then retry.</p>}
    {notice && !denied && <p className="notice" role="status">{notice}</p>}
    {error && <div ref={errorNode} tabIndex={-1} className="notice error" role="alert"><p>{error}</p>
      {cooling && <p role="status">Retry available in {retryLabel}. Your form choices and confirmed save result are preserved.</p>}
      {denied === 401 ? <a href="/login?next=%2Fschedule">Sign in again</a> : !denied && !pending && <button className="secondary" disabled={busy || offline || cooling} onClick={() => void reload()}>{cooling ? `Retry in ${retryLabel}` : stale ? "Reload current records" : "Retry loading schedule"}</button>}
    </div>}
    <AdminProgress label={progress || (checkingConflict ? "Checking assessment conflicts…" : loading ? "Loading schedule…" : reading ? "Loading current details…" : "")} />
    {pending && !busy && <div className="notice warning" role="status" aria-live="polite"><strong>{unknown ? "Original operation needs confirmation" : "Saving…"}</strong>
      <p>{pending.title} · Keep this page open. Other changes are locked until the result is confirmed.</p>
      {unknown && <div className="actions"><button disabled={busy || offline || cooling} onClick={() => void reconcile()}>Check original result</button><button className="secondary" disabled={busy || offline || cooling} onClick={() => void commit(pending, true)}>Retry original operation</button></div>}</div>}
    {!denied && <>{ready && !canPlan && mode !== "setup" && <p className="notice">Complete Schedule setup with age groups, exactly one active academy coach and an active training area before planning a class. Add their dated availability together in Schedule setup.</p>}
      <section className="card" aria-label="Schedule view and filters"><fieldset disabled={evaluationLocked || busy || !!pending || offline || cooling}><legend>Daily / Weekly schedule</legend>
      <div className="schedule-toolbar"><div className="schedule-segment"><button type="button" aria-pressed={!weekly} onClick={() => setWeekly(false)}>Daily</button><button type="button" aria-pressed={weekly} onClick={() => setWeekly(true)}>Weekly</button></div>
        <button type="button" className="secondary" onClick={() => { const next = new Date(`${date}T00:00:00Z`); next.setUTCDate(next.getUTCDate() - (weekly ? 7 : 1)); setDate(next.toISOString().slice(0, 10)); }}>Previous {weekly ? "week" : "day"}</button>
        <label>View date<input type="date" required value={date} onChange={event => { if (event.target.value) setDate(event.target.value); }} /></label>
        <button type="button" className="secondary" onClick={() => { const next = new Date(`${date}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + (weekly ? 7 : 1)); setDate(next.toISOString().slice(0, 10)); }}>Next {weekly ? "week" : "day"}</button>
        <label>Status<select value={stateFilter} onChange={event => setStateFilter(event.target.value)}><option value="">All statuses</option><option value="DRAFT">Draft</option><option value="PUBLISHED">Published</option><option value="CANCELLED">Cancelled</option></select></label>
        <label>Coach<select value={coachFilter} onChange={event => setCoachFilter(event.target.value)}><option value="">All coaches</option>{coaches.map(row => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></label>
        <label>Training area<select value={areaFilter} onChange={event => setAreaFilter(event.target.value)}><option value="">All areas</option>{areas.map(row => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></label>
        <label>Age group<select value={bandFilter} onChange={event => setBandFilter(event.target.value)}><option value="">All age groups</option>{bands.map(row => <option key={row.id} value={row.id}>{bandTitle(row.id)}</option>)}</select></label>
        <button type="button" className="secondary" onClick={() => { setStateFilter(""); setCoachFilter(""); setAreaFilter(""); setBandFilter(""); }}>Clear filters</button>
        <button type="button" className="secondary" onClick={() => void reload()}>Refresh</button>
      </div></fieldset></section>

      {mode === "setup" ? <ScheduleSetup key={setupKey} coaches={coaches} areas={areas} bands={bands} windows={windows} viewDate={date} locked={locked || reading} review={openReview} more={kind => void more(kind)} cursors={cursors} /> : <>
        <Module3Planner planRequest={evaluationPlanRequest} from={bounds.from} to={bounds.to} bands={bands} areas={areas} coachName={academyCoach?.displayName ?? null}
          disabled={busy || loading || !!pending || stale || !ready || offline || !!denied || cooling || mode === "editor"} onLock={setEvaluationLocked} />
        <section className="card" aria-labelledby="sessions-title"><div className="schedule-top"><h2 id="sessions-title">{weekly ? "Weekly schedule" : "Daily schedule"}</h2><span>{bounds.from}{weekly ? ` – ${bounds.to}` : ""} · Manila</span></div>
          {!loading && sessions.length === 0 && <div className="schedule-empty"><h3>No sessions in this view</h3><p>Change the date or clear filters. Plan a session once resources and availability are configured.</p></div>}
          <ul className="schedule-records">{sessions.map(row => <li key={row.id}><div><span className={`schedule-badge ${row.status.toLowerCase()}`}>{row.status}</span><h3>{trainingTitle(row.trainingKind, row.program)}</h3>
            <p>{manilaDate(row.startsAt)} · {formatManilaTime(row.startsAt)} – {manilaDate(row.endsAt) !== manilaDate(row.startsAt) ? `${manilaDate(row.endsAt)} ` : ""}{formatManilaTime(row.endsAt)} · {row.roster.length}/{row.capacity} Students</p>
            <small>{row.coachName} · {row.areaName} · {row.ageBand.minAge}{row.ageBand.maxAge === null ? "+" : `–${row.ageBand.maxAge}`} years</small></div>
            <button className="secondary" disabled={locked || reading} onClick={() => void openSession(row.id, false, true).catch(report)}>Manage session</button></li>)}</ul>
          {listCursor && <button className="secondary" disabled={locked || loading} onClick={() => { setLoading(true); void loadRange(listCursor, true).catch(report).finally(() => setLoading(false)); }}>Load more sessions</button>}
        </section>
        {mode === "editor" && <div className="schedule-columns"><div><form className="card" onSubmit={saveDraft}><h2>{detail ? "Session details" : "Plan a Group session"}</h2>
          {detail && <p><span className={`schedule-badge ${detail.status.toLowerCase()}`}>{detail.status}</span> Version {detail.version} · {detail.roster.length}/{detail.capacity} saved Students</p>}
          {!editable && <p className="notice">This session has started or is cancelled. Its saved details are read-only.</p>}
          <fieldset disabled={locked || !editable || reading}><legend className="sr-only">Session choices in Manila time</legend><div className="schedule-fields">
            <label>Date<input required type="date" min={manilaDate()} value={fields.date} onChange={event => change("date", event.target.value)} /></label>
            <TimeField label="Start time (Manila)" id="session-start" value={fields.time} onChange={value => change("time", value)} />
            <label>End date<input required type="date" min={fields.date} value={fields.endDate} onChange={event => change("endDate", event.target.value)} /></label>
            <TimeField label="End time (Manila)" id="session-end" value={fields.endTime} onChange={value => change("endTime", value)} />
            <label>Training type<select value={fields.studentType} disabled={!!detail} onChange={event => { change("studentType", event.target.value); change("program", ""); }}><option value="newly-white-belt">Newly White Belt</option><option value="experienced">Experienced</option></select></label>
            {fields.studentType === "newly-white-belt" && <label>Module<select value={fields.module} disabled={!!detail} aria-describedby="schedule-module-help" onChange={event => {
              if (event.target.value === "3") { setMode("list"); setEvaluationPlanRequest(value=>value+1); return; }
              change("module",event.target.value);
            }}>{detail && !detail.module && fields.module === "" && <option value="">Module not recorded</option>}<option value="1">Module 1 · Introduction and Basic Fundamentals</option><option value="2">Module 2 · Taekwondo Principles and Training Development</option><option value="3" disabled={!!detail}>Module 3 · Evaluation and Belt Promotion{detail ? " (separate evaluation)" : ""}</option></select></label>}
            {fields.studentType === "newly-white-belt" && <p id="schedule-module-help" className="muted">Module 1 and 2 require the matching current paid package. Module 3 opens the separate evaluation planner. A saved class keeps its training type and module; plan a new class to choose another.</p>}
            {fields.studentType === "experienced" && <label>Class format<select value={fields.classType} disabled={!!detail} aria-describedby="schedule-format-help" onChange={event => change("classType",event.target.value)}><option value="GROUP">Regular Training · Group</option><option value="ELITE" disabled={!eliteAvailable}>Elite Training · One-on-One{!eliteAvailable ? " (unavailable)" : ""}</option></select></label>}
            {fields.studentType === "experienced" && <label>Program<select required value={fields.program} onChange={event => change("program", event.target.value)}><option value="">Choose a program</option><option value="kyorugi">Kyorugi</option><option value="poomsae">Poomsae</option><option value="mixed">Mixed</option></select></label>}
            <label>Age group<select required value={fields.ageBandId} onChange={event => change("ageBandId", event.target.value)}><option value="">Choose an age group</option>{bands.map(row => <option key={row.id} value={row.id}>{bandTitle(row.id)}</option>)}</select></label>
            <div><strong>Academy coach</strong><p>{academyCoach?.displayName ?? "Exactly one active coach must be configured."}</p><small>Assigned automatically when saving.</small></div>
            <label>Training area<select required value={fields.areaId} onChange={event => change("areaId", event.target.value)}><option value="">Choose an area</option>{areas.map(row => <option disabled={!row.active} key={row.id} value={row.id}>{row.displayName}{row.active ? "" : " (inactive)"}</option>)}</select></label>
            <label>{elite ? "Capacity (one Student)" : "Capacity (3–10)"}<input required type="number" min={elite ? 1 : 3} max={elite ? 1 : 10} readOnly={elite} step={1} value={fields.capacity} onChange={event => change("capacity", event.target.value)} /></label>
          </div><p id="schedule-format-help" className="muted">{detail ? "The saved class format is retained. Cancel and plan a new session to change between Group and private coaching." : "Newly White Belt Students use Group training. Experienced Students may use Regular Group or available Elite private coaching."}{!eliteAvailable && " Elite Training is not currently available for new sessions."}</p>
          <p id="schedule-duration-help" className="muted">Default duration is {elite ? "60" : "90"} minutes. Edit the end date/time for a different positive duration. The full interval must fit coach/area availability and each Student’s paid validity.</p><button disabled={eliteUnavailable || selected.length > Number(fields.capacity) || (!!detail && !dirty) || (detail?.status === "Published" && selected.length < minimumRoster)}>{detail?.status === "Published" ? "Save schedule changes" : "Save draft"}</button></fieldset>
        </form>
        <section className="card" aria-labelledby="roster-title"><h2 id="roster-title">Student roster</h2><p className="schedule-counter">{selected.length}/{fields.capacity} <small>selected Students</small></p>
          <p className="notice">{elite ? "Publication requires exactly one eligible paid Experienced Student. An empty private session stays Draft." : detail?.status === "Published" ? "Published classes must keep at least 3 eligible Students." : `Fewer than 3 stays Draft. Publication needs 3–${fields.capacity} eligible Students.`} Scheduling reserves sessions without deducting attendance.</p>
          {!detail ? <p>Save the session as a Draft to load its eligible Student list.</p> : !editable ? <ul>{detail.roster.map(row => <li key={row.id}>{row.studentName}</li>)}</ul> : <>
            {detailsChanged && <p className="notice">{detail.status === "Published" ? "Candidate eligibility uses the saved session. Every proposed detail and Student is checked again when the change is confirmed." : "Save the new session details to refresh eligibility before adding Students. You can remove existing selections before saving."}</p>}
            <ul className="schedule-records">{selected.map(id => <li key={id}><span>{detail.roster.find(row => row.studentId === id)?.studentName ?? candidateNames.current.get(id) ?? "Selected Student"}</span>
              <button className="secondary" disabled={locked || reading || !editable} onClick={() => setSelected(old => old.filter(value => value !== id))}>Remove</button></li>)}</ul>
            <p className="muted">{showUnavailable ? "Showing all matches. Available Students appear first among loaded results; unavailable rows show their reasons." : "Showing only available Students, filtered before pagination. Enable Show unavailable Students to investigate a missing match."}</p>
            {selected.length >= Number(fields.capacity) && <p className="notice" role="status">Roster capacity reached. Remove a Student before adding another.</p>}
            <form className="schedule-search" onSubmit={event => { event.preventDefault(); if (!locked) { setReading(true); void loadCandidates(detail.id, undefined, search, true).catch(report).finally(() => setReading(false)); } }}>
              <label>Search paid Students<input maxLength={80} value={search} disabled={locked || !editable} onChange={event => setSearch(event.target.value)} /></label><button disabled={locked || reading || !editable}>Search</button></form>
            <label className="schedule-check"><input type="checkbox" checked={showUnavailable} disabled={locked || reading || !editable}
              onChange={event => { const include = event.target.checked; setShowUnavailable(include); setCandidates({ items: [], nextCursor: null }); setReading(true);
                void loadCandidates(detail.id, undefined, search, true, include).catch(report).finally(() => setReading(false)); }} />
              <span>Show unavailable Students<small>Include other paid Students and the reason they cannot join this session.</small></span></label>
            <div aria-live="polite">{candidates.items.filter(row => row.eligible || selected.includes(row.studentId)).length === 0 && !reading && <p>No available Students match this session and search. Check the class details or enable Show unavailable Students to see why.</p>}
              {[...candidates.items].sort((a, b) => Number(b.eligible) - Number(a.eligible)).map(row => <label className="schedule-check" key={row.studentId}><input type="checkbox" checked={selected.includes(row.studentId)}
                disabled={locked || reading || (!selected.includes(row.studentId) && ((detailsChanged && detail.status === "Draft") || !row.eligible || selected.length >= Number(fields.capacity)))}
                onChange={event => setSelected(old => event.target.checked ? [...new Set([...old, row.studentId])] : old.filter(id => id !== row.studentId))} />
                <span><strong>{row.studentName}</strong><small>{row.eligible ? "Eligible for the saved session; checked again on save" : eligibilityReason(row.reason)}</small></span></label>)}
            </div>{candidates.nextCursor && <button className="secondary" disabled={locked || reading || !editable} onClick={() => { setReading(true); void loadCandidates(detail.id, candidates.nextCursor ?? undefined, search, true).catch(report).finally(() => setReading(false)); }}>Load more matches</button>}
          </>}
        </section></div><aside><section className="card schedule-summary"><h2>Class summary</h2><dl><dt>Class</dt><dd>{trainingTitle(proposedKind,fields.program || null)}</dd>
          <dt>Manila date</dt><dd>{fields.date || "Choose a date"}</dd><dt>Start</dt><dd>{clock12(fields.time) || "Choose a time"}</dd><dt>End</dt><dd>{fields.endDate !== fields.date ? `${fields.endDate} ` : ""}{clock12(fields.endTime) || "Choose an end"}</dd><dt>Duration</dt><dd>{duration === null ? "Choose a valid interval" : `${duration} minutes`}</dd><dt>Age group</dt><dd>{bandTitle(fields.ageBandId)}</dd>
          <dt>Coach</dt><dd>{detail && !editable ? detail.coachName : academyCoach?.displayName ?? "Configure the academy coach"}</dd><dt>Area</dt><dd>{detail && !editable ? detail.areaName : areas.find(row => row.id === fields.areaId)?.displayName ?? "Choose an area"}</dd>
          <dt>Roster</dt><dd>{selected.length}/{fields.capacity}</dd></dl></section>
          <section className="card"><h2>Session actions</h2><p>{detail?.status === "Published" ? "Review complete changes and affected Students before confirming. A reason is required." : detail?.status === "Cancelled" ? `Cancelled: ${detail.cancellationReason ?? "History retained"}` : dirty ? "Save your complete draft changes before reviewing publication." : "Review the actual saved session and roster before confirming."}</p>
            <div className="actions">
              {detail?.status === "Draft" && <button ref={reviewButton} disabled={locked || eliteUnavailable || reading || !detail || detail.status !== "Draft" || dirty || detail.roster.length < minimumRoster || new Date(detail.startsAt).getTime() <= Date.now()} onClick={reviewPublication}>Publish session</button>}
              {detail && detail.status !== "Cancelled" && <button className="danger" disabled={locked || reading || !future} onClick={reviewCancellation}>Cancel session</button>}
            </div>
            {detail && <button className="secondary schedule-reload" disabled={busy || !!pending || reading || cooling} onClick={() => void openSession(detail.id, true).then(() => setStale(false)).catch(report)}>Reload current session</button>}
          </section>
          </aside></div>}
      </>}
    </>}
    <dialog ref={dialog} aria-labelledby="schedule-review-title" onClose={() => { setReview(null); if (!inFlight.current && opener.current?.isConnected && !opener.current.matches(":disabled")) opener.current.focus(); else heading.current?.focus(); }}>
      <h2 id="schedule-review-title">{review?.title}</h2>
      {review?.previousSummary && <><h3>Previously saved</h3><p>{review.previousSummary}</p><h3>Proposed details</h3></>}
      <p>{review?.summary}</p>
      {review?.affectedStudents && <><h3>{review.intent === "cancel" ? "Currently assigned Students" : "Previously assigned Students"}</h3><ul>{review.affectedStudents.map((name, index) => <li key={index}>{name}</li>)}</ul></>}
      {review?.proposedStudents && <><h3>Proposed roster</h3><ul>{review.proposedStudents.map((name, index) => <li key={index}>{name}</li>)}</ul><p>Added and removed Students receive their own assignment updates. Retained Students receive changed details when affected.</p></>}
      {review?.intent && <label>Reason (required, up to 300 characters)<textarea ref={reasonInput} rows={3} maxLength={300} value={reviewReason}
        aria-invalid={!!reasonError} aria-describedby={reasonError ? "schedule-reason-error" : undefined} onChange={event => { setReviewReason(event.target.value); setReasonError(""); }} />
        {reasonError && <span id="schedule-reason-error" role="alert">{reasonError}</span>}</label>}
      {review?.path.endsWith("/publish") && detail && <><h3>Saved roster ({detail.roster.length})</h3><ul>{detail.roster.map(row => <li key={row.id}>{row.studentName}</li>)}</ul></>}
      <p className="muted">The server will recheck current versions and eligibility. Go back makes no changes.</p>
      {review?.kind === "session" && !future && <p role="alert">This class has started. Close this review and reload its saved details.</p>}
      <div className="actions"><button ref={cancel} className="secondary" onClick={() => dialog.current?.close()}>Go back</button><button className={review?.intent === "cancel" ? "danger" : ""} disabled={busy || !review || cooling || offline || (review.kind === "session" && !future)} onClick={confirmReview}>{review?.confirmLabel ?? (review?.intent === "cancel" ? "Cancel session" : review?.path.endsWith("/publish") ? "Publish session" : "Save schedule changes")}</button></div>
    </dialog>
  </div>;
}
