import { MotionConfig } from "motion/react";
import { lazy, Suspense, useEffect, useState } from "react";
import { StartupFrame } from "./components/StartupFrame";
import { MenuHost } from "./components/MenuHost";
import { ToastHost } from "./components/ToastHost";
import { TooltipHost } from "./components/TooltipHost";
import { useGlassPointer } from "./components/GlassLens";
import { loadLanguage, setCalendar, setLanguage, t } from "./lib/i18n";
import { applyPreviewParams } from "./lib/previewParams";
import { type Route, parseRoute, routeKey } from "./lib/route";
import { actions, patchSettings } from "./lib/actions";
import { api, onAppEvent, onCoreEvent, webMode } from "./lib/api";
import { watchAsleep } from "./lib/asleep";
import { useApp } from "./lib/store";
import { attempt, toast } from "./lib/ui";
import { win } from "./lib/win";
import { stepScale } from "./lib/zoom";
// Share the import promise between preloading and React.lazy (including failures).
function preloadable<T extends React.ComponentType<any>>(load: () => Promise<{ default: T }>) {
  let pending: ReturnType<typeof load> | undefined;
  const preload = () => pending ??= load();
  return Object.assign(lazy(preload), { preload });
}

const MainWindow = preloadable(() => import("./views/MainWindow").then((m) => ({ default: m.MainWindow })));

// Secondary windows are separate webviews; each only loads its own chunk.
const CaptureWindow = preloadable(() => import("./windows/CaptureWindow"));
const AddUrlWindow = preloadable(() => import("./windows/AddUrlWindow"));
const BatchWindow = preloadable(() => import("./windows/BatchWindow"));
const VideoWindow = preloadable(() => import("./windows/VideoWindow"));
const TorrentWindow = preloadable(() => import("./windows/TorrentWindow"));
const ModelWindow = preloadable(() => import("./windows/ModelWindow"));
const ToolsWindow = preloadable(() => import("./windows/ToolsWindow"));
const SendWindow = preloadable(() => import("./windows/SendWindow"));
const CompleteWindow = preloadable(() => import("./windows/CompleteWindow"));
const DetailsWindow = preloadable(() => import("./windows/DetailsWindow"));
const MiniWindow = preloadable(() => import("./windows/MiniWindow"));
const DropzoneWindow = preloadable(() => import("./windows/DropzoneWindow"));

function View({ route }: { route: Route }) {
  switch (route.name) {
    case "main":
      return <MainWindow />;
    case "capture":
      return <CaptureWindow id={route.id} />;
    case "addurl":
      return <AddUrlWindow />;
    case "batch":
      return <BatchWindow id={route.id} />;
    case "video":
      return <VideoWindow id={route.id} />;
    case "torrent":
      return <TorrentWindow source={route.source} />;
    case "torrentfiles":
      return <TorrentWindow itemId={route.id} />;
    case "model":
      return <ModelWindow source={route.source} />;
    case "tools":
      return <ToolsWindow request={route.request} />;
    case "send":
      return <SendWindow route={{ paths: route.paths }} />;
    case "complete":
      return <CompleteWindow id={route.id} />;
    case "details":
    case "progress":
      return <DetailsWindow id={route.id} />;
    case "mini":
      return <MiniWindow />;
    case "dropzone":
      return <DropzoneWindow />;
  }
}

/** Cmd+W on a Mac (#453): closes what is on top in this window (a menu, a dialog, Settings), as
 *  Escape does, and the window itself when there is nothing over it. */
function useCloseShortcut() {
  useEffect(() => {
    let off: (() => void) | undefined;
    let gone = false;
    void onAppEvent<string>("close-shortcut", async (label) => {
      if (label !== (await win.label())) return;
      const over = [...document.querySelectorAll<HTMLElement>(".modal-scrim, .menu--floating")].pop();
      if (!over) return void win.close();
      const target = over.contains(document.activeElement) ? document.activeElement! : (over.querySelector('[role="dialog"]') ?? over);
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    }).then((f) => (gone ? f() : (off = f)));
    return () => {
      gone = true;
      off?.();
    };
  }, []);
}

/** Ctrl+plus, Ctrl+minus and Ctrl+0 change the interface size (#86) from any window, as they
 *  zoom a page in a browser. The keys' place counts too: on a Czech keyboard Ctrl+0 types "é". */
function useZoomKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const dir =
        e.key === "+" || e.key === "=" || e.code === "NumpadAdd"
          ? 1
          : e.key === "-" || e.code === "NumpadSubtract"
            ? -1
            : e.key === "0" || e.code === "Digit0" || e.code === "Numpad0"
              ? 0
              : null;
      const settings = useApp.getState().settings;
      if (dir === null || !settings) return;
      e.preventDefault();
      const now = settings.appearance.uiScale ?? 100;
      const next = stepScale(now, dir);
      if (next !== now) void patchSettings({ appearance: { uiScale: next } });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export function App() {
  const [route, setRoute] = useState(() => parseRoute(location.hash));

  useEffect(() => {
    const selected = { main: MainWindow, capture: CaptureWindow, addurl: AddUrlWindow,
      batch: BatchWindow, video: VideoWindow, torrent: TorrentWindow, model: ModelWindow,
      tools: ToolsWindow, send: SendWindow, complete: CompleteWindow, details: DetailsWindow,
      progress: DetailsWindow, torrentfiles: TorrentWindow, mini: MiniWindow, dropzone: DropzoneWindow }[route.name];
    // React's lazy boundary handles import failures when the view is rendered.
    void selected.preload().catch(() => {});
  }, [route.name]);
  const ready = useApp((s) => s.ready);
  // Lightweight mode (#396) reduces motion too.
  const reduced = useApp((s) => (s.settings?.appearance.lightweight ? "reduced" : s.settings?.appearance.motion));
  // Set before the views render; changing the language or calendar remounts them in the new one.
  const chosen = useApp((s) => s.settings?.general.language);
  // The language shown: the chosen one once its texts are loaded, until then the one before.
  const [shown, setShown] = useState<{ language: string | undefined } | null>(null);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    const show = () => current && setShown({ language: chosen });
    // Texts that can't be loaded show in English.
    loadLanguage(chosen).then(show, show);
    return () => {
      current = false;
    };
  }, [ready, chosen]);
  const lang = setLanguage(shown?.language);
  const cal = setCalendar(useApp((s) => s.settings?.general.calendar));
  useZoomKeys();
  useCoreNotifications();
  useGlassPointer();
  useCloseShortcut();

  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", on);
    watchAsleep();
    void attempt(useApp.getState().init(), t("Prism could not start")).then(applyPreviewParams);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.window = route.name;
  }, [route.name]);

  // The tray menu and notifications follow the language the main window uses.
  useEffect(() => {
    if (shown && route.name === "main") void api.setUiLanguage(lang).catch(() => {});
  }, [shown, route.name, lang]);

  return (
    <MotionConfig reducedMotion={reduced === "reduced" ? "always" : reduced === "full" ? "never" : "user"}>
      {ready && shown ? (
        <Suspense fallback={<StartupFrame />}>
          <View key={`${lang}-${cal}:${routeKey(route)}`} route={route} />
        </Suspense>
      ) : <StartupFrame />}
      <TooltipHost />
      <MenuHost />
      <ToastHost />
    </MotionConfig>
  );
}

/** Core toasts live above the routed views so dialog routes don't unmount them. */
function useCoreNotifications() {
  useEffect(() => {
    // Desktop toasts are handled by MainWindow; only web routes need an App-level listener.
    if (!webMode) return;
    let off: (() => void) | undefined;
    void onCoreEvent((e) => {
      if (e.type === "failed") toast(t("Download failed"), { kind: "error", body: `${e.payload.fileName}${e.payload.error ? ` — ${e.payload.error}` : ""}` });
      else if (e.type === "queueFinished") toast(t("{name} finished", { name: e.payload.name }), { kind: "success" });
      else if (e.type === "notify") toast(e.payload.title, { body: e.payload.body });
      else if (e.type === "clipboardUrls" && e.payload.length)
        toast(e.payload.length > 1 ? t("{count} links copied", { count: e.payload.length }) : t("Link copied"), {
          body: e.payload[0],
          // The core opens the Download Links window for the batch itself (#37).
          action: { label: t("Download"), run: () => (e.payload.length > 1 ? void attempt(api.batchFromText(e.payload.join("\n")), t("Could not add the links")) : void actions.addUrl(e.payload[0])) },
        });
    }).then((u) => (off = u));
    return () => off?.();
  }, []);
}
