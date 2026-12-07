/**
 * Auto-commit the notes an import changed to the finance vault's git repo.
 *
 * Off unless config/settings.json sets "autoCommit": true. A finance folder can
 * sit inside a vault repo that something else pushes (the Obsidian Git plugin,
 * for one), so being inside a repo is never enough on its own.
 *
 * Only the folders the writer touches (monthly/, accounts/) are committed, so
 * hand edits elsewhere in the vault stay uncommitted for you to review. If the
 * vault is not a git repo, or git is not installed, this does nothing.
 * It never pushes: the commit stays on this machine.
 */

import { execFileSync } from 'child_process';
import { VAULT_FINANCE_DIR, AUTO_COMMIT } from './writer.js';

const PATHS = ['monthly', 'accounts'];

function git(...args) {
  return execFileSync('git', ['-C', VAULT_FINANCE_DIR, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isRepo() {
  try {
    return git('rev-parse', '--is-inside-work-tree').trim() === 'true';
  } catch {
    return false;
  }
}

/** Paths under monthly/ and accounts/ that differ from the last commit. */
function changedPaths() {
  return git('status', '--porcelain', '--untracked-files=all', '--', ...PATHS)
    .split('\n')
    .filter(Boolean);
}

/**
 * Call before an import. Returns a handle to pass to commitVault, or null
 * when auto-commit is off or the vault is not under git.
 */
export function prepareVaultCommit() {
  if (!AUTO_COMMIT) return null;
  if (!isRepo()) {
    console.log('📝 Vault: autoCommit is on, but the finance folder is not a git repo — no commit will be made.');
    return null;
  }
  return { dirtyBefore: changedPaths().length };
}

/**
 * Commit whatever the import changed in monthly/ and accounts/.
 * Never throws: a failed commit is reported, not fatal to the import.
 */
export function commitVault(handle, message) {
  if (!handle) return;
  try {
    if (changedPaths().length === 0) {
      console.log('📝 Vault: nothing changed, no commit made.');
      return;
    }
    git('add', '-A', '--', ...PATHS);
    git('commit', '-q', '-m', message, '--', ...PATHS);
    const sha = git('rev-parse', '--short', 'HEAD').trim();
    console.log(`📝 Vault: committed ${sha} "${message}"`);
    if (handle.dirtyBefore > 0) {
      console.log(`   Note: ${handle.dirtyBefore} uncommitted change(s) already in monthly/ or accounts/ were included.`);
    }
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim().split('\n')[0];
    console.error(`⚠️  Vault: auto-commit failed — ${detail}`);
    console.error('   Your notes were written; commit them by hand if you want a snapshot.');
  }
}
