// App shell + router. Loads last, after every screen module has registered
// itself. Owns: which screen is visible, the stepper, and cross-screen
// navigation.

(function () {
  const ORDER = ['rip', 'trim', 'export'];
  const screens = new Map(); // name -> { section, onShow, onHide, canEnter }
  let current = null;

  const stepEls = {}; // name -> stepper button

  function register(name, { onShow, onHide, canEnter } = {}) {
    const section = document.querySelector(`.screen[data-screen="${name}"]`);
    if (!section) throw new Error(`no <section> for screen "${name}"`);
    screens.set(name, { section, onShow, onHide, canEnter });
  }

  function canEnter(name) {
    const s = screens.get(name);
    return !s?.canEnter || s.canEnter();
  }

  function go(name) {
    if (!screens.has(name) || name === current) return;
    if (!canEnter(name)) return;

    screens.get(current)?.onHide?.();

    for (const [key, s] of screens) {
      s.section.hidden = key !== name;
    }
    current = name;
    updateStepper();
    screens.get(name).onShow?.();
  }

  function updateStepper() {
    ORDER.forEach((name) => {
      const el = stepEls[name];
      if (!el) return;
      el.classList.toggle('current', name === current);
      const reachable = canEnter(name);
      el.classList.toggle('reachable', reachable && name !== current);
      el.disabled = !reachable && name !== current;
    });
  }

  function buildStepper() {
    const bar = document.querySelector('.stepper');
    bar.innerHTML = '';
    ORDER.forEach((name) => {
      const btn = document.createElement('button');
      btn.className = 'step';
      btn.textContent = name[0].toUpperCase() + name.slice(1);
      btn.addEventListener('click', () => go(name));
      bar.appendChild(btn);
      stepEls[name] = btn;
    });
  }

  window.Router = { register, go, updateStepper, get current() { return current; } };

  // "⏏ Eject disc" on the Trim and Export screens. Those screens don't know
  // which drive the disc came from, so the main process finds it. (The Rip
  // screen has its own eject buttons, which also re-check the drive.)
  function wireEjectButtons() {
    for (const btn of document.querySelectorAll('[data-eject]')) {
      const label = btn.textContent;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Ejecting…';
        const res = await window.discPipeline.ejectDisc().catch(() => ({ ok: false }));
        btn.disabled = false;
        if (res?.ok) {
          btn.textContent = label;
          return;
        }
        btn.textContent = res?.busy ? 'Rip in progress' : 'Couldn’t eject';
        setTimeout(() => { btn.textContent = label; }, 2500);
      });
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    wireEjectButtons();
    buildStepper();
    // Screen modules registered themselves as they loaded. Start on Rip.
    go('rip');
    // Keep the stepper's reachable/disabled state fresh as the project grows.
    window.Store.subscribe(() => updateStepper());
  });
})();
