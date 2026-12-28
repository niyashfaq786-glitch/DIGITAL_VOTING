import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, jsonResponse } from "../_shared/common.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  return jsonResponse(
    {
      error: "Student email verification is disabled to prevent email bounces. Students sign in directly using Student ID and numeric password; only administrators verify Gmail accounts.",
    },
    400,
  );
});
