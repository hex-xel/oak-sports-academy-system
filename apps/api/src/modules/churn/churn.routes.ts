import type {Router} from "express";
import {z} from "zod";
import {PERMISSIONS} from "@oak/shared";
/** Register bounded Admin-only synthetic risk reads, writes and operation recovery. No setup or queries run during route registration. */
export function registerChurnRoutes(router:Router):void{
 const deps=()=>Promise.all([import("../../middleware/require-auth.js"),import("./churn.service.js")]);
 router.get("/admin/churn",(req,res,next)=>{void deps().then(([{requireAuth},service])=>{
  const {activity}=z.object({activity:z.enum(["background","interactive"]).default("background")}).strict().parse(req.query);
  return requireAuth(PERMISSIONS.STUDENTS_MANAGE,async({tx})=>service.readChurn(tx),{activity})(req,res,next);
 }).catch(next);});
 router.post("/admin/churn/:id",(req,res,next)=>{void deps().then(([{requireAuth},service])=>{
  const {id}=z.object({id:z.string().regex(/^SYN-[0-9]{3}$/)}).strict().parse(req.params);z.object({}).strict().parse(req.query);
  return requireAuth(PERMISSIONS.STUDENTS_MANAGE,async({tx})=>({receipt:await service.writeChurn(tx,id,req.body)}),{activity:"interactive"})(req,res,next);
 }).catch(next);});
 router.get("/admin/churn/operations/:operation",(req,res,next)=>{void deps().then(([{requireAuth},service])=>{
  const {operation}=z.object({operation:z.string().uuid()}).strict().parse(req.params);z.object({}).strict().parse(req.query);
  return requireAuth(PERMISSIONS.STUDENTS_MANAGE,async({tx})=>service.recoverChurn(tx,operation),{activity:"interactive"})(req,res,next);
 }).catch(next);});
}
