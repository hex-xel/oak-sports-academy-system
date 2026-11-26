"use client";
import {availabilityPair} from "./availability-pair";
import { useEffect, useRef, useState } from "react";
import type { SchedulingResource, SchedulingAvailability, SchedulingBand } from "@shared/scheduling";
import { manilaDate, manilaTime, manilaInstant, clock12, formatManilaTime, type ScheduleAction } from "./schedule-client";
import { TimeField } from "./TimeField";
import { singleAcademyCoach } from "./single-coach";
type Props = { coaches: readonly SchedulingResource[]; areas: readonly SchedulingResource[]; bands: readonly SchedulingBand[];
  windows: readonly SchedulingAvailability[]; viewDate: string; locked: boolean; review: (action: ScheduleAction) => void;
  more: (kind: "coach" | "area" | "availability") => void; cursors: { coach: string | null; area: string | null; availability: string | null } };

/** Admin configuration inside Schedule, using explicit dated windows and versioned review; no guessed resources/hours. */
export function ScheduleSetup({ coaches, areas, bands, windows, viewDate, locked, review, more, cursors }: Props): React.JSX.Element {
  const academyCoach = singleAcademyCoach(coaches, !!cursors.coach);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  const [windowEdit, setWindowEdit] = useState<SchedulingAvailability | null>(null);
  const [resourceId, setResourceId] = useState("");
  const [editingPair,setEditingPair]=useState<ReturnType<typeof availabilityPair>>(null);
  const [from, setFrom] = useState(viewDate); const [start, setStart] = useState("");
  const [to, setTo] = useState(viewDate); const [end, setEnd] = useState(""); const [error, setError] = useState("");

  useEffect(() => { setError(""); }, [resourceId, from, start, to, end]);
  const resourceName = areas.find(row => row.id === resourceId)?.displayName ?? "selected resource";
  const unchanged = !!windowEdit && from === manilaDate(windowEdit.startsAt) && to === manilaDate(windowEdit.endsAt) && start === manilaTime(windowEdit.startsAt) && end === manilaTime(windowEdit.endsAt);
  function submitWindow(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError("");
    try {
      const startsAt = manilaInstant(from, start); const endsAt = manilaInstant(to, end);
      if (!resourceId || endsAt <= startsAt) throw new Error("Choose a training area and an end after the start.");
      if(!windowEdit&&!academyCoach) throw new Error("Configure exactly one active academy coach before adding availability.");
      if(windowEdit&&!editingPair)throw new Error("Choose an unambiguous coach and area window pair before editing.");
      if (unchanged) { setError("No availability changes to save."); return; }
      review({ path: windowEdit ? "availability-pair-edit" : "availability-pair", method: "POST", kind: "config",
        body: { operationId: crypto.randomUUID(), coachId:editingPair?.coach.coachId??academyCoach!.id,areaId:resourceId,
          ...(windowEdit&&editingPair?{coachWindowId:editingPair.coach.id,areaWindowId:editingPair.area.id,coachVersion:editingPair.coach.version,areaVersion:editingPair.area.version}:{}),startsAt,endsAt },
        title: windowEdit ? "Save coach and area availability changes?" : "Add availability?", confirmLabel: windowEdit ? "Save both windows" : "Add availability",
        summary: `${academyCoach?.displayName??"Academy coach"} and ${resourceName} · ${from} ${clock12(start)} – ${to} ${clock12(end)} (Manila). Both windows are saved together. Existing held classes must remain covered. This does not schedule a class.` });
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Check the availability fields."); }
  }
  return <section aria-labelledby="setup-title"><h2 id="setup-title">Schedule setup</h2>
    <p className="muted">The academy coach is assigned automatically. Add one dated availability window for both the coach and a training area.</p>
    {bands.length === 0 && <div className="card"><h3>Age groups</h3><p>Initialize the approved groups: 3–5, 6–10, 11–15 and 16+. This creates no coaches or operating hours.</p>
      <button disabled={locked} onClick={() => review({ path: "config/initialize", method: "POST", body: { operationId: crypto.randomUUID() }, kind: "config",
        title: "Set up age groups?", confirmLabel: "Set up age groups", summary: "Create only the four approved fixed age policies. Existing policies are preserved." })}>Set up age groups</button></div>}
    <div className="schedule-columns"><div className="card"><h3>Academy coach</h3><p>{academyCoach?.displayName ?? "Exactly one active coach must be configured before planning classes."}</p><p className="muted">Class scheduling uses this coach automatically.</p>
      {cursors.coach && <button type="button" className="secondary" disabled={locked} onClick={() => more("coach")}>Load remaining coach records</button>}</div>
      <ResourceForm kind="area" items={areas} locked={locked} review={review} more={() => more("area")} hasMore={!!cursors.area} /></div>
    <form id="availability-editor" className={`card${windowEdit ? " schedule-editing" : ""}`} onSubmit={submitWindow}>
      <h3 ref={editorHeading} tabIndex={-1}>{windowEdit ? `Edit availability · ${resourceName}` : "Add dated availability"}</h3>
      {windowEdit && <p className="notice" role="status">Editing both the academy coach and training area together. Change the dates or times, then save both windows.</p>}
      <fieldset disabled={locked}><legend className="sr-only">Availability fields in Manila time</legend><div className="schedule-fields">
        {windowEdit ? <div><strong>Academy coach and training area</strong><p>{academyCoach?.displayName} · {resourceName}</p></div> : <>
          <div><strong>Academy coach</strong><p>{academyCoach?.displayName??"Exactly one active coach must be configured."}</p></div>
          <label>Training area<select required value={resourceId} onChange={event => setResourceId(event.target.value)}><option value="">Choose an area</option>
            {areas.map(row => <option key={row.id} value={row.id} disabled={!row.active}>{row.displayName}{row.active ? "" : " (inactive)"}</option>)}</select></label></>}
        <label>Start date<input required type="date" value={from} onChange={event => setFrom(event.target.value)} /></label>
        <TimeField label="Start time (Manila)" id="availability-start" value={start} onChange={setStart} />
        <label>End date<input required type="date" value={to} onChange={event => setTo(event.target.value)} /></label>
        <TimeField label="End time (Manila)" id="availability-end" value={end} onChange={setEnd} />
      </div><p className="muted">{windowEdit ? "Both resource windows change together. Classes already using either window must remain covered." : "The same dates and times will be saved for the academy coach and selected training area together. Existing matching windows are reused."} Availability does not schedule a class.</p>
      {!windowEdit&&!areas.some(row=>row.active)&&<p className="notice" role="status">Add or activate a training area before adding availability.</p>}
      {unchanged && <p className="muted">No changes yet. Update the dates or times to enable Save availability.</p>}
      {error && <p role="alert" className="error-text">{error}</p>}<div className="actions"><button disabled={unchanged||(!windowEdit&&(!academyCoach||!areas.some(row=>row.active)))}>{windowEdit ? "Save both windows" : "Add availability"}</button>
        {windowEdit && <button type="button" className="secondary" onClick={() => { setWindowEdit(null); setEditingPair(null); setResourceId(""); setStart(""); setEnd(""); }}>Cancel editing</button>}</div></fieldset>
    </form>
    <div className="card"><h3>Dated windows in the selected view</h3>{windows.length === 0 && <p>No availability windows in this date range.</p>}
      {cursors.availability&&<p className="muted">Load all windows before editing coach and area availability together.</p>}
      <ul className="schedule-records">{windows.filter(row=>!row.coachId||!availabilityPair(row,windows,academyCoach?.id,!!cursors.availability)).map(row=>{
        const pair=availabilityPair(row,windows,academyCoach?.id,!!cursors.availability);
        return <li key={row.id} className={windowEdit?.id===row.id?"schedule-editing":undefined}><div>
          <strong>{pair?`${academyCoach?.displayName} and ${areas.find(area=>area.id===pair.area.areaId)?.displayName??"Training area"}`:
            (row.coachId?coaches:areas).find(item=>item.id===(row.coachId??row.areaId))?.displayName??"Configured resource"}</strong>
          <p>{manilaDate(row.startsAt)} {formatManilaTime(row.startsAt)} – {manilaDate(row.endsAt)} {formatManilaTime(row.endsAt)} (Manila)</p>
          {!pair&&<p className="muted">No unique coach and area pair is available. Load remaining windows or review shared availability before editing.</p>}
        </div><button className="secondary" aria-controls="availability-editor" aria-pressed={windowEdit?.id===row.id} disabled={locked||!pair} onClick={()=>{
          if(!pair)return;setError("");setWindowEdit(row);setEditingPair(pair);setResourceId(pair.area.areaId!);
          setFrom(manilaDate(row.startsAt));setStart(manilaTime(row.startsAt));setTo(manilaDate(row.endsAt));setEnd(manilaTime(row.endsAt));
          editorHeading.current?.focus({preventScroll:true});editorHeading.current?.scrollIntoView({block:"start",behavior:"auto"});
        }}>{windowEdit?.id===row.id?"Editing both windows":"Edit coach and area"}</button></li>;
      })}</ul>
      {cursors.availability && <button className="secondary" disabled={locked} onClick={() => more("availability")}>Load more windows</button>}</div>
  </section>;
}

function ResourceForm({ kind, items, locked, review, more, hasMore }: { kind: "coach" | "area"; items: readonly SchedulingResource[];
  locked: boolean; review: (action: ScheduleAction) => void; more: () => void; hasMore: boolean }) {
  const [selected, setSelected] = useState<SchedulingResource | null>(null); const [name, setName] = useState(""); const [active, setActive] = useState(true);
  useEffect(() => { if (selected) { const current = items.find(row => row.id === selected.id); if (current && current.version !== selected.version) setSelected(current); } }, [items, selected]);
  const title = kind === "coach" ? "Coaches" : "Training areas";
  return <div className="card"><h3>{title}</h3><ul className="schedule-records">{items.map(row => <li key={row.id}><span>{row.displayName} <small>{row.active ? "Active" : "Inactive"} · v{row.version}</small></span>
    <button className="secondary" disabled={locked} onClick={() => { setSelected(row); setName(row.displayName); setActive(row.active); }}>Edit <span className="sr-only">{row.displayName}</span></button></li>)}</ul>
    {items.length === 0 && <p>No {title.toLowerCase()} configured.</p>}{hasMore && <button className="secondary" disabled={locked} onClick={more}>Load more {title.toLowerCase()}</button>}
    <form onSubmit={event => { event.preventDefault(); if (!name.trim()) return; review({ path: `${kind === "coach" ? "coaches" : "areas"}${selected ? `/${selected.id}` : ""}`,
      method: selected ? "PATCH" : "POST", kind: "config", body: { operationId: crypto.randomUUID(), displayName: name.trim(), ...(selected ? { expectedVersion: selected.version, active } : {}) },
      title: `${selected ? "Save changes to" : "Add"} ${kind === "coach" ? "coach" : "training area"}?`,
      confirmLabel: selected ? "Save changes" : kind === "coach" ? "Add coach" : "Add training area",
      summary: `${name.trim()}${selected ? active ? " · Active" : " · Inactive" : ""}. Deactivation is refused while classes hold this resource.` }); }}>
      <fieldset disabled={locked}><legend>{selected ? `Edit ${kind === "coach" ? "coach" : "training area"} · current version ${selected.version}` : kind === "coach" ? "Add coach" : "Add training area"}</legend><label>Display name<input required maxLength={120} value={name} onChange={event => setName(event.target.value)} /></label>
        {selected && <label className="schedule-check"><input type="checkbox" checked={active} onChange={event => setActive(event.target.checked)} />Active</label>}
        <p className="muted">You can check the details before saving.</p>
        <div className="actions"><button disabled={!name.trim()}>{selected ? "Save changes" : kind === "coach" ? "Add coach" : "Add training area"}</button>{selected && <button type="button" className="secondary" onClick={() => { setSelected(null); setName(""); setActive(true); }}>Cancel editing</button>}</div>
      </fieldset></form></div>;
}
