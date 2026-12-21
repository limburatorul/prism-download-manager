import { type ReactNode, useEffect, useRef } from "react";
import { Icon } from "../design/icons";
import { inTauri, webMode } from "../lib/api";
import { demoHost } from "../lib/demoHost";
import { t } from "../lib/i18n";
import { hasNativeControls, win } from "../lib/win";
import { showAfterPaint } from "../lib/show-window";

/** Preview sizes mirror `spec()` in src-tauri/src/windows.rs (used only in the browser preview). */
export const WINDOW_SIZES: Record<string, [number, number]> = {
  capture: [600, 440],
  batch: [820, 600],
  video: [680, 640],
  complete: [500, 300],
  details: [760, 600],
  progress: [700, 420],
  torrent: [680, 600],
  model: [760, 680],
  tools: [640, 600],
  send: [920, 660],
  addurl: [600, 300],
  mini: [360, 220],
  dropzone: [112, 112],
};

interface Props {
  kind: keyof typeof WINDOW_SIZES;
  title?: ReactNode;
  icon?: ReactNode;
  /** Extra header controls (pin, mini…) before the caption buttons. */
  actions?: ReactNode;
  onClose?: () => void;
  minimizable?: boolean;
  children: ReactNode;
  className?: string;
  bare?: boolean;
}

/**
 * Frame for undecorated, transparent secondary windows: rounded glass shell, draggable
 * title bar and its own caption buttons. Shows the native window after the first paint.
 * Outside Tauri and web mode the window is staged at its real size on a wallpaper for previews.
 */
export function WindowFrame({ kind, title, icon, actions, onClose, minimizable, children, className, bare }: Props) {
  const frameRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Hash routes swap the whole view; move focus to the new dialog for keyboard and screen-reader users.
    if (webMode) frameRef.current?.focus();
  }, []);
  useEffect(() => showAfterPaint(() => void win.show()), []);

  const close = onClose ?? (() => void win.close());
  const native = hasNativeControls(kind);
  // The red traffic light must go through the same close handler as the drawn close button
  // (Download file / Download video cancel their pending request there).
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!native) return;
    let off: (() => void) | undefined;
    let gone = false;
    void win.onCloseRequested(() => closeRef.current()).then((u) => (gone ? u?.() : (off = u)));
    return () => {
      gone = true;
      off?.();
    };
  }, [native]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".modal-scrim, .menu--floating")) close();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [close]);

  const frame = (
    <div
      ref={frameRef}
      className={`wframe glass-strong ${className ?? ""}`}
      tabIndex={-1}
      role={webMode ? "dialog" : undefined}
      aria-label={webMode ? (typeof title === "string" ? title : kind) : undefined}
    >
      {!bare && (
        <header className={`wtitle${actions ? " wtitle--actions" : ""}${native ? " wtitle--native" : ""}`} data-tauri-drag-region>
          {icon}
          <span className="wtitle__text" data-tauri-drag-region>
            {title}
          </span>
          {actions}
          {!webMode && !native && (
            <div className="caption">
              {minimizable && (
                <button type="button" className="caption__btn" aria-label={t("Minimize")} onClick={() => void win.minimize()}>
                  <Icon name="minimize" size={16} strokeWidth={1.25} />
                </button>
              )}
              <button type="button" className="caption__btn caption__btn--close" aria-label={t("Close")} onClick={close}>
                <Icon name="close" size={16} strokeWidth={1.4} />
              </button>
            </div>
          )}
        </header>
      )}
      {children}
    </div>
  );

  // In the app, in prism-web and on the website's live demo, the window is the frame; elsewhere (dev preview) it sits on a pretend desktop.
  if (inTauri || webMode || demoHost()) return frame;
  const [w, h] = WINDOW_SIZES[kind];
  return (
    <div className="preview-desktop">
      <div className="preview-window" style={{ width: w, height: h }}>
        {frame}
      </div>
    </div>
  );
}
