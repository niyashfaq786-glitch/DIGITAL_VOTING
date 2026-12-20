# Digital Vote — Phase 1 functional data plan

## Scope

Draft based on the supplied SRS and confirmed college decisions. No migrations have been applied. Existing SQL files have not been reviewed or validated as part of this draft.

## Confirmed rules

- Preserve college issued Student IDs as supplied and keep them unique.
- Use the official email supplied by the administrator. Email domains may vary. Verification is required before participation.
- Administrators configure positions, eligibility and nomination periods per election.
- Eligible students may nominate themselves. Approved nominations become candidates.
- Publish aggregate results only after authorised publication.

## Proposed records

| Record | Main fields |
| --- | --- |
| profiles | id, display_name, role |
| students | id, student_id, full_name, registered_email, department, programme, academic_year, semester, status |
| elections | id, title, description, starts_at, ends_at, status, published_at |
| positions | id, election_id, title, description, display_order |
| nomination_periods | id, position_id, opens_at, closes_at |
| eligibility_rules | id, election_id, department, programme, academic_year, semester |
| election_eligibility | election_id, student_id |
| nominations | id, student_id, position_id, manifesto, status, submitted_at, reviewed_at, review_reason |
| nomination_documents | id, nomination_id, file_name, storage_path, uploaded_at |
| candidates | id, nomination_id, position_id, publication_status |
| voter_status | election_id, student_id, participation_status |
| results | election_id, position_id, candidate_id, vote_count, publication_status |
| audit_logs | id, actor_id, action, occurred_at, description |
| system_settings | setting_name, setting_value, updated_at |

Participation and ballot contents must remain separate. The ballot representation and voting workflow require specialist review before implementation.

## Relationships and validation

- Each election has positions and eligibility rules. Each position belongs to one election.
- Nominations belong to a student and position. Documents belong to a nomination.
- Candidates originate from approved nominations for the same position.
- Eligibility and participation each have one record per student and election.
- Result totals belong to an election, position and candidate.
- Planned functional constraints include unique Student IDs, unique nominations per student and position, valid date ranges and nonnegative result counts.
- Common lookup fields include election references, position references and nomination status. Final indexes depend on actual queries.

## Open decisions

Confirm whether a student may stand for multiple positions in one election, how eligibility rules combine, how ties are handled and which supporting documents are required.

## Review status

This is a functional outline. Access controls, anonymous ballot handling and voting enforcement remain outstanding for qualified review. No SQL has been executed and no live services have been changed.
