-- Functional planning draft only. Do not apply.
-- Authentication, access controls and voting records require specialist review.
-- This draft has not been checked against the existing migrations.

create table public.dv_students_draft (
  id uuid primary key default gen_random_uuid(),
  student_id text not null unique,
  full_name text not null,
  registered_email text not null,
  department text,
  programme text,
  academic_year integer,
  semester integer,
  status text not null default 'active'
);

create table public.dv_elections_draft (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'Upcoming'
    check (status in ('Upcoming', 'Active', 'Closed', 'Published')),
  published_at timestamptz,
  check (ends_at > starts_at)
);

create table public.dv_positions_draft (
  id uuid primary key default gen_random_uuid(),
  election_id uuid not null references public.dv_elections_draft(id),
  title text not null,
  description text,
  display_order integer not null default 0
);

create table public.dv_nomination_periods_draft (
  id uuid primary key default gen_random_uuid(),
  position_id uuid not null references public.dv_positions_draft(id),
  opens_at timestamptz not null,
  closes_at timestamptz not null,
  check (closes_at > opens_at)
);

create table public.dv_eligibility_rules_draft (
  id uuid primary key default gen_random_uuid(),
  election_id uuid not null references public.dv_elections_draft(id),
  department text,
  programme text,
  academic_year integer,
  semester integer
);

create table public.dv_nominations_draft (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.dv_students_draft(id),
  position_id uuid not null references public.dv_positions_draft(id),
  manifesto text,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'correction_requested')),
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  review_reason text,
  unique (student_id, position_id)
);

create table public.dv_nomination_documents_draft (
  id uuid primary key default gen_random_uuid(),
  nomination_id uuid not null references public.dv_nominations_draft(id),
  file_name text not null,
  storage_path text not null,
  uploaded_at timestamptz not null default now()
);

create index on public.dv_positions_draft(election_id);
create index on public.dv_nomination_periods_draft(position_id);
create index on public.dv_eligibility_rules_draft(election_id);
create index on public.dv_nominations_draft(position_id, status);
create index on public.dv_nomination_documents_draft(nomination_id);

-- Candidate and aggregate result records for functional planning.
-- Approval and publication transitions still require implementation review.
alter table public.dv_nominations_draft
  add constraint dv_nomination_position_pair_draft unique (id, position_id);

create table public.dv_candidates_draft (
  id uuid primary key default gen_random_uuid(),
  nomination_id uuid not null unique,
  position_id uuid not null references public.dv_positions_draft(id),
  display_name text not null,
  publication_status text not null default 'unpublished'
    check (publication_status in ('unpublished', 'published')),
  foreign key (nomination_id, position_id)
    references public.dv_nominations_draft(id, position_id),
  unique (id, position_id)
);

create table public.dv_results_draft (
  id uuid primary key default gen_random_uuid(),
  position_id uuid not null references public.dv_positions_draft(id),
  candidate_id uuid not null,
  vote_count bigint not null check (vote_count >= 0),
  publication_status text not null default 'unpublished'
    check (publication_status in ('unpublished', 'published')),
  published_at timestamptz,
  foreign key (candidate_id, position_id)
    references public.dv_candidates_draft(id, position_id),
  unique (position_id, candidate_id)
);

create index on public.dv_candidates_draft(position_id);

-- Candidate publication, eligibility evaluation, lifecycle transitions,
-- account provisioning, results and voting enforcement remain unimplemented.
