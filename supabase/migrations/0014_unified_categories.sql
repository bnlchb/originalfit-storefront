-- ============================================================================
-- THE ORIGINAL FIT — migration 0014: unified categories
-- Run in: Supabase Dashboard → SQL Editor → New query → paste ALL → Run
--
-- WHY
--   The storefront's T-Shirts / Chapeaux / Sacoches families were hardcoded in
--   JavaScript while the admin console read only the `categories` table. That
--   made those three families impossible to manage and created two parallel
--   taxonomies (products.category slug + products.category_id FK).
--
-- WHAT IT DOES
--   • Makes public.categories the single source of truth for every family.
--   • Adds categories.sort_order for a stable storefront order.
--   • Seeds T-Shirts / Chapeaux / Sacoches. ON CONFLICT DO NOTHING means an
--     existing row is never duplicated or overwritten (safe to re-run).
--   • Backfills products.category_id from the legacy products.category slug.
--     Any unknown legacy slug gets a category row first, so no product loses
--     its classification.
--   • Drops the fixed three-value CHECK on products.category; the categories
--     table now defines the allowed set.
--   • Keeps products.category synchronized with categories.slug through
--     triggers (product saves and category renames).
--   • Preserves RLS exactly as-is: public read, admin-only writes.
-- ============================================================================

begin;

-- 1. Stable ordering ---------------------------------------------------------
-- Existing rows get 100 so they follow the three primary shop families. New
-- categories created in the admin console also append at 100.
alter table public.categories
  add column if not exists sort_order integer not null default 100;

-- 2. Seed the families that only existed in the hardcoded storefront --------
insert into public.categories (slug, name, image_url, description, sort_order) values
  ('t-shirts',
   'T-Shirts',
   'https://images.unsplash.com/photo-1521572163474-6864f9cf17ab?q=80&w=1200&auto=format&fit=crop',
   'Everyday essentials in heavyweight cotton — clean cuts, honest fits.',
   10),
  ('chapeaux',
   'Chapeaux',
   'https://images.unsplash.com/photo-1588850561407-ed78c282e89b?q=80&w=1200&auto=format&fit=crop',
   'Caps and hats that finish the look without shouting.',
   20),
  ('sacoches',
   'Sacoches',
   'https://images.unsplash.com/photo-1548036328-c9fa89d128fa?q=80&w=1200&auto=format&fit=crop',
   'Structured carryalls built for the city — practical and understated.',
   30)
on conflict (slug) do nothing;

-- If one of the three already existed before this migration, give it its
-- primary position. Rows with a deliberately changed sort_order stay put.
update public.categories
   set sort_order = case slug
     when 't-shirts' then 10
     when 'chapeaux' then 20
     when 'sacoches' then 30
   end
 where slug in ('t-shirts', 'chapeaux', 'sacoches')
   and sort_order = 100;

-- 3. Preserve every legacy classification ------------------------------------
-- Create a category row for any product slug that is not in categories yet.
with legacy as (
  select distinct
         regexp_replace(lower(trim(category)), '[^a-z0-9]+', '-', 'g') as slug
    from public.products
   where category is not null
     and trim(category) <> ''
)
insert into public.categories (slug, name, image_url, description, sort_order)
select legacy.slug,
       initcap(replace(legacy.slug, '-', ' ')),
       null,
       null,
       100
  from legacy
 where legacy.slug <> ''
   and not exists (select 1 from public.categories c where c.slug = legacy.slug)
on conflict (slug) do nothing;

-- Attach legacy products that are not linked yet.
update public.products p
   set category_id = c.id
  from public.categories c
 where p.category_id is null
   and regexp_replace(lower(trim(p.category)), '[^a-z0-9]+', '-', 'g') = c.slug;

-- 4. Categories now define the allowed set ----------------------------------
-- Drop the legacy check FIRST: the mirror update below may write slugs that
-- did not exist when the check was created (Streetwear, Hoodies, SSS ...).
alter table public.products
  drop constraint if exists products_category_check;

-- The FK is authoritative when both fields exist: mirror its slug into the
-- legacy text column so older consumers keep working.
update public.products p
   set category = c.slug
  from public.categories c
 where p.category_id = c.id
   and p.category is distinct from c.slug;

-- 5. Keep both columns consistent on every write -----------------------------
-- Product insert/update: the selected category row wins.
create or replace function public.products_sync_category_slug()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_slug text;
begin
  if new.category_id is not null then
    select c.slug into v_slug
      from public.categories c
     where c.id = new.category_id;
    if v_slug is not null then
      new.category := v_slug;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists products_sync_category_slug on public.products;
create trigger products_sync_category_slug
before insert or update of category_id on public.products
for each row execute function public.products_sync_category_slug();

-- Category rename: every attached product follows the new slug.
create or replace function public.categories_sync_product_slug()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.slug is distinct from old.slug then
    update public.products
       set category = new.slug
     where category_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists categories_sync_product_slug on public.categories;
create trigger categories_sync_product_slug
after update of slug on public.categories
for each row execute function public.categories_sync_product_slug();

commit;

-- ============================================================================
-- VERIFY
-- ============================================================================
-- Every category should now be visible to the admin console (public read):
select id, slug, name, sort_order, image_url is not null as has_image
  from public.categories
 order by sort_order, created_at;

-- Every product should be linked to a category row:
select count(*) as total_products,
       count(*) filter (where category_id is null) as unattached_products
  from public.products;

-- The fixed three-value check must be gone:
select conname, pg_get_constraintdef(oid) as definition
  from pg_constraint
 where conrelid = 'public.products'::regclass
   and contype = 'c'
   and conname = 'products_category_check';

-- ============================================================================
-- DONE. Re-running is safe (idempotent). The three seeded rows are inserted
-- only when missing; existing names, images, descriptions and slugs are kept.
-- ============================================================================
