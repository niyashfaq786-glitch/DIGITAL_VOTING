-- DIGITAL VOTE DATABASE
-- Run in Supabase SQL Editor on a NEW project. Review with your college before a real election.
create extension if not exists pgcrypto;

create type public.user_role as enum ('student','admin');
create type public.voter_state as enum ('not_started','voting','voted','cancelled');

create table public.profiles(
 id uuid primary key references auth.users(id) on delete cascade,
 student_id text unique,
 full_name text not null default '',
 department text,
 year text,
 role public.user_role not null default 'student',
 eligible boolean not null default false,
 created_at timestamptz not null default now()
);
create table public.elections(
 id uuid primary key default gen_random_uuid(),
 title text not null,
 description text default '',
 start_at timestamptz not null,
 end_at timestamptz not null,
 results_published boolean not null default false,
 created_at timestamptz not null default now(),
 check(end_at>start_at)
);
create table public.positions(
 id uuid primary key default gen_random_uuid(),
 election_id uuid not null references public.elections(id) on delete cascade,
 title text not null,
 unique(election_id,title)
);
create table public.candidates(
 id uuid primary key default gen_random_uuid(),
 position_id uuid not null references public.positions(id) on delete cascade,
 full_name text not null,
 department text,
 year text,
 manifesto text default ''
);
create table public.voter_status(
 election_id uuid not null references public.elections(id) on delete cascade,
 user_id uuid not null references public.profiles(id) on delete cascade,
 state public.voter_state not null default 'not_started',
 cancel_reason text,
 updated_at timestamptz not null default now(),
 primary key(election_id,user_id)
);
-- IMPORTANT: ballots contain no voter ID and no timestamp.
create table public.votes(
 id uuid primary key default gen_random_uuid(),
 election_id uuid not null references public.elections(id) on delete cascade,
 position_id uuid not null references public.positions(id),
 candidate_id uuid not null references public.candidates(id)
);
create table public.audit_logs(
 id uuid primary key default gen_random_uuid(),
 at timestamptz not null default now(),
 actor uuid,
 action text not null,
 module text not null,
 details jsonb not null default '{}'::jsonb,
 status text not null default 'success'
);

create index on public.positions(election_id);
create index on public.candidates(position_id);
create index on public.votes(election_id,position_id);

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path=public
as $$ select exists(select 1 from profiles where id=auth.uid() and role='admin') $$;

alter table public.profiles enable row level security;
alter table public.elections enable row level security;
alter table public.positions enable row level security;
alter table public.candidates enable row level security;
alter table public.voter_status enable row level security;
alter table public.votes enable row level security;
alter table public.audit_logs enable row level security;

create policy "profile self or admin read" on profiles for select to authenticated using(id=auth.uid() or is_admin());
create policy "elections visible" on elections for select to anon,authenticated using(true);
create policy "positions visible" on positions for select to anon,authenticated using(true);
create policy "candidates visible" on candidates for select to anon,authenticated using(true);
create policy "own voter status or admin" on voter_status for select to authenticated using(user_id=auth.uid() or is_admin());
create policy "results only published or admin" on votes for select to authenticated using(is_admin() or exists(select 1 from elections e where e.id=election_id and e.results_published=true));
create policy "audit admin read" on audit_logs for select to authenticated using(is_admin());

-- No direct client writes to protected tables.
revoke insert,update,delete on profiles,elections,positions,candidates,voter_status,votes,audit_logs from anon,authenticated;
grant select on elections,positions,candidates to anon,authenticated;
grant select on profiles,voter_status,votes,audit_logs to authenticated;

create or replace function public.log_admin_action(p_action text,p_module text,p_details jsonb default '{}'::jsonb,p_status text default 'success')
returns void language plpgsql security definer set search_path=public
as $$ begin
 if not is_admin() then raise exception 'Administrator access required'; end if;
 insert into audit_logs(actor,action,module,details,status) values(auth.uid(),p_action,p_module,coalesce(p_details,'{}'),p_status);
end $$;

create or replace function public.start_voting(p_election_id uuid)
returns text language plpgsql security definer set search_path=public
as $$
declare p profiles%rowtype; e elections%rowtype; s voter_status%rowtype;
begin
 select * into p from profiles where id=auth.uid();
 if p.id is null or p.role<>'student' or not p.eligible then raise exception 'You are not eligible to vote'; end if;
 select * into e from elections where id=p_election_id;
 if e.id is null or now()<e.start_at or now()>e.end_at then raise exception 'Voting is not open'; end if;
 insert into voter_status(election_id,user_id,state) values(p_election_id,auth.uid(),'not_started') on conflict do nothing;
 select * into s from voter_status where election_id=p_election_id and user_id=auth.uid() for update;
 if s.state='voted' or s.state='cancelled' then raise exception 'Voting is already completed or cancelled'; end if;
 update voter_status set state='voting',updated_at=now() where election_id=p_election_id and user_id=auth.uid();
 return 'voting';
end $$;

create or replace function public.cast_vote(p_election_id uuid,p_selections jsonb)
returns text language plpgsql security definer set search_path=public
as $$
declare e elections%rowtype; s voter_status%rowtype; expected_count int; supplied_count int; item jsonb; pos uuid; cand uuid;
begin
 if auth.uid() is null then raise exception 'Please sign in'; end if;
 select * into e from elections where id=p_election_id;
 if e.id is null or now()<e.start_at or now()>e.end_at then raise exception 'Voting is not open'; end if;
 select * into s from voter_status where election_id=p_election_id and user_id=auth.uid() for update;
 if s.state<>'voting' then raise exception 'Voting session is not active'; end if;
 select count(*) into expected_count from positions where election_id=p_election_id;
 if jsonb_typeof(p_selections)<>'array' then raise exception 'Invalid ballot'; end if;
 supplied_count:=jsonb_array_length(p_selections);
 if expected_count=0 or supplied_count<>expected_count then raise exception 'Select one candidate for every position'; end if;
 if (select count(distinct (x->>'position_id')) from jsonb_array_elements(p_selections) x)<>expected_count then raise exception 'Duplicate or missing position'; end if;
 for item in select * from jsonb_array_elements(p_selections) loop
   pos:=(item->>'position_id')::uuid; cand:=(item->>'candidate_id')::uuid;
   if not exists(select 1 from positions where id=pos and election_id=p_election_id) then raise exception 'Invalid position'; end if;
   if not exists(select 1 from candidates where id=cand and position_id=pos) then raise exception 'Invalid candidate'; end if;
 end loop;
 -- Ballots are anonymous; voter identity is stored only in voter_status.
 for item in select * from jsonb_array_elements(p_selections) loop
   insert into votes(election_id,position_id,candidate_id) values(p_election_id,(item->>'position_id')::uuid,(item->>'candidate_id')::uuid);
 end loop;
 update voter_status set state='voted',updated_at=now() where election_id=p_election_id and user_id=auth.uid();
 return 'vote_recorded';
end $$;

create or replace function public.get_results(p_election_id uuid)
returns jsonb language plpgsql stable security definer set search_path=public
as $$
declare out_json jsonb;
begin
 if not is_admin() and not exists(select 1 from elections where id=p_election_id and results_published) then raise exception 'Results are not published'; end if;
 select coalesce(jsonb_agg(jsonb_build_object(
  'position_title',p.title,
  'candidates',(select coalesce(jsonb_agg(jsonb_build_object(
    'candidate_name',c.full_name,'vote_count',coalesce(v.cnt,0),
    'percentage',case when coalesce(t.total,0)=0 then 0 else round(coalesce(v.cnt,0)*100.0/t.total,2) end
  ) order by c.full_name),'[]'::jsonb)
  from candidates c
  left join lateral(select count(*) cnt from votes where candidate_id=c.id and election_id=p_election_id) v on true
  cross join lateral(select count(*) total from votes where position_id=p.id and election_id=p_election_id) t
  where c.position_id=p.id)
 ) order by p.title),'[]'::jsonb) into out_json
 from positions p where p.election_id=p_election_id;
 return out_json;
end $$;

create or replace function public.publish_results(p_election_id uuid)
returns text language plpgsql security definer set search_path=public
as $$ begin
 if not is_admin() then raise exception 'Administrator access required'; end if;
 if not exists(select 1 from elections where id=p_election_id and now()>end_at) then raise exception 'Election must end before publishing'; end if;
 update elections set results_published=true where id=p_election_id;
 perform log_admin_action('publish_results','results',jsonb_build_object('election_id',p_election_id));
 return 'published';
end $$;

create or replace function public.admin_create_election(p_title text,p_description text,p_start_at timestamptz,p_end_at timestamptz)
returns uuid language plpgsql security definer set search_path=public
as $$ declare new_id uuid; begin
 if not is_admin() then raise exception 'Administrator access required'; end if;
 if p_end_at<=p_start_at then raise exception 'End must be after start'; end if;
 insert into elections(title,description,start_at,end_at) values(trim(p_title),p_description,p_start_at,p_end_at) returning id into new_id;
 perform log_admin_action('create_election','elections',jsonb_build_object('election_id',new_id));
 return new_id;
end $$;

create or replace function public.admin_create_position(p_election_id uuid,p_title text)
returns uuid language plpgsql security definer set search_path=public
as $$ declare new_id uuid; begin
 if not is_admin() then raise exception 'Administrator access required'; end if;
 insert into positions(election_id,title) values(p_election_id,trim(p_title)) returning id into new_id;
 perform log_admin_action('create_position','positions',jsonb_build_object('position_id',new_id));
 return new_id;
end $$;

create or replace function public.admin_create_candidate(p_position_id uuid,p_full_name text,p_department text,p_year text,p_manifesto text)
returns uuid language plpgsql security definer set search_path=public
as $$ declare new_id uuid; begin
 if not is_admin() then raise exception 'Administrator access required'; end if;
 insert into candidates(position_id,full_name,department,year,manifesto) values(p_position_id,trim(p_full_name),p_department,p_year,p_manifesto) returning id into new_id;
 perform log_admin_action('create_candidate','candidates',jsonb_build_object('candidate_id',new_id));
 return new_id;
end $$;

create or replace function public.admin_set_eligibility(p_user_id uuid,p_eligible boolean)
returns text language plpgsql security definer set search_path=public
as $$ begin
 if not is_admin() then raise exception 'Administrator access required'; end if;
 update profiles set eligible=p_eligible where id=p_user_id and role='student';
 perform log_admin_action('set_eligibility','students',jsonb_build_object('user_id',p_user_id,'eligible',p_eligible));
 return 'updated';
end $$;

create or replace function public.admin_reset_voter(p_election_id uuid,p_user_id uuid,p_reason text)
returns text language plpgsql security definer set search_path=public
as $$ begin
 if not is_admin() then raise exception 'Administrator access required'; end if;
 if length(trim(coalesce(p_reason,'')))<5 then raise exception 'Please provide a reason'; end if;
 update voter_status set state='not_started',cancel_reason=null,updated_at=now()
 where election_id=p_election_id and user_id=p_user_id and state='cancelled';
 if not found then raise exception 'Cancelled voter record not found'; end if;
 perform log_admin_action('reset_voter','voting',jsonb_build_object('election_id',p_election_id,'user_id',p_user_id,'reason',p_reason));
 return 'reset';
end $$;

grant execute on function start_voting(uuid),cast_vote(uuid,jsonb),get_results(uuid),publish_results(uuid),admin_create_election(text,text,timestamptz,timestamptz),admin_create_position(uuid,text),admin_create_candidate(uuid,text,text,text,text),admin_set_eligibility(uuid,boolean),admin_reset_voter(uuid,uuid,text) to authenticated;
