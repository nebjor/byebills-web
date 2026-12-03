-- ============================================================================
-- byeBills — fix "column reference is ambiguous" in the quota functions
-- ONLY for databases already on the daily model (extraction_usage has a "day"
-- column). On the old monthly model run migrate_monthly_to_daily_quota.sql
-- instead; it already includes this change.
-- Run once in the Supabase SQL editor. Idempotent, deletes no data, keeps existing grants.
-- The result columns "used" and "daily_cap" clash with table columns of the
-- same name; "#variable_conflict use_column" resolves them to the table column.
-- ============================================================================
begin;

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

commit;
