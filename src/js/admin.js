/* ============================================================================
   THE ORIGINAL FIT — admin.js
   Admin console (pages/admin.html): sign-in gate + management of
   products, categories, orders, contact messages and newsletter subscribers.
   Rights are enforced server-side by RLS (profiles.is_admin → migrations 0002/0012).
   ============================================================================ */
'use strict';

window.TOF = window.TOF || {};

(function adminModule(T) {
  const qs  = (sel, root = document) => root.querySelector(sel);
  const qsa = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const STATUSES = ['pending', 'paid', 'shipped', 'delivered', 'cancelled'];

  const S = {
    console: false,
    user: null,          // auth user
    products: [],        // all rows (incl inactive — needs admin policy)
    categories: [],
    orders: [],          // enriched: { ...o, items, customer }
    messages: [],
    subs: [],
    sizeRows: [],       // product_sizes rows (0009) — empty until migration runs
    heroSlides: [],     // [{ id, image_url, alt_text, link_url, sort_order, is_active }]
    heroUploadedUrl: '', // URL of image uploaded via dropzone (not yet saved)
    heroSaving: false,
    catOriginalUrl: '',  // image_url the category form started with
    catUploadedUrl: '',  // category image uploaded in this form session (not saved yet)
    catUploading: false, // re-entry lock for the category uploader
    prodFilter: '',
    prodCatFilter: '',
    orderFilter: '',
    activeTab: 'products',
    prodPhotos: [],     // [{url, name}] — uploaded photos for the product form
    prodCover: 0,       // index of the cover photo within prodPhotos
    prodSaving: false,  // re-entry lock — one save in flight at a time
  };
  const MAX_PHOTOS = 10;

  /* Category helpers — every family comes from the live `categories` table.
     There is no hardcoded product taxonomy in the admin console. */
  function categoryLabel(slug) {
    const s = String(slug || '').toLowerCase().trim();
    if (!s) return '';
    return s.split(/[-_\s]+/).filter(Boolean)
      .map((ch) => ch.charAt(0).toUpperCase() + ch.slice(1)).join(' ');
  }

  function categoryById(id) {
    return S.categories.find((c) => Number(c.id) === Number(id)) || null;
  }

  function categoryBySlug(slug) {
    const s = String(slug || '').toLowerCase().trim();
    return S.categories.find((c) => String(c.slug || '').toLowerCase() === s) || null;
  }

  /* Resolve a product's category row: the FK wins, the legacy slug is only a
     fallback for rows that predate the unified model. */
  function categoryForProduct(p) {
    if (!p) return null;
    if (p.category_id != null) {
      const linked = categoryById(p.category_id);
      if (linked) return linked;
    }
    return categoryBySlug(p.category);
  }

  function productCategoryId(p) {
    const c = categoryForProduct(p);
    return c ? Number(c.id) : null;
  }

  /* Until migration 0014 is applied, old databases still have
     products_category_check restricting the legacy `category` text to the
     original three slugs. Keep that mirror valid; `category_id` carries the
     real family, and the migration/trigger rewrites the text afterwards. */
  const LEGACY_CATEGORY_SLUGS = ['t-shirts', 'chapeaux', 'sacoches'];
  function legacyCategorySlug(category) {
    const slug = String((category && category.slug) || '').toLowerCase();
    return LEGACY_CATEGORY_SLUGS.includes(slug) ? slug : 't-shirts';
  }

  /* ------------------------------------------------------------ helpers -- */
  function fmtDT(iso) {
    try {
      return new Date(iso).toLocaleString('en-US',
        { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch { return '—'; }
  }

  function slugify(text) {
    return String(text || '').toLowerCase().trim()
      .replace(/['’]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function num(v, fallback = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function img(url) {
    return url && /^(https?:|data:)/.test(url) ? url : '';
  }

  /* Uniform db error → human message */
  function dbMsg(res, fallback) {
    if (!res.error) return null;
    const m = res.error.message || '';
    console.warn('[TOF admin]', m);
    if (/row.level|permission/i.test(m)) {
      return 'Server refused this operation — your session may have expired. Sign in again.';
    }
    if (/foreign key/i.test(m)) {
      return 'Still referenced elsewhere — move or delete the related rows first.';
    }
    if (/unique/i.test(m)) return 'That value already exists (duplicate slug or email).';
    if (/could not find the function|PGRST202/i.test(m)) {
      return 'Order deletion needs migration 0016 (supabase/migrations/0016_order_stock_lifecycle.sql) in the Supabase SQL editor.';
    }
    if (/product_sizes_size_check/i.test(m)) {
      return 'The database only knows the six sizes - run migration 0011 (supabase/migrations/0011_one_size.sql) in the Supabase SQL editor to unlock One Size.';
    }
    return m || fallback || 'Database error.';
  }

  /* --------------------------------------------------------------- gate -- */
  function show(el) {
    ['admin-loading', 'admin-gate', 'admin-denied', 'admin-demo', 'admin-console']
      .forEach((id) => { const n = document.getElementById(id); if (n) n.hidden = true; });
    if (el) el.hidden = false;
  }

  async function gate() {
    S.user = T.auth.user();
    if (!S.user) { show(document.getElementById('admin-gate')); return; }

    const res = await T.sb.from('profiles')
      .select('is_admin, full_name, email')
      .eq('id', S.user.id)
      .maybeSingle();

    if (res.error) {
      console.warn('[TOF admin] profile read failed:', res.error.message);
      show(document.getElementById('admin-denied'));
      document.getElementById('denied-msg').textContent = 'Could not verify your access right now. Please try again in a moment.';
      return;
    }

    const isAdmin = !!(res.data && res.data.is_admin);
    if (!isAdmin) {
      const denied = document.getElementById('denied-msg');
      const who = (res.data && (res.data.full_name || res.data.email)) || S.user.email || 'this user';
      denied.textContent = 'Signed in as ‘' + who + '’ — this account has no admin rights.';
      show(document.getElementById('admin-denied'));
      return;
    }

    bootConsole();
  }

  /* ------------------------------------------------- admin sign-in gate -- */
  /* Throttle state is SERVER-side (admin_login_attempts, migration 0006):
     refreshed pages, second tabs and cleared localStorage cannot bypass it —
     every submit re-checks the live server state before touching Supabase Auth. */
  let lockTimer = null;

  /** Server ledger call: p_success null → status only, true → success (wipe),
      false → record a failed attempt. Returns {locked, retry_after, fails}. */
  async function gateLock(email, success) {
    if (!T.sb) return null;
    try {
      const { data, error } = await T.sb.rpc('admin_login_lock', { p_login: email, p_success: success });
      if (error) { console.warn('[TOF admin] throttle:', error.message); return null; }
      return data || null;
    } catch { console.warn('[TOF admin] throttle unreachable'); return null; }
  }

  /** Show the lockout message with a live countdown; disable "Enter Admin
      Console"; automatically re-enable when the server-declared wait ends. */
  function applyLock(state) {
    const btn = document.getElementById('gate-submit');
    const err = document.getElementById('gate-error');
    const lockEl = document.getElementById('gate-lock');
    err.hidden = true;
    if (lockTimer) { clearInterval(lockTimer); lockTimer = null; }
    let left = Math.max(1, Number(state.retry_after) || 1);

    const paint = () => {
      const hh = String(Math.floor(left / 3600)).padStart(2, '0');
      const mm = String(Math.floor((left % 3600) / 60)).padStart(2, '0');
      const ss = String(left % 60).padStart(2, '0');
      lockEl.textContent = 'Too many failed login attempts. Please try again in ' + hh + ':' + mm + ':' + ss + '.';
      lockEl.hidden = false;
    };
    paint();

    btn.disabled = true;
    btn.textContent = 'Locked';

    lockTimer = setInterval(() => {
      left -= 1;
      if (left > 0) { paint(); return; }
      clearInterval(lockTimer); lockTimer = null;
      lockEl.hidden = true;
      btn.disabled = false;
      btn.textContent = 'Enter Admin Console';
    }, 1000);
  }

  function wireGate() {
    const loginLink = document.getElementById('gate-login-link');
    if (loginLink) loginLink.href = T.url('login.html?next=' + encodeURIComponent('admin.html'));

    // show / hide password (eye button)
    const pwWrap = document.querySelector('#gate-form .pw-wrap');
    if (pwWrap) {
      const input = pwWrap.querySelector('input');
      const toggle = pwWrap.querySelector('.pw-toggle');
      if (input && toggle) {
        toggle.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="2.6"/></svg>';
        toggle.addEventListener('click', () => {
          const show = input.type === 'password';
          input.type = show ? 'text' : 'password';
          toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        });
      }
    }

    const form = document.getElementById('gate-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('gate-submit');
      const err = document.getElementById('gate-error');
      const email = document.getElementById('gate-email').value.trim();
      const pw = document.getElementById('gate-pw').value;
      err.hidden = true;
      if (!email || !pw) { err.textContent = 'Please fill in both fields.'; err.hidden = false; return; }

      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span> Checking…';

      /* server decides: locked? (status-only call — never an attempt) */
      let state = await gateLock(email, null);
      if (state && state.locked) { applyLock(state); return; }

      btn.innerHTML = '<span class="spinner"></span> Signing in…';
      const res = await T.auth.signIn(email, pw);

      /* report the outcome to the server ledger:
         success → wipes this identifier's failures; failure → counted */
      state = await gateLock(email, res.ok);

      if (res.ok) {
        btn.disabled = false;
        btn.textContent = 'Enter Admin Console';
        T.toast('Welcome back.');
        await gate();
        return;
      }

      /* could the 5th+ failure have tripped the server lock just now? */
      if (state && state.locked) { applyLock(state); return; }

      /* generic failure — never reveals whether the email exists */
      btn.disabled = false;
      btn.textContent = 'Enter Admin Console';
      err.textContent = 'Invalid email or password.';
      err.hidden = false;
    });

    document.getElementById('denied-recheck').addEventListener('click', () => gate());
    document.getElementById('denied-signout').addEventListener('click', async () => {
      await T.auth.signOut();
      show(document.getElementById('admin-gate'));
      const err = document.getElementById('gate-error');
      if (err) { err.hidden = true; }
    });
  }

  /* ------------------------------------------------------------ console -- */
  function bootConsole() {
    /* idempotent: re-login cycles and auth events must never wire the console
       twice — stacked submit listeners make one Save click post products twice */
    if (S.console) return;
    S.console = true;
    show(document.getElementById('admin-console'));
    const who = document.getElementById('admin-who');
    who.textContent = 'Signed in as ' + (S.user.email || 'admin')
      + ' — rights enforced by Row Level Security (is_admin).';
    const chip = document.getElementById('header-chip');
    if (chip) chip.hidden = false;

    document.getElementById('admin-signout').addEventListener('click', async () => {
      S.console = false;
      await T.auth.signOut();
      show(document.getElementById('admin-gate'));
      const err = document.getElementById('gate-error'); if (err) err.hidden = true;
    });
    document.getElementById('admin-refresh').addEventListener('click', () => loadAll().then(paintTab));

    wireTabs();
    wireProducts();
    wireCategories();
    wireHeroSlides();
    wireOrders();
    wireMessages();

    loadAll().then(() => { paintStats(); paintTab(); });
  }

  function wireTabs() {
    qsa('#admin-tabs .tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        S.activeTab = btn.dataset.tab;
        qsa('#admin-tabs .tab-btn').forEach((b) => b.classList.toggle('is-on', b === btn));
        qsa('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== S.activeTab; });
        paintTab();
      });
    });
  }

  function paintTab() {
    qsa('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== S.activeTab; });
    if (S.activeTab === 'products') paintProducts();
    if (S.activeTab === 'categories') paintCategories();
    if (S.activeTab === 'hero-slides') paintHeroSlides();
    if (S.activeTab === 'orders') paintOrders();
    if (S.activeTab === 'messages') paintMessages();
    if (S.activeTab === 'subs') paintSubs();
  }

  /* ------------------------------------------------------------- loading -- */
  async function fetchAdminCategories() {
    /* sort_order only exists after migration 0014. Read the rows first and
       sort them client-side, so a pre-migration database never errors. */
    return T.sb.from('categories').select('*').order('created_at', { ascending: true });
  }

  let loadAllSeq = 0;
  async function loadAll() {
    const seq = ++loadAllSeq;
    const rows = (res) => { const m = dbMsg(res, 'Could not load data.'); if (m) T.toast(m); return res.data || []; };

    const [prod, cats, orders, items, profiles, names, msgs, subs, sizesRes, heroRes] = await Promise.all([
      T.sb.from('products').select('*').order('created_at', { ascending: false }),
      fetchAdminCategories(),
      T.sb.from('orders').select('*').order('created_at', { ascending: false }).limit(300),
      T.sb.from('order_items').select('*').limit(1000),
      T.sb.from('profiles').select('id, full_name, email').limit(1000),
      T.sb.from('products').select('id, name'),
      T.sb.from('contact_messages').select('*').order('created_at', { ascending: false }).limit(300),
      T.sb.from('newsletter_subscribers').select('*').order('created_at', { ascending: false }).limit(2000),
      /* optional 0009 table — quiet until the migration runs */
      T.sb.from('product_sizes').select('*'),
      T.sb.from('hero_slides').select('*').order('sort_order', { ascending: true }),
    ]);

    if (seq !== loadAllSeq) return; // superseded

    S.products = rows(prod);
    S.categories = rows(cats).sort((a, b) =>
      ((Number(a.sort_order) || 100) - (Number(b.sort_order) || 100)) ||
      String(a.created_at || '').localeCompare(String(b.created_at || '')) ||
      (Number(a.id) - Number(b.id)));
    S.messages = rows(msgs);
    S.subs = rows(subs);
    S.sizeRows = sizesRes.error ? [] : (sizesRes.data || []);
    S.heroSlides = heroRes.error ? [] : (heroRes.data || []);

    const profMap = {};
    rows(profiles).forEach((p) => { profMap[p.id] = p; });
    const nameMap = {};
    rows(names).forEach((n) => { nameMap[n.id] = n.name; });

    const itemsByOrder = {};
    rows(items).forEach((it) => {
      (itemsByOrder[it.order_id] = itemsByOrder[it.order_id] || []).push({
        ...it,
        name: nameMap[it.product_id] || 'Item',
      });
    });
    S.orders = rows(orders).map((o) => ({
      ...o,
      items: (itemsByOrder[o.id] || []),
      customer: (o.user_id && profMap[o.user_id]) || null,
    }));

    paintStats();
  }

  function paintStats() {
    const box = document.getElementById('admin-stats');
    if (!box) return;
    box.querySelector('[data-stat="products"]').textContent = String(S.products.length);
    box.querySelector('[data-stat="pending"]').textContent = String(S.orders.filter((o) => o.status === 'pending').length);
    box.querySelector('[data-stat="messages"]').textContent = String(S.messages.length);
    box.querySelector('[data-stat="subs"]').textContent = String(S.subs.length);
  }

  /* ----------------------------------------------------------- products -- */
  function wireProducts() {
    const form = document.getElementById('prod-form');
    document.getElementById('prod-new').addEventListener('click', () => openProductForm(null));

    document.getElementById('prod-cancel').addEventListener('click', () => { form.hidden = true; });

    document.getElementById('prod-search').addEventListener('input', (e) => {
      S.prodFilter = e.target.value.trim().toLowerCase();
      paintProducts();
    });

    document.getElementById('prod-cat-filter').addEventListener('change', (e) => {
      S.prodCatFilter = e.target.value;
      paintProducts();
    });

    wireProductGallery();

    /* One Size ↔ ladder mutual exclusion updates as the admin types */
    document.getElementById('prod-sizes').addEventListener('input', refreshSizeLock);

    form.addEventListener('submit', (e) => { e.preventDefault(); saveProduct(); });

    document.getElementById('prod-rows').addEventListener('click', async (e) => {
      const edit = e.target.closest('[data-edit]');
      if (edit) { openProductForm(Number(edit.dataset.edit)); return; }

      const toggle = e.target.closest('[data-toggle]');
      if (toggle) {
        const id = Number(toggle.dataset.toggle);
        const p = S.products.find((x) => x.id === id);
        if (!p) return;
        toggle.disabled = true;
        const res = await T.sb.from('products')
          .update({ is_active: !p.is_active }).eq('id', id);
        toggle.disabled = false;
        const m = dbMsg(res);
        if (m) { T.toast(m); return; }
        p.is_active = !p.is_active;
        paintProducts();
        T.toast(p.is_active ? 'Product visible in shop.' : 'Product hidden from shop.');
        return;
      }

      const del = e.target.closest('[data-del]');
      if (del) {
        const id = Number(del.dataset.del);
        const p = S.products.find((x) => x.id === id);
        if (!p || !confirm(`Delete “${p.name}” permanently? Order history items will keep their line.`)) return;
        del.disabled = true;
        const res = await T.sb.from('products').delete().eq('id', id);
        del.disabled = false;
        const m = dbMsg(res);
        if (m) { T.toast(m); return; }
        // remove the deleted product's own storage photos — rows vanish, but
        // without this the bucket fills with unreferenced copies over time
        (Array.isArray(p.images) ? p.images : []).concat(p.image_url || [])
          .filter(Boolean).forEach((u) => {
            const path = bucketPathOf(u, 'product-images');
            if (path) T.sb.storage.from('product-images').remove([path]).catch(() => {});
          });
        S.products = S.products.filter((x) => x.id !== id);
        paintStats(); paintProducts();
        T.toast('Product deleted and its photos removed.');
      }
    });
  }

  /* ------------------------------------------------- product photo gallery -- */
  /* Photos upload the moment they are picked/dropped (existing product-images
     bucket, admin-only write). Removal deletes the bucket object too, so no
     orphans pile up when the admin changes their mind before saving. The
     cover (main photo) choice is saved at index 0 and mirrored into image_url. */
  function wireProductGallery() {
    const drop = document.getElementById('prod-drop');
    const input = document.getElementById('prod-img-file');

    drop.addEventListener('click', () => input.click());
    drop.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
    });
    input.addEventListener('change', () => {
      addPhotos(Array.from(input.files || []));
      input.value = '';
    });

    ['dragenter', 'dragover'].forEach((ev) =>
      drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('is-drag'); }));
    ['dragleave', 'drop'].forEach((ev) =>
      drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('is-drag'); }));
    drop.addEventListener('drop', (e) => addPhotos(Array.from((e.dataTransfer || {}).files || [])));

    document.getElementById('prod-gallery').addEventListener('click', (e) => {
      const rm = e.target.closest('[data-rm]');
      if (rm) { removePhoto(Number(rm.dataset.rm)); return; }
      const mv = e.target.closest('[data-mv]');
      if (mv) { movePhoto(Number(mv.dataset.mv), Number(mv.dataset.dir)); return; }
      const cov = e.target.closest('[data-cov]');
      if (cov) { setCover(Number(cov.dataset.cov)); }
    });
  }

  async function addPhotos(files) {
    const imgs = files.filter((f) => f && /^image\//.test(f.type));
    if (!imgs.length) { T.toast('Choose image files only.'); return; }
    if (S.prodPhotos.length >= MAX_PHOTOS) { T.toast('Photo limit is 10 per product.'); return; }

    const prodName = document.getElementById('prod-name').value.trim();
    let added = 0;
    for (const f of imgs) {
      if (S.prodPhotos.length >= MAX_PHOTOS) { T.toast('Photo limit is 10 per product.'); break; }
      const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
      const path = `admin/${Date.now()}-${S.prodPhotos.length}-${slugify(prodName).slice(0, 40) || 'product'}.${ext}`;
      const up = await T.sb.storage.from('product-images').upload(path, f, {
        contentType: f.type || 'image/jpeg',
                                        cacheControl: '3600',
                                        upsert: false,
      });
      const m = dbMsg(up, `Upload failed for “${f.name}”.`);
      if (m) { T.toast(m); continue; }
      S.prodPhotos.push({
        url: T.sb.storage.from('product-images').getPublicUrl(path).data.publicUrl,
        name: f.name,
      });
      paintGallery();
      added += 1;
    }
    if (added) T.toast(`${added} photo${added > 1 ? 's' : ''} added.`);
  }

  function removePhoto(i) {
    const shot = S.prodPhotos[i];
    if (!shot) return;
    S.prodPhotos.splice(i, 1);
    if (S.prodCover >= S.prodPhotos.length) S.prodCover = Math.max(0, S.prodPhotos.length - 1);
    const path = bucketPathOf(shot.url, 'product-images');
    if (path) {
      /* Delete the bucket object only when NO other product still references
         this URL — two rows sharing a photo means deleting the file breaks
         the other product's card. Editing the form's own product is allowed. */
      const formId = Number(document.getElementById('prod-id').value || -1);
      const stillUsed = S.products.some((q) =>
        Number(q.id) !== formId && q.images.includes(shot.url));
      if (!stillUsed) {
        // best-effort cleanup — a frozen bucket object is harmless vs. breaking UX
        T.sb.storage.from('product-images').remove([path]).catch(() => {});
      }
    }
    paintGallery();
  }

  function setCover(i) { S.prodCover = i; paintGallery(); T.toast('Main photo updated.'); }

  /* reorder: swap the photo at i with its neighbour; the main-photo choice
     follows the photo it was set on, and the cover stays index 0 at save */
  function movePhoto(i, dir) {
    const j = i + dir;
    if (j < 0 || j >= S.prodPhotos.length) return;
    const arr = S.prodPhotos;
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
    if (S.prodCover === i) S.prodCover = j;
    else if (S.prodCover === j) S.prodCover = i;
    paintGallery();
  }

  function bucketPathOf(url, bucket) {
    try { const u = new URL(url); return u.pathname.split(`/storage/v1/object/public/${bucket}/`)[1] || null; }
    catch { return null; }
  }

  function paintGallery() {
    const grid = document.getElementById('prod-gallery');
    const count = document.getElementById('prod-count');
    count.textContent = `${S.prodPhotos.length} / ${MAX_PHOTOS}` + (S.prodPhotos.length === MAX_PHOTOS ? ' — limit reached' : ' photos');
    if (!S.prodPhotos.length) {
      grid.hidden = true;
      grid.innerHTML = '';
      return;
    }
    grid.hidden = false;
    grid.innerHTML = S.prodPhotos.map((ph, i) => `
      <div class="gal-thumb${i === S.prodCover ? ' is-cover' : ''}">
        <img src="${ph.url}" alt="${T.esc(ph.name || 'Product photo ' + (i + 1))}" loading="lazy" draggable="false">
        ${i === S.prodCover ? '<span class="gal-cov">Cover</span>' : ''}
        <button class="gal-x" type="button" data-rm="${i}" aria-label="Remove photo ${i + 1}" title="Remove">×</button>
        <div class="gal-foot">
          <button class="gal-mv" type="button" data-mv="${i}" data-dir="-1" ${i === 0 ? 'hidden' : ''} aria-label="Move photo ${i + 1} left" title="Move left">←</button>
          <button class="gal-mv" type="button" data-mv="${i}" data-dir="1" ${i === S.prodPhotos.length - 1 ? 'hidden' : ''} aria-label="Move photo ${i + 1} right" title="Move right">→</button>
          <button class="gal-cov-btn" type="button" data-cov="${i}" ${i === S.prodCover ? 'hidden' : ''} title="Make this the cover photo">Main</button>
        </div>
      </div>`).join('');
  }

  function openProductForm(id) {
    const form = document.getElementById('prod-form');
    const p = id ? S.products.find((x) => x.id === id) : null;
    if (!S.categories.length) {
      T.toast('Create a category first — every product belongs to one.');
      return;
    }
    document.getElementById('prod-form-title').textContent = p ? 'Edit product' : 'Add product';
    document.getElementById('prod-id').value = p ? p.id : '';
    document.getElementById('prod-name').value = p ? p.name : '';
    fillCategoryOptions(document.getElementById('prod-cat'), p);
    document.getElementById('prod-price').value = p ? num(p.price) : '';
    document.getElementById('prod-orig').value = p && p.original_price ? num(p.original_price) : '';
    // per-size stock (0009): size rows when configured; a legacy product gets
    // its global stock prefilled in M so the first save converts it losslessly
    const szRows = p ? S.sizeRows.filter((r) => Number(r.product_id) === Number(p.id)) : [];
    const szMap = new Map(szRows.map((r) => [r.size, Math.max(0, Number(r.stock) || 0)]));
    document.querySelectorAll('#prod-sizes .sz-cell input').forEach((inp) => {
      inp.value = szRows.length
        ? (szMap.get(inp.dataset.sz) || 0)
        : (inp.dataset.sz === 'M' ? Math.max(0, num(p && p.stock)) : 0);
    });
    refreshSizeLock(); // reflect the One Size ↔ ladder exclusion of the stored rows
    document.getElementById('prod-desc').value = p ? (p.description || '') : '';
    document.getElementById('prod-newflag').checked = p ? !!p.is_new : false;
    document.getElementById('prod-best').checked = p ? !!p.is_best_seller : false;
    document.getElementById('prod-active').checked = p ? !!p.is_active : true;

    // gallery: existing photos from the images column (legacy rows mirror in save path)
    const photos = Array.isArray(p && p.images) ? p.images.filter((u) => typeof u === 'string' && u) : [];
    S.prodPhotos = photos.map((u) => ({ url: u, name: 'product' + u.slice(-4) }));
    const cover = p ? (p.image_url || '') : '';
    const coverIdx = S.prodPhotos.findIndex((ph) => ph.url === cover);
    S.prodCover = coverIdx >= 0 ? coverIdx : 0;
    paintGallery();
    document.getElementById('prod-img-file').value = '';

    form.hidden = false;
    form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('prod-name').focus();
  }

  /* One Size (0011) ↔ size ladder are mutually exclusive: whichever side
     carries stock locks and dims the other, so a product can never mix the
     two modes (the DB only stores what the form allows through). */
  function refreshSizeLock() {
    const inputs = Array.from(document.querySelectorAll('#prod-sizes .sz-cell input'));
    const one = inputs.find((i) => i.dataset.sz === 'One Size');
    if (!one) return;
    const ladder = inputs.filter((i) => i !== one);
    const oneHas = Math.trunc(Number(one.value)) > 0;
    const ladderHas = ladder.some((i) => Math.trunc(Number(i.value)) > 0);
    ladder.forEach((i) => {
      i.disabled = oneHas;
      i.closest('.sz-cell').classList.toggle('is-off', oneHas);
    });
    one.disabled = !oneHas && ladderHas;
    one.closest('.sz-cell').classList.toggle('is-off', !oneHas && ladderHas);
  }

  function fillCategoryOptions(sel, product) {
    const linked = categoryForProduct(product);
    const chosen = linked ? String(linked.id) : (S.categories[0] ? String(S.categories[0].id) : '');
    sel.innerHTML = S.categories.map((c) =>
      `<option value="${c.id}"${String(c.id) === chosen ? ' selected' : ''}>${T.esc(c.name)}</option>`).join('');
  }

  /* wrapper: hard re-entry lock — stacked submit listeners, a double click or
     an Enter-key submit can all queue a second run; only the first may save */
  async function saveProduct() {
    if (S.prodSaving) return;
    S.prodSaving = true;
    try {
      await saveProductRun();
    } finally {
      S.prodSaving = false;
      const saveBtn = document.getElementById('prod-save');
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save product'; }
    }
  }

  async function saveProductRun() {
    const saveBtn = document.getElementById('prod-save');
    const name = document.getElementById('prod-name').value.trim();
    const categoryId = Number(document.getElementById('prod-cat').value);
    const category = categoryById(categoryId);
    const price = num(document.getElementById('prod-price').value, NaN);
    if (!name || !category || !Number.isFinite(price)) {
      T.toast('Name, category and a valid price are required.');
      return;
    }
    if (!S.prodPhotos.length) {
      T.toast('Add at least one product photo (it becomes the main image).');
      return;
    }

    // photos were uploaded on selection; order cover-first and mirror it in
    // image_url so cards, cart line items and order history keep working —
    // and dedupe (a URL picked twice should never appear twice on a card)
    const ordered = S.prodPhotos.slice();
    if (S.prodCover > 0) ordered.unshift(...ordered.splice(S.prodCover, 1));
    const images = [...new Set(ordered.map((ph) => ph.url))];

    /* every product shows ITS OWN photos: refuse to silently save a set that
       another product already wears (each card renders its row's image_url) */
    const formId = Number(document.getElementById('prod-id').value || -1);
    const dupeOwner = S.products.find((q) =>
      Number(q.id) !== formId && q.images.some((u) => images.includes(u)));
    if (dupeOwner) {
      const go = confirm(`This photo is already used by “${dupeOwner.name}”. Saving it here means both cards show the same image — save anyway?`);
      if (!go) return;
    }

    saveBtn.disabled = true;
    saveBtn.innerHTML = '<span class="spinner"></span> Saving…';
    try {
      // per-size stock (0009) — zero is allowed; an all-zero product simply
      // shows as out of stock on the storefront. 'One Size' (0011) is
      // exclusive: when it carries stock, the six-size ladder is dropped
      // from the product entirely (and restored when cleared).
      const allRows = Array.from(document.querySelectorAll('#prod-sizes .sz-cell input'))
        .map((inp) => ({ size: inp.dataset.sz, stock: Math.max(0, Math.trunc(num(inp.value))) }));
      const oneRow = allRows.find((r) => r.size === 'One Size');
      const oneMode = !!oneRow && oneRow.stock > 0;
      const sizeRows = oneMode ? [oneRow] : allRows.filter((r) => r.size !== 'One Size');
      const totalStock = sizeRows.reduce((s, r) => s + r.stock, 0);

      const originalRaw = document.getElementById('prod-orig').value;
      const payload = {
        name,
        description: document.getElementById('prod-desc').value.trim(),
        price: Math.round(price * 100) / 100,
        original_price: originalRaw === '' ? null : Math.round(num(originalRaw) * 100) / 100,
        image_url: images[0] || '',
        images,
        category: legacyCategorySlug(category),
        category_id: category.id,
        stock: totalStock,
        is_new: document.getElementById('prod-newflag').checked,
        is_best_seller: document.getElementById('prod-best').checked,
        is_active: document.getElementById('prod-active').checked,
      };

      const id = document.getElementById('prod-id').value;
      let pid = id ? Number(id) : null;
      const res = id
        ? await T.sb.from('products').update(payload).eq('id', pid)
        : await T.sb.from('products').insert(payload).select('id');

      const m = dbMsg(res, 'Could not save the product.');
      if (m) { T.toast(m); throw new Error('db'); }
      if (pid == null) {
        const inserted = Array.isArray(res.data) ? res.data[0] : null;
        pid = inserted ? Number(inserted.id) : null;
      }

      // every size row is written; the DB trigger re-sums products.stock.
      // Switching between ladder and One Size leaves the other mode's rows
      // behind — clear them so the product carries exactly one mode.
      if (pid != null) {
        const up = await T.sb.from('product_sizes').upsert(
          sizeRows.map((r) => ({ product_id: pid, size: r.size, stock: r.stock })),
          { onConflict: 'product_id,size' });
        const m2 = dbMsg(up, 'Product saved, but per-size stock could not be updated.');
        if (m2) T.toast(m2);
        const stale = S.sizeRows.some((r) => Number(r.product_id) === Number(pid)
          && (oneMode ? r.size !== 'One Size' : r.size === 'One Size'));
        if (!m2 && stale) {
          const del = oneMode
            ? await T.sb.from('product_sizes').delete().eq('product_id', pid).neq('size', 'One Size')
            : await T.sb.from('product_sizes').delete().eq('product_id', pid).eq('size', 'One Size');
          const m3 = dbMsg(del, 'Product saved, but the previous size setup could not be fully cleared.');
          if (m3) T.toast(m3);
        }
      }

      const base = id ? 'Product updated.' : 'Product added to the shop.';
      T.toast(totalStock === 0 ? `${base} All sizes are at 0 — it shows as out of stock.` : base);
      document.getElementById('prod-form').hidden = true;
      S.prodPhotos = [];
      S.prodCover = 0;
      await loadAll();
      paintTab();
    } catch { /* toast already shown */ }
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save product';
  }

  function paintProductCategoryFilter() {
    const sel = document.getElementById('prod-cat-filter');
    if (!sel) return;
    const current = String(S.prodCatFilter || '');
    sel.innerHTML = '<option value="">All categories</option>'
      + S.categories.map((c) =>
        `<option value="${c.id}">${T.esc(c.name)}</option>`).join('');
    if (current && S.categories.some((c) => String(c.id) === current)) {
      sel.value = current;
    } else {
      sel.value = '';
      S.prodCatFilter = '';
    }
  }

  function paintProducts() {
    paintProductCategoryFilter();
    const tb = document.getElementById('prod-rows');
    const wantedCat = S.prodCatFilter ? Number(S.prodCatFilter) : null;
    const list = S.products.filter((p) =>
      (!S.prodFilter || (p.name || '').toLowerCase().includes(S.prodFilter)
        || (p.description || '').toLowerCase().includes(S.prodFilter))
      && (!wantedCat || productCategoryId(p) === wantedCat));

    if (!list.length) {
      tb.innerHTML = '<tr><td colspan="7"><p class="admin-note-inline">'
        + (S.products.length ? 'No match for your filters.' : 'No products yet — click “＋ New product”.')
        + '</p></td></tr>';
      return;
    }

    tb.innerHTML = list.map((p) => {
      const cat = categoryForProduct(p);
      const catSlug = (cat && cat.slug) || p.category || '';
      const catName = (cat && cat.name) || categoryLabel(p.category);
      return `
      <tr>
        <td>${img(p.image_url)
          ? `<img class="thumb" src="${img(p.image_url)}" alt="${T.esc(p.name)}">`
          : '<span class="thumb thumb-empty"></span>'}</td>
        <td>
          <div class="cell-strong">${T.esc(p.name)}</div>
          <div class="cell-muted">${p.is_new ? 'NEW ' : ''}${p.is_best_seller ? 'BEST ' : ''}${T.esc(String(p.description || '')).slice(0, 64)}</div>
        </td>
        <td><span class="cat-badge cat-${String(catSlug || 'uncategorized').replace(/[^a-z0-9]/g, '-')}">${T.esc(catName || 'Uncategorized')}</span></td>
        <td>${T.money(num(p.price))}${p.original_price ? `<br><s>${T.money(num(p.original_price))}</s>` : ''}</td>
        <td>${p.stock}</td>
        <td><span class="status-pill ${p.is_active ? 'paid' : 'cancelled'}">${p.is_active ? 'live' : 'hidden'}</span></td>
        <td class="td-actions">
          <button class="x-btn" type="button" data-toggle="${p.id}">${p.is_active ? 'Hide' : 'Show'}</button>
          <button class="x-btn" type="button" data-edit="${p.id}">Edit</button>
          <button class="x-btn is-danger" type="button" data-del="${p.id}">Delete</button>
        </td>
      </tr>`;
    }).join('');
  }

  /* -------------------------------------------------------- categories -- */
  function wireCategories() {
    const form = document.getElementById('cat-form');
    const drop = document.getElementById('cat-drop');
    const file = document.getElementById('cat-img-file');
    const urlInput = document.getElementById('cat-img');

    document.getElementById('cat-new').addEventListener('click', () => openCategoryForm(null));
    document.getElementById('cat-cancel').addEventListener('click', () => {
      discardPendingCategoryUpload();
      resetCategoryImageState();
      form.hidden = true;
    });

    document.getElementById('cat-name').addEventListener('input', (e) => {
      const slug = document.getElementById('cat-slug');
      if (slug.dataset.touched) return;
      slug.value = slugify(e.target.value);
    });
    document.getElementById('cat-slug').addEventListener('input', () => {
      document.getElementById('cat-slug').dataset.touched = '1';
    });

    /* Category image upload — same drag & drop / browse pattern as products
       and hero slides. Files go to the existing collection-images bucket
       (public read, admin-only write); the saved category keeps one URL. */
    drop.addEventListener('click', () => file.click());
    drop.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); file.click(); }
    });
    file.addEventListener('change', () => {
      addCategoryImage(Array.from(file.files || []));
      file.value = '';
    });
    ['dragenter', 'dragover'].forEach((ev) =>
      drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('is-drag'); }));
    ['dragleave', 'drop'].forEach((ev) =>
      drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('is-drag'); }));
    drop.addEventListener('drop', (e) => addCategoryImage(Array.from((e.dataTransfer || {}).files || [])));

    urlInput.addEventListener('input', () => {
      const url = urlInput.value.trim();
      paintCategoryImage(url, url ? 'Image URL set' : 'No image uploaded');
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const saveBtn = form.querySelector('button[type="submit"]');
      const name = document.getElementById('cat-name').value.trim();
      const slug = (document.getElementById('cat-slug').value.trim() || slugify(name)).toLowerCase();
      if (!name || !slug) { T.toast('Name and slug are required.'); return; }

      saveBtn.disabled = true;
      const image_url = urlInput.value.trim() || null;
      const payload = {
        name, slug,
        image_url,
        description: document.getElementById('cat-desc').value.trim() || null,
      };
      const id = document.getElementById('cat-id').value;
      const res = id
        ? await T.sb.from('categories').update(payload).eq('id', Number(id))
        : await T.sb.from('categories').insert(payload);
      saveBtn.disabled = false;
      const m = dbMsg(res, 'Could not save the category.');
      if (m) { T.toast(m); return; }

      /* drop bucket files this save made obsolete: an upload the admin typed
         over with a pasted URL, and the previous image when it changed */
      if (S.catUploadedUrl && S.catUploadedUrl !== image_url) {
        removeCategoryImage(S.catUploadedUrl);
      }
      if (S.catOriginalUrl && S.catOriginalUrl !== image_url) {
        removeCategoryImageIfUnused(S.catOriginalUrl, Number(id) || -1);
      }

      T.toast(id ? 'Category updated.' : 'Category created.');
      form.hidden = true;
      resetCategoryImageState();
      await loadAll();
      paintTab();
    });

    document.getElementById('cat-list').addEventListener('click', async (e) => {
      const edit = e.target.closest('[data-edit]');
      if (edit) { openCategoryForm(Number(edit.dataset.edit)); return; }
      const del = e.target.closest('[data-del]');
      if (del) {
        const id = Number(del.dataset.del);
        const c = S.categories.find((x) => x.id === id);
        if (!c) return;
        const count = S.products.filter((p) => productCategoryId(p) === id).length;
        if (count) {
          T.toast(`“${c.name}” still has ${count} product${count === 1 ? '' : 's'} — move ${count === 1 ? 'it' : 'them'} to another category first.`);
          return;
        }
        if (!confirm(`Delete category “${c.name}” permanently?`)) return;
        del.disabled = true;
        const res = await T.sb.from('categories').delete().eq('id', id);
        del.disabled = false;
        const m = dbMsg(res);   // foreign key guard explains products still attached
        if (m) { T.toast(m); return; }
        removeCategoryImageIfUnused(c.image_url, id);
        T.toast('Category deleted.');
        await loadAll();
        paintTab();
      }
    });
  }

  async function addCategoryImage(files) {
    const imgs = files.filter((f) => f && /^image\//.test(f.type));
    if (!imgs.length) { T.toast('Choose image files only.'); return; }
    if (S.catUploading) { T.toast('An upload is already in progress.'); return; }
    if (imgs.length > 1) T.toast('One image per category — using the first.');

    const f = imgs[0];
    const catName = document.getElementById('cat-name').value.trim();
    const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const path = `admin/${Date.now()}-${slugify(catName).slice(0, 40) || 'category'}.${ext}`;

    S.catUploading = true;
    try {
      const up = await T.sb.storage.from('collection-images').upload(path, f, {
        contentType: f.type || 'image/jpeg',
        cacheControl: '3600',
        upsert: false,
      });
      const m = dbMsg(up, `Upload failed for “${f.name}”.`);
      if (m) { T.toast(m); return; }

      /* replace the pending upload from this same form session, if any */
      if (S.catUploadedUrl && S.catUploadedUrl !== S.catOriginalUrl) {
        removeCategoryImage(S.catUploadedUrl);
      }

      const url = T.sb.storage.from('collection-images').getPublicUrl(path).data.publicUrl;
      S.catUploadedUrl = url;
      document.getElementById('cat-img').value = url;
      paintCategoryImage(url, `Image uploaded (${f.name})`);
      T.toast('Image uploaded.');
    } catch {
      T.toast('Upload failed — check your connection.');
    } finally {
      S.catUploading = false;
    }
  }

  function removeCategoryImage(url) {
    const path = bucketPathOf(url, 'collection-images');
    if (path) T.sb.storage.from('collection-images').remove([path]).catch(() => {});
  }

  function removeCategoryImageIfUnused(url, exceptId) {
    const path = bucketPathOf(url, 'collection-images');
    if (!path) return;
    const stillUsed = S.categories.some((c) =>
      Number(c.id) !== Number(exceptId) && c.image_url === url);
    if (!stillUsed) T.sb.storage.from('collection-images').remove([path]).catch(() => {});
  }

  function discardPendingCategoryUpload() {
    if (S.catUploadedUrl && S.catUploadedUrl !== S.catOriginalUrl) {
      removeCategoryImage(S.catUploadedUrl);
    }
    S.catUploadedUrl = '';
  }

  function paintCategoryImage(url, countText) {
    const wrap = document.getElementById('cat-preview');
    const drop = document.getElementById('cat-drop');
    const count = document.getElementById('cat-count');
    const src = img(url);
    if (src) {
      wrap.style.display = 'block';
      wrap.innerHTML = `<img src="${T.esc(src)}" alt="Category image preview">`;
      drop.classList.add('has-image');
    } else {
      wrap.style.display = 'none';
      wrap.innerHTML = '';
      drop.classList.remove('has-image');
    }
    if (countText) count.textContent = countText;
  }

  function resetCategoryImageState() {
    S.catOriginalUrl = '';
    S.catUploadedUrl = '';
    S.catUploading = false;
    paintCategoryImage('', 'No image uploaded');
  }

  function openCategoryForm(id) {
    discardPendingCategoryUpload();
    const form = document.getElementById('cat-form');
    const c = id ? S.categories.find((x) => x.id === id) : null;
    document.getElementById('cat-form-title').textContent = c ? 'Edit category' : 'Add category';
    document.getElementById('cat-id').value = c ? c.id : '';
    document.getElementById('cat-name').value = c ? c.name : '';
    const slug = document.getElementById('cat-slug');
    slug.value = c ? c.slug : '';
    slug.dataset.touched = c ? '1' : '';
    document.getElementById('cat-img').value = c ? (c.image_url || '') : '';
    document.getElementById('cat-desc').value = c ? (c.description || '') : '';
    S.catOriginalUrl = c ? (c.image_url || '') : '';
    S.catUploadedUrl = '';
    paintCategoryImage(S.catOriginalUrl, S.catOriginalUrl ? 'Current image' : 'No image uploaded');
    form.hidden = false;
    form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('cat-name').focus();
  }

  function paintCategories() {
    const grid = document.getElementById('cat-list');
    if (!S.categories.length) {
      grid.innerHTML = '<p class="admin-note-inline">No categories yet — click “＋ New category”.</p>';
      return;
    }
    grid.innerHTML = S.categories.map((c) => {
      const count = S.products.filter((p) => productCategoryId(p) === Number(c.id)).length;
      return `
      <div class="panel-card cat-card">
        ${img(c.image_url) ? `<img class="cat-img" src="${img(c.image_url)}" alt="${T.esc(c.name)}">` : ''}
        <h3>${T.esc(c.name)}</h3>
        <p class="cell-muted">/${T.esc(c.slug)} — ${count} product${count === 1 ? '' : 's'}</p>
        <p class="cat-desc">${T.esc(c.description || '')}</p>
        <div class="btn-row">
          <button class="x-btn" type="button" data-edit="${c.id}">Edit</button>
          <button class="x-btn is-danger" type="button" data-del="${c.id}">Delete</button>
        </div>
      </div>`;
    }).join('');
  }

  /* ------------------------------------------------------------ hero slides -- */
  function wireHeroSlides() {
    document.getElementById('hero-new').addEventListener('click', () => openHeroForm(null));
    document.getElementById('hero-cancel').addEventListener('click', () => {
      document.getElementById('hero-form').hidden = true;
    });

    document.getElementById('hero-img').addEventListener('input', () => {
      const wrap = document.getElementById('hero-preview');
      const url = document.getElementById('hero-img').value.trim();
      if (/^https?:\/\//.test(url)) {
        wrap.style.display = 'block';
        wrap.innerHTML = `<img src="${T.esc(url)}" alt="Preview" style="max-width:100%;height:auto;border-radius:var(--radius-md);border:1px solid var(--line)">`;
      } else {
        wrap.style.display = 'none';
      }
    });

    /* ----- hero slide image upload (drag & drop / browse) ----- */
    const heroDrop = document.getElementById('hero-drop');
    const heroFile = document.getElementById('hero-img-file');
    const heroCount = document.getElementById('hero-count');

    heroDrop.addEventListener('click', () => heroFile.click());
    heroDrop.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); heroFile.click(); }
    });
    heroFile.addEventListener('change', () => {
      addHeroImage(Array.from(heroFile.files || []));
      heroFile.value = '';
    });

    ['dragenter', 'dragover'].forEach((ev) =>
      heroDrop.addEventListener(ev, (e) => { e.preventDefault(); heroDrop.classList.add('is-drag'); }));
    ['dragleave', 'drop'].forEach((ev) =>
      heroDrop.addEventListener(ev, (e) => { e.preventDefault(); heroDrop.classList.remove('is-drag'); }));
    heroDrop.addEventListener('drop', (e) => addHeroImage(Array.from((e.dataTransfer || {}).files || [])));

    async function addHeroImage(files) {
      const imgs = files.filter((f) => f && /^image\//.test(f.type));
      if (!imgs.length) { T.toast('Choose image files only.'); return; }
      const f = imgs[0]; // one image per slide
      const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
      const path = `admin/${Date.now()}-hero.${ext}`;
      const up = await T.sb.storage.from('hero-images').upload(path, f, {
        contentType: f.type || 'image/jpeg',
        cacheControl: '3600',
        upsert: false,
      });
      const m = dbMsg(up, `Upload failed for “${f.name}”.`);
      if (m) { T.toast(m); return; }
      const url = T.sb.storage.from('hero-images').getPublicUrl(path).data.publicUrl;
      S.heroUploadedUrl = url;
      document.getElementById('hero-img').value = url;
      heroCount.textContent = `Image uploaded (${f.name})`;
      heroDrop.classList.add('has-image');
      T.toast('Image uploaded.');
    }

    /* clear uploaded image state when the form is cancelled */
    document.getElementById('hero-cancel').addEventListener('click', () => {
      S.heroUploadedUrl = '';
      document.getElementById('hero-img').value = '';
      document.getElementById('hero-count').textContent = 'No image uploaded';
      heroDrop.classList.remove('has-image');
      document.getElementById('hero-preview').style.display = 'none';
    });

    document.getElementById('hero-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById('hero-save');
      const id = document.getElementById('hero-id').value;
      const image_url = document.getElementById('hero-img').value.trim();
      const alt_text = document.getElementById('hero-alt').value.trim() || null;
      const link_url = document.getElementById('hero-link').value.trim() || null;
      const sort_order = num(document.getElementById('hero-sort').value, 0);
      if (!image_url) { T.toast('Image URL is required.'); return; }

      saveBtn.disabled = true;
      saveBtn.innerHTML = '<span class="spinner"></span> Saving…';
      try {
        const payload = { image_url, alt_text, link_url, sort_order, is_active: true };
        const res = id
          ? await T.sb.from('hero_slides').update(payload).eq('id', Number(id))
          : await T.sb.from('hero_slides').insert(payload);
        const m = dbMsg(res, 'Could not save the slide.');
        if (m) { T.toast(m); return; }
        T.toast(id ? 'Slide updated.' : 'Slide added.');
        document.getElementById('hero-form').hidden = true;
        await loadAll();
        paintTab();
      } catch { /* toast already shown */ }
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save slide';
    });

    document.getElementById('hero-rows').addEventListener('click', async (e) => {
      const edit = e.target.closest('[data-edit]');
      if (edit) { openHeroForm(Number(edit.dataset.edit)); return; }

      const del = e.target.closest('[data-del]');
      if (del) {
        const id = del.dataset.del;
        const s = S.heroSlides.find((x) => String(x.id) === id);
        if (!s || !confirm(`Delete slide “${s.alt_text || 'untitled'}”?`)) return;
        del.disabled = true;
        const res = await T.sb.from('hero_slides').delete().eq('id', id);
        del.disabled = false;
        const m = dbMsg(res, 'Delete failed.');
        if (m) { T.toast(m); return; }
        /* remove the image from storage too */
        const path = bucketPathOf(s.image_url, 'hero-images');
        if (path) {
          T.sb.storage.from('hero-images').remove([path]).catch(() => {});
        }
        T.toast('Slide deleted.');
        await loadAll();
        paintTab();
        return;
      }

      const toggle = e.target.closest('[data-toggle]');
      if (toggle) {
        const id = toggle.dataset.toggle;
        const s = S.heroSlides.find((x) => String(x.id) === id);
        if (!s) return;
        toggle.disabled = true;
        const res = await T.sb.from('hero_slides').update({ is_active: !s.is_active }).eq('id', id);
        toggle.disabled = false;
        const m = dbMsg(res);
        if (m) { T.toast(m); return; }
        s.is_active = !s.is_active;
        paintHeroSlides();
        T.toast(s.is_active ? 'Slide is now live.' : 'Slide hidden from hero.');
      }

      const mv = e.target.closest('[data-mv]');
      if (mv) {
        const id = mv.dataset.mv;
        const dir = Number(mv.dataset.dir);
        const s = S.heroSlides.find((x) => String(x.id) === id);
        if (!s) return;
        mv.disabled = true;
        const res = await T.sb.from('hero_slides')
          .update({ sort_order: s.sort_order + dir }).eq('id', id);
        mv.disabled = false;
        const m = dbMsg(res, 'Reorder failed.');
        if (m) { T.toast(m); return; }
        await loadAll();
        paintTab();
      }
    });
  }

  function openHeroForm(id) {
    const form = document.getElementById('hero-form');
    const s = id ? S.heroSlides.find((x) => x.id === id) : null;
    document.getElementById('hero-form-title').textContent = s ? 'Edit slide' : 'Add slide';
    document.getElementById('hero-id').value = s ? s.id : '';
    document.getElementById('hero-img').value = s ? s.image_url : '';
    document.getElementById('hero-alt').value = s ? (s.alt_text || '') : '';
    document.getElementById('hero-link').value = s ? (s.link_url || '') : '';
    document.getElementById('hero-sort').value = s ? s.sort_order : 0;

    const wrap = document.getElementById('hero-preview');
    const count = document.getElementById('hero-count');
    const drop = document.getElementById('hero-drop');
    if (s && s.image_url) {
      S.heroUploadedUrl = s.image_url;
      count.textContent = `Image uploaded (existing)`;
      drop.classList.add('has-image');
      wrap.style.display = 'block';
      wrap.innerHTML = `<img src="${T.esc(s.image_url)}" alt="Preview" style="max-width:100%;height:auto;border-radius:var(--radius-md);border:1px solid var(--line)">`;
    } else {
      S.heroUploadedUrl = '';
      count.textContent = 'No image uploaded';
      drop.classList.remove('has-image');
      wrap.style.display = 'none';
    }

    form.hidden = false;
    form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('hero-img').focus();
  }

  function paintHeroSlides() {
    const tb = document.getElementById('hero-rows');
    const list = S.heroSlides;
    if (!list.length) {
      tb.innerHTML = '<tr><td colspan="6"><p class="admin-note-inline">No hero slides yet — click “＋ Add slide”.</p></td></tr>';
      return;
    }
    tb.innerHTML = list.map((s) => `
      <tr>
        <td>
          ${s.image_url ? `<img class="thumb" src="${T.esc(s.image_url)}" alt="${T.esc(s.alt_text || 'slide')}">` : '<span class="thumb thumb-empty"></span>'}
        </td>
        <td class="cell-strong">${T.esc(s.alt_text || '—')}</td>
        <td class="cell-muted">${T.esc(s.link_url || '—')}</td>
        <td>${s.sort_order}</td>
        <td><span class="status-pill ${s.is_active ? 'paid' : 'cancelled'}">${s.is_active ? 'live' : 'hidden'}</span></td>
        <td class="td-actions">
          <button class="x-btn" type="button" data-toggle="${s.id}">${s.is_active ? 'Hide' : 'Show'}</button>
          <button class="x-btn" type="button" data-edit="${s.id}">Edit</button>
          <button class="x-btn" type="button" data-mv="${s.id}" data-dir="-1" ${s.sort_order <= 0 ? 'disabled' : ''} title="Move up">↑</button>
          <button class="x-btn" type="button" data-mv="${s.id}" data-dir="1" title="Move down">↓</button>
          <button class="x-btn is-danger" type="button" data-del="${s.id}">Delete</button>
        </td>
      </tr>`).join('');
  }

  /* -------------------------------------------------------------- orders -- */
  function wireOrders() {
    document.getElementById('order-filter').addEventListener('change', (e) => {
      S.orderFilter = e.target.value;
      paintOrders();
    });
    document.getElementById('orders-list').addEventListener('change', async (e) => {
      const sel = e.target.closest('select[data-order]');
      if (!sel) return;
      const id = sel.dataset.order;
      const status = sel.value;
      if (!id) return;

      const previous = (S.orders.find((x) => x.id === id) || {}).status;
      if (status === previous) return;

      sel.disabled = true;
      /* The database trigger restores stock when status becomes cancelled and
         re-deducts it when a cancelled order is reopened. loadAll() then pulls
         fresh products/product_sizes rows so the inventory table updates in
         the same click. */
      const res = await T.sb.from('orders').update({ status }).eq('id', id);
      sel.disabled = false;
      const m = dbMsg(res, 'Status update failed.');
      if (m) { T.toast(m); paintOrders(); return; }

      const note = status === 'cancelled'
        ? ' — stock restored.'
        : previous === 'cancelled' ? ' — stock re-reserved.' : '.';
      T.toast(`Order #${id.slice(0, 8).toUpperCase()} → ${status}${note}`);
      await loadAll();
      paintTab();
    });

    document.getElementById('orders-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-order]');
      if (!btn) return;
      const id = btn.dataset.delOrder;
      if (!id) return;
      const label = '#' + String(id).slice(0, 8).toUpperCase();
      if (!confirm(`Delete order ${label}? This cannot be undone — its stock will be returned to the catalog.`)) return;

      btn.disabled = true;
      /* Admin-only security-definer RPC; the BEFORE DELETE trigger returns the
         stock exactly once even if this button is double-clicked. */
      const res = await T.sb.rpc('delete_order', { p_order_id: id });
      btn.disabled = false;
      if (res.error) { T.toast(dbMsg(res, 'Delete failed.')); return; }

      const units = Number((res.data && res.data.units_restored) || 0);
      T.toast(`Order ${label} deleted${units ? ` — ${units} unit${units === 1 ? '' : 's'} restored.` : '.'}`);
      await loadAll();
      paintTab();
    });
  }

  function paintOrders() {
    const box = document.getElementById('orders-list');
    const list = S.orders.filter((o) => !S.orderFilter || o.status === S.orderFilter);
    if (!list.length) {
      box.innerHTML = `<p class="admin-note-inline">${S.orders.length ? 'No orders in this status.' : 'No orders yet — they appear here when customers check out.'}</p>`;
      return;
    }

    // total items per order row
    const total = (o) => o.total_amount != null ? T.money(num(o.total_amount)) : T.money(
      o.items.reduce((s, it) => s + num(it.unit_price) * it.quantity, 0));

    box.innerHTML = list.map((o) => `
      <div class="panel-card order-admin">
        <div class="order-top">
          <span class="oid">#${String(o.id || '').slice(0, 8).toUpperCase()}</span>
          <span class="oid">${fmtDT(o.created_at)}</span>
          <span class="oid">${T.esc(
            (o.customer && (o.customer.full_name || o.customer.email))
            || (o.shipping_address && (o.shipping_address.full_name || o.shipping_address.email))
            || 'guest customer')}</span>
        </div>
        <ul class="order-items">
          ${o.items.length
            ? o.items.map((it) => `
              <li><span>${it.quantity} × ${T.esc(it.name)}${it.size ? ` <span class="oi-size">size ${T.esc(it.size)}</span>` : ''}</span><span>${T.money(num(it.unit_price) * it.quantity)}</span></li>`).join('')
            : '<li><span>No items</span><span>—</span></li>'}
        </ul>
        ${addrText(o.shipping_address) ? `<p class="oa-addr">📍 ${T.esc(addrText(o.shipping_address))}</p>` : ''}
        <div class="order-total"><span>Total</span><span>${total(o)}</span></div>
        <div class="oa-status">
          <label for="order-sel-${String(o.id).slice(0, 8).toLowerCase()}">Status</label>
          <select class="admin-search" id="order-sel-${String(o.id).slice(0, 8).toLowerCase()}" data-order="${o.id}">
            ${STATUSES.map((s) => `<option value="${s}"${s === o.status ? ' selected' : ''}>${s}</option>`).join('')}
          </select>
          <button class="x-btn is-danger" type="button" data-del-order="${o.id}"
                  title="Delete this order and restore its stock">Delete</button>
        </div>
      </div>`).join('');
  }

  function addrText(sa) {
    if (!sa || typeof sa !== 'object') return '';
    const keys = ['full_name', 'name', 'phone', 'email', 'address', 'line1', 'line2', 'city', 'state', 'zip', 'postal_code', 'country', 'notes'];
    const vals = keys
      .map((k) => sa[k])
      .filter((v) => typeof v === 'string' || typeof v === 'number')
      .filter(Boolean);
    return vals.join(' · ') || (Object.keys(sa).length ? JSON.stringify(sa) : '');
  }

  /* ------------------------------------------------------------ messages -- */
  function wireMessages() {
    document.getElementById('msg-list').addEventListener('click', async (e) => {
      const del = e.target.closest('[data-del]');
      if (!del) return;
      const id = del.dataset.del;
      if (!confirm('Delete this message?')) return;
      del.disabled = true;
      const res = await T.sb.from('contact_messages').delete().eq('id', id);
      del.disabled = false;
      const m = dbMsg(res, 'Delete failed.');
      if (m) { T.toast(m); return; }
      S.messages = S.messages.filter((x) => x.id !== id);
      paintStats(); paintMessages();
      T.toast('Message deleted.');
    });
  }

  function paintMessages() {
    const box = document.getElementById('msg-list');
    if (!S.messages.length) {
      box.innerHTML = '<p class="admin-note-inline">No messages yet.</p>';
      return;
    }
    box.innerHTML = S.messages.map((msg) => `
      <div class="panel-card msg-card">
        <div class="order-top">
          <span class="oid">${T.esc(msg.subject || 'General')}</span>
          <span class="oid">${fmtDT(msg.created_at)}</span>
          <span class="oid">${T.esc(msg.name)} · ${T.esc(msg.email)}</span>
        </div>
        <p class="msg-body">${T.esc(msg.message)}</p>
        <div class="btn-row">
          <a class="x-btn" href="mailto:${T.esc(msg.email)}?subject=Re:%20${T.esc(msg.subject || 'Message')}">Reply</a>
          <button class="x-btn is-danger" type="button" data-del="${msg.id}">Delete</button>
        </div>
      </div>`).join('');
  }

  /* ---------------------------------------------------------- subscribers -- */
  function wireSubs() {
    document.getElementById('sub-rows').addEventListener('click', async (e) => {
      const del = e.target.closest('[data-del]');
      if (!del) return;
      const id = del.dataset.del;
      if (!confirm('Remove this subscriber?')) return;
      del.disabled = true;
      const res = await T.sb.from('newsletter_subscribers').delete().eq('id', id);
      del.disabled = false;
      const m = dbMsg(res, 'Delete failed.');
      if (m) { T.toast(m); return; }
      S.subs = S.subs.filter((x) => x.id !== id);
      paintStats(); paintSubs();
      T.toast('Subscriber removed.');
    });

    document.getElementById('subs-copy').addEventListener('click', async () => {
      const emails = S.subs.map((s) => s.email).join('\n');
      try { await navigator.clipboard.writeText(emails); T.toast(`${S.subs.length} emails copied.`); }
      catch { T.toast('Clipboard blocked — export manually from the SQL editor.'); }
    });
  }

  function paintSubs() {
    const tb = document.getElementById('sub-rows');
    if (!S.subs.length) {
      tb.innerHTML = '<tr><td colspan="3"><p class="admin-note-inline">No subscribers yet.</p></td></tr>';
      return;
    }
    tb.innerHTML = S.subs.map((s) => `
      <tr>
        <td class="cell-strong">${T.esc(s.email)}</td>
        <td class="cell-muted">${fmtDT(s.created_at)}</td>
        <td class="td-actions"><button class="x-btn is-danger" type="button" data-del="${s.id}">Remove</button></td>
      </tr>`).join('');
  }

  /* ---------------------------------------------------------------- boot -- */
  T.whenReady().then(() => {
    if (!T.sb) {
      show(document.getElementById('admin-demo'));
      return;
    }
    wireGate();
    wireSubs();

    T.auth.ready().then(() => gate());
    // late auth changes while still gated (e.g. sign-in done from login page)
    document.addEventListener('tof:auth', () => { if (!S.console) gate(); });
  });
})(window.TOF);