import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bootstrap, CoreEvent, DownloadItem, Settings } from "./types";

const bridge = vi.hoisted(() => ({
  bootstrap: vi.fn<() => Promise<Bootstrap>>(),
  nativeMaterial: vi.fn(async () => false),
  off: vi.fn(),
  handler: undefined as undefined | ((event: CoreEvent) => void),
  listen: vi.fn(),
}));
vi.mock("./api", () => ({
  api: { bootstrap: bridge.bootstrap, nativeMaterial: bridge.nativeMaterial, whenDone: async () => ({ type: "none" }) },
  onCoreEvent: bridge.listen,
  inTauri: false,
  webMode: false,
}));
const { useApp } = await import("./store");

const download = (status: "downloading" | "completed") => ({ id: "a", status }) as DownloadItem;
const snapshot = (): Bootstrap =>
  ({
    version: "test",
    dataDir: "/test",
    items: [download("downloading")],
    categories: [],
    queues: [],
    grabberProjects: [],
    captures: [],
    settings: { appearance: { theme: "dark", accent: "prism", density: "compact", motion: "reduced" } } as Settings,
  }) as Bootstrap;

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.clearAllMocks();
  bridge.handler = undefined;
  bridge.listen.mockImplementation(async (handler: (event: CoreEvent) => void) => {
    bridge.handler = handler;
    return bridge.off;
  });
  vi.stubGlobal("document", { documentElement: { dataset: {}, style: { removeProperty: vi.fn(), setProperty: vi.fn() }, classList: { toggle: vi.fn() } } });
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { hash: "" });
  useApp.setState({ ready: false, items: {}, progress: {}, selection: [] });
});

describe("start-up", () => {
  it("listens before asking for the list and applies what came meanwhile after it", async () => {
    let resolve!: (boot: Bootstrap) => void;
    bridge.bootstrap.mockImplementation(() => new Promise((r) => (resolve = r)));
    const pending = useApp.getState().init();
    await vi.waitFor(() => expect(bridge.bootstrap).toHaveBeenCalledTimes(1));
    expect(bridge.handler, "listening before the list is asked for").toBeDefined();
    bridge.handler!({ type: "itemUpdated", payload: download("completed") });
    resolve(snapshot());
    await pending;
    expect(useApp.getState().items.a.status).toBe("completed");
    expect(useApp.getState().ready).toBe(true);
  });

  it("stops listening when the list could not be read, so trying again listens once", async () => {
    bridge.bootstrap.mockRejectedValueOnce(new Error("bootstrap failed"));
    await expect(useApp.getState().init()).rejects.toThrow("bootstrap failed");
    expect(bridge.off).toHaveBeenCalledTimes(1);
    bridge.bootstrap.mockResolvedValue(snapshot());
    await useApp.getState().init();
    expect(useApp.getState().ready).toBe(true);
    expect(bridge.listen).toHaveBeenCalledTimes(2);
  });
});
