import type {SchedulingAvailability} from "@oak/shared";
/** Match only an unambiguous exact coach/area interval from a complete loaded window list. Shared or unmatched windows are never guessed. */
export function availabilityPair(row:SchedulingAvailability,windows:readonly SchedulingAvailability[],coachId:string|undefined,hasMore:boolean){
 if(!coachId||hasMore)return null;
 const same=windows.filter(item=>item.startsAt===row.startsAt&&item.endsAt===row.endsAt);
 const coaches=same.filter(item=>item.coachId===coachId),areas=same.filter(item=>!!item.areaId);
 if(coaches.length!==1||areas.length!==1)return null;
 const coach=coaches[0]!,area=areas[0]!;
 return row.id===coach.id||row.id===area.id?{coach,area}:null;
}
