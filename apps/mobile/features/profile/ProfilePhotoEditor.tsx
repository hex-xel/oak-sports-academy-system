import {Ionicons} from "@expo/vector-icons";
import {useCallback,useEffect,useMemo,useRef,useState,useSyncExternalStore} from "react";
import {ActivityIndicator,BackHandler,Image,Pressable,StyleSheet,Text,View} from "react-native";
import {useFocusEffect} from "expo-router";
import {OutlineButton} from "../../components/OutlineButton";
import {PrimaryButton} from "../../components/PrimaryButton";
import {Colors,BorderRadius,RegistrationColors as Palette,Spacing,Typography} from "../../constants/theme";
import {RegistrationImageError} from "../../lib/registration-image";
import {pickRegistrationImage} from "../registration/image-picker";
import {InlineNotice} from "../registration/components/InlineNotice";
import {createProfilePhotoEditorState} from "./profile-photo-editor-state";
import {createProfilePhotoState} from "./profile-photo-state";

/**
 * Render the approved Profile photo field with local preview and explicit upload/save/cancel recovery.
 * @param props Verified account/name, contact-save lock and parent navigation lock callback.
 * @returns Account-local current/preview photo, accessible progress/error/empty states and existing branded controls.
 * @remarks Only Save replaces the current photo. Blur/logout discards local references and ignores late work;
 * the menu avatar independently reloads on focus. No file, image URL or operation is persisted.
 */
export function ProfilePhotoEditor({studentId,name,disabled=false,onLock}:{studentId:string;name:string;disabled?:boolean;onLock?:(locked:boolean)=>void}):React.JSX.Element{
  const editor=useMemo(()=>createProfilePhotoEditorState(),[studentId]);
  const photo=useMemo(()=>createProfilePhotoState(),[studentId]);
  const state=useSyncExternalStore(editor.subscribe,editor.getSnapshot,editor.getSnapshot);
  const current=useSyncExternalStore(photo.subscribe,photo.getSnapshot,photo.getSnapshot);
  const [picking,setPicking]=useState(false),[pickError,setPickError]=useState<string|null>(null),[broken,setBroken]=useState(false),[now,setNow]=useState(Date.now());
  const generation=useRef(0),active=useRef(false),lastSaved=useRef<string|null>(null);
  useFocusEffect(useCallback(()=>{
    active.current=true;generation.current++;lastSaved.current=null;
    setPicking(false);setPickError(null);setBroken(false);setNow(Date.now());
    editor.setAccount(studentId);photo.setAccount(studentId);void photo.load();
    return()=>{active.current=false;generation.current++;editor.setAccount(null);photo.setAccount(null);onLock?.(false);};
  },[editor,photo,studentId,onLock]));
  const waitUntil=Math.max(state.retryAt,current.retryAt),cooling=now<waitUntil;
  const seconds=Math.max(0,Math.ceil((waitUntil-now)/1000));
  const working=!!state.busy || picking;
  useEffect(()=>{setNow(Date.now());},[waitUntil]);
  useEffect(()=>{onLock?.(working);},[working,onLock]);
  useEffect(()=>{
    if(!cooling) return undefined;
    const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);
  },[cooling]);
  useEffect(()=>{
    if(!working) return undefined;
    const back=BackHandler.addEventListener("hardwareBackPress",()=>true);return()=>back.remove();
  },[working]);
  useEffect(()=>{
    if(state.phase!=="saved" || !state.receipt || !active.current) return;
    const key=`${state.receipt.operationId}/${state.receipt.savedAt}`;
    if(lastSaved.current===key) return;lastSaved.current=key;
    // Invalidate an older in-flight reader instead of coalescing refresh with its stale response.
    photo.setAccount(studentId);void photo.load();
  },[state.phase,state.receipt,photo,studentId]);
  async function pick(){
    if(disabled || working || state.unknown || cooling) return;
    const selectedGeneration=generation.current;setPicking(true);setPickError(null);
    try{
      const selected=await pickRegistrationImage();
      if(!active.current || selectedGeneration!==generation.current || !selected) return;
      if(editor.select(selected)) setBroken(false);
    }catch(error){
      if(active.current && selectedGeneration===generation.current) setPickError(error instanceof RegistrationImageError ? error.message : "Photos could not be opened. Try again.");
    }finally{if(active.current && selectedGeneration===generation.current) setPicking(false);}
  }
  const selected=state.image?.uri??null,uri=selected??current.uri;
  const initials=name.trim().split(/\s+/).filter(Boolean).slice(0,2).map(part=>Array.from(part)[0]).join("").toUpperCase()||"S";
  const locked=disabled || working || cooling;
  const label=state.busy==="upload" ? "Uploading photo…" : state.busy==="save" ? "Saving photo…" : state.busy==="cancel" ? "Cancelling photo change…" : state.busy==="recover" ? "Checking original result…" : picking ? "Opening photos…" : null;
  return <View>
    <View style={styles.row}>
      <View style={styles.picture}>
        {!selected && current.status==="loading" ? <ActivityIndicator color={Palette.forest} accessibilityLabel="Loading your current photo" />
          : uri ? <Image source={{uri}} style={styles.image} resizeMode="cover" accessibilityLabel={selected ? "New profile photo preview, not yet saved" : "Your current 2 by 2 profile photo"}
            onError={()=>{if(selected && editor.getSnapshot().image?.uri===uri) setBroken(true);else if(!selected && photo.getSnapshot().uri===uri) photo.imageFailed();}} />
          : <Text style={styles.initials} accessibilityLabel="No profile photo displayed">{initials}</Text>}
      </View>
      <View style={styles.description}>
        <Text style={styles.title}>{selected ? "New photo preview" : "2×2 ID photo"}</Text>
        <Text style={styles.hint}>{selected ? "Your current photo stays unchanged until Save photo succeeds." : "Plain background, face clearly visible. JPG or PNG, up to 5 MB."}</Text>
        {!selected && current.status==="missing" && <Text style={styles.hint}>No profile photo available.</Text>}
        {!state.image&&!state.unknown&&<Pressable accessibilityRole="button" accessibilityLabel="Edit or upload profile photo"
          accessibilityState={{disabled:locked}} disabled={locked} onPress={()=>{void pick();}}
          style={({pressed})=>[styles.editPhoto,pressed&&styles.pressed,locked&&styles.disabled]}>
          <Ionicons name="camera-outline" size={20} color={Palette.forest} accessible={false}/>
          <Text style={styles.editLabel}>Edit / upload photo</Text>
        </Pressable>}
      </View>
    </View>
    {label && <Text accessibilityLiveRegion="polite" style={styles.hint}>{label}</Text>}
    {seconds>0 && <Text accessibilityLiveRegion="polite" style={styles.hint}>Retry available in {seconds} seconds.</Text>}
    {pickError && <InlineNotice tone="error" message={pickError} />}
    {broken && selected && <InlineNotice tone="error" message="The selected preview could not be displayed. Cancel and choose another photo." />}
    {state.error && <InlineNotice tone={state.unknown ? "warning" : "error"} message={state.error} />}
    {state.notice && <InlineNotice tone={state.phase==="saved" ? "success" : "info"} message={state.notice} />}
    {!selected && current.error && <><InlineNotice tone="error" message={current.error} /><OutlineButton label="Retry current photo" disabled={locked} onPress={()=>{void photo.load();}} /></>}
    <View style={styles.actions}>
      {state.unknown ? <>
        <PrimaryButton label="Check original result" variant="forest" loading={state.busy==="recover"} disabled={locked} onPress={()=>{void editor.recover();}} />
        <OutlineButton label="Retry original request" disabled={locked} onPress={()=>{void editor.retryOriginal();}} />
      </> : state.phase==="ready" ? <>
        <PrimaryButton label="Save photo" variant="gold" loading={state.busy==="save"} loadingLabel="Saving photo…" disabled={locked || broken || state.stale} onPress={()=>{void editor.save();}} />
        <OutlineButton label={state.busy==="cancel" ? "Cancelling…" : "Cancel photo change"} disabled={locked} onPress={()=>{void editor.cancel();}} />
      </> : state.image ? <>
        <PrimaryButton label="Upload photo" variant="forest" loading={state.busy==="upload"} loadingLabel="Uploading photo…" disabled={locked || broken || state.stale} onPress={()=>{void editor.upload();}} />
        {!state.attempt && <OutlineButton label="Choose another photo" disabled={locked} onPress={()=>{void pick();}} />}
        <OutlineButton label={state.busy==="cancel" ? "Cancelling…" : "Cancel photo change"} disabled={locked} onPress={()=>{void editor.cancel();}} />
      </> : null}
    </View>
  </View>;
}
const styles=StyleSheet.create({
  row:{flexDirection:"row",alignItems:"center",gap:Spacing.base},
  picture:{width:96,height:96,borderRadius:16,borderWidth:2,borderColor:Palette.gold,overflow:"hidden",backgroundColor:Palette.page,alignItems:"center",justifyContent:"center"},
  image:{width:"100%",height:"100%"},initials:{fontSize:Typography.fontSize.xl,fontWeight:"700",color:Palette.forest},
  description:{flex:1,gap:Spacing.xs},title:{fontWeight:"700",color:Palette.navy,fontSize:Typography.fontSize.lg},
  hint:{color:Colors.textSecondary,fontSize:Typography.fontSize.sm,lineHeight:20},actions:{gap:Spacing.base,marginTop:Spacing.sm},
  editPhoto:{minHeight:44,borderWidth:1.5,borderColor:Palette.forest,borderRadius:24,paddingHorizontal:Spacing.sm,paddingVertical:Spacing.sm,
    flexDirection:"row",alignItems:"center",justifyContent:"center",gap:Spacing.sm,marginTop:Spacing.sm},
  editLabel:{fontSize:Typography.fontSize.sm,fontWeight:"600",color:Palette.forest,flexShrink:1,textAlign:"center"},
  pressed:{backgroundColor:Palette.page},disabled:{opacity:0.5},
});
