/** Run a task behind a spinner while the rest of the manager waits for it. */
import { type ExtensionCommandContext, type ExtensionContext } from "../../../core/extensions/index.ts";
import { DynamicBorder } from "../../../modes/interactive/components/chrome/dynamic-border.ts";
import { type KeybindingsManager } from "../../../settings/keybindings.ts";
import { type Theme } from "../../../ui-kit/theme/theme.ts";
import { CancellableLoader, Container, Loader, Text, type TUI } from "pi-tui";
import { activeKeyHint } from "../utils/key-hints.ts";
import { hasCustomUI } from "../utils/mode.ts";

type AnyContext = ExtensionCommandContext | ExtensionContext;

const TASK_ABORTED = Symbol("task-aborted");
const TASK_FAILED = Symbol("task-failed");

interface TaskControls {
  signal: AbortSignal;
  setMessage: (message: string) => void;
}

interface TaskOptions {
  title: string;
  message: string;
  /** Show the cancel hint and honor escape. */
  cancellable?: boolean;
}

type TaskResult<T> = { type: "ok"; value: T } | typeof TASK_ABORTED | typeof TASK_FAILED;

function runWithoutLoader<T>(task: (controls: TaskControls) => Promise<T>): Promise<T> {
  return Promise.resolve().then(() => task({ signal: new AbortController().signal, setMessage: () => {} }));
}

function createLoader(
  tui: TUI,
  theme: Theme,
  keybindings: KeybindingsManager,
  options: TaskOptions,
  onAbort: () => void
): { container: Container; loader: Loader; signal: AbortSignal } {
  const container = new Container();
  const borderColor = (text: string) => theme.fg("accent", text);
  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  const cancellable = options.cancellable ?? true;
  const loader = cancellable
    ? new CancellableLoader(tui, accent, muted, options.message)
    : new Loader(tui, accent, muted, options.message);

  container.addChild(new DynamicBorder(borderColor));
  container.addChild(new Text(theme.fg("accent", theme.bold(options.title)), 1, 0));
  container.addChild(loader);
  if (cancellable) {
    (loader as CancellableLoader).onAbort = onAbort;
    container.addChild(
      new Text(theme.fg("dim", activeKeyHint(keybindings, "tui.select.cancel", "cancel")), 1, 0)
    );
  }
  container.addChild(new DynamicBorder(borderColor));

  const signal = loader instanceof CancellableLoader ? loader.signal : new AbortController().signal;
  return { container, loader, signal };
}

/**
 * Resolves with the task value, or `undefined` when the user cancels.
 * Rethrows task errors on the caller's stack.
 */
export async function runTaskWithLoader<T>(
  ctx: AnyContext,
  options: TaskOptions,
  task: (controls: TaskControls) => Promise<T>
): Promise<T | undefined> {
  if (!hasCustomUI(ctx)) return runWithoutLoader(task);

  let taskError: unknown;
  let started: Promise<T> | undefined;

  const result = await ctx.ui.custom<TaskResult<T> | undefined>(
    (tui, theme, keybindings, done) => {
      let finished = false;
      const finish = (value: TaskResult<T> | undefined): void => {
        if (finished) return;
        finished = true;
        done(value);
      };

      const { container, loader, signal } = createLoader(tui, theme, keybindings, options, () =>
        finish(TASK_ABORTED)
      );

      started = Promise.resolve().then(() =>
        task({
          signal,
          setMessage: (message) => {
            if (finished || signal.aborted) return;
            loader.setMessage(message);
            tui.requestRender();
          },
        })
      );
      void started
        .then((value) => finish({ type: "ok", value }))
        .catch((error) => {
          if (signal.aborted) {
            finish(TASK_ABORTED);
            return;
          }
          taskError = error;
          finish(TASK_FAILED);
        });

      const dispose = (): void => {
        if (loader instanceof CancellableLoader) loader.dispose();
        else loader.stop();
      };

      return {
        render: (width: number) => container.render(width),
        invalidate: () => container.invalidate(),
        handleInput: (data: string) => {
          if (loader instanceof CancellableLoader) {
            loader.handleInput(data);
            tui.requestRender();
          }
        },
        dispose,
      };
    }
  );

  if (result === undefined) return started;
  if (result === TASK_ABORTED) return undefined;
  if (result === TASK_FAILED) throw taskError;
  return result.value;
}
