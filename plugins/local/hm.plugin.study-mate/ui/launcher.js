'use strict';

$('open-workspace').addEventListener('click', () => {
  const status = $('launch-error');
  status.hidden = true;
  void ask('sidebar-action').then((mode) => openStudyWorkspace(mode.tab, { studyMateSourceId: mode.sourceId })).catch((error) => {
    status.textContent = error.message;
    status.hidden = false;
  });
});

new ResizeObserver(() => bridge.resize(Math.ceil(document.body.getBoundingClientRect().height) + 2))
  .observe(document.body);
