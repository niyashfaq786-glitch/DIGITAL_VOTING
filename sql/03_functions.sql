-- 03_functions.sql  (Digital Vote) - secure database functions
-- Run AFTER 02_rls.sql.
-- Every function: SECURITY DEFINER, fixed search_path, re-checks the caller.
-- Errors are short codes (e.g. already_voted); the website maps them to friendly text.

-- ================= internal helpers (not callable from the website) =================
create or replace function public._require_admin()
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.is_admin() then raise exception 'not_admin'; end if;
end $$;

create or replace function public._require_voter()
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); v_sid text;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select p.student_id into v_sid from public.profiles p
   where p.id = v_uid and p.role = 'student';
  if v_sid is null then raise exception 'not_a_student'; end if;
  if not exists (select 1 from public.students s where s.student_id = v_sid and s.active) then
    raise exception 'not_on_roster';
  end if;
  return v_uid;
end $$;

create or replace function public._audit(p_action text, p_module text, p_record text,
                                         p_details jsonb default null, p_status text default 'success')
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_role text;
begin
  select p.role into v_role from public.profiles p where p.id = auth.uid();
  insert into public.audit_logs (actor_id, actor_role, action, module, related_record, details, status)
  values (auth.uid(), v_role, p_action, p_module, p_record, p_details, p_status);
end $$;

-- ================= student voting =================
create or replace function public.start_voting(p_election_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid; v_sid text; v_el public.elections%rowtype; v_state text;
begin
  v_uid := public._require_voter();
  select p.student_id into v_sid from public.profiles p where p.id = v_uid;

  select * into v_el from public.elections where id = p_election_id;
  if not found then raise exception 'election_not_found'; end if;
  if v_el.status <> 'active' or now() < v_el.start_at or now() > v_el.end_at then
    raise exception 'election_not_open';
  end if;

  -- Eligibility: if the election has NO eligibility rows, every active student may vote.
  -- If it has rows, only the listed students may vote.
  if exists (select 1 from public.election_eligibility where election_id = p_election_id)
     and not exists (select 1 from public.election_eligibility
                      where election_id = p_election_id and student_id = v_sid) then
    raise exception 'not_eligible';
  end if;

  insert into public.voter_status (election_id, user_id, state)
  values (p_election_id, v_uid, 'not_started')
  on conflict do nothing;

  select vs.state into v_state from public.voter_status vs
   where vs.election_id = p_election_id and vs.user_id = v_uid for update;

  if v_state = 'voted'     then raise exception 'already_voted'; end if;
  if v_state = 'cancelled' then raise exception 'voting_cancelled'; end if;

  if v_state = 'not_started' then
    update public.voter_status set state = 'voting', updated_at = now()
     where election_id = p_election_id and user_id = v_uid;
    insert into public.proctoring_events (election_id, user_id, event_type)
    values (p_election_id, v_uid, 'voting_started');
  end if;
  -- state 'voting' = the student refreshed the page: allowed to continue.
end $$;

-- p_choices format: {"<position_id>": "<candidate_id>", ...}  (one entry per position)
create or replace function public.submit_ballot(p_election_id uuid, p_choices jsonb)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_uid uuid; v_el public.elections%rowtype; v_state text;
  v_pos_count int; v_key_count int;
begin
  v_uid := public._require_voter();

  -- Lock this voter's row: a second simultaneous submit waits here, then sees 'voted'.
  select vs.state into v_state from public.voter_status vs
   where vs.election_id = p_election_id and vs.user_id = v_uid for update;
  if v_state is null or v_state = 'not_started' then raise exception 'voting_not_started'; end if;
  if v_state = 'voted'     then raise exception 'already_voted'; end if;
  if v_state = 'cancelled' then raise exception 'voting_cancelled'; end if;

  select * into v_el from public.elections where id = p_election_id;
  if not found or v_el.status <> 'active' or now() < v_el.start_at or now() > v_el.end_at then
    raise exception 'election_not_open';
  end if;

  if p_choices is null or jsonb_typeof(p_choices) <> 'object' then
    raise exception 'invalid_ballot';
  end if;

  select count(*) into v_pos_count from public.positions where election_id = p_election_id;
  select count(*) into v_key_count from jsonb_object_keys(p_choices);
  if v_pos_count = 0 or v_key_count <> v_pos_count then raise exception 'incomplete_ballot'; end if;

  -- every position of THIS election must have exactly one valid candidate of THAT position
  if exists (
    select 1 from public.positions p
     where p.election_id = p_election_id
       and not exists (
         select 1 from public.candidates c
          where c.id::text = (p_choices ->> (p.id)::text)
            and c.position_id = p.id
            and c.election_id = p_election_id)
  ) then
    raise exception 'invalid_candidate';
  end if;

  -- anonymous ballot rows: no user, no time
  insert into public.ballots (election_id, position_id, candidate_id)
  select p_election_id, p.id, (p_choices ->> (p.id)::text)::uuid
    from public.positions p where p.election_id = p_election_id;

  update public.voter_status set state = 'voted', updated_at = now()
   where election_id = p_election_id and user_id = v_uid;

  perform public._audit('ballot_submitted', 'voting', p_election_id::text, null, 'success');
  insert into public.proctoring_events (election_id, user_id, event_type)
  values (p_election_id, v_uid, 'voting_submitted');
end $$;

create or replace function public.cancel_voting(p_election_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid; v_state text; v_reason text;
begin
  v_uid := public._require_voter();
  v_reason := left(btrim(coalesce(p_reason, '')), 200);
  if v_reason = '' then raise exception 'reason_required'; end if;

  select vs.state into v_state from public.voter_status vs
   where vs.election_id = p_election_id and vs.user_id = v_uid for update;
  if v_state is distinct from 'voting' then raise exception 'not_voting'; end if;

  update public.voter_status
     set state = 'cancelled', cancel_reason = v_reason, updated_at = now()
   where election_id = p_election_id and user_id = v_uid;

  insert into public.proctoring_events (election_id, user_id, event_type, details)
  values (p_election_id, v_uid, 'voting_cancelled', jsonb_build_object('reason', v_reason));
  perform public._audit('voting_cancelled', 'voting', p_election_id::text,
                        jsonb_build_object('reason', v_reason), 'success');
end $$;

-- ================= admin actions =================
create or replace function public.admin_reset_voter(p_election_id uuid, p_user_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_state text; v_reason text;
begin
  perform public._require_admin();
  v_reason := left(btrim(coalesce(p_reason, '')), 200);
  if v_reason = '' then raise exception 'reason_required'; end if;
  if not exists (select 1 from public.elections where id = p_election_id and status = 'active') then
    raise exception 'election_not_active';
  end if;

  select vs.state into v_state from public.voter_status vs
   where vs.election_id = p_election_id and vs.user_id = p_user_id for update;
  if v_state is null then raise exception 'voter_not_found'; end if;
  -- NEVER reset a voter who already voted: that would allow a second vote.
  if v_state = 'voted' then raise exception 'cannot_reset_voted'; end if;

  update public.voter_status set state = 'not_started', cancel_reason = null, updated_at = now()
   where election_id = p_election_id and user_id = p_user_id;
  perform public._audit('voter_reset', 'voting', p_election_id::text,
                        jsonb_build_object('user_id', p_user_id, 'reason', v_reason), 'success');
end $$;

create or replace function public.activate_election(p_election_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_el public.elections%rowtype;
begin
  perform public._require_admin();
  select * into v_el from public.elections where id = p_election_id for update;
  if not found then raise exception 'election_not_found'; end if;
  if v_el.status <> 'upcoming' then raise exception 'election_not_upcoming'; end if;
  if v_el.end_at <= now() then raise exception 'election_already_ended'; end if;
  if not exists (select 1 from public.positions where election_id = p_election_id) then
    raise exception 'no_positions';
  end if;
  if exists (select 1 from public.positions p
              where p.election_id = p_election_id
                and not exists (select 1 from public.candidates c where c.position_id = p.id)) then
    raise exception 'position_without_candidates';
  end if;
  update public.elections set status = 'active' where id = p_election_id;
  perform public._audit('election_activated', 'elections', p_election_id::text, null, 'success');
end $$;

create or replace function public.close_election(p_election_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_el public.elections%rowtype;
begin
  perform public._require_admin();
  select * into v_el from public.elections where id = p_election_id for update;
  if not found then raise exception 'election_not_found'; end if;
  if v_el.status <> 'active' then raise exception 'election_not_active'; end if;
  update public.elections set status = 'closed' where id = p_election_id;
  perform public._audit('election_closed', 'elections', p_election_id::text, null, 'success');
end $$;

create or replace function public.publish_results(p_election_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_el public.elections%rowtype;
begin
  perform public._require_admin();
  select * into v_el from public.elections where id = p_election_id for update;
  if not found then raise exception 'election_not_found'; end if;
  if v_el.status <> 'closed' then raise exception 'election_not_closed'; end if;

  insert into public.results (election_id, position_id, candidate_id, vote_count)
  select p_election_id, c.position_id, c.id, count(b.id)
    from public.candidates c
    left join public.ballots b on b.candidate_id = c.id
   where c.election_id = p_election_id
   group by c.position_id, c.id;

  update public.elections set status = 'published' where id = p_election_id;
  perform public._audit('results_published', 'results', p_election_id::text, null, 'success');
end $$;

-- ================= read-only aggregates =================
-- Counts only, no identities. Safe for the public homepage.
create or replace function public.get_election_stats()
returns table (election_id uuid, title text, status text,
               eligible_count bigint, voted_count bigint, turnout_pct numeric)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.id, e.title, e.status, el.n, v.n,
         case when el.n > 0 then round(100.0 * v.n / el.n, 1) else 0 end
    from public.elections e
    cross join lateral (
      select case
        when exists (select 1 from public.election_eligibility x where x.election_id = e.id)
        then (select count(*) from public.election_eligibility x
                join public.students s on s.student_id = x.student_id and s.active
               where x.election_id = e.id)
        else (select count(*) from public.students s where s.active)
      end as n) el
    cross join lateral (
      select count(*) as n from public.voter_status vs
       where vs.election_id = e.id and vs.state = 'voted') v
   order by e.start_at desc;
$$;

create or replace function public.get_live_results(p_election_id uuid)
returns table (position_id uuid, position_title text, candidate_id uuid,
               candidate_name text, vote_count bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  perform public._require_admin();
  return query
    select p.id, p.title, c.id, c.full_name, count(b.id)
      from public.positions p
      join public.candidates c on c.position_id = p.id
      left join public.ballots b on b.candidate_id = c.id
     where p.election_id = p_election_id
     group by p.id, p.title, p.sort_order, c.id, c.full_name
     order by p.sort_order, p.title, count(b.id) desc;
end $$;

-- ================= logging =================
create or replace function public.log_admin_action(p_action text, p_module text, p_record text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public._require_admin();
  perform public._audit(left(p_action, 100), left(p_module, 100), left(p_record, 200), null, 'success');
end $$;

create or replace function public.log_proctoring_event(p_election_id uuid, p_event_type text, p_details jsonb default null)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if not exists (select 1 from public.voter_status vs
                  where vs.election_id = p_election_id and vs.user_id = v_uid) then
    raise exception 'no_session';
  end if;
  if p_event_type is null or btrim(p_event_type) = '' or length(p_event_type) > 50 then
    raise exception 'invalid_event';
  end if;
  if p_details is not null and length(p_details::text) > 2000 then
    raise exception 'details_too_large';
  end if;
  -- rate limit: at most 60 events per minute per student
  if (select count(*) from public.proctoring_events pe
       where pe.user_id = v_uid and pe.at > now() - interval '1 minute') >= 60 then
    raise exception 'rate_limited';
  end if;
  insert into public.proctoring_events (election_id, user_id, event_type, details)
  values (p_election_id, v_uid, p_event_type, p_details);
end $$;

-- ================= who may call what =================
revoke execute on function
  public._require_admin(), public._require_voter(),
  public._audit(text, text, text, jsonb, text),
  public.start_voting(uuid), public.submit_ballot(uuid, jsonb),
  public.cancel_voting(uuid, text), public.admin_reset_voter(uuid, uuid, text),
  public.activate_election(uuid), public.close_election(uuid), public.publish_results(uuid),
  public.get_election_stats(), public.get_live_results(uuid),
  public.log_admin_action(text, text, text), public.log_proctoring_event(uuid, text, jsonb),
  public.is_admin(), public.my_student_id()
from public, anon, authenticated;

grant execute on function
  public.start_voting(uuid), public.submit_ballot(uuid, jsonb),
  public.cancel_voting(uuid, text), public.admin_reset_voter(uuid, uuid, text),
  public.activate_election(uuid), public.close_election(uuid), public.publish_results(uuid),
  public.get_live_results(uuid),
  public.log_admin_action(text, text, text), public.log_proctoring_event(uuid, text, jsonb),
  public.is_admin(), public.my_student_id()
to authenticated;

-- public turnout numbers (counts only)
grant execute on function public.get_election_stats() to anon, authenticated;
