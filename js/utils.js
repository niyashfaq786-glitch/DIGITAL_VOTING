export const $ = (s, root=document) => root.querySelector(s);
export const esc = (v="") => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
export const dateText = v => v ? new Date(v).toLocaleString() : "—";
export function toast(message){const el=$("#toast");el.textContent=message;el.classList.add("show");setTimeout(()=>el.classList.remove("show"),2800);}
export function errorText(error){return error?.message || "Something went wrong. Please try again.";}
export function statusOf(e){const now=Date.now();if(now<new Date(e.start_at).getTime())return "upcoming";if(now<=new Date(e.end_at).getTime())return "active";return "closed";}
export function getRoute(){return location.hash.replace(/^#\/?/,"") || "home";}
export function navigate(path){location.hash="/"+path;}
