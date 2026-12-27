// The central typed command registry (F11).
//
// Every user-invokable action is described once — id, title, keywords,
// category, default shortcut, availability, and execution — and consumed by
// the command palette, the global shortcut dispatcher, and the shortcut
// editor. Commands must NOT be defined ad hoc in components.

import { fuzzyScore } from "./fuzzy";
import { effectiveBindings } from "./shortcuts";

export type CommandCategory =
  | "File"
  | "Project"
  | "Edit"
  | "View"
  | "Data"
  | "Annotate"
  | "Export"
  | "Tabs"
  | "Navigate"
  | "Help";

export interface AppCommand {
  /** Stable id (never rename: shortcut overrides are keyed by it). */
  id: string;
  title: string;
  /** Extra search terms beyond the title. */
  keywords?: string[];
  category: CommandCategory;
  /** Normalized default binding ("mod+shift+s"), if any. */
  defaultShortcut?: string;
  /**
   * Fixed alias chords that also trigger the command (e.g. the cell editor
   * answers to both F2 and mod+enter). Not rebindable and never shown in the
   * shortcut editor; a user override of the PRIMARY binding on another
   * command takes precedence over an alias.
   */
  extraShortcuts?: string[];
  /**
   * Why the command is currently unavailable, or null when it can run.
   * Unavailable commands stay visible in the palette with this explanation.
   */
  unavailableReason?: () => string | null;
  run: () => void;
  /**
   * When set, the palette collects a free-text argument (showing this
   * placeholder) and calls `runWith` instead of `run`. `runWith` returns an
   * error message to display, or null on success.
   */
  argPlaceholder?: string;
  runWith?: (arg: string) => string | null;
  /** Allow the shortcut to fire while focus is in an input/textarea. */
  allowInEditable?: boolean;
  /**
   * Exclude from palette search results (shortcut-only aliases). The command
   * still dispatches from its binding and stays listed in the shortcut
   * editor, so the alias remains rebindable.
   */
  hidden?: boolean;
}

/** A palette entry scored against the current query. */
export interface RankedCommand {
  command: AppCommand;
  score: number;
  unavailable: string | null;
}

/**
 * Registry of static commands plus dynamic providers (recent files, open
 * tabs) whose entries are regenerated each time the palette opens.
 */
export class CommandRegistry {
  private commands = new Map<string, AppCommand>();
  private providers: Array<() => AppCommand[]> = [];
  private shortcuts?: {
    overrides: Record<string, string | null> | undefined;
    byId: ReadonlyMap<string, string>;
    byKey: ReadonlyMap<string, AppCommand>;
  };

  register(commands: AppCommand[]): void {
    this.shortcuts = undefined;
    for (const command of commands) {
      if (this.commands.has(command.id)) {
        throw new Error(`duplicate command id: ${command.id}`);
      }
      this.commands.set(command.id, command);
    }
  }

  /** Register a generator of transient commands (tabs, recents). */
  addProvider(provider: () => AppCommand[]): void {
    this.providers.push(provider);
  }

  byId(id: string): AppCommand | undefined {
    return this.commands.get(id);
  }

  /** Static commands only — the set shortcuts can bind to. */
  staticCommands(): AppCommand[] {
    return [...this.commands.values()];
  }

  /** Static + dynamic commands, for the palette. */
  allCommands(): AppCommand[] {
    const dynamic = this.providers.flatMap((provider) => provider());
    return [...this.commands.values(), ...dynamic];
  }

  /** Default bindings keyed by command id. */
  defaultBindings(): Map<string, string> {
    const out = new Map<string, string>();
    for (const command of this.commands.values()) {
      if (command.defaultShortcut) out.set(command.id, command.defaultShortcut);
    }
    return out;
  }

  /** Menus, the command palette and the keyboard all use the same lookup.
   * Settings edits replace the overrides object, so typing needs no rebuild. */
  bindings(overrides: Record<string, string | null> | undefined) {
    if (this.shortcuts && this.shortcuts.overrides === overrides) return this.shortcuts;
    const byId = effectiveBindings(this.defaultBindings(), overrides, this.commands);
    const byKey = new Map<string, AppCommand>();
    for (const [id, key] of byId) {
      if (!byKey.has(key)) byKey.set(key, this.commands.get(id)!);
    }
    for (const command of this.commands.values()) {
      for (const key of command.extraShortcuts ?? []) {
        if (!byKey.has(key)) byKey.set(key, command);
      }
    }
    this.shortcuts = { overrides, byId, byKey };
    return this.shortcuts;
  }

  /**
   * Rank commands for a palette query. Empty query lists everything in
   * registration order; otherwise fuzzy-scored best-first. Unavailable
   * commands are included (annotated) so users learn why, but rank below
   * available ones at equal score.
   */
  search(query: string): RankedCommand[] {
    const ranked: RankedCommand[] = [];
    for (const command of this.allCommands()) {
      if (command.hidden) continue; // shortcut-only aliases
      const score = query === "" ? 0 : fuzzyScore(query, command.title, command.keywords);
      if (score === null) continue;
      ranked.push({
        command,
        score,
        unavailable: command.unavailableReason?.() ?? null,
      });
    }
    if (query !== "") {
      ranked.sort((a, b) => {
        if (a.score !== b.score) return b.score - a.score;
        if (!a.unavailable !== !b.unavailable) return a.unavailable ? 1 : -1;
        return a.command.title.localeCompare(b.command.title);
      });
    }
    return ranked;
  }
}

/** The app-wide registry instance (populated in commandDefs.ts). */
export const registry = new CommandRegistry();
