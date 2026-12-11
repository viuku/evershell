// 完整备份（docs/specs/backup.md）：收集导出数据、导回的合并方案、写回各存储。界面从这里拿；
// 界面文案在同目录的 text.ts。

export { BACKUP_EXT, BACKUP_FORMAT, MAX_BACKUP_BYTES, MIN_PASSPHRASE_CHARS, backupFileName, charCount, normalizePassphrase, passphraseIssue } from './format';
export type { BackupData, PassphraseIssue } from './format';
export {
  APPEARANCE_MODE_KEY,
  HOSTS_READ_ONLY_BACKUP,
  KEYS_READ_ONLY_BACKUP,
  TERMINAL_APPEARANCE_KEY,
  TERMINAL_BG_IMAGE_KEY,
  backupReadOnlyReason,
  collectBackup,
  readBackupSources,
} from './collect';
export type { BackupSources, ExportCounts } from './collect';
export { mergeGroups, mergeHistory, mergeRecents, planRestore, secretIdsToCheck } from './merge';
export type { LocalState, RestoreChanges, RestoreConflict, RestoreKind, RestorePlan, RestoreResult, RestoreRow, RestoreSummary } from './merge';
export { applyRestore } from './apply';
export { isRecordId, isSecretEntryId, parseBackupData } from './parse';
export { countKnownHosts, mergeKnownHosts } from './known-hosts';
