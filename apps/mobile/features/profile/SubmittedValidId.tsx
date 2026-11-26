import {Ionicons} from "@expo/vector-icons";
import {useCallback,useRef,useState} from "react";
import {useFocusEffect} from "expo-router";
import {ActivityIndicator,AppState,Image,Pressable,StyleSheet,Text,View} from "react-native";
import {api} from "../../lib/api";
import {OutlineButton} from "../../components/OutlineButton";
import {VALID_ID_OPTIONS} from "../registration/types";
import {Colors,RegistrationColors as Palette,Spacing,Typography} from "../../constants/theme";
type Summary={idType:string;front:boolean;back:boolean};

/** Display submitted ID type/status and own front/back on demand. Private bytes stay in memory and clear on blur/background; no replacement action. */
export function SubmittedValidId({studentId}:{studentId:string}):React.JSX.Element {
 const generation=useRef(0),busy=useRef(false);
 const [summary,setSummary]=useState<Summary|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState<string|null>(null);
 const [attempt,setAttempt]=useState(0),[expanded,setExpanded]=useState(false),[image,setImage]=useState<string|null>(null);
 const [side,setSide]=useState<"front"|"back">("front"),[reading,setReading]=useState(false),[imageError,setImageError]=useState<string|null>(null);
 useFocusEffect(useCallback(()=>{
  const current=++generation.current;setLoading(true);setError(null);setSummary(null);setExpanded(false);setImage(null);setReading(false);busy.current=false;
  void api.request("/student/profile/valid-id","GET").then(raw=>{
   if(generation.current!==current)return;
   const data=raw as {validId?:{studentId?:unknown;idType?:unknown;front?:unknown;back?:unknown}};
   if(data?.validId===null){setSummary(null);return;}
   const value=data?.validId;
   if(!value||value.studentId!==studentId||typeof value.idType!=="string"||typeof value.front!=="boolean"||typeof value.back!=="boolean")throw new Error();
   setSummary({idType:value.idType,front:value.front,back:value.back});
  }).catch(()=>{if(generation.current===current)setError("Your submitted ID details could not be loaded. Check your connection and retry.");})
   .finally(()=>{if(generation.current===current)setLoading(false);});
  const subscription=AppState.addEventListener("change",state=>{if(state!=="active"){generation.current++;busy.current=false;setImage(null);setExpanded(false);setReading(false);}else setAttempt(value=>value+1);});
  return()=>{generation.current++;busy.current=false;subscription.remove();setImage(null);setExpanded(false);};
 },[studentId,attempt]));
 async function view(selected:"front"|"back"){
  if(busy.current)return;busy.current=true;
  const current=generation.current;setSide(selected);setImage(null);setImageError(null);setReading(true);
  try{
   const blob=await api.validIdImage(selected);
   if(!blob)throw new Error();
   const uri=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();const timer=setTimeout(()=>{reader.abort();reject(new Error());},10_000);
    reader.onload=()=>{clearTimeout(timer);typeof reader.result==="string"?resolve(reader.result):reject(new Error());};
    reader.onerror=reader.onabort=()=>{clearTimeout(timer);reject(new Error());};reader.readAsDataURL(blob);
   });
   if(current===generation.current)setImage(uri);
  }catch{if(current===generation.current)setImageError("This ID image could not be loaded. Check your connection and retry.");}
  finally{if(current===generation.current){setReading(false);busy.current=false;}}
 }
 return <View style={styles.root}>
  {loading?<ActivityIndicator accessibilityLabel="Loading submitted ID details" color={Palette.forest}/>:error?<View style={styles.stack}>
   <Text accessibilityRole="alert" style={styles.copy}>{error}</Text><OutlineButton label="Retry ID details" onPress={()=>setAttempt(value=>value+1)}/>
  </View>:!summary?<Text style={styles.copy}>No submitted valid ID on file.</Text>:<View style={styles.stack}>
   <View style={styles.row}>
    <View style={styles.idIcon} accessible={false}><Ionicons name="card-outline" size={28} color={Colors.textSecondary}/></View>
    <View style={styles.details}><Text style={styles.label}>Valid ID</Text>
     <Text style={styles.copy}>{summary.front||summary.back?"Uploaded":"Not on file"} · {VALID_ID_OPTIONS.find(option=>option.value===summary.idType)?.label??"Valid ID"}</Text>
    </View>
    <Pressable accessibilityRole="button" accessibilityLabel="View submitted valid ID" disabled={reading||(!summary.front&&!summary.back)}
      accessibilityState={{disabled:reading||(!summary.front&&!summary.back)}} onPress={()=>{setExpanded(true);void view(summary.front?"front":"back");}}
      style={({pressed})=>[styles.viewButton,pressed&&styles.pressed,(!summary.front&&!summary.back)&&styles.disabled]}>
     <Ionicons name="eye-outline" size={20} color={Palette.forest} accessible={false}/><Text style={styles.viewLabel}>View</Text>
    </Pressable>
   </View>
   {expanded&&<View style={styles.stack}>
    <Text style={styles.copy}>Front: {summary.front?"Uploaded":"Not on file"} · Back: {summary.back?"Uploaded":"Not on file"}</Text>
    <OutlineButton label="View front" disabled={reading||!summary.front} onPress={()=>{void view("front");}}/>
    <OutlineButton label="View back" disabled={reading||!summary.back} onPress={()=>{void view("back");}}/>
    {reading&&<ActivityIndicator accessibilityLabel="Loading private ID image" color={Palette.forest}/>}
    {imageError&&<><Text accessibilityRole="alert" style={styles.copy}>{imageError}</Text><OutlineButton label="Retry ID image" onPress={()=>{void view(side);}}/></>}
    {image&&<Image source={{uri:image}} resizeMode="contain" accessibilityLabel={`Submitted valid ID ${side}`} style={styles.image}
      onError={()=>{setImage(null);setImageError("This ID image could not be displayed. Retry loading it.");}}/>}
    <OutlineButton label="Close ID viewer" onPress={()=>{generation.current++;busy.current=false;setImage(null);setExpanded(false);setReading(false);}}/>
   </View>}
  </View>}
 </View>;
}
const styles=StyleSheet.create({root:{borderTopWidth:1,borderTopColor:Palette.divider,marginTop:Spacing.base,paddingTop:Spacing.lg},
 row:{flexDirection:"row",alignItems:"center",gap:Spacing.md},idIcon:{width:48,height:48,borderRadius:12,borderWidth:1,borderColor:Palette.divider,
  backgroundColor:Palette.page,alignItems:"center",justifyContent:"center"},details:{flex:1,gap:Spacing.xs},
 viewButton:{minHeight:44,borderRadius:24,backgroundColor:Palette.successSurface,paddingHorizontal:Spacing.md,paddingVertical:Spacing.sm,
  flexDirection:"row",alignItems:"center",justifyContent:"center",gap:Spacing.xs},viewLabel:{fontSize:Typography.fontSize.sm,fontWeight:"600",color:Palette.forest},
 pressed:{opacity:0.7},disabled:{opacity:0.5},stack:{gap:Spacing.base},copy:{fontSize:Typography.fontSize.sm,lineHeight:Typography.lineHeight.normal,color:Colors.textSecondary},label:{fontSize:Typography.fontSize.base,color:Palette.navy,fontWeight:"700"},image:{width:"100%",height:260}});
