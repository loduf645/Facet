// Dock renderer (Phase 4b). Drafted by agy (Antigravity) on machine-1,
// verified and integrated by Muse.
import type { IconName } from "./icons";
export interface DockItem {
  label: string;
  icon: IconName;
  /** Section heading in the More-tools sheet (overflow items only). */
  group?: string;
  /** Plain-language subtitle in the More sheet (jargon buster, 1.3.0). */
  sub?: string;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onTap: () => void;
}

export function renderDock(
  container: HTMLElement,
  primary: DockItem[],
  overflow: DockItem[],
  iconFn: (name: IconName, size?: number) => Element,
  openMore: (items: DockItem[]) => void,
): void {
  container.replaceChildren();
  for (const item of primary) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dock-btn";
    if (item.active) btn.classList.add("active");
    if (item.danger) btn.classList.add("danger");
    if (item.disabled) btn.disabled = true;
    btn.setAttribute("aria-label", item.label);
    if (item.active) btn.setAttribute("aria-pressed", "true");
    btn.appendChild(iconFn(item.icon, 20));
    const label = document.createElement("span");
    label.textContent = item.label;
    btn.appendChild(label);
    btn.addEventListener("click", () => {
      if (!item.disabled) item.onTap();
    });
    container.appendChild(btn);
  }
  if (overflow.length) {
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "dock-btn";
    moreBtn.setAttribute("aria-label", "More tools");
    moreBtn.setAttribute("aria-haspopup", "dialog");
    moreBtn.appendChild(iconFn("more", 20));
    const label = document.createElement("span");
    label.textContent = "More";
    moreBtn.appendChild(label);
    moreBtn.addEventListener("click", () => openMore(overflow));
    container.appendChild(moreBtn);
  }
}
