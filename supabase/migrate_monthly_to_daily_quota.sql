-- ============================================================================
-- byeBills — move a database from the monthly scan quota to the daily model
-- Paste the whole file into the Supabase SQL editor and run it once.
-- For databases still on the old monthly tables (extraction_usage.period,
-- user_entitlements.monthly_quota). Same end state as trial_quota_setup.sql.
--
-- All or nothing: one transaction. It stops without changing anything if an old
-- table still contains rows, or if it finds something it does not recognise.
-- Safe to run again: on the daily model it keeps all usage and entitlements.
-- The last statement returns one row; the column "result" must say OK.
-- ============================================================================
begin;

set local lock_timeout = '10s';

-- ---- guards, then remove the empty old tables (never with cascade) ----------
do $$
declare
  t         record;
  v_rel     regclass;
  v_is_new  boolean;
  v_is_old  boolean;
  v_rows    boolean;
  v_drop    text[] := '{}';
  v_name    text;
begin
  for t in
    select * from (values
      ('extraction_usage',  'day',              'period'),
      ('user_entitlements', 'trial_started_at', 'monthly_quota')
    ) as x(tbl, new_col, old_col)
  loop
    v_rel := to_regclass('public.' || t.tbl);
    continue when v_rel is null;

    execute format('lock table public.%I in access exclusive mode', t.tbl);
    select coalesce(bool_or(attname = t.new_col), false),
           coalesce(bool_or(attname = t.old_col), false)
      into v_is_new, v_is_old
    from pg_attribute where attrelid = v_rel and attnum > 0 and not attisdropped;

    if v_is_new and not v_is_old then
      continue;  -- already on the daily model: keep the table and its data
    elsif v_is_new or not v_is_old then
      raise exception 'Stopped: public.% has an unexpected shape. Nothing was changed.', t.tbl;
    end if;

    execute format('select exists (select 1 from public.%I)', t.tbl) into v_rows;
    if v_rows then
      raise exception 'Stopped: old table public.% still contains rows. Nothing was changed.', t.tbl;
    end if;
    v_drop := v_drop || t.tbl;
  end loop;

  -- Do not take over a signup function or trigger that belongs to something else.
  if exists (
    select 1 from pg_proc
    where pronamespace = 'public'::regnamespace and proname = 'handle_new_user'
      and prosrc not like '%user_entitlements%'
  ) or exists (
    select 1 from pg_trigger
    where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_created'
      and tgfoid is distinct from to_regprocedure('public.handle_new_user()')
  ) then
    raise exception 'Stopped: handle_new_user() or on_auth_user_created is used for something else. Nothing was changed.';
  end if;

  foreach v_name in array v_drop loop
    execute format('drop table public.%I', v_name);
  end loop;

  -- The old consume_extraction() returns other columns, so it cannot be replaced
  -- in place. On the daily model it is kept, together with its grants.
  if exists (
    select 1 from pg_proc
    where oid = to_regprocedure('public.consume_extraction()')
      and pg_get_function_result(oid) <> 'TABLE(allowed boolean, used integer, cap integer, reason text)'
  ) then
    drop function public.consume_extraction();
  end if;
end;
$$;

drop function if exists public.refund_extraction();

-- ---- entitlement (plan + trial clock), one row per user --------------------
create table if not exists public.user_entitlements (
  user_id          uuid primary key references auth.users (id) on delete cascade,
  plan             text not null default 'trial',   -- 'trial' | 'pro'
  trial_started_at timestamptz not null default now(),
  valid_until      timestamptz,                      -- pro period end (from RevenueCat webhook)
  daily_cap        int,                              -- optional per-user override; null => plan default
  created_at       timestamptz not null default now()
);
alter table public.user_entitlements enable row level security;

drop policy if exists "read own entitlement" on public.user_entitlements;
create policy "read own entitlement" on public.user_entitlements
  for select using (auth.uid() = user_id);
-- (no insert/update/delete policies => clients can never write it)

-- ---- daily usage counter, one row per user per UTC day ---------------------
create table if not exists public.extraction_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day     date not null,
  used    int  not null default 0,
  primary key (user_id, day)
);
alter table public.extraction_usage enable row level security;

drop policy if exists "read own usage" on public.extraction_usage;
create policy "read own usage" on public.extraction_usage
  for select using (auth.uid() = user_id);

-- ---- start the trial at signup (server-side, immutable by client) ----------
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.user_entitlements (user_id, plan, trial_started_at)
  values (new.id, 'trial', now())
  on conflict (user_id) do nothing;
  return new;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_created'
  ) then
    create trigger on_auth_user_created
      after insert on auth.users
      for each row execute function public.handle_new_user();
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- consume_extraction(): atomically reserve ONE scan for the calling user.
-- Returns allowed / used-today / cap / reason.
--   reason when blocked: 'daily_cap' | 'trial_ended'
--   reason when allowed: the status ('trial' | 'pro')
-- The UPDATE ... WHERE used < cap guard makes check-and-increment atomic, so
-- concurrent requests can never exceed the cap.
-- ----------------------------------------------------------------------------
create or replace function public.consume_extraction()
returns table (allowed boolean, used int, cap int, reason text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  v_user        uuid := auth.uid();
  v_today       date := (now() at time zone 'utc')::date;
  v_plan        text;
  v_trial_start timestamptz;
  v_valid       timestamptz;
  v_override    int;
  v_status      text;
  v_cap         int;
  v_used        int;
  TRIAL_DAYS  constant int := 7;
  TRIAL_DAILY constant int := 30;
  PRO_DAILY   constant int := 200;
begin
  if v_user is null then raise exception 'not authenticated'; end if;

  -- Ensure a row exists (covers users created before the trigger existed).
  insert into public.user_entitlements (user_id, plan, trial_started_at)
  values (v_user, 'trial', now())
  on conflict (user_id) do nothing;

  select plan, trial_started_at, valid_until, daily_cap
    into v_plan, v_trial_start, v_valid, v_override
  from public.user_entitlements where user_id = v_user;

  if v_plan = 'pro' and (v_valid is null or v_valid > now()) then
    v_status := 'pro';
    v_cap := coalesce(v_override, PRO_DAILY);
  elsif v_trial_start is not null
        and now() < v_trial_start + (TRIAL_DAYS || ' days')::interval then
    v_status := 'trial';
    v_cap := coalesce(v_override, TRIAL_DAILY);
  else
    v_status := 'expired';
    v_cap := 0;
  end if;

  if v_cap <= 0 then
    select coalesce(used, 0) into v_used
    from public.extraction_usage where user_id = v_user and day = v_today;
    return query select false, coalesce(v_used, 0), 0, 'trial_ended';
    return;
  end if;

  insert into public.extraction_usage (user_id, day, used)
  values (v_user, v_today, 0)
  on conflict (user_id, day) do nothing;

  update public.extraction_usage
     set used = used + 1
   where user_id = v_user and day = v_today and used < v_cap
  returning used into v_used;

  if v_used is null then
    select used into v_used
    from public.extraction_usage where user_id = v_user and day = v_today;
    return query select false, coalesce(v_used, v_cap), v_cap, 'daily_cap';
  else
    return query select true, v_used, v_cap, v_status;
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- extraction_status(): READ-ONLY. "Am I on trial? How many left today?"
-- The client uses this for UI; it never mutates anything.
-- ----------------------------------------------------------------------------
create or replace function public.extraction_status()
returns table (status text, trial_days_left int, used_today int, daily_cap int, remaining_today int)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  v_user        uuid := auth.uid();
  v_today       date := (now() at time zone 'utc')::date;
  v_plan        text;
  v_trial_start timestamptz;
  v_valid       timestamptz;
  v_override    int;
  v_status      text;
  v_cap         int;
  v_used        int;
  v_left        int;
  TRIAL_DAYS  constant int := 7;
  TRIAL_DAILY constant int := 30;
  PRO_DAILY   constant int := 200;
begin
  if v_user is null then raise exception 'not authenticated'; end if;

  select plan, trial_started_at, valid_until, daily_cap
    into v_plan, v_trial_start, v_valid, v_override
  from public.user_entitlements where user_id = v_user;

  if v_plan is null then
    -- No row yet (trigger not run): treat as a fresh trial.
    return query select 'trial'::text, TRIAL_DAYS, 0, TRIAL_DAILY, TRIAL_DAILY;
    return;
  end if;

  if v_plan = 'pro' and (v_valid is null or v_valid > now()) then
    v_status := 'pro'; v_cap := coalesce(v_override, PRO_DAILY); v_left := 0;
  elsif v_trial_start is not null
        and now() < v_trial_start + (TRIAL_DAYS || ' days')::interval then
    v_status := 'trial'; v_cap := coalesce(v_override, TRIAL_DAILY);
    v_left := greatest(0, ceil(
      extract(epoch from (v_trial_start + (TRIAL_DAYS || ' days')::interval - now())) / 86400.0
    )::int);
  else
    v_status := 'expired'; v_cap := 0; v_left := 0;
  end if;

  select coalesce(used, 0) into v_used
  from public.extraction_usage where user_id = v_user and day = v_today;
  v_used := coalesce(v_used, 0);

  return query select v_status, v_left, v_used, v_cap, greatest(0, v_cap - v_used);
end;
$$;

-- ---- refund one unit if the LLM call fails after we reserved it -------------
-- Server-only (service role).
create or replace function public.refund_extraction(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.extraction_usage
     set used = greatest(0, used - 1)
   where user_id = p_user and day = (now() at time zone 'utc')::date;
end;
$$;
revoke all on function public.refund_extraction(uuid) from public, anon, authenticated;
grant execute on function public.refund_extraction(uuid) to service_role;

-- ---- only authenticated users may call the functions -----------------------
grant execute on function public.consume_extraction() to authenticated;
grant execute on function public.extraction_status()  to authenticated;

commit;

-- ---- report: one row, "result" must be OK ----------------------------------
-- The info_ columns are for information only and do not affect "result".
with c as (
  select
    (select array_agg(attname || ' ' || format_type(atttypid, atttypmod) order by attnum)
       from pg_attribute
      where attrelid = to_regclass('public.extraction_usage') and attnum > 0 and not attisdropped)
      is not distinct from array['user_id uuid', 'day date', 'used integer'] as usage_table,
    (select array_agg(attname || ' ' || format_type(atttypid, atttypmod) order by attnum)
       from pg_attribute
      where attrelid = to_regclass('public.user_entitlements') and attnum > 0 and not attisdropped)
      is not distinct from array['user_id uuid', 'plan text', 'trial_started_at timestamp with time zone',
        'valid_until timestamp with time zone', 'daily_cap integer', 'created_at timestamp with time zone'] as entitlement_table,
    (select count(*) = 2 from pg_class
      where oid in (to_regclass('public.extraction_usage'), to_regclass('public.user_entitlements'))
        and relrowsecurity) as rls_on,
    (select count(*) = 2 and count(*) filter (
              where cmd = 'SELECT' and qual = '(auth.uid() = user_id)'
                and (tablename, policyname) in (('extraction_usage', 'read own usage'),
                                                ('user_entitlements', 'read own entitlement'))) = 2
       from pg_policies
      where schemaname = 'public' and tablename in ('extraction_usage', 'user_entitlements')) as read_only_policies,
    (select count(*) = 4 from pg_proc
      where prosecdef and (oid, pg_get_function_result(oid)) in (
        (to_regprocedure('public.consume_extraction()'), 'TABLE(allowed boolean, used integer, cap integer, reason text)'),
        (to_regprocedure('public.extraction_status()'), 'TABLE(status text, trial_days_left integer, used_today integer, daily_cap integer, remaining_today integer)'),
        (to_regprocedure('public.refund_extraction(uuid)'), 'void'),
        (to_regprocedure('public.handle_new_user()'), 'trigger')))
      and coalesce(has_function_privilege('authenticated', to_regprocedure('public.consume_extraction()'), 'execute'), false)
      and coalesce(has_function_privilege('authenticated', to_regprocedure('public.extraction_status()'), 'execute'), false) as functions,
    to_regprocedure('public.refund_extraction()') is null
      and coalesce(has_function_privilege('service_role', to_regprocedure('public.refund_extraction(uuid)'), 'execute'), false)
      and not coalesce(has_function_privilege('anon', to_regprocedure('public.refund_extraction(uuid)'), 'execute'), true)
      and not coalesce(has_function_privilege('authenticated', to_regprocedure('public.refund_extraction(uuid)'), 'execute'), true) as refund_server_only,
    exists (select 1 from pg_trigger
      where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_created'
        and tgfoid = to_regprocedure('public.handle_new_user()') and tgenabled = 'O') as signup_trigger,
    has_function_privilege('anon', to_regprocedure('public.consume_extraction()'), 'execute') as info_anon_may_call_consume,
    has_function_privilege('anon', to_regprocedure('public.extraction_status()'), 'execute') as info_anon_may_call_status
)
select case when usage_table and entitlement_table and rls_on and read_only_policies
                 and functions and refund_server_only and signup_trigger
            then 'OK' else 'CHECK: see the columns that are false' end as result,
       c.*
from c;
