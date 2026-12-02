-- ============================================================================
-- 0016 — ORDER STOCK LIFECYCLE
-- ----------------------------------------------------------------------------
-- create_order() (0004/0009/0011/0015) already decrements stock inside the
-- order transaction. This migration closes the other half of the loop:
--
--   * cancelling an order returns every ordered unit to the exact size row
--     (or to products.stock for legacy products without size rows);
--   * deleting an order returns the same units once;
--   * reopening a cancelled order re-deducts its units, and refuses to reopen
--     when there is not enough stock;
--   * orders.stock_restored_at makes every transition idempotent, so a retry,
--     a double-click or a delete-after-cancel can never restore twice.
--
-- All work happens inside PostgreSQL functions/triggers, i.e. in the same
-- transaction as the status change or delete. A failure rolls the whole thing
-- back — stock can never be half-restored or duplicated.
--
-- Existing rows: stock_restored_at stays NULL. Their stock was deducted when
-- create_order() wrote them and has never been returned, so cancelling or
-- deleting them after this migration restores exactly once. Already-cancelled
-- historical orders are left untouched (no retroactive inventory changes).
--
-- Requires 0009 + 0011 (product_sizes and the One Size size set).
-- Idempotent: column/constraint guards + CREATE OR REPLACE + DROP TRIGGER.
-- ============================================================================

-- 1) idempotency / audit flag -------------------------------------------------
alter table public.orders
  add column if not exists stock_restored_at timestamptz;

comment on column public.orders.stock_restored_at is
  'Set when cancelling/deleting this order returned its stock. NULL = the units are still deducted. Guards double restores (migration 0016).';

-- 2) restore one order's stock (called by the trigger) -----------------------
-- Aggregates duplicate lines per product/size, is size-aware, and is safe for
-- products that were deleted (their order_items.product_id is NULL) or whose
-- size row was removed after the sale (the row is recreated).
create or replace function public.restore_order_stock(p_order_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item  record;
  v_total integer := 0;
begin
  for v_item in
    select oi.product_id,
           oi.size,
           sum(oi.quantity)::integer as qty
      from public.order_items oi
     where oi.order_id = p_order_id
       and oi.product_id is not null
     group by oi.product_id, oi.size
     order by oi.product_id, oi.size
  loop
    -- product was deleted after the sale: nothing left to restore to
    if not exists (select 1 from public.products p where p.id = v_item.product_id) then
      continue;
    end if;

    if exists (select 1 from public.product_sizes ps where ps.product_id = v_item.product_id) then
      update public.product_sizes ps
         set stock = ps.stock + v_item.qty
       where ps.product_id = v_item.product_id
         and ps.size = v_item.size;

      if not found then
        -- the size row was removed after the order: recreate it so the
        -- returned units are not lost (the sync trigger re-sums products.stock)
        insert into public.product_sizes as ps (product_id, size, stock)
        values (v_item.product_id, v_item.size, v_item.qty)
        on conflict (product_id, size) do update
          set stock = ps.stock + excluded.stock;
      end if;
    else
      -- legacy product: all sizes share the product-level stock
      update public.products p
         set stock = p.stock + v_item.qty
       where p.id = v_item.product_id;
    end if;

    v_total := v_total + v_item.qty;
  end loop;

  return v_total;
end;
$$;

-- 3) re-deduct one order's stock (reopening a cancelled order) ---------------
-- Mirrors create_order(): size rows are authoritative, legacy products use
-- products.stock, and the stock >= qty predicate prevents negative inventory.
create or replace function public.deduct_order_stock(p_order_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item  record;
  v_name  text;
  v_total integer := 0;
begin
  -- a deleted product cannot be re-reserved; block the reopen instead of
  -- silently reopening an order whose units no longer exist
  if exists (
    select 1 from public.order_items oi
     where oi.order_id = p_order_id and oi.product_id is null
  ) then
    raise exception 'A product in this order was deleted — the order cannot be reopened.';
  end if;

  for v_item in
    select oi.product_id,
           oi.size,
           sum(oi.quantity)::integer as qty
      from public.order_items oi
     where oi.order_id = p_order_id
       and oi.product_id is not null
     group by oi.product_id, oi.size
     order by oi.product_id, oi.size
  loop
    select p.name into v_name from public.products p where p.id = v_item.product_id;
    if not found then
      raise exception 'Product % no longer exists — the order cannot be reopened.', v_item.product_id;
    end if;

    if exists (select 1 from public.product_sizes ps where ps.product_id = v_item.product_id) then
      update public.product_sizes ps
         set stock = ps.stock - v_item.qty
       where ps.product_id = v_item.product_id
         and ps.size = v_item.size
         and ps.stock >= v_item.qty;
      if not found then
        raise exception 'Not enough stock for "%" (size %) to reopen this order.', v_name, v_item.size;
      end if;
    else
      update public.products p
         set stock = p.stock - v_item.qty
       where p.id = v_item.product_id
         and p.stock >= v_item.qty;
      if not found then
        raise exception 'Not enough stock for "%" to reopen this order.', v_name;
      end if;
    end if;

    v_total := v_total + v_item.qty;
  end loop;

  return v_total;
end;
$$;

-- 4) trigger: cancel restores, reopen re-deducts, delete restores -------------
create or replace function public.orders_stock_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    -- stock is still deducted → return it exactly once. Orders whose units
    -- were already returned carry stock_restored_at and are skipped.
    if old.stock_restored_at is null then
      perform public.restore_order_stock(old.id);
    end if;
    return old;
  end if;

  -- UPDATE ---------------------------------------------------------------
  if new.status = 'cancelled'
     and old.status is distinct from 'cancelled'
     and old.stock_restored_at is null then
    perform public.restore_order_stock(old.id);
    new.stock_restored_at := now();
  elsif new.status <> 'cancelled'
     and old.status = 'cancelled'
     and old.stock_restored_at is not null then
    -- reopening a cancelled order: reserve its units again. The helper raises
    -- when stock is insufficient, so the status change rolls back cleanly.
    perform public.deduct_order_stock(old.id);
    new.stock_restored_at := null;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_orders_stock_guard on public.orders;
create trigger trg_orders_stock_guard
before update of status or delete on public.orders
for each row execute function public.orders_stock_guard();

-- 5) admin-only order deletion RPC -------------------------------------------
-- Enforces admin rights, returns the order's units (marking the row so the
-- BEFORE DELETE trigger cannot return them again) and removes the row.
create or replace function public.delete_order(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_restore boolean;
  v_units   integer := 0;
begin
  if not public.is_admin() then
    raise exception 'Only an admin can delete orders.'
      using errcode = '42501';
  end if;

  select (o.stock_restored_at is null)
    into v_restore
    from public.orders o
   where o.id = p_order_id
   for update;

  if not found then
    raise exception 'Order not found.';
  end if;

  if v_restore then
    -- return the units here (and mark the row) so the BEFORE DELETE trigger
    -- below sees stock_restored_at and cannot restore a second time
    v_units := public.restore_order_stock(p_order_id);
    update public.orders o
       set stock_restored_at = now()
     where o.id = p_order_id;
  end if;

  delete from public.orders o where o.id = p_order_id;

  return jsonb_build_object(
    'id', p_order_id,
    'deleted', true,
    'stock_restored', v_units > 0,
    'units_restored', v_units
  );
end;
$$;

-- 6) privileges ---------------------------------------------------------------
-- The helpers are internal: no browser role may call them directly (otherwise
-- anyone could inflate stock). Triggers still run them as the definer.
revoke all on function public.restore_order_stock(uuid) from public, anon, authenticated;
revoke all on function public.deduct_order_stock(uuid) from public, anon, authenticated;
revoke all on function public.orders_stock_guard() from public, anon, authenticated;

revoke all on function public.delete_order(uuid) from public;
grant execute on function public.delete_order(uuid) to authenticated;

comment on function public.delete_order(uuid) is
  'Admin-only order deletion (0016). Returns every ordered unit exactly once (the BEFORE DELETE trigger is the safety net for direct deletes); returns {id, deleted, stock_restored, units_restored}.';

-- make the new RPC visible to PostgREST without waiting for a schema-cache tick
notify pgrst, 'reload schema';

-- VERIFY ---------------------------------------------------------------------
--   select pg_get_functiondef('public.orders_stock_guard()'::regprocedure)
--          like '%restore_order_stock%' as trigger_installed;
--   → must return true
--   select column_name from information_schema.columns
--    where table_schema = 'public' and table_name = 'orders'
--      and column_name = 'stock_restored_at';
--   → must return one row
