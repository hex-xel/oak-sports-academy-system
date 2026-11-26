"use client";

import {useEffect,useRef,useState} from "react";
import {usePathname} from "next/navigation";
import {AdminNav} from "./AdminNav";

/** Responsive academy navigation disclosure; desktop sidebar and narrow-screen menu share links.
 * @returns Branded navigation with a keyboard-operable expanded/collapsed control.
 * @remarks Route changes and desktop resizing close the disclosure. Escape returns focus to
 * its trigger; hidden links cannot receive focus. No authentication or page state changes.
 */
export function AdminSidebar():React.JSX.Element{
 const pathname=usePathname();
 const [open,setOpen]=useState(false);
 const trigger=useRef<HTMLButtonElement>(null);
 useEffect(()=>{setOpen(false);},[pathname]);
 useEffect(()=>{
  const wide=window.matchMedia("(min-width: 960px)");
  const close=()=>{if(wide.matches)setOpen(false);};
  wide.addEventListener("change",close);return()=>wide.removeEventListener("change",close);
 },[]);
 return <aside className="sidebar" data-menu-open={open} onKeyDown={event=>{
  if(event.key==="Escape"&&open){event.preventDefault();setOpen(false);trigger.current?.focus();}
 }}>
  <div className="sidebar-header">
   <div className="sidebar-brand">
    {/* eslint-disable-next-line @next/next/no-img-element -- approved static academy crest */}
    <img src="/images/oak-sports-academy-logo.png" alt="Oak Sports Academy crest"/>
    <span className="sidebar-brand-name">Oak Sports Academy</span>
    <span className="sidebar-brand-role">Administrator</span>
   </div>
   <button ref={trigger} type="button" className="admin-menu-toggle" aria-expanded={open}
    aria-controls="admin-navigation" aria-label={open?"Close navigation menu":"Open navigation menu"} onClick={()=>setOpen(value=>!value)}>
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
     {open?<path d="m6 6 12 12M6 18 18 6"/>:<path d="M4 6h16M4 12h16M4 18h16"/>}
    </svg><span>Menu</span>
   </button>
  </div>
  <div id="admin-navigation" className="admin-navigation" onClick={event=>{
   if((event.target as HTMLElement).closest("a")){setOpen(false);trigger.current?.focus();}
  }}><AdminNav/></div>
 </aside>;
}
