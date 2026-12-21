-- 01_tables.sql  (Digital Vote)
create table public.students (
  id uuid primary key default gen_random_uuid(),
  student_id text unique not null,
  full_name text not null,
  department text not null,
  year int not null check (year between 1 and 4),
  email text,
  active boolean not null default true
);
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('student','admin')),
  student_id text references public.students(student_id),
  full_name text not null,
  email text,
  avatar_url text,
  preferences jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create table public.elections (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  start_at timestamptz not null,
  end_at timestamptz not null,
  status text not null default 'upcoming'
    check (status in ('upcoming','active','closed','published')),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  check (end_at > start_at)
);
create table public.positions (
  id uuid primary key default gen_random_uuid(),
  election_id uuid not null references public.elections(id) on delete cascade,
  title text not null,
  sort_order int not null default 0,
  unique (election_id, title)
);
create table public.candidates (
  id uuid primary key default gen_random_uuid(),
  election_id uuid not null references public.elections(id) on delete cascade,
  position_id uuid not null references public.positions(id) on delete cascade,
  full_name text not null,
  department_or_class text,
  photo_url text,
  description text
);
create table public.election_eligibility (
  election_id uuid references public.elections(id) on delete cascade,
  student_id text references public.students(student_id) on delete cascade,
  primary key (election_id, student_id)
);
create table public.voter_status (
  election_id uuid references public.elections(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete cascade,
  state text not null default 'not_started'
    check (state in ('not_started','voting','voted','cancelled')),
  cancel_reason text,
  updated_at timestamptz not null default now(),
  primary key (election_id, user_id)
);
create table public.ballots (
  id uuid primary key default gen_random_uuid(),
  election_id uuid not null references public.elections(id),
  position_id uuid not null references public.positions(id),
  candidate_id uuid not null references public.candidates(id)
);
create table public.results (
  election_id uuid references public.elections(id),
  position_id uuid references public.positions(id),
  candidate_id uuid references public.candidates(id),
  vote_count int not null,
  published_at timestamptz not null default now(),
  primary key (election_id, position_id, candidate_id)
);
create table public.audit_logs (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor_id uuid,
  actor_role text,
  action text not null,
  module text,
  related_record text,
  details jsonb,
  status text not null default 'success'
);
create table public.proctoring_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  election_id uuid references public.elections(id),
  user_id uuid references public.profiles(id),
  event_type text not null,
  details jsonb
);
create table public.system_settings (
  key text primary key,
  value jsonb not null
);
create index on public.positions (election_id);
create index on public.candidates (election_id, position_id);
create index on public.ballots (election_id, position_id, candidate_id);
create index on public.audit_logs (at desc);
create index on public.proctoring_events (election_id, at desc);
