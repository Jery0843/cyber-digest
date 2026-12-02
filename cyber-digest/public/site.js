/* CyberDigest: tiny progressive enhancement. No frameworks; everything works without it. */
(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Scroll reveals: observe once, then stop observing.
  const items = [...document.querySelectorAll('[data-reveal]')];
  if (reduce || !('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('is-in'));
  } else {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add('is-in');
        io.unobserve(e.target);
      }
    }, { rootMargin: '0px 0px -8% 0px' });
    items.forEach((el) => io.observe(el));
  }

  // Severity numeral counts up once when first seen.
  document.querySelectorAll('[data-count]').forEach((el) => {
    const end = parseFloat(el.dataset.count);
    if (reduce || !isFinite(end) || !('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      const t0 = performance.now(), dur = 900;
      const tick = (t) => {
        const p = Math.min(1, (t - t0) / dur), eased = 1 - Math.pow(1 - p, 3);
        el.textContent = (end * eased).toFixed(1);
        if (p < 1 && !document.hidden) requestAnimationFrame(tick); else el.textContent = end.toFixed(1);
      };
      requestAnimationFrame(tick);
    });
    io.observe(el);
  });

  // Mobile menu.
  const nav = document.querySelector('.nav');
  const btn = document.querySelector('.nav-toggle');
  if (nav && btn) {
    btn.addEventListener('click', () => {
      const open = nav.toggleAttribute('data-open');
      btn.setAttribute('aria-expanded', String(open));
    });
  }

  // Retire the old offline-cache service worker for anyone who still has it.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});
    if (window.caches) caches.keys().then((ks) => ks.forEach((k) => caches.delete(k))).catch(() => {});
  }
})();
