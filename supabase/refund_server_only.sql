-- ============================================================================
-- byeBills — scan refunds are server-only
-- Run once in the Supabase SQL editor on databases that already have
-- trial_quota_setup.sql. Idempotent, deletes no data.
-- (Do NOT re-run trial_quota_setup.sql for this: it resets extraction_usage.)
-- ============================================================================
begin;

drop function if exists public.refund_extraction();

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

commit;
