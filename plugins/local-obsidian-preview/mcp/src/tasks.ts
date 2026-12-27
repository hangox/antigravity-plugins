import { serveTasks } from '../../../../shared/background';
import { warmVaultIndexAsync, computeDocumentFingerprint, buildInitialLazyTree, pickDefaultMarkdownFromIndex, findMarkdownCandidatesInRoots, findMarkdownCandidatesInBrainDir, listVaultDirectory, invalidateVaultIndex, searchVaultFiles, verifyFileContentMatches, resolveWikiOrRelativeLink, resolveLinks, readMarkdownFileSafely, openMarkdown } from './vault-scanner';

export const tasks = {
  warmVaultIndexAsync,
  computeDocumentFingerprint,
  buildInitialLazyTree,
  pickDefaultMarkdownFromIndex,
  findMarkdownCandidatesInRoots,
  findMarkdownCandidatesInBrainDir,
  listVaultDirectory,
  invalidateVaultIndex,
  searchVaultFiles,
  verifyFileContentMatches,
  resolveWikiOrRelativeLink,
  resolveLinks,
  readMarkdownFileSafely,
  openMarkdown,
};
serveTasks(tasks);
