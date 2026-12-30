import { serveTasks } from '../../../../shared/background.ts';
import { scanHtmlFiles, computePreviewFingerprint, findHtmlCandidatesInBrainDir, warmHtmlIndexAsync, verifyFileContentMatches } from './scanner.ts';

export const tasks = {
  scanHtmlFiles,
  computePreviewFingerprint,
  findHtmlCandidatesInBrainDir,
  warmHtmlIndexAsync,
  verifyFileContentMatches,
};
serveTasks(tasks);
