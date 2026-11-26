import type { CreateRenewalCheckoutRequest, RenewalCheckout, RenewalPayment, RenewalReceiptStatus, StudentRenewalProgress, SubmitRenewalPaymentRequest } from "@oak/shared";
import { ApiClientError } from "../../lib/api";
import { RegistrationImageError,type RegistrationImage } from "../../lib/registration-image";
import type { createRenewalApi } from "../../lib/renewal-api";
/** Private in-memory renewal draft; submission acknowledgement is distinct from current history/status. */
export type RenewalState=Readonly<{progress:StudentRenewalProgress|null;history:RenewalPayment[];nextCursor:string|null;fresh:boolean;loaded:boolean;
 quote:RenewalCheckout|null;ack:RenewalPayment|null;image:RegistrationImage|null;receiptId:string|null;receipt:RenewalReceiptStatus|null;
 busy:"loading"|"quote"|"payment"|"recovery"|"upload"|"status"|"remove"|"history"|null;unknown:"quote"|"payment"|null;uploadUnknown:boolean;error:string|null;retryAt:number;cleanupAt:number}>;
type Gateway=ReturnType<typeof createRenewalApi>;
const initial=():RenewalState=>({progress:null,history:[],nextCursor:null,fresh:false,loaded:false,quote:null,ack:null,image:null,receiptId:null,receipt:null,busy:null,unknown:null,uploadUnknown:false,error:null,retryAt:0,cleanupAt:0});
function message(e:unknown,busy?:NonNullable<RenewalState["busy"]>){if(e instanceof ApiClientError){
 if(e.status===401)return "Your session ended. Sign in again.";if(e.status===403)return "Renewal is unavailable for this account. Contact the academy.";
 if(e.code==="ENROLLMENT_CONFLICT")return "Your package, module or payment changed. Refresh renewal details before continuing.";
 if(e.code==="PAYMENT_REFERENCE_UNAVAILABLE")return "This reference has already been used. Check your payment history before submitting another claim.";
 if(e.code==="PAYMENT_AMOUNT_MISMATCH")return "Enter the exact amount in your renewal summary.";
 if(e.code==="PAYMENT_DESTINATION_UNAVAILABLE")return "The payment QR changed or is unavailable. Refresh and create a new summary before paying.";
 if(e.status===429)return "Too many requests. Wait for the countdown, then retry.";
 if(e.code==="API_CONFIGURATION"||e.code==="INVALID_RESPONSE")return "Could not verify renewal details. Refresh or contact the academy.";
 if(e.code==="UPLOAD_INVALID")return "Choose a readable JPG or PNG, 5 KiB–5 MiB and at least 400 × 400 pixels.";
 }
 if(busy==="loading"||busy==="history")return "Couldn’t refresh. Check your connection and try again.";
 return "Result unconfirmed. Check the original status before retrying.";
}
const ambiguous=(e:unknown)=>!(e instanceof ApiClientError)||e.status===0||e.status>=500&&e.code!=="PAYMENT_DESTINATION_UNAVAILABLE";
/**
 * Create volatile account-generation-safe renewal drafts and explicit original-operation recovery.
 * @param gateway Validated own API seam. @param operation Stable UUID source for each new intent.
 * @returns Subscribed state and guarded loading/quote/payment/upload/cleanup actions.
 * @throws No request errors escape actions; static safe feedback is published. No persistence,
 * polling or automatic replay; private replies are discarded after unmount/account change.
 */
export function createRenewalState(gateway:Gateway,operation:()=>string){
 let state=initial(),account:string|null=null,generation=0,pending:Promise<void>|undefined,quoteIntent:CreateRenewalCheckoutRequest|null=null,paymentIntent:SubmitRenewalPaymentRequest|null=null,uploadOperation:string|null=null;
 const listeners=new Set<()=>void>(),publish=(patch:Partial<RenewalState>)=>{state={...state,...patch};listeners.forEach(fn=>fn());};
 const active=(who:string,g:number)=>account===who&&generation===g;
 function accept(p:RenewalPayment){paymentIntent=null;publish({ack:p,unknown:null,error:null,image:null,receiptId:null,receipt:null,uploadUnknown:false,history:state.history.some(r=>r.id===p.id)?state.history:[p,...state.history]});uploadOperation=null;}
 function run(busy:NonNullable<RenewalState["busy"]>,work:(who:string,g:number)=>Promise<void>):Promise<void>{
  if(!account||Date.now()<state.retryAt)return Promise.resolve();if(pending)return pending;const who=account,g=generation;publish({busy,error:null});
  pending=(async()=>{await Promise.resolve();try{if(active(who,g))await work(who,g);}catch(e){if(!active(who,g))return;
   if(e instanceof ApiClientError&&(e.status===401||e.status===403)){quoteIntent=null;paymentIntent=null;uploadOperation=null;publish({...initial(),loaded:true,error:message(e)});return;}
   const retry=e instanceof ApiClientError&&e.status===429?Math.max(1,Math.min(3600,Number(e.retryAfter)||60))*1000:0;
   const uploadRejected=busy==="upload"&&(e instanceof RegistrationImageError||e instanceof ApiClientError&&[400,413,415,429].includes(e.status));if(uploadRejected)uploadOperation=null;
   publish({error:message(e,busy),...(retry?{retryAt:Date.now()+retry}:{}),...(busy==="quote"||busy==="payment"?{unknown:ambiguous(e)?busy:null}:{}),
    ...(busy==="recovery"&&e instanceof ApiClientError&&e.status===409?{unknown:null,fresh:false}:{}),
    ...(e instanceof ApiClientError&&(e.code==="ENROLLMENT_CONFLICT"||e.code==="PAYMENT_DESTINATION_UNAVAILABLE")?{fresh:false}:{}),...(busy==="loading"?{fresh:false}:{}),...(busy==="upload"?{uploadUnknown:!uploadRejected}:{} )});
  }finally{if(active(who,g)){pending=undefined;publish({busy:null});}}})();return pending;
 }
 return {getSnapshot:()=>state,subscribe:(fn:()=>void)=>{listeners.add(fn);return()=>{listeners.delete(fn);};},
  setAccount:(who:string|null)=>{if(account===who)return;account=who;generation++;pending=undefined;quoteIntent=null;paymentIntent=null;uploadOperation=null;state=initial();listeners.forEach(fn=>fn());},
  load:(interactive=false)=>run("loading",async(who,g)=>{const [progress,history]=await Promise.all([gateway.read(who,interactive),gateway.history(who)]);if(!active(who,g))return;
   const q=state.quote,stale=!!q&&!state.ack&&(q.predecessorPackageId!==progress.currentPackage?.id||q.currentPackageVersion!==progress.currentPackageVersion||q.progressVersion!==progress.progressVersion);
   publish({progress,history:history.items,nextCursor:history.nextCursor,fresh:!stale,loaded:true,...(stale?{error:"This renewal summary is out of date. Remove any uploaded receipt, then change choices and refresh to create a new summary."}:{})});
   const original=paymentIntent&&history.items.find(r=>r.operationId===paymentIntent!.operationId);if(original){paymentIntent=null;publish({unknown:null,ack:original,quote:null,image:null,receiptId:null,receipt:null,uploadUnknown:false});uploadOperation=null;}
  }),
  more:()=>run("history",async(who,g)=>{if(!state.nextCursor)return;const page=await gateway.history(who,state.nextCursor);if(active(who,g)){const ids=new Set(state.history.map(p=>p.id));publish({history:[...state.history,...page.items.filter(p=>!ids.has(p.id))],nextCursor:page.nextCursor});}}),
  checkout:(choices:Omit<CreateRenewalCheckoutRequest,"operationId">)=>run("quote",async(who,g)=>{if(state.quote||!state.fresh||state.unknown||state.uploadUnknown||state.progress?.hasPendingPayment||state.history.some(p=>p.status==="Pending"))return;
   quoteIntent={...choices,operationId:operation()};const q=await gateway.checkout(who,quoteIntent);if(active(who,g))publish({quote:q,ack:null,unknown:null});
  }),
  submit:(claim:Omit<SubmitRenewalPaymentRequest,"operationId"|"checkoutId">)=>run("payment",async(who,g)=>{if(!state.quote||!state.fresh||state.unknown||state.uploadUnknown||!state.receiptId||state.progress?.hasPendingPayment||state.history.some(p=>p.status==="Pending"))return;
   paymentIntent={...claim,receiptId:state.receiptId,checkoutId:state.quote.id,operationId:operation()};const p=await gateway.submit(who,paymentIntent);if(active(who,g))accept(p);
  }),
  recover:()=>run("recovery",async(_who,g)=>{const who=account!,kind=state.unknown;if(kind==="payment"&&paymentIntent){const original=paymentIntent,p=await gateway.recoverPayment(original.operationId);if(!active(who,g))return;
    if(p){if(p.checkoutId!==original.checkoutId||p.receiptId!==original.receiptId||p.method!==original.method||p.amountSentCentavos!==original.amountSentCentavos||p.reference.toUpperCase()!==original.reference.trim().toUpperCase())throw new ApiClientError("INVALID_RESPONSE");accept(p);}else publish({error:"No recorded result yet. You may retry only the original submission; do not transfer money again."});
   }else if(kind==="quote"&&quoteIntent){const original=quoteIntent,q=await gateway.recoverQuote(original.operationId);if(active(who,g)){if(q){
    if(q.offer.id!==original.offerId||q.offer.version!==original.offerVersion||q.currentPackageVersion!==original.expectedCurrentPackageVersion||q.progressVersion!==original.expectedProgressVersion||q.frequency!==original.frequency||q.availability!==original.availability||q.program!==(original.program??null))throw new ApiClientError("INVALID_RESPONSE");
    publish({quote:q,unknown:null});}else publish({error:"No recorded summary yet. Retry the original summary request."});}}
  }),
  retryOriginal:()=>run("recovery",async(who,g)=>{if(state.unknown==="payment"&&paymentIntent){const p=await gateway.submit(who,paymentIntent);if(active(who,g))accept(p);}else if(state.unknown==="quote"&&quoteIntent){const q=await gateway.checkout(who,quoteIntent);if(active(who,g))publish({quote:q,unknown:null});}}),
  changeChoices:()=>{if(pending||state.unknown||state.uploadUnknown||uploadOperation)return;quoteIntent=null;paymentIntent=null;publish({quote:null,ack:null,error:null});},
  selectImage:(image:RegistrationImage|null)=>{if(!account||pending||state.unknown||state.uploadUnknown||uploadOperation)return;publish({image,receiptId:null,receipt:null,error:null});},
  upload:()=>run("upload",async(_who,g)=>{const who=account!,q=state.quote,image=state.image;if(!state.fresh||!q||!image||state.unknown||state.uploadUnknown||state.receiptId)return;uploadOperation=operation();const id=await gateway.upload(q.id,uploadOperation,image);if(active(who,g))publish({receiptId:id,uploadUnknown:false});}),
  retryUpload:()=>run("upload",async(who,g)=>{if(!state.quote||!uploadOperation||!state.image||!state.uploadUnknown||state.unknown)return;const id=await gateway.upload(state.quote.id,uploadOperation,state.image);if(active(who,g))publish({receiptId:id,uploadUnknown:false,receipt:null});}),
  receiptStatus:()=>run("status",async(who,g)=>{if(!state.quote||!uploadOperation)return;const r=await gateway.receiptStatus(state.quote.id,uploadOperation);if(active(who,g))publish({receipt:r,receiptId:r.usable?r.id:null,uploadUnknown:r.state==="Uploading",cleanupAt:r.state==="CleanupPending"?Date.now()+r.retryAfterSeconds*1000:0});}),
  removeReceipt:()=>run("remove",async(who,g)=>{if(state.unknown||state.cleanupAt>Date.now())return;if(!state.quote||!uploadOperation){publish({image:null,receiptId:null,receipt:null,uploadUnknown:false});return;}
   const r=await gateway.removeReceipt(state.quote.id,uploadOperation);if(!active(who,g))return;publish({receipt:r,receiptId:null,uploadUnknown:false,cleanupAt:r.state==="CleanupPending"?Date.now()+r.retryAfterSeconds*1000:0});
   if(r.state==="Failed"){uploadOperation=null;publish({image:null,receipt:null});}
  }),
 };
}
