-- 10_storage_candidates.sql  (Digital Vote, Phase 6)
-- Bucket for candidate photos: everyone can SEE them (they appear on the ballot),
-- only ADMINS can add, replace or delete. JPG / PNG / WebP, maximum 1 MB. Safe to run twice.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('candidate-photos', 'candidate-photos', true, 1048576, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = excluded.public, file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists candphotos_admin_insert on storage.objects;
drop policy if exists candphotos_admin_select on storage.objects;
drop policy if exists candphotos_admin_delete on storage.objects;
create policy candphotos_admin_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'candidate-photos' and (select public.is_admin()));
create policy candphotos_admin_select on storage.objects for select to authenticated
  using (bucket_id = 'candidate-photos' and (select public.is_admin()));
create policy candphotos_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = 'candidate-photos' and (select public.is_admin()));
