// Export screen — stub for now. Built out after Trim.

(function () {
  window.Router.register('export', {
    canEnter: () => (window.Store.project?.clips.length ?? 0) > 0,
    onShow: () => {},
  });
})();
