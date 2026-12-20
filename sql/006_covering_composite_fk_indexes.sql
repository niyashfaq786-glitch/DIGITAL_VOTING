-- =====================================================================
-- Digital Vote - Incremental Index Patch
-- File: sql/006_covering_composite_fk_indexes.sql
--
-- Adds covering indexes for composite foreign keys flagged by Supabase
-- Performance Advisor on public.nomination_periods and public.candidates.
-- (Already included in updated sql/004_indexes_and_constraints.sql.)
-- =====================================================================

CREATE INDEX IF NOT EXISTS idx_nomination_periods_election_pos
  ON public.nomination_periods (election_id, position_id);

CREATE INDEX IF NOT EXISTS idx_candidates_nomination_election_pos
  ON public.candidates (nomination_id, election_id, position_id);
