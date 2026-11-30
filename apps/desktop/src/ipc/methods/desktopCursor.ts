import { DesktopCursorOverlay } from "@t3tools/contracts";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { makeIpcMethod } from "../DesktopIpc.ts";

let overlay: Electron.BrowserWindow | null = null;
let visible = false;

export const closeDesktopCursor = Effect.sync(() => {
  visible = false;
  overlay?.destroy();
  overlay = null;
});

export const updateDesktopCursor = makeIpcMethod({
  channel: "desktop:update-cursor",
  payload: DesktopCursorOverlay,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.cursor")(function* (cursor) {
    yield* Effect.sync(() => {
      if (cursor === null) {
        visible = false;
        overlay?.destroy();
        overlay = null;
        return;
      }
      visible = !cursor.paused;
      if (overlay === null || overlay.isDestroyed()) {
        overlay = new Electron.BrowserWindow({
          width: 180,
          height: 48,
          show: false,
          transparent: true,
          frame: false,
          focusable: false,
          skipTaskbar: true,
          resizable: false,
          hasShadow: false,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        overlay.setIgnoreMouseEvents(true);
        overlay.setAlwaysOnTop(true, "screen-saver");
        overlay.setContentProtection(true);
        overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        overlay.webContents.on("did-finish-load", () => {
          if (visible && overlay && !overlay.isDestroyed()) overlay.showInactive();
        });
        // Fixed markup only: agent content never executes in the overlay.
        void overlay.loadURL(
          "data:text/html;charset=utf-8," +
            encodeURIComponent(
              '<html><body style="margin:0;background:transparent;color:#083344;font:12px system-ui;overflow:hidden"><span style="color:#22d3ee;font-size:26px">➤</span><span style="background:#67e8f9;border-radius:12px;padding:4px 8px">Agent</span></body></html>',
            ),
        );
      }
      const point = Electron.screen.screenToDipPoint({
        x: cursor.display.x + cursor.x,
        y: cursor.display.y + cursor.y,
      });
      overlay.setPosition(point.x, point.y, false);
      if (cursor.paused) overlay.hide();
      else if (!overlay.webContents.isLoading()) overlay.showInactive();
    });
  }),
});
