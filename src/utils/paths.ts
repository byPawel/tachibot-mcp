/**
 * Centralized cross-platform path resolution.
 * Single source of truth for all tachibot home directory paths.
 *
 * Uses env-paths for platform-native directories:
 * - Linux:   ~/.config/tachibot, ~/.local/share/tachibot, ~/.cache/tachibot
 * - macOS:   ~/Library/Preferences/tachibot, ~/Library/Application Support/tachibot
 * - Windows: %APPDATA%/tachibot, %LOCALAPPDATA%/tachibot
 *
 * XDG env vars (XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME) override on Linux only;
 * env-paths ignores them on macOS and Windows (set TACHI_CONFIG_FILE to move the config file).
 */

import envPaths from 'env-paths';

const paths = envPaths('tachibot', { suffix: '' });

/** User config dir — settings, workflows, profiles */
export function getConfigDir(): string {
  return paths.config;
}

/** User data dir — usage stats, session history */
export function getDataDir(): string {
  return paths.data;
}

/** User cache dir — temporary/disposable data */
export function getCacheDir(): string {
  // TACHI_CACHE_DIR moves the cache (model listings, provider lists, auto probe state) on any
  // platform: a test or a trial run can then leave the real state untouched.
  return process.env.TACHI_CACHE_DIR?.trim() || paths.cache;
}
