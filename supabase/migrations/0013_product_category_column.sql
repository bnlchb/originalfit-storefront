-- ============================================================================
-- THE ORIGINAL FIT — migration 0013: product.category column
-- Run in: Supabase Dashboard → SQL Editor → New query → paste ALL → Run
--
-- WHAT IT DOES
--   • Adds a `category` text column to public.products (NOT NULL, default 't-shirts')
--   • Adds a CHECK constraint restricting values to 't-shirts' / 'chapeaux' / 'sacoches'
--   • Adds an index on products(category) for fast category filtering
--   • Re-confirms RLS: public (anon + authenticated) can SELECT; only authenticated
--     admins can INSERT / UPDATE / DELETE
-- ============================================================================

-- 1. Add the category column (idempotent)
alter table public.products
  add column if not exists category text not null default 't-shirts';

-- 1b. Make category_id nullable — the `category` slug column is now the
--     source of truth; category_id remains as a legacy FK that may be null.
alter table public.products
  alter column category_id drop not null;

-- 2. CHECK constraint — only the three allowed collection slugs
alter table public.products
  drop constraint if exists products_category_check;
alter table public.products
  add constraint products_category_check
  check (category in ('t-shirts', 'chapeaux', 'sacoches'));

-- 3. Index for fast category filtering
create index if not exists products_category_slug_idx on public.products (category);

-- 4. Backfill any existing rows that might be null (defensive; default covers new rows)
update public.products set category = 't-shirts' where category is null;

-- 5. RLS policies — public read of active items; admin-only write
drop policy if exists "products_public_read_active" on public.products;
create policy "products_public_read_active" on public.products
  for select to anon, authenticated
  using (is_active = true);

drop policy if exists "products_admin_all" on public.products;
create policy "products_admin_all" on public.products
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- ============================================================================
-- VERIFY
-- ============================================================================
-- The column exists with the right type / nullability / default:
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'products' and column_name = 'category';

-- The CHECK constraint is in place:
select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.products'::regclass and contype = 'c' and conname = 'products_category_check';

-- The index exists:
select indexname, indexdef from pg_indexes
where tablename = 'products' and indexdef like '%category%';

-- RLS policies:
select policyname, roles, cmd, qual::text as using_clause
from pg_policies
where tablename = 'products' and schemaname = 'public'
order by policyname;

-- ============================================================================
-- DONE. Re-run is safe (idempotent).
-- ============================================================================
