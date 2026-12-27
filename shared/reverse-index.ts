interface FileKey {
  nameLower: string;
  stemLower: string;
  isMarkdown: boolean;
}

/** 对每个索引数组仅按需构建一次。旧数组被淘汰后，对应的桶也可回收。 */
const byList = new WeakMap<FileKey[], Map<string, FileKey[]>>();

export function lookupByName<T extends FileKey>(list: T[], key: string): readonly T[] {
  let index = byList.get(list);
  if (!index) {
    index = new Map();
    const add = (name: string, item: T) => {
      const bucket = index!.get(name);
      if (bucket) bucket.push(item);
      else index!.set(name, [item]);
    };
    for (const item of list) {
      add(item.nameLower, item);
      if (item.isMarkdown && item.nameLower !== item.stemLower) add(item.stemLower, item);
    }
    byList.set(list, index);
  }
  return (index.get(key) ?? []) as T[];
}
