import {getSession,profile,signOut} from "./api.js";
import {renderLogin,bindLogin} from "./auth.js";
import {homePage,electionPage,resultsPage} from "./pages.js";
import {votePage,bindVote} from "./voting.js";
import {adminPage,bindAdmin} from "./admin.js";
import {getRoute,toast,errorText} from "./utils.js";
const app=document.querySelector("#app"),nav=document.querySelector("#nav");
let session=null,user=null;
async function refreshAuth(){session=await getSession();user=null;if(session){try{user=await profile();}catch(e){console.error(e);}}}
function renderNav(){nav.innerHTML=user?`<a class="nav-link" href="#/home">Home</a>${user.role==="admin"?'<a class="nav-link" href="#/admin">Admin</a>':""}<button class="nav-link" id="logout">Sign out</button>`:`<a class="nav-link" href="#/home">Home</a><a class="nav-link" href="#/login">Login</a>`;}
async function render(){
 app.innerHTML='<div class="loading">Loading…</div>';
 try{
  await refreshAuth();renderNav();const route=getRoute().split("/");
  if(route[0]==="login"){app.innerHTML=await renderLogin();bindLogin();return;}
  if(route[0]==="election"&&route[1]){app.innerHTML=await electionPage(route[1],user);const b=document.querySelector("#beginVote");b?.addEventListener("click",()=>location.hash=`/vote/${route[1]}`);return;}
  if(route[0]==="vote"&&route[1]){if(!user||user.role!=="student")throw new Error("Please sign in with an eligible student account.");app.innerHTML=await votePage(route[1]);bindVote(app,route[1]);return;}
  if(route[0]==="results"&&route[1]){app.innerHTML=await resultsPage(route[1]);return;}
  if(route[0]==="admin"){if(!user||user.role!=="admin")throw new Error("Administrator access required.");app.innerHTML=await adminPage();bindAdmin(app);return;}
  app.innerHTML=await homePage(user);
 }catch(e){app.innerHTML=`<div class="card empty"><h2>Unable to open this page</h2><p>${String(e.message||"Please try again.").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))}</p><a class="btn primary" href="#/home">Go home</a></div>`;}
}
nav.addEventListener("click",async e=>{if(e.target.id==="logout"){try{await signOut();await render();toast("Signed out.");}catch(err){toast(errorText(err));}}});
document.querySelector("#themeToggle").addEventListener("click",()=>document.body.classList.toggle("dark"));
window.addEventListener("hashchange",render);
if("serviceWorker" in navigator)window.addEventListener("load",()=>navigator.serviceWorker.register("./sw.js").catch(console.warn));
render();
