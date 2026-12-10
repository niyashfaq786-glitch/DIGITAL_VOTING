import { signIn, signOut, getSession, profile } from "./api.js";
import { STUDENT_LOGIN_DOMAIN } from "./config.js";
import { esc, toast, errorText, navigate } from "./utils.js";
export async function renderLogin(){
 return `<section class="form"><div class="card stack"><h1>Welcome back</h1><p class="muted">Sign in to access your college election.</p>
 <form id="loginForm" class="stack"><label>Login type<select name="kind"><option value="student">Student</option><option value="admin">Administrator</option></select></label>
 <label id="identityLabel">Student ID<input name="identity" autocomplete="username" required></label>
 <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
 <button class="btn primary" type="submit">Sign in</button><p class="hint">Student accounts are created by the election administrator.</p></form></div></section>`;
}
export async function bindLogin(){
 document.querySelector("#loginForm")?.addEventListener("submit",async e=>{
  e.preventDefault();const f=new FormData(e.currentTarget),kind=f.get("kind"),identity=f.get("identity"),password=f.get("password"),btn=e.currentTarget.querySelector("button");
  btn.disabled=true;btn.textContent="Signing in…";
  try{await signIn(identity,password,kind==="admin",STUDENT_LOGIN_DOMAIN);const p=await profile();if(kind==="admin"&&p.role!=="admin")throw new Error("This account is not an administrator.");if(kind==="student"&&p.role!=="student")throw new Error("Use administrator login for this account.");navigate("home");toast("Signed in successfully.");}
  catch(err){toast(errorText(err));}
  finally{btn.disabled=false;btn.textContent="Sign in";}
 });
 const kind=document.querySelector('[name="kind"]'),label=document.querySelector("#identityLabel");
 kind?.addEventListener("change",()=>{label.firstChild.textContent=kind.value==="admin"?"Administrator email":"Student ID";document.querySelector('[name="identity"]').type=kind.value==="admin"?"email":"text";});
}
export {signOut,getSession,profile};
