import { type ExtensionCommandContext } from "../../../core/extensions/index.ts";

export interface CommandDefinition {
  readonly id: string;
  readonly description: string;
  readonly aliases?: readonly string[];
  /**
   * Run one subcommand. Commands that read the terminal fall back to a printed
   * list when `ctx.hasUI` is false, so a single implementation covers both modes.
   */
  run(tokens: string[], ctx: ExtensionCommandContext): Promise<void> | void;
}
