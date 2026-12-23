#!/usr/bin/env python3
"""Orrery — liquid-glass procedural planet generator.

A remaster of the Godot PlanetGenerator: same generation model (domain-warped
elevation, Worley-driven rivers/craters/veins, percentile-solved biome
thresholds) rendered with Three.js inside the house glass shell shared with
Dissolve, Codex, Hangar, Strata, Rename and Hourglass.
"""
import base64
import datetime
import json
import os
import subprocess
import sys
import threading

import webview

WINDOW_TITLE = "Orrery"
HERE = os.path.dirname(os.path.abspath(__file__))
UI_DIR = os.path.join(HERE, "ui")
LOG_PATH = os.path.join(HERE, "last_run.log")

SUPPORT_DIR = os.path.expanduser("~/Library/Application Support/Orrery")
EXPORT_DIR = os.path.join(SUPPORT_DIR, "exports")
STATE_PATH = os.path.join(SUPPORT_DIR, "state.json")
os.makedirs(EXPORT_DIR, exist_ok=True)


class Api:
    def __init__(self):
        self.window = None
        self.state = self._load_state()

    # ---------- state ----------

    def _load_state(self):
        base = {"preset": "earth", "seed": 12345, "detail": 1024, "spin": True,
                "custom": {}, "system": [], "star": {}, "categories": {},
                "openCats": {}, "openPanels": {}}
        try:
            with open(STATE_PATH) as f:
                base.update(json.load(f))
        except (OSError, json.JSONDecodeError):
            pass
        return base

    def getState(self):
        return self.state

    def setState(self, patch):
        if isinstance(patch, dict):
            self.state.update(patch)
            try:
                tmp = STATE_PATH + ".tmp"
                with open(tmp, "w") as f:
                    json.dump(self.state, f, indent=1)
                os.replace(tmp, STATE_PATH)   # atomic; a crash never truncates state
            except OSError:
                pass
        return True

    # ---------- custom presets ----------

    def savePreset(self, key, preset):
        """Store a user-made world alongside the built-ins.

        Kept in state.json rather than a separate file so a single atomic
        write covers the whole app's persistence - there is no way to end up
        with presets saved but the session pointing at a world that is gone.
        """
        if not isinstance(preset, dict) or not key:
            return {"ok": False, "error": "bad preset"}
        self.state.setdefault("custom", {})[key] = preset
        self.setState({})
        return {"ok": True, "custom": self.state["custom"]}

    def deletePreset(self, key):
        self.state.setdefault("custom", {}).pop(key, None)
        self.setState({})
        return {"ok": True, "custom": self.state["custom"]}

    # ---------- export ----------

    def exportPng(self, data_url, preset_key, seed):
        """Save a data: URL from the WebGL canvas as a PNG."""
        try:
            if "," in data_url:
                data_url = data_url.split(",", 1)[1]
            raw = base64.b64decode(data_url)
            stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
            name = f"orrery_{preset_key}_{seed}_{stamp}.png"
            path = os.path.join(EXPORT_DIR, name)
            with open(path, "wb") as f:
                f.write(raw)
            return {"ok": True, "path": path}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def beginMapExport(self, preset_key, seed):
        """Open a folder for one world's full texture set.

        A set is five equirectangular maps, the flat projection and a JSON
        sidecar, so it gets a directory of its own rather than seven loose
        files dumped next to every screenshot ever taken.
        """
        try:
            stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
            safe = "".join(c for c in str(preset_key) if c.isalnum() or c in "-_") or "world"
            path = os.path.join(EXPORT_DIR, f"orrery_{safe}_{seed}_{stamp}")
            os.makedirs(path, exist_ok=True)
            return {"ok": True, "dir": path}
        except OSError as e:
            return {"ok": False, "error": str(e)}

    def _export_target(self, dirpath, name):
        """Resolve a write inside the export folder, or refuse it.

        The directory arrives back from JS, so it is not trusted on its own:
        both it and the filename are checked to land under EXPORT_DIR before
        anything is written.
        """
        base = os.path.basename(str(name))
        if not base or base in (".", ".."):
            raise ValueError("bad filename")
        root = os.path.realpath(EXPORT_DIR)
        target = os.path.realpath(os.path.join(str(dirpath), base))
        if not (target == root or target.startswith(root + os.sep)):
            raise ValueError("refusing to write outside the export folder")
        return target

    def writeMapFile(self, dirpath, name, data_url):
        """Write one map PNG. Sent a sheet at a time: a full 4096 set is
        tens of megabytes, and pushing all of it through the JS bridge in one
        call is a long freeze for no benefit."""
        try:
            target = self._export_target(dirpath, name)
            payload = data_url.split(",", 1)[1] if "," in data_url else data_url
            with open(target, "wb") as f:
                f.write(base64.b64decode(payload))
            return {"ok": True, "path": target}
        except (OSError, ValueError, base64.binascii.Error) as e:
            return {"ok": False, "error": str(e)}

    def writeTextFile(self, dirpath, name, text):
        try:
            target = self._export_target(dirpath, name)
            with open(target, "w") as f:
                f.write(str(text))
            return {"ok": True, "path": target}
        except (OSError, ValueError) as e:
            return {"ok": False, "error": str(e)}

    def revealPath(self, path):
        try:
            if self._export_target(os.path.dirname(str(path)), os.path.basename(str(path))):
                if os.path.exists(path):
                    subprocess.run(["open", path])
                    return True
        except (OSError, ValueError):
            pass
        return False

    def revealExports(self):
        if os.path.isdir(EXPORT_DIR) and os.listdir(EXPORT_DIR):
            subprocess.run(["open", EXPORT_DIR])
            return True
        return False

    # ---------- window ----------

    def closeWindow(self):
        # window.destroy() from the JS bridge thread can block on the main
        # thread and leave the red light looking dead; exiting directly always
        # works and macOS tears the window down with the process.
        os._exit(0)

    def restartApp(self):
        """Relaunch in place - same process slot, fresh code off disk.

        os.execv replaces this image rather than spawning a second copy, so
        there is never a moment with two windows fighting over the same state
        file. setState writes synchronously and atomically, so whatever the UI
        pushed before calling this is already on disk; open descriptors are
        non-inheritable by default since 3.4, so the exec closes them for us.
        """
        try:
            os.execv(sys.executable, [sys.executable, os.path.join(HERE, "main.py")])
        except OSError:
            # Nothing left to go back to - the window is already on its way out.
            os._exit(0)

    def _on_main(self, fn):
        """Run an AppKit-touching call on the main thread.

        The JS bridge dispatches into Python on a worker thread, and window
        operations that reach AppKit from off the main thread do nothing at
        all - no error, no effect, which is why the minimise and fullscreen
        lights looked dead while the click itself was arriving fine. This is
        the same rule the drag handlers below already follow.
        """
        try:
            from Foundation import NSOperationQueue
            NSOperationQueue.mainQueue().addOperationWithBlock_(fn)
            return True
        except Exception:
            # No PyObjC: fall back to calling inline rather than doing nothing.
            try:
                fn()
                return True
            except Exception:
                return False

    def minimizeWindow(self):
        return self._on_main(lambda: self.window.minimize())

    def toggleFullscreen(self):
        return self._on_main(lambda: self.window.toggle_fullscreen())

    # ---------- window dragging ----------
    # pywebview sets movableByWindowBackground on frameless windows, so a drag
    # anywhere moves the window - including a drag meant to orbit the planet.
    # That is switched off and the title bar drives the move itself.

    def _nswin(self):
        try:
            from AppKit import NSApplication
            for w in NSApplication.sharedApplication().windows():
                if w.title() == WINDOW_TITLE:
                    return w
        except Exception:
            pass
        return None

    def lockWindowDrag(self):
        w = self._nswin()
        if w:
            try:
                from Foundation import NSOperationQueue
                NSOperationQueue.mainQueue().addOperationWithBlock_(
                    lambda: w.setMovableByWindowBackground_(False))
            except Exception:
                pass
        return True

    def beginDrag(self):
        try:
            from AppKit import NSEvent
            w = self._nswin()
            if not w:
                return False
            o, p = w.frame().origin, NSEvent.mouseLocation()
            self._drag = (o.x, o.y, p.x, p.y)
            return True
        except Exception:
            return False

    def dragWindow(self):
        drag = getattr(self, "_drag", None)
        if not drag:
            return False
        try:
            from AppKit import NSEvent, NSMakePoint
            from Foundation import NSOperationQueue
            w = self._nswin()
            if not w:
                return False
            ox, oy, mx, my = drag
            p = NSEvent.mouseLocation()
            point = NSMakePoint(ox + (p.x - mx), oy + (p.y - my))
            # Moving a window off the main thread hangs; the JS bridge calls
            # this from a worker thread, so hand the move to the main queue.
            NSOperationQueue.mainQueue().addOperationWithBlock_(
                lambda: w.setFrameOrigin_(point))
            return True
        except Exception:
            return False

    def endDrag(self):
        self._drag = None
        return True


def _activate_self():
    """Bring the window to the front on launch.

    Launched from the .app bundle the shim spawns a plain Python process, and
    macOS does not necessarily make that process frontmost - the window came
    up behind everything, or minimised, often enough to look like a failed
    launch. Same helper the other glass apps use after a launch.
    """
    try:
        from AppKit import NSApplication
        NSApplication.sharedApplication().activateIgnoringOtherApps_(True)
    except Exception:
        pass


def main():
    api = Api()
    window = webview.create_window(
        WINDOW_TITLE,
        os.path.join(UI_DIR, "index.html"),
        js_api=api,
        width=1240,
        height=820,
        min_size=(940, 640),
        frameless=True,
        easy_drag=False,
        background_color="#060811",
    )
    api.window = window
    # After the window exists but before the run loop settles.
    threading.Timer(0.9, _activate_self).start()
    webview.start()


if __name__ == "__main__":
    main()
