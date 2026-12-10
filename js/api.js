// All Supabase data access lives in this module.
import { supabase } from "./supabase.js";
export { supabase };
export async function getSession(){const {data,error}=await supabase.auth.getSession();if(error)throw error;return data.session;}
export async function signIn(identifier,password,isAdmin=false,domain="digitalvote.local"){
  const email=isAdmin?identifier.trim():`${identifier.trim().toLowerCase()}@${domain}`;
  const {data,error}=await supabase.auth.signInWithPassword({email,password});if(error)throw error;return data;
}
export async function signOut(){const {error}=await supabase.auth.signOut();if(error)throw error;}
export async function profile(){const {data,error}=await supabase.from("profiles").select("*").single();if(error)throw error;return data;}
export async function elections(){const {data,error}=await supabase.from("elections").select("*").order("start_at",{ascending:false});if(error)throw error;return data||[];}
export async function election(id){
 const {data,error}=await supabase.from("elections").select("*,positions(*,candidates(*))").eq("id",id).single();if(error)throw error;return data;
}
export async function voterStatus(id){const {data,error}=await supabase.from("voter_status").select("*").eq("election_id",id).maybeSingle();if(error)throw error;return data;}
export async function startVoting(id){const {data,error}=await supabase.rpc("start_voting",{p_election_id:id});if(error)throw error;return data;}
export async function castVote(id,selections){const {data,error}=await supabase.rpc("cast_vote",{p_election_id:id,p_selections:selections});if(error)throw error;return data;}
export async function getResults(id){const {data,error}=await supabase.rpc("get_results",{p_election_id:id});if(error)throw error;return data||[];}
export async function adminCreateElection(payload){const {data,error}=await supabase.rpc("admin_create_election",payload);if(error)throw error;return data;}
export async function adminCreatePosition(electionId,title){const {data,error}=await supabase.rpc("admin_create_position",{p_election_id:electionId,p_title:title});if(error)throw error;return data;}
export async function adminCreateCandidate(payload){const {data,error}=await supabase.rpc("admin_create_candidate",payload);if(error)throw error;return data;}
export async function adminStudents(){const {data,error}=await supabase.from("profiles").select("id,student_id,full_name,department,year,role,eligible").eq("role","student").order("student_id");if(error)throw error;return data||[];}
export async function setEligibility(userId,eligible){const {data,error}=await supabase.rpc("admin_set_eligibility",{p_user_id:userId,p_eligible:eligible});if(error)throw error;return data;}
export async function publishResults(id){const {data,error}=await supabase.rpc("publish_results",{p_election_id:id});if(error)throw error;return data;}
export async function auditLogs(){const {data,error}=await supabase.from("audit_logs").select("*").order("at",{ascending:false}).limit(100);if(error)throw error;return data||[];}
export async function adminResetVoter(electionId,userId,reason){const {data,error}=await supabase.rpc("admin_reset_voter",{p_election_id:electionId,p_user_id:userId,p_reason:reason});if(error)throw error;return data;}
