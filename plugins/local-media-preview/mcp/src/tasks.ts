import { serveTasks } from '../../../../shared/background.ts';
import { resolveMediaCandidates, listSiblingMediaFiles, warmMediaIndexAsync } from './media-http.ts';

export const tasks = {
  resolveMediaCandidates,
  listSiblingMediaFiles,
  warmMediaIndexAsync,
};
serveTasks(tasks);
