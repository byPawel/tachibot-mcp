/**
 * Test helper: replace the whole config file with `config` (through the locked writer the CLI
 * uses; src has no unlocked whole-object write path).
 */
import { updateUserConfig, type UserConfig } from "../../src/config/user-config.js";

export function saveUserConfig(config: UserConfig, file: string): void {
  updateUserConfig(() => structuredClone(config), file);
}
