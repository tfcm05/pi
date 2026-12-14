# pi-tui

本 fork 的终端 UI：差分绘制、主屏与 alt 屏、保留帧缓存。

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

## 渲染器

- `TuiMainScreen` — 主缓冲区，保留终端 scrollback。
- `TuiAltScreen` — alt 缓冲区，滚动视口由应用持有（`ViewportTUI` / `setLayoutRoot`）。

共有接口面 `TUI`：children、focus、overlay、输入、`requestRender` / `requestFullRender`。

## 语义

- 脏标记：组件 `invalidate()` → `markComponentDirty` → 丢弃该节点及祖先的保留缓存。`requestRender()` 只安排一帧，跳过缓存用 `requestFullRender()`。
- 焦点：可见且接收输入的 overlay 持有键盘焦点（`focusOrder` 栈顶优先）；`showOverlay` / `hide` / `setHidden` 压栈出栈。
- `RenderContext` 按 TUI 根绑定（`bindRenderContext`），不是进程级全局。

## 组件（不完全列举）

`Text`（`overflow: wrap | clip`）、`Markdown`、`Image`、`Box`、`Container` / `TranscriptContainer`、`Input`、`Editor`、`SelectList`、`SettingsList`、`Loader`、`Spacer`、`VStack` / `HStack` / `ScrollView`，以及通过 `showOverlay` 显示的 overlay。

## 本 fork 的说明

- 上游 examples 与 TruncatedText 已合并或删除。
- 流式 Markdown 由 Marked 整篇分块，复用未变的行内解析前缀和同宽、同样式的换行结果（`src/components/text/markdown-block-cache.ts`、`markdown.ts`）。
- 带第三方来源的文件在文件头保留各自的 MIT 声明：`src/terminal/stdin-buffer.ts`（OpenTUI）、`src/input/keys.ts`（OpenTUI）、`src/text/width.ts`（string-width）、`src/render/oklab.ts`（Björn Ottosson）。
