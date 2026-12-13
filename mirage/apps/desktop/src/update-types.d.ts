export interface UpdateState {
  latest: string;
  available: boolean;
  notes?: { zh: string[]; en: string[] };
  size?: number;
  bytes?: number;
  ready?: boolean;
  transfer?: 'waiting' | 'downloading' | 'paused' | 'failed';
  active?: boolean;
  queued?: boolean;
  installing?: boolean;
  installFailed?: boolean;
  manual?: boolean;
  remind?: boolean;
  skipped?: boolean;
}
export interface DesktopPrefs {
  autoLaunch: boolean;
  autoTakeoverOnLaunch: boolean;
  systemNotifications: boolean;
  dispatchAPI?: boolean;
  dispatchClaude?: boolean;
  autoCheckUpdates: boolean;
  autoDownload: boolean;
  skippedUpdateVersion?: string;
  startPage?: 'auto' | 'home' | 'ecosystem';
}
