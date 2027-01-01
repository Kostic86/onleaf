// The API that the desktop shell exposes to pages (desktop/preload/preload.js).

export type RecentFolder = { path: string; name: string; exists: boolean };

export type TexStatus = {
  latexmk: string | null;
  synctex: string | null;
  customBinDir: string;
  searched: string[];
};

export type OverleafAnswer<T> = { value?: T; error?: string };

/** The server the user connected the app to; null: none yet. */
export type OverleafServer = {
  origin: string;
  host: string;
  sync: "ok" | "missing";
};

export type OverleafStatus = {
  server: OverleafServer | null;
  signedIn: boolean;
  language: "en" | "de";
};

export type OverleafProject = {
  id: string;
  name: string;
  lastUpdated: string | null;
};

/** null: the folder does not belong to an Overleaf project */
export type OverleafFolderState =
  | "syncing"
  | "synced"
  | "offline"
  | "attention"
  | "auth"
  | "error"
  | "paused"
  | null;

/** Which editor the window shows: the local one or the server's own. */
export type OverleafMode = {
  mode: "live" | "local" | "switching";
  /** where a switch leads to */
  to: "live" | "local";
  canGoLive: boolean;
  wantsOffline: boolean;
  projectName: string;
};

export type DesktopBridge = {
  aiToggle: () => Promise<void>;
  overleafStatus: () => Promise<OverleafAnswer<OverleafStatus>>;
  overleafSetServer: (address: string) => Promise<OverleafAnswer<void>>;
  overleafForgetServer: () => Promise<OverleafAnswer<void>>;
  overleafSignIn: () => Promise<OverleafAnswer<void>>;
  overleafSignOut: () => Promise<OverleafAnswer<void>>;
  overleafProjects: () => Promise<OverleafAnswer<OverleafProject[]>>;
  overleafOpen: (projectId: string) => Promise<OverleafAnswer<boolean>>;
  overleafSync: () => Promise<OverleafAnswer<boolean>>;
  overleafSetPaused: (paused: boolean) => Promise<OverleafAnswer<void>>;
  overleafFolderState: () => Promise<OverleafAnswer<OverleafFolderState>>;
  overleafMode: () => Promise<OverleafAnswer<OverleafMode>>;
  overleafSetOffline: (offline: boolean) => Promise<OverleafAnswer<void>>;
  openFolderDialog: () => Promise<boolean>;
  openFolder: (folderPath: string) => Promise<boolean>;
  getRecentFolders: () => Promise<RecentFolder[]>;
  removeRecentFolder: (folderPath: string) => Promise<void>;
  revealInFinder: (relPath: string) => Promise<void>;
  openInDefaultApp: (relPath: string) => Promise<void>;
  getTexStatus: () => Promise<TexStatus>;
  chooseTexDirectory: () => Promise<TexStatus>;
  resetTexDirectory: () => Promise<TexStatus>;
  getAppInfo: () => Promise<{
    name: string;
    version: string;
    platform: string;
  }>;
  /** Commands from the app's menus, plus "overleaf-state" (folder state) and
   * "overleaf-mode" (as overleafMode()); returns a function that
   * unsubscribes. */
  onCommand: (
    handler: (command: string, payload?: unknown) => void,
  ) => () => void;
};

export function getBridge(): DesktopBridge | undefined {
  return (window as unknown as { localleafBridge?: DesktopBridge })
    .localleafBridge;
}

export function isMac(): boolean {
  return /Mac/i.test(navigator.platform);
}
