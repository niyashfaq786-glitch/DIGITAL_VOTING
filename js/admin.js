import * as api from "./api.js";
import {esc,dateText,toast,errorText} from "./utils.js";
export async function adminPage(){
 const [es,students,logs]=await Promise.all([api.elections(),api.adminStudents(),api.auditLogs()]);
 return `<h1>Administration</h1><p class="muted">Manage elections and student eligibility. All privileged actions are checked by the database.</p>
 <div class="row"><button class="btn primary" data-tab="elections">Elections</button><button class="btn" data-tab="students">Students</button><button class="btn" data-tab="audit">Audit</button></div>
 <section id="adminPanel" class="stack">
 <div class="card stack"><h2>Create election</h2><form id="createElection" class="form-grid"><label>Title<input name="title" required></label><label>Description<input name="description"></label><label>Start date/time<input name="start_at" type="datetime-local" required></label><label>End date/time<input name="end_at" type="datetime-local" required></label><button class="btn primary">Create election</button></form></div>
 <h2>Existing elections</h2>${es.map(e=>`<article class="card row between"><div><b>${esc(e.title)}</b><p class="muted">${dateText(e.start_at)} – ${dateText(e.end_at)}</p></div><div class="row"><a class="btn" href="#/election/${e.id}">Open</a><button class="btn" data-publish="${e.id}" ${e.results_published?"disabled":""}>Publish results</button></div></article>`).join("")||'<div class="card empty">No elections.</div>'}
 </section>`;
}
export function bindAdmin(root){
 root.addEventListener("submit",async e=>{if(e.target.id!=="createElection")return;e.preventDefault();const f=new FormData(e.target);try{await api.adminCreateElection({p_title:f.get("title"),p_description:f.get("description"),p_start_at:new Date(f.get("start_at")).toISOString(),p_end_at:new Date(f.get("end_at")).toISOString()});toast("Election created.");location.reload();}catch(err){toast(errorText(err));}});
 root.addEventListener("click",async e=>{
  const id=e.target.dataset.publish;if(id){try{await api.publishResults(id);toast("Results published.");location.reload();}catch(err){toast(errorText(err));}}
  if(e.target.dataset.tab==="students"){try{const rows=await api.adminStudents();$("#adminPanel").innerHTML=`<h2>Students</h2>${rows.map(s=>`<article class="card row between"><div><b>${esc(s.full_name)}</b><p class="muted">${esc(s.student_id)} · ${esc(s.department||"")} · Year ${esc(s.year||"")}</p></div><label><input type="checkbox" data-eligible="${s.id}" ${s.eligible?"checked":""}> Eligible</label></article>`).join("")}`;}catch(err){toast(errorText(err));}}
  if(e.target.dataset.tab==="audit"){try{const rows=await api.auditLogs();$("#adminPanel").innerHTML=`<h2>Recent audit log</h2>${rows.map(x=>`<article class="card"><b>${esc(x.action)}</b><p>${esc(x.module)} · ${esc(x.status)}</p><small class="muted">${dateText(x.at)}</small><pre>${esc(JSON.stringify(x.details))}</pre></article>`).join("")}`;}catch(err){toast(errorText(err));}}
  if(e.target.matches("[data-eligible]")){try{await api.setEligibility(e.target.dataset.eligible,e.target.checked);toast("Eligibility updated.");}catch(err){e.target.checked=!e.target.checked;toast(errorText(err));}}
 });
}
function $(s){return document.querySelector(s);}
