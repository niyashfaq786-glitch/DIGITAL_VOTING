import * as api from "./api.js";
import {esc,toast,navigate,errorText} from "./utils.js";
let electionData,step=0,answers={},proctor=null;
export async function votePage(id){
 electionData=await api.election(id);const status=await api.voterStatus(id);
 if(status?.state==="voted"||status?.state==="cancelled")throw new Error("You cannot vote in this election. Current status: "+status.state);
 await api.startVoting(id);
 if(!electionData.positions?.length)throw new Error("This election has no positions.");
 step=0;answers={};return renderStep();
}
function renderStep(){
 const positions=electionData.positions||[],p=positions[step],selected=answers[p.id]||"";
 return `<section class="stack"><div class="row between"><span class="badge">Voting in progress</span><b>Step ${step+1} of ${positions.length}</b></div><div class="progress"><span style="width:${(step+1)/positions.length*100}%"></span></div>
 <div class="card stack"><h1>${esc(p.title)}</h1><p class="muted">Select one candidate.</p>${(p.candidates||[]).map(c=>`<label class="choice"><input type="radio" name="candidate" value="${c.id}" ${selected===c.id?"checked":""}><span><b>${esc(c.full_name)}</b><br><small class="muted">${esc(c.department||"")} · Year ${esc(c.year||"—")}</small><br>${esc(c.manifesto||"")}</span></label>`).join("")}
 <div class="row between"><button class="btn" id="back" ${step===0?"disabled":""}>Back</button><button class="btn primary" id="next">${step===positions.length-1?"Review vote":"Next"}</button></div></div></section>`;
}
export function bindVote(container,id){
 container.addEventListener("click",async e=>{
  if(e.target.id==="back"){step=Math.max(0,step-1);container.innerHTML=renderStep();return;}
  if(e.target.id==="next"){
   const p=electionData.positions[step],v=container.querySelector('input[name="candidate"]:checked')?.value;
   if(!v){toast("Please select a candidate.");return;}answers[p.id]=v;
   if(step<electionData.positions.length-1){step++;container.innerHTML=renderStep();}
   else{container.innerHTML=reviewHTML();}
  }
  if(e.target.id==="editVote"){step=0;container.innerHTML=renderStep();}
  if(e.target.id==="submitVote"){
   e.target.disabled=true;e.target.textContent="Submitting…";
   try{await api.castVote(id,Object.entries(answers).map(([position_id,candidate_id])=>({position_id,candidate_id})));container.innerHTML='<div class="card empty"><h1>Vote recorded</h1><p>Your vote has been submitted successfully.</p><a class="btn primary" href="#/home">Return home</a></div>';}
   catch(err){toast(errorText(err));e.target.disabled=false;e.target.textContent="Submit vote";}
  }
 });
}
function reviewHTML(){return `<div class="card stack"><h1>Review your vote</h1><p class="badge closed">Your choices cannot be changed after submission.</p>${electionData.positions.map(p=>`<p><b>${esc(p.title)}:</b> ${esc(p.candidates.find(c=>c.id===answers[p.id])?.full_name||"")}</p>`).join("")}<div class="row"><button class="btn" id="editVote">Back to voting</button><button class="btn primary" id="submitVote">Submit vote</button></div></div>`;}
