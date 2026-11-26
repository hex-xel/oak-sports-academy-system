import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { renewalPaymentSchema,renewalProgressQuerySchema } from "./renewal.schemas.js";
/**
 * Mount own eligibility, quotes, Pending payment submission and separate original quote/payment recovery; no activation.
 * @param router Existing body/quota/no-store API router. @returns Nothing; checked DB work commits before JSON is sent.
 * @throws Safe errors through middleware. No UI/provider network call or automatic replay; trusted destination reads fixed local configuration only.
 */
export function registerRenewalRoutes(router:Router):void{
 const dependencies=()=>Promise.all([import("../../middleware/require-auth.js"),import("./renewal.service.js"),import("./enrollment.destinations.js")]);
 router.get("/student/renewals/eligibility",(req,res,next)=>{void dependencies().then(([{requireAuth},service])=>{
  const q=renewalProgressQuerySchema.parse(req.query);return requireAuth(PERMISSIONS.TRAINING_SELF,({tx})=>service.getRenewalEligibility(tx),{activity:q.activity})(req,res,next);
 }).catch(next);});
 router.get("/student/renewals/payments",(req,res,next)=>{void dependencies().then(([{requireAuth},service])=>{
  const q=z.object({limit:z.coerce.number().int().min(1).max(50).default(20),cursor:z.string().uuid().optional()}).strict().parse(req.query);
  return requireAuth(PERMISSIONS.TRAINING_SELF,({tx})=>service.listRenewalPayments(tx,{limit:q.limit,...(q.cursor?{cursor:q.cursor}:{})}))(req,res,next);
 }).catch(next);});
 router.post("/student/renewals/checkout",(req,res,next)=>{void dependencies().then(([{requireAuth},service,{readPaymentDestination}])=>{
  z.object({}).strict().parse(req.query);
  return requireAuth(PERMISSIONS.TRAINING_SELF,async({tx,user})=>{
   let destination:import("@oak/shared").PaymentDestinationSnapshot|null=null;try{destination=readPaymentDestination();}catch(error){if(!(error instanceof ApiError)||error.code!=="PAYMENT_DESTINATION_UNAVAILABLE")throw error;}
   return {studentId:user.id,checkout:await service.createRenewalCheckout(tx,req.body,destination)};
  },{activity:"interactive"})(req,res,next);
 }).catch(next);});
 router.get("/student/renewals/operations/:id",(req,res,next)=>{void dependencies().then(([{requireAuth},service])=>{
  const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);const q=renewalProgressQuerySchema.parse(req.query);
  return requireAuth(PERMISSIONS.TRAINING_SELF,async({tx})=>{const receipt=await service.recoverRenewalCheckout(tx,id);return receipt?{found:true,result:{kind:"Checkout",receipt}}:{found:false};},{activity:q.activity})(req,res,next);
 }).catch(next);});
 router.post("/student/renewals/:id/payment",(req,res,next)=>{void dependencies().then(([{requireAuth},service,{readPaymentDestination}])=>{
  z.object({}).strict().parse(req.query);const id=z.string().uuid().transform(v=>v.toLowerCase()).parse(req.params.id);
  return requireAuth(PERMISSIONS.TRAINING_SELF,async({tx,user})=>{
   const input=renewalPaymentSchema.parse(req.body);if(input.checkoutId!==id)throw new ApiError("VALIDATION_ERROR");
   let destination:import("@oak/shared").PaymentDestinationSnapshot|null=null;
   try{destination=readPaymentDestination();}catch(error){if(!(error instanceof ApiError)||error.code!=="PAYMENT_DESTINATION_UNAVAILABLE")throw error;}
   return {studentId:user.id,payment:await service.submitRenewalPayment(tx,input,destination)};
  },{activity:"interactive"})(req,res,next);
 }).catch(next);});
 router.get("/student/renewals/payment-operations/:id",(req,res,next)=>{void dependencies().then(([{requireAuth},service])=>{
  const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);z.object({}).strict().parse(req.query);
  return requireAuth(PERMISSIONS.TRAINING_SELF,async({tx})=>{
   const receipt=await service.recoverRenewalPayment(tx,id);return receipt?{found:true,result:{kind:"Payment",receipt}}:{found:false};
  })(req,res,next);
 }).catch(next);});
}
