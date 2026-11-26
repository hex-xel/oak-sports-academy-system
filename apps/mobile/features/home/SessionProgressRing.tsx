import type {ReactNode} from "react";
import {StyleSheet,View} from "react-native";
import {RegistrationColors as Palette} from "../../constants/theme";
const size=108,thickness=8,radius=(size-thickness)/2,segments=120;
const points=Array.from({length:segments},(_,index)=>{
 const angle=index/segments*Math.PI*2;
 return {left:size/2+radius*Math.sin(angle)-thickness/2,top:size/2-radius*Math.cos(angle)-thickness/2};
});

/** Draw the approved clockwise gold used-session progress over a pale track, with one accessible value. Uses native views and no extra dependency. */
export function SessionProgressRing({used,total,children}:{used:number;total:number;children:ReactNode}):React.JSX.Element{
 const fraction=total>0?Math.min(1,Math.max(0,used/total)):0;
 const count=Math.round(fraction*segments);
 return <View style={styles.root} accessible accessibilityRole="progressbar"
  accessibilityValue={{min:0,max:total,now:used,text:`${used} of ${total} sessions used`}}>
  <View pointerEvents="none" style={[styles.track,fraction===1&&styles.complete]} accessible={false}/>
  {fraction>0&&fraction<1&&<View pointerEvents="none" style={styles.layer} accessible={false} importantForAccessibility="no-hide-descendants">
   {points.slice(0,count).map((point,index)=><View key={index} style={[styles.segment,point]}/>)}
  </View>}
  {children}
 </View>;
}
const styles=StyleSheet.create({root:{width:size,height:size,alignItems:"center",justifyContent:"center"},
 track:{position:"absolute",width:size,height:size,borderRadius:size/2,borderWidth:thickness,borderColor:Palette.successSurface},
 complete:{borderColor:Palette.gold},layer:{position:"absolute",top:0,left:0,width:size,height:size},
 segment:{position:"absolute",width:thickness,height:thickness,borderRadius:thickness/2,backgroundColor:Palette.gold}});
