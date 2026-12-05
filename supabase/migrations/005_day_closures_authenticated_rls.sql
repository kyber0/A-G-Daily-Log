begin;

alter table public.day_closures enable row level security;
drop policy if exists "Allow all operations for anon" on public.day_closures;
drop policy if exists "Allow all operations for service role" on public.day_closures;
drop policy if exists day_closures_authenticated on public.day_closures;

create policy day_closures_authenticated
  on public.day_closures for all to authenticated
  using (true) with check (true);

commit;
