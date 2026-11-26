import {useCallback,useEffect,useMemo,useSyncExternalStore} from "react";
import {useFocusEffect} from "expo-router";
import {createBeltState} from "./belt-state";

/**
 * Read a verified Student's recorded belt while focused and refresh after a parent data refresh.
 * @param studentId Verified account identity. @param refreshToken Optional parent retrieval/refresh marker.
 * @returns Account-local state and explicit retry; private references clear on blur/account change.
 * @remarks Uses the guarded reader; no stored photo, inferred rank, background polling or writes.
 */
export function useBeltRecord(studentId:string,refreshToken?:string|number){
  const controller=useMemo(()=>createBeltState(),[studentId]);
  const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
  useFocusEffect(useCallback(()=>{
    controller.setAccount(studentId);void controller.load();
    return()=>controller.setAccount(null);
  },[controller,studentId]));
  useEffect(()=>{void controller.load();},[controller,refreshToken]);
  return {...state,load:controller.load};
}
