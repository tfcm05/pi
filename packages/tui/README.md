# pi-tui

Terminal UI for this fork: differential paint, main-screen + alt-screen, retained-frame cache.

## Renderers

- `TuiMainScreen` — main buffer, keeps terminal scrollback; transcript rows above the viewport can stitch from the previous frame.
- `TuiAltScreen` — alt buffer, app-owned scroll viewport (`ViewportTUI` / `setLayoutRoot`).

Shared surface: `TUI` (children, focus, overlays, input, `requestRender` / `requestFullRender`).

## Dirty model

Component changes call `invalidate()` → `markComponentDirty` → drop retained cache for that node and ancestors. Bare `requestRender()` only schedules a frame; use `requestFullRender()` to skip cache for one paint. `RenderContext` is bound per TUI root (`bindRenderContext`), not a process global.

## Overlays

Visible capturing overlays own keyboard focus (stack-top by `focusOrder`). `showOverlay` / `hide` / `setHidden` push and pop that focus; there is no separate blocked/resume restore state machine.

## Quick start

```ts
import { Text, Editor, ProcessTerminal, TuiMainScreen, matchesKey } from "pi-tui";

const terminal = new ProcessTerminal();
const tui = new TuiMainScreen(terminal);
const editor = new Editor(tui, /* EditorTheme */);
tui.addChild(new Text("hello"));
tui.addChild(editor);
tui.setFocus(editor);
tui.addInputListener((data) => {
  if (matchesKey(data, "ctrl+c")) {
    tui.stop();
    process.exit(0);
  }
});
tui.start();
```

## Components (non-exhaustive)

`Text` (`overflow: wrap | clip`), `Markdown`, `Image`, `Box`, `Container` / `TranscriptContainer`, `Input`, `Editor`, `SelectList`, `SettingsList`, `Loader`, `Spacer`, `VStack` / `HStack` / `ScrollView`, overlays via `showOverlay`.

## Notes for this fork

- No vitest/biome in-repo; `pnpm check` is `tsc --noEmit`.
- Upstream examples and TruncatedText were folded or removed.
