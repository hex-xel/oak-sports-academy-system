import { BeltEvaluationApplication } from "./BeltEvaluationApplication";
import React,{useEffect,useMemo,useState,useSyncExternalStore} from "react";
import { AccessibilityInfo,ActivityIndicator,Image,StyleSheet,Text,TouchableOpacity,View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { EnrollmentProgram } from "@oak/shared";
import { formatPhpAmountDraft,formatPhpAmountEdit } from "@shared/php-amount-input";
import { Colors,RegistrationColors as P,Typography,Spacing,BorderRadius } from "../../constants/theme";
import { PAYMENT_DESTINATIONS } from "../../constants/payment-destinations";
import { PrimaryButton } from "../../components/PrimaryButton";
import { OutlineButton } from "../../components/OutlineButton";
import { TextField } from "../../components/TextField";
import { UploadTile } from "../registration/components/UploadTile";
import { pickRegistrationImage } from "../registration/image-picker";
import { createOperationId } from "../../lib/operation-id";
import { renewalApi } from "../../lib/renewal-api";
import { createRenewalState } from "./renewal-state";
import { matchesPaymentDestination } from "./destination-match";
import { isEliteOffer, offerTrainingTitle } from "./offer-presentation";
declare const __DEV__:boolean;
const money=(n:number)=>`₱${(n/100).toLocaleString("en-PH",{minimumFractionDigits:n%100?2:0,maximumFractionDigits:2})}`;
const localDate=(v:string)=>new Date(v).toLocaleString("en-PH",{timeZone:"Asia/Manila",year:"numeric",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",hour12:true});
const bundled={mode:PAYMENT_DESTINATIONS.mode,gcash:PAYMENT_DESTINATIONS.gcash,qrPh:PAYMENT_DESTINATIONS.qr_ph};
function Row({label,value}:{label:string;value:string}){return <View style={s.row}><Text style={s.body}>{label}</Text><Text style={s.value}>{value}</Text></View>;}
function Choice({label,selected,disabled,onPress,icon}:{label:string;selected:boolean;disabled:boolean;onPress:()=>void;icon?:React.ComponentProps<typeof Ionicons>["name"]}){
 return <TouchableOpacity accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{selected,checked:selected,disabled}} disabled={disabled} onPress={onPress} style={[s.choice,selected&&s.selected,disabled&&s.disabled]}>
  {icon&&<Ionicons name={icon} size={20} color={selected?Colors.textOnDark:P.forest}/>}<Text style={[s.choiceLabel,selected&&s.onDark]}>{label}</Text>{selected&&<Ionicons name="checkmark-circle" size={16} color={Colors.textOnDark}/>}</TouchableOpacity>;
}
/** Approved Training renewal choices→frozen summary→required receipt/payment. Own state clears on account/unmount; no automatic retry, activation or credited-session promise. */
export function RenewalTraining({userId,refreshToken=0,historyOnly=false,showBeltApplication=true,onCurrentProgramChange,initialFormat,onNavigationLockChange}:{userId:string;refreshToken?:number;historyOnly?:boolean;showBeltApplication?:boolean;onCurrentProgramChange?:(program:EnrollmentProgram|null)=>void;initialFormat?:"GROUP"|"ELITE";onNavigationLockChange?:(locked:boolean)=>void}):React.JSX.Element|null{
 const controller=useMemo(()=>createRenewalState(renewalApi,createOperationId),[userId]),state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
 const [stage,setStage]=useState<"choices"|"summary"|"payment">("choices"),[frequency,setFrequency]=useState<2|3>(2),[availability,setAvailability]=useState<"weekday"|"weekend">("weekday"),[program,setProgram]=useState<EnrollmentProgram>("mixed");
 const [amount,setAmount]=useState(""),[reference,setReference]=useState(""),[warning,setWarning]=useState<string|null>(null),[clock,setClock]=useState(Date.now()),[picking,setPicking]=useState(false);
 const [showHistory,setShowHistory]=useState(false);
 const [selectedRenewalId,setSelectedRenewalId]=useState<string|null>(null);
 const [pickError,setPickError]=useState<string|null>(null);
 useEffect(()=>{onNavigationLockChange?.(!!state.busy||!!state.quote||!!state.unknown||!!state.image||!!state.receipt||state.uploadUnknown);return()=>onNavigationLockChange?.(false);},[state.busy,state.quote,state.unknown,state.image,state.receipt,state.uploadUnknown,onNavigationLockChange]);
 useEffect(()=>{if(initialFormat&&selectedRenewalId===null){const selected=state.progress?.offers.find(offer=>isEliteOffer(offer.code)===(initialFormat==="ELITE"));if(selected)setSelectedRenewalId(selected.id);}},[initialFormat,state.progress,selectedRenewalId]);
 useEffect(()=>{controller.setAccount(userId);void controller.load();return()=>controller.setAccount(null);},[controller,userId]);
 useEffect(()=>{if(refreshToken>0)void controller.load(true);},[refreshToken,controller]);
 useEffect(()=>{onCurrentProgramChange?.(state.progress?.currentPackage?.program??null);},[state.progress,onCurrentProgramChange]);
 useEffect(()=>{if(state.quote){setAmount(formatPhpAmountDraft((state.quote.offer.amountDueCentavos/100).toFixed(2)).display);setReference("");setStage("summary");}},[state.quote?.id]);
 useEffect(()=>{if(state.error)AccessibilityInfo.announceForAccessibility(state.error);},[state.error]);
 useEffect(()=>{if(state.ack)AccessibilityInfo.announceForAccessibility("Renewal payment submitted. Your current package has not changed.");},[state.ack?.id]);
 useEffect(()=>{const end=Math.max(state.retryAt,state.cleanupAt);setClock(Date.now());if(end<=Date.now())return;const timer=setInterval(()=>{setClock(Date.now());if(Date.now()>=end)clearInterval(timer);},1000);return()=>clearInterval(timer);},[state.retryAt,state.cleanupAt]);
 const p=state.progress,q=state.quote,busy=!!state.busy||picking,wait=Math.max(0,Math.ceil((state.retryAt-clock)/1000)),locked=busy||!!state.unknown||wait>0;
 const pending=state.history.find(r=>r.status==="Pending"),offer=p?.offers.find(o=>o.id===selectedRenewalId)??p?.offers[0];
 const offerSelected=!!offer&&(p?.offers.length===1||offer.id===selectedRenewalId);
 const title=offerTrainingTitle(q?.offer.code??(offerSelected?offer?.code??"":""));
 const destinationReady=!!q&&matchesPaymentDestination(q.destination,bundled,typeof __DEV__!=="undefined"&&__DEV__);
 const parsed=formatPhpAmountDraft(amount),amountError=parsed.error??(q&&parsed.centavos!==q.offer.amountDueCentavos?`Enter exactly ${money(q.offer.amountDueCentavos)}.`:null);
 const referenceValid=/^[\x20-\x7e]{1,100}$/.test(reference.trim()),canSubmit=!!q&&state.fresh&&destinationReady&&!!state.receiptId&&!state.uploadUnknown&&!locked&&!pending&&!p?.hasPendingPayment&&!amountError&&referenceValid;
 async function pick(){if(locked||state.receiptId||state.uploadUnknown||state.receipt)return;setPicking(true);setPickError(null);try{const image=await pickRegistrationImage();if(image)controller.selectImage(image);}catch{setPickError("Choose a readable JPG or PNG between 5 KiB and 5 MiB.");AccessibilityInfo.announceForAccessibility("Choose a readable JPG or PNG between 5 KiB and 5 MiB.");}finally{setPicking(false);}}
 if(state.loaded&&!state.error&&!p?.currentPackage)return null;
 return <View style={s.section}>
  <Text style={s.heading} accessibilityRole="header">{historyOnly ? "Renewal payments" : "Renew training"}</Text>
  {!state.loaded&&!state.error&&<View accessibilityLiveRegion="polite"><ActivityIndicator color={P.forest}/><Text style={s.body}>Loading renewal details and payments…</Text></View>}
  {state.error&&<View style={s.error} accessibilityLiveRegion="polite"><Text style={s.body}>{state.error}</Text>{!state.fresh&&<Text style={s.body}>Last loaded details cannot authorize a new payment.</Text>}</View>}
  {wait>0&&<Text style={s.body} accessibilityLiveRegion="polite">Retry in {wait} seconds.</Text>}
  {(state.busy||picking)&&state.loaded&&<Text style={s.body} accessibilityLiveRegion="polite">{state.busy==="upload"?"Uploading receipt securely…":picking?"Opening image selection…":"Updating renewal details…"}</Text>}
  {!historyOnly && <>
  {showBeltApplication&&p?.currentPackage?.program && (
    <View style={s.card}><BeltEvaluationApplication refreshToken={refreshToken} standalone /></View>
  )}
  {p?.currentPackage&&<View style={s.card}><Text style={s.title}>Current package</Text>
   <Row label="Training" value={p.currentPackage.module?`Module ${p.currentPackage.module}`:p.currentPackage.program??"Group"}/><Row label="Validity ends (Manila)" value={localDate(p.currentPackage.endsAt)}/>
   <Row label="Granted sessions" value={`${p.currentPackage.baseSessions} base + ${p.currentPackage.redeemedMedicalSessions} medical = ${p.currentPackage.totalSessions}`}/>
   <Row label="Session balance" value={`${p.currentPackage.usedSessions} used · ${p.currentPackage.remainingSessions} remaining · ${p.currentPackage.reservedSessions} reserved`}/>
   <Text style={s.body}>{p.eligibility.eligible?"Renewal is available. Your current package stays unchanged until payment is confirmed.":"Renewal opens when this package expires or all its sessions are used. Academy module completion is separate."}</Text>
  </View>}
  {(pending||p?.hasPendingPayment)&&<View style={s.notice}><Text style={s.title}>Payment Pending administrator review</Text><Text style={s.body}>A submitted payment is awaiting confirmation. Your current package remains unchanged.</Text>{pending&&<><Row label="Amount" value={money(pending.amountSentCentavos)}/><Row label="Reference" value={pending.reference}/></>}</View>}
  {p?.eligibility.eligible&&!p.offers.length&&!pending&&!q&&<View style={s.notice}><Text style={s.title}>Renewal packages unavailable</Text><Text style={s.body}>Refresh the renewal details or contact the academy. Your current package has not changed.</Text></View>}
  {state.ack&&<View style={s.notice} accessibilityLiveRegion="polite"><Ionicons name="checkmark-circle" size={32} color={P.forest}/><Text style={s.title}>Renewal payment submitted</Text>
   <Text style={s.body}>Your original submission was recorded. This acknowledgement does not activate training. Refresh payment history for the current decision.</Text><Row label="Amount sent" value={money(state.ack.amountSentCentavos)}/><Row label="Reference" value={state.ack.reference}/>
   <OutlineButton label="View renewal payment history" onPress={()=>setShowHistory(true)} disabled={busy}/><OutlineButton label="Back to renewal details" disabled={busy} onPress={()=>{controller.changeChoices();setStage("choices");}}/></View>}
  {state.unknown&&<View style={s.notice}><Text style={s.title}>Check the original {state.unknown==="payment"?"payment":"summary"} result</Text><Text style={s.body}>The response was not confirmed. Your original request is preserved. Do not transfer money again.</Text>
   <OutlineButton label="Check original result" disabled={busy||wait>0} onPress={()=>{void controller.recover();}}/><OutlineButton label="Retry original request" disabled={busy||wait>0} onPress={()=>{void controller.retryOriginal();}}/></View>}
  {p?.eligibility.eligible&&!pending&&!p.hasPendingPayment&&!state.ack&&!q&&!state.unknown&&offer&&<View style={s.card}>
   {p.offers.length>1&&<><Text style={s.label}>RENEWAL TRAINING</Text><View style={s.options}>{p.offers.map(o=><Choice key={o.id} label={offerTrainingTitle(o.code)} icon={isEliteOffer(o.code)?"person-outline":"people-outline"} selected={o.id===selectedRenewalId} disabled={locked||!o.enabled} onPress={()=>setSelectedRenewalId(o.id)}/>)}</View><Text style={s.body}>Choose your next package. Regular/Elite switching takes effect only after the academy confirms this renewal payment.</Text></>}
   <Text style={s.title}>{offerSelected?`${title} · ${isEliteOffer(offer.code)?"One-on-One Private Coaching":"Group Classes"}`:"Choose renewal training"}</Text><Text style={s.body}>{offer.code==="MODULE_1_GROUP_RENEWAL"?"Repeat Module 1 until the academy records completion.":offer.code==="MODULE_2_GROUP_RENEWAL"?"Module 1 is complete. Continue with Module 2 Group training.":"Choose your program for this renewal."}</Text>
   {offerSelected&&<Row label="Package" value={`${money(offer.amountDueCentavos)} · 10 new sessions · No uniform`}/>}
   {offer.code.startsWith("EXPERIENCED_")&&<><Text style={s.label}>TRAINING PROGRAM</Text><View style={s.options}>{(["kyorugi","poomsae","mixed"] as const).map(v=><Choice key={v} label={v==="mixed"?"Mixed Program":v==="kyorugi"?"Kyorugi":"Poomsae"} icon={v==="mixed"?"layers-outline":"fitness-outline"} selected={program===v} disabled={locked} onPress={()=>setProgram(v)}/>)}</View></>}
   <Text style={s.label}>CHOOSE SCHEDULE</Text><View style={s.options}>{(["weekday","weekend"] as const).map(v=><Choice key={v} label={v==="weekday"?"Weekday":"Weekend"} icon="calendar-outline" selected={availability===v} disabled={locked} onPress={()=>setAvailability(v)}/>)}</View>
   <Text style={s.label}>TRAINING FREQUENCY</Text><View style={s.options}>{([2,3] as const).map(v=><Choice key={v} label={v===2?"Twice a week":"Thrice a week"} selected={frequency===v} disabled={locked} onPress={()=>setFrequency(v)}/>)}</View>
   <Text style={s.body}>{p.availableMedicalCredits} approved medical credit(s) available now. This is an estimate; available credits are added once at confirmation. Unused ordinary sessions do not carry over.</Text>
   <PrimaryButton label="Continue to renewal summary" variant="gold" disabled={locked||!state.fresh||!offerSelected||!offer.enabled} loading={state.busy==="quote"} loadingLabel="Preparing renewal summary…" onPress={()=>{if(!offerSelected||!offer.enabled)return;void controller.checkout({offerId:offer.id,offerVersion:offer.version,expectedCurrentPackageVersion:p.currentPackageVersion!,expectedProgressVersion:p.progressVersion,frequency,availability,...(offer.code.startsWith("EXPERIENCED_")?{program}:{})});}}/>
  </View>}
  {q&&!state.ack&&!pending&&!p?.hasPendingPayment&&<>
   <Text style={s.label}>RENEWAL SUMMARY</Text><View style={s.card}><View style={s.options}><Ionicons name="card-outline" size={26} color={P.forest}/><Text style={s.title}>{title}</Text><Text style={s.badge}>Unpaid</Text></View>
    <Row label="Enrollment" value={isEliteOffer(q.offer.code)?"Elite renewal":"Group renewal"}/><Row label="Class type" value={isEliteOffer(q.offer.code)?"One-on-One Private Coaching":"Group Classes"}/><Row label="Default class length" value={isEliteOffer(q.offer.code)?"1 hour":"1.5 hours"}/><Row label="Program" value={q.program??`Newly White Belt · Module ${q.module}`}/><Row label="Sessions" value="8 paid + 2 bonus = 10 new sessions"/>
    <Row label="Uniform" value="Not included"/><Row label="Schedule preference" value={q.availability==="weekday"?"Weekday":"Weekend"}/><Row label="Frequency" value={q.frequency===2?"Twice a week":"Thrice a week"}/>
    <Row label="Validity" value="One calendar month from Admin confirmation"/><Row label="Estimated medical credits" value={String(q.estimatedMedicalCredits)}/><Row label="Amount due" value={money(q.offer.amountDueCentavos)}/>
    <Text style={s.body}>Module, fee and choices are frozen in this summary. Medical credits are finalized at confirmation; this summary reserves none.</Text>
    {stage!=="payment"&&<PrimaryButton label="Continue to payment" variant="gold" disabled={locked||!state.fresh} onPress={()=>setStage("payment")}/>}
   </View>
   {stage==="payment"&&<>
    <Text style={s.label}>SCAN TO PAY</Text><View style={s.card}>
     {destinationReady?<><Image source={PAYMENT_DESTINATIONS.qr_ph.image} style={s.qr} resizeMode="contain" accessibilityLabel={q.destination.mode==="synthetic"?"Demo QR, not for payment":"Academy payment QR"}/>
      <Text style={s.payee}>{q.destination.qrPh.payeeName}</Text><Text style={s.payee}>QR Ph · {money(q.offer.amountDueCentavos)}</Text>
      <Text style={s.body}>{q.destination.mode==="synthetic"?"Demo QR · Not for payment. Use a synthetic reference and receipt; do not transfer money.":"Scan the QR using GCash, Maya, or a participating banking app such as BPI. Verify the academy recipient, send the exact amount, and keep your receipt."}</Text></>:<Text style={s.body}>Payment QR is unavailable. Refresh or contact the academy before paying.</Text>}
    </View><Text style={s.label}>PAYMENT DETAILS</Text><View style={s.card}>
     <TextField label="Amount sent (PHP, required)" value={amount} keyboardType="decimal-pad" maxLength={32} disabled={locked} error={amountError??""} helperText={`Exact amount: ${money(q.offer.amountDueCentavos)}. Commas are automatic; use a decimal point for centavos.`} onChangeText={v=>{const edit=formatPhpAmountEdit(amount,v);setAmount(edit.display);setWarning(edit.warning);}}/>
     {warning&&<Text style={s.body} accessibilityLiveRegion="polite">{warning}</Text>}
     <TextField label="Reference number (required)" value={reference} onChangeText={setReference} maxLength={100} disabled={locked} helperText="Enter the transfer reference. Previously submitted references cannot be reused." error={reference&&!referenceValid?"Use 1–100 letters, numbers or symbols from the reference.":""}/>
     <Text style={s.label}>PAYMENT RECEIPT IMAGE (REQUIRED)</Text><UploadTile title={state.receiptId?"Receipt uploaded":state.image?"Receipt selected":"Select receipt image"} description="Private JPG/PNG · 5 KiB–5 MiB · at least 400 × 400 pixels" selectedUri={state.image?.uri} disabled={locked||!!state.receiptId||state.uploadUnknown||!!state.receipt} onPress={()=>{void pick();}}/>
     {pickError&&<Text style={s.body} accessibilityLiveRegion="polite">{pickError}</Text>}
     {state.image&&!state.receiptId&&!state.uploadUnknown&&!state.receipt&&<PrimaryButton label="Upload receipt" variant="forest" loading={state.busy==="upload"} disabled={locked||!state.fresh} onPress={()=>{void controller.upload();}}/>}
     {state.uploadUnknown&&<Text style={s.body}>Upload result is unknown. Check its original status before selecting another image.</Text>}
     {state.uploadUnknown&&<OutlineButton label="Retry original receipt upload" disabled={locked} onPress={()=>{void controller.retryUpload();}}/>}
     {(state.uploadUnknown||state.receiptId||state.receipt)&&<OutlineButton label="Check receipt status" disabled={locked} onPress={()=>{void controller.receiptStatus();}}/>}
     {state.image&&<OutlineButton label={state.receipt?.state==="CleanupPending"?"Retry receipt cleanup":"Remove receipt"} disabled={locked||clock<state.cleanupAt} onPress={()=>{void controller.removeReceipt();}}/>}
     {state.receipt?.state==="CleanupPending"&&<Text style={s.body}>Receipt retired. Retry cleanup in {Math.max(0,Math.ceil((state.cleanupAt-clock)/1000))} seconds before replacing it.</Text>}
    </View><View style={s.notice}><Text style={s.body}>After submission, payment is Pending administrator review. Your current package changes only after confirmation.</Text></View>
    <PrimaryButton label="Submit renewal payment" variant="gold" loading={state.busy==="payment"} loadingLabel="Submitting renewal payment…" disabled={!canSubmit} onPress={()=>{if(canSubmit&&parsed.centavos!==null&&state.receiptId)void controller.submit({method:"qr_ph",amountSentCentavos:parsed.centavos,reference:reference.trim(),receiptId:state.receiptId});}}/>
   </>}
   <OutlineButton label="Change renewal choices" disabled={locked||state.uploadUnknown||!!state.receiptId||!!state.receipt||!!state.image} onPress={()=>{controller.changeChoices();setStage("choices");}}/>
  </>}
  </>}
  {!historyOnly&&state.loaded&&<OutlineButton label={showHistory?"Hide renewal payment history":"View renewal payment history"} disabled={busy} onPress={()=>setShowHistory(!showHistory)}/>}
  {(historyOnly || showHistory)&&state.loaded&&<View style={s.card}><Text style={s.title}>Renewal payment history</Text>{state.history.length===0&&<Text style={s.body}>No renewal payments recorded.</Text>}{state.history.map(r=><View key={r.id} style={s.history}><Text style={s.title}>{r.status} · {money(r.amountSentCentavos)}</Text><Text style={s.body}>{localDate(r.createdAt)} · {r.method==="gcash"?"GCash":"QR Ph"}</Text><Row label="Reference" value={r.reference}/>{r.decidedAt&&<Row label="Decision (Manila)" value={localDate(r.decidedAt)}/>}
    {r.status==="Confirmed"&&<Text style={s.body}>A renewal package was activated for this payment.</Text>}{r.reason&&<Text style={s.body}>{r.reason}</Text>}{r.status==="Rejected"&&<Text style={s.body}>No new package activated. A new claim needs a new reference and receipt.</Text>}</View>)}{state.nextCursor&&<OutlineButton label="Load older renewal payments" disabled={locked} onPress={()=>{void controller.more();}}/>}</View>}
  {(state.error||(!historyOnly&&(pending||p?.hasPendingPayment)))&&<OutlineButton label={state.busy==="loading"?"Checking renewal details…":wait>0?`Retry in ${wait}s`:state.error?"Retry loading renewal details":"Check renewal payment status"} disabled={busy||wait>0} onPress={()=>{void controller.load(true);}}/>}
 </View>;
}
const s=StyleSheet.create({section:{gap:Spacing.base,marginBottom:Spacing.xl},heading:{fontSize:Typography.fontSize.xl,fontWeight:"700",color:P.navy},title:{fontSize:16,fontWeight:"700",color:P.navy,flexShrink:1},body:{fontSize:14,lineHeight:22,color:Colors.textSecondary,flexShrink:1},value:{fontSize:14,lineHeight:22,fontWeight:"600",color:P.navy,flexShrink:1,textAlign:"right"},row:{flexDirection:"row",flexWrap:"wrap",justifyContent:"space-between",gap:Spacing.sm},card:{padding:Spacing.base,borderRadius:BorderRadius.card,backgroundColor:P.card,borderWidth:1,borderColor:P.divider,gap:Spacing.base},notice:{padding:Spacing.base,borderRadius:BorderRadius.card,backgroundColor:P.infoSurface,gap:Spacing.md},error:{padding:Spacing.base,borderRadius:BorderRadius.card,backgroundColor:Colors.errorBackground,borderWidth:1,borderColor:Colors.error},label:{fontSize:12,fontWeight:"700",color:P.navy},options:{flexDirection:"row",flexWrap:"wrap",gap:Spacing.md,alignItems:"center"},choice:{flexGrow:1,flexBasis:120,minHeight:48,borderWidth:1,borderColor:P.divider,borderRadius:BorderRadius.input,padding:Spacing.md,gap:Spacing.sm,flexDirection:"row",alignItems:"center",justifyContent:"center",backgroundColor:P.card},selected:{backgroundColor:P.forest,borderColor:P.forest},disabled:{opacity:0.5},choiceLabel:{color:P.navy,fontWeight:"600",fontSize:14,flexShrink:1},onDark:{color:Colors.textOnDark},badge:{backgroundColor:P.warningSurface,color:P.warningText,padding:Spacing.sm,borderRadius:BorderRadius.full,fontSize:12},qr:{width:"100%",maxWidth:220,aspectRatio:1,alignSelf:"center"},payee:{fontSize:16,fontWeight:"600",color:P.navy,textAlign:"center"},history:{borderTopWidth:1,borderTopColor:P.divider,paddingTop:Spacing.base,gap:Spacing.sm}});
