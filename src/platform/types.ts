/**
 * What Many Hats needs to know about processes and logins from the operating system: macOS
 * (platform/darwin.ts) and Linux (platform/linux.ts). The Trash is apart (infra/linuxTrash.ts,
 * cli/trash.ts, ui/host.ts), and so is where each editor keeps its settings (uninstall/editors.ts).
 */

/** What decides a Claude process's account. Never a token: only whether one is there. */
export interface ProcessEnv {
  /** Its CLAUDE_CONFIG_DIR; undefined: the default ~/.claude. */
  configDir: string | undefined;
  /** Started through the Many Hats launcher. */
  viaLauncher: boolean;
  /** One of Many Hats' own background runs (usage refresh, copy, sign-out): never a tab. */
  background: boolean;
  /**
   * A session Claude Code talks to over stdio (--input-format stream-json) that isn't one of its
   * config probes (CLAUDE_CODE_CONFIG_PROBE): a tab's process. Its other runs, such as the
   * folder-trust check and the config probe it starts alongside a new tab, aren't.
   */
  tab: boolean;
  /**
   * Started with CLAUDE_CODE_OAUTH_TOKEN (the Claude desktop app does this): it runs on that
   * token's account whatever CLAUDE_CONFIG_DIR says.
   */
  tokenAuth: boolean;
  /** The account id given with the token (CLAUDE_CODE_ACCOUNT_UUID), lowercase. */
  tokenAccountUuid: string | undefined;
}

export interface Platform {
  readonly name: string;
  readonly supported: boolean;
  /** Pids of the claude processes a process started: by default this window's extension host. */
  claudeChildren(parentPid: number): Promise<number[]>;
  /** A process's account-relevant environment. A process's environment can't change, so it's read once per pid. */
  processEnv(pid: number): Promise<ProcessEnv | undefined>;
  forgetEnv(pid: number): void;
  pruneEnvCache(alive: ReadonlySet<number>): void;
  /**
   * When a process started, as the system prints it, or undefined when there's no such process.
   * With its pid, it tells a process apart from a later one given the same pid.
   */
  processStart(pid: number): Promise<string | undefined>;
  /** How many Claude processes, in any window or terminal, run on this config folder. */
  processesUsing(configDir: string): Promise<number>;
  /** Delete a config folder's stored login (the Keychain entry on macOS, .credentials.json on Linux): a backstop after `claude auth logout`. */
  deleteStoredLogin(configDir: string): Promise<void>;
}
