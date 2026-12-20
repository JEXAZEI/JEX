-- ============================================================
-- fok_all_or_nothing.sql
--
-- WRITES. Adds one function (jex_fok_place) and patches rpc_place_limit_order
-- in two places. Aborts and changes nothing on any mismatch. Re-running is a
-- no-op. app.js is updated in the same commit and works with or without this
-- file: until it runs, a fill-or-kill order behaves as it did before.
--
-- ── What was wrong ──
--
-- Fill-or-kill means "all of it now, or none of it". The server had no idea
-- what FOK meant: rpc_place_limit_order saved the order as an ordinary open
-- order, and the BROWSER then called rpc_match_limit_order_book one pair at a
-- time and cancelled whatever was left. Each match commits on its own, so:
--
--   * 30 shares of buyers and a FOK sell of 50 sold 30 and cancelled 20 --
--     a partial fill, the one thing FOK must never do;
--   * closing the tab between the place and the cancel left the order
--     resting on the book like a GTC order;
--   * a FOK placed while the market was closed was queued as 'after_hours'
--     and turned into an ordinary resting order at the open, because nothing
--     ever cancelled it.
--
-- ── What it does now ──
--
-- A FOK order is settled entirely inside rpc_place_limit_order, in the same
-- transaction, by the new jex_fok_place:
--
--   1. Refused while the market is closed (halts were already refused).
--   2. Locks the company row, the same lock the matcher and the pool fill
--      take first, so nothing else trades this stock until it is done.
--   3. CHECK FIRST: adds up the opposite orders at the limit or better (not
--      counting the student's own, the same rule the matcher uses) plus what
--      the unsold pool could take. Short: returns 'killed'. Nothing is saved.
--   4. Saves the order and runs the existing matcher, then the existing pool
--      fill for the remainder -- the exact code every other order uses.
--   5. SAFETY NET: if the order is not completely filled after that, the
--      block raises and Postgres rolls back to the start of step 4: the
--      order, every fill, every log line and every queued email. Nobody
--      outside ever saw any of it. The answer is 'killed'.
--
-- GTC and Day orders are untouched.
--
-- ── Verification columns ──
--   fok_branch_installed     true: rpc_place_limit_order hands FOK to jex_fok_place
--   fok_refused_when_closed  true: a FOK is refused outside the session
--   helper_private           true: students cannot call jex_fok_place directly
--   fok_orders_resting       FOK orders left open/queued from before this fix.
--                            Should be 0. Anything else: cancel them from the
--                            Orders page, or paste the number back.
-- ============================================================

do $mig$
declare
  r record;
  v_nl text;
  v_n int;
  v_src text;
  v_a1 text := 'select status into v_session_status from jex_session where id = 1;';
  v_a2 text;
begin
  -- ── 1. the helper ──
  execute $fn$
create or replace function public.jex_fok_place(p_uid text, p_fund_id text, p_ticker text, p_side text, p_qty integer, p_limit_price numeric)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $body$
declare
  v_co record;
  v_me text;
  v_book integer := 0;
  v_rest integer;
  v_pool_ok boolean := false;
  v_owner_cash numeric;
  v_order jsonb;
  v_order_id text;
  v_r jsonb;
  v_matches jsonb := '[]'::jsonb;
  v_pool jsonb;
  v_filled integer := 0;
  v_status text;
  v_i integer;
begin
  -- Same first lock as rpc_match_limit_order_book and rpc_fill_limit_vs_pool,
  -- so the count below cannot be raced by another order on this stock.
  select * into v_co from jex_companies where ticker = p_ticker for update;
  if v_co.ticker is null then raise exception 'Company not found'; end if;

  -- Who counts as "the same trader": the matcher never pairs a fund with its
  -- own manager, so neither does the count.
  v_me := coalesce((select manager_id from jex_funds where id = p_fund_id), p_uid);

  -- ── check first ──
  select coalesce(sum(o.qty), 0) into v_book
    from jex_limit_orders o
   where o.ticker = p_ticker and o.status = 'open'
     and o.side = case when p_side = 'sell' then 'buy' else 'sell' end
     and case when p_side = 'sell' then o.limit_price >= p_limit_price
              else o.limit_price <= p_limit_price end
     and coalesce((select manager_id from jex_funds where id = o.fund_id), o.user_id) <> v_me;

  v_rest := greatest(p_qty - v_book, 0);
  -- The pool takes a remainder whole or not at all (rpc_fill_limit_vs_pool).
  -- An estimate: price impact can still refuse it, which step 5 catches.
  if v_rest > 0 and v_co.owner_id is not null then
    if p_side = 'sell' and v_co.price >= p_limit_price then
      select cash into v_owner_cash from jex_users where id = v_co.owner_id;
      v_pool_ok := coalesce(v_owner_cash, 0) >= round(v_rest * p_limit_price, 2);
    elsif p_side = 'buy' and v_co.price <= p_limit_price then
      v_pool_ok := coalesce(v_co.shares_avail, 0) >= v_rest;
    end if;
  end if;
  if v_rest > 0 and not v_pool_ok then
    return jsonb_build_object('status', 'killed', 'reason', 'not_enough_liquidity',
                              'qty', p_qty, 'available', v_book);
  end if;

  -- ── fill, all or nothing ──
  begin
    insert into jex_limit_orders (id, user_id, fund_id, ticker, side, qty, limit_price, status, order_type, iceberg_visible, ts, created_at)
      values (gen_random_uuid()::text, p_uid, p_fund_id, p_ticker, p_side, p_qty, p_limit_price, 'open', 'fok', null,
              to_char(now() at time zone 'America/Phoenix', 'Mon FMDD, FMHH12:MI:SS AM'), now())
      returning to_jsonb(jex_limit_orders.*) into v_order;
    v_order_id := v_order->>'id';

    for v_i in 1..200 loop
      v_r := rpc_match_limit_order_book(p_ticker);
      -- An order that could not settle is cancelled by the matcher so the
      -- book can get past it. If it was this one, stop; otherwise go on.
      if v_r ? 'cancelled_order_id' then
        exit when v_r->>'cancelled_order_id' = v_order_id;
        continue;
      end if;
      exit when not coalesce((v_r->>'matched')::boolean, false);
      v_matches := v_matches || jsonb_build_array(v_r);
      if v_r->>'bid_order_id' = v_order_id or v_r->>'ask_order_id' = v_order_id then
        v_filled := v_filled + (v_r->>'fill_qty')::integer;
      end if;
      select status into v_status from jex_limit_orders where id = v_order_id;
      exit when v_status is distinct from 'open';
    end loop;

    select status into v_status from jex_limit_orders where id = v_order_id;
    if v_status = 'open' then
      v_pool := rpc_fill_limit_vs_pool(v_order_id);
      if coalesce((v_pool->>'filled')::boolean, false) then v_filled := p_qty; end if;
      select status into v_status from jex_limit_orders where id = v_order_id;
    end if;

    if v_status is distinct from 'filled' then
      raise exception 'jex_fok_short';
    end if;

    -- The matcher shrinks qty as it fills in pieces; show the whole order.
    update jex_limit_orders set qty = p_qty where id = v_order_id
      returning to_jsonb(jex_limit_orders.*) into v_order;
    perform jex_ev_limit_order(p_uid, p_fund_id, p_side, p_qty, p_ticker, p_limit_price);
  exception when raise_exception then
    if sqlerrm <> 'jex_fok_short' then raise; end if;
    -- Everything since "begin" above is undone. v_filled still says how far
    -- it got, which is what the student is told.
    return jsonb_build_object('status', 'killed', 'reason', 'could_not_fill_all',
                              'qty', p_qty, 'available', v_filled);
  end;

  return jsonb_build_object('status', 'filled', 'order', v_order,
                            'matches', v_matches, 'pool', v_pool);
end;
$body$;
$fn$;
  execute 'revoke all on function public.jex_fok_place(text, text, text, text, integer, numeric) from public, anon, authenticated';

  -- ── 2. rpc_place_limit_order hands FOK over ──
  select p.oid, p.prosrc, pg_get_functiondef(p.oid) as def
    into r
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'rpc_place_limit_order';
  if r.oid is null then raise exception 'ABORT: rpc_place_limit_order not found. Nothing changed.'; end if;

  if position('jex_fok_place(' in r.prosrc) > 0 then
    raise notice 'rpc_place_limit_order already hands FOK to jex_fok_place -- skipped.';
  else
    v_nl := case when position(chr(13) in r.prosrc) > 0 then chr(13) || chr(10) else chr(10) end;
    v_a2 := 'insert into jex_limit_orders (id, user_id, fund_id, ticker, side, qty, limit_price, status, order_type, iceberg_visible, ts, created_at)'
            || v_nl || '    values (gen_random_uuid()::text, v_uid, p_fund_id, p_ticker, p_side, p_qty, p_limit_price, ''open'',';

    v_n := (length(r.prosrc) - length(replace(r.prosrc, v_a1, ''))) / length(v_a1);
    if v_n <> 1 then
      raise exception 'ABORT: expected the session read exactly once in rpc_place_limit_order, found %. Nothing changed -- paste this error back.', v_n;
    end if;
    v_n := (length(r.prosrc) - length(replace(r.prosrc, v_a2, ''))) / length(v_a2);
    if v_n <> 1 then
      raise exception 'ABORT: expected the open-order insert exactly once in rpc_place_limit_order, found %. Nothing changed -- paste this error back.', v_n;
    end if;

    v_src := replace(r.prosrc, v_a1,
      v_a1 || v_nl ||
      '  -- Fill-or-kill cannot wait for the open: queued, it would turn into a' || v_nl ||
      '  -- resting order that nobody cancels. (fok_all_or_nothing.sql)' || v_nl ||
      '  if lower(coalesce(p_order_type, '''')) = ''fok'' and v_session_status is distinct from ''open'' then' || v_nl ||
      '    raise exception ''Fill-or-kill orders only work while the market is open.'';' || v_nl ||
      '  end if;');
    v_src := replace(v_src, v_a2,
      '-- Fill-or-kill is settled here, all or nothing, in this transaction.' || v_nl ||
      '  -- (fok_all_or_nothing.sql)' || v_nl ||
      '  if lower(coalesce(p_order_type, '''')) = ''fok'' then' || v_nl ||
      '    return jex_fok_place(v_uid, p_fund_id, p_ticker, p_side, p_qty, p_limit_price);' || v_nl ||
      '  end if;' || v_nl || v_nl ||
      '  ' || v_a2);
    execute replace(r.def, r.prosrc, v_src);
    raise notice 'rpc_place_limit_order: FOK is now all or nothing.';
  end if;
end
$mig$;

-- ── verification ──
select
  (select position('jex_fok_place(' in prosrc) > 0 from pg_proc where proname = 'rpc_place_limit_order') as fok_branch_installed,
  (select position('only work while the market is open' in prosrc) > 0 from pg_proc where proname = 'rpc_place_limit_order') as fok_refused_when_closed,
  (select not has_function_privilege('authenticated', 'public.jex_fok_place(text, text, text, text, integer, numeric)', 'execute')) as helper_private,
  (select count(*) from jex_limit_orders where order_type = 'fok' and status in ('open', 'after_hours')) as fok_orders_resting;
