// Wraps the Laptop / Phone / Both output buttons in a popup menu.
//
// This deliberately doesn't own the actual output-switching behavior —
// that's still whatever music-player.js does with clicks on
// [data-output] buttons (toggling .is-active, telling the backend
// which device should play audio, etc). This script only owns the
// menu chrome: open/close, closing after a pick, and keeping the
// trigger's label + checkmark in sync with whichever button is
// .is-active — via a MutationObserver, so it doesn't matter whether
// music-player.js sets that class synchronously on click or later
// once the server confirms the switch.
(function () {
  const wrap = document.getElementById('output-select');
  const trigger = document.getElementById('output-trigger');
  const menu = document.getElementById('output-menu');
  const label = document.getElementById('output-trigger-label');
  if (!wrap || !trigger || !menu || !label) return;

  function openMenu() {
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', onOutsideClick, true);
    document.addEventListener('keydown', onKeydown, true);
  }

  function closeMenu() {
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onOutsideClick, true);
    document.removeEventListener('keydown', onKeydown, true);
  }

  function onOutsideClick(e) {
    if (!wrap.contains(e.target)) closeMenu();
  }

  function onKeydown(e) {
    if (e.key === 'Escape') { closeMenu(); trigger.focus(); }
  }

  trigger.addEventListener('click', () => {
    if (menu.hidden) openMenu(); else closeMenu();
  });

  // Close once a choice is made — the [data-output] click handler
  // itself lives elsewhere (music-player.js); this just also reacts
  // to the same click to collapse the menu.
  menu.querySelectorAll('[data-output]').forEach((btn) => {
    btn.addEventListener('click', () => closeMenu());
  });

  function syncLabel() {
    const activeBtn = menu.querySelector('[data-output].is-active') || menu.querySelector('[data-output]');
    if (activeBtn) label.textContent = activeBtn.querySelector('span') ? activeBtn.querySelector('span').textContent : activeBtn.textContent.trim();
  }

  syncLabel();
  new MutationObserver(syncLabel).observe(menu, {
    attributes: true,
    attributeFilter: ['class'],
    subtree: true,
  });
})();
