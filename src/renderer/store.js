// The live project + change notifications. One project per app session for
// now. Screens read `Store.project`, mutate it through helpers, and call
// `Store.touch()` (or use a helper that does) to broadcast a change.
//
// Deliberately tiny: no framework, just a subscribe list. A screen that's
// currently visible re-renders on change; hidden screens ignore it and
// re-read on show.

(function () {
  const listeners = new Set();
  let project = null;

  function set(nextProject) {
    project = nextProject;
    emit();
  }

  function touch() {
    emit();
  }

  function emit() {
    for (const fn of listeners) {
      try {
        fn(project);
      } catch (err) {
        console.error('store listener failed:', err);
      }
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Ensure there's a project to add sources to (Rip creates one on first
  // "Continue to Trim").
  function ensureProject() {
    if (!project) project = window.Project.createProject();
    return project;
  }

  window.Store = {
    get project() {
      return project;
    },
    set,
    touch,
    subscribe,
    ensureProject,
  };
})();
