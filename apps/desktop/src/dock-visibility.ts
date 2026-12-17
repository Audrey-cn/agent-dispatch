type Dock = Pick<Electron.Dock, "show" | "hide" | "isVisible">;

// Only the main window owns the Dock tile. The tray can open independently.
export function createDockVisibility(dock: Dock) {
  let retry: NodeJS.Timeout | undefined;
  function cancelRetry() {
    clearTimeout(retry);
    retry = undefined;
  }
  return {
    hide() {
      cancelRetry();
      dock.hide();
      // macOS can ignore a second hide within a second, or finish an earlier
      // asynchronous show after the window has already closed.
      retry = setTimeout(() => {
        retry = undefined;
        if (dock.isVisible()) dock.hide();
      }, 1100);
      retry.unref();
    },
    show() {
      const wasHiding = !!retry;
      cancelRetry();
      if (wasHiding || !dock.isVisible()) {
        void dock.show().catch(error => console.warn("[dispatch-desktop] Dock restore failed", error));
      }
    },
    dispose: cancelRetry,
  };
}
