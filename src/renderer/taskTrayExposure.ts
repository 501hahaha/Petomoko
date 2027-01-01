export function setTaskTrayExposed(panel: HTMLElement, toggle: HTMLElement, exposed: boolean): void {
  if (!exposed && panel.contains(panel.ownerDocument.activeElement)) {
    toggle.focus({ preventScroll: true });
  }
  panel.inert = !exposed;
  panel.setAttribute("aria-hidden", String(!exposed));
}
