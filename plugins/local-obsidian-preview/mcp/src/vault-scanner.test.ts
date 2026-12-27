/**
 * vault-scanner.ts 单元测试
 * 覆盖 Obsidian Vault 识别、相对/中文路径图片解析、[[WikiLink]] 别名与锚点、
 * ../ 越界安全拦截、buildObsidianUri 及多级中文知识库目录扫描测试。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildInitialLazyTree,
  buildMarkdownDocRecord,
  buildObsidianUri,
  classifyFileKind,
  computeDocumentFingerprint,
  detectVaultRoot,
  extractDocumentTitle,
  findMarkdownCandidatesInRoots,
  flattenMarkdownPaths,
  invalidateVaultIndex,
  isOverlyBroadMountRoot,
  isPathAllowed,
  isPathInsideRoot,
  listVaultDirectory,
  parseRawLinkSyntax,
  pickDefaultMarkdownFile,
  resolveInputPath,
  resolveWikiOrRelativeLink,
  scanVaultTree,
  searchVaultFiles,
  verifyFileContentMatches,
  warmVaultIndexAsync,
} from './vault-scanner';

const SAMPLE_ROOT = mkdtempSync(join(tmpdir(), 'ob-sample-vault-'));
const SAMPLE_VAULT_ROOT = join(SAMPLE_ROOT, '示例知识库');
const SAMPLE_SERIES_DIR = join(SAMPLE_VAULT_ROOT, '09-知识笔记/调研/全集深度拆解');
const SAMPLE_DOC = join(SAMPLE_SERIES_DIR, '00-全集台账与实战学习总纲.md');
const SAMPLE_IMG_REL = './00-全集台账与实战学习总纲-assets/01-主页首屏快照.jpg';

let tempRoot = '';
let tempVault = '';
let outsideDir = '';
let outsideSecret = '';

function setupSampleVaultFixture(): void {
  mkdirSync(join(SAMPLE_VAULT_ROOT, '.obsidian'), { recursive: true });
  mkdirSync(join(SAMPLE_VAULT_ROOT, '04-公共规范'), { recursive: true });
  mkdirSync(join(SAMPLE_SERIES_DIR, '00-全集台账与实战学习总纲-assets'), { recursive: true });
  writeFileSync(join(SAMPLE_VAULT_ROOT, '04-公共规范/基线说明.md'), '# 基线说明\n\n通用规范内容。\n', 'utf-8');
  writeFileSync(
    SAMPLE_DOC,
    '# 全集台账与实战学习总纲\n\n![首屏快照](' + SAMPLE_IMG_REL + ')\n\n[基线说明](../../../04-公共规范/基线说明.md)\n',
    'utf-8'
  );
  // 补齐 31 篇样本笔记以验证目录树扫描与懒加载性能
  for (let i = 1; i <= 31; i += 1) {
    writeFileSync(
      join(SAMPLE_SERIES_DIR, `${String(i).padStart(2, '0')}-样本笔记.md`),
      `# 样本笔记 ${i}\n\n正文内容。\n`,
      'utf-8'
    );
  }
  const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12800, 0x20)]);
  writeFileSync(join(SAMPLE_SERIES_DIR, SAMPLE_IMG_REL), fakeJpeg);
}

beforeAll(() => {
  setupSampleVaultFixture();
  tempRoot = mkdtempSync(join(tmpdir(), 'lmp-vault-test-'));
  tempVault = join(tempRoot, '测试知识库');
  outsideDir = join(tempRoot, '越界目录');

  mkdirSync(join(tempVault, '.obsidian'), { recursive: true });
  mkdirSync(join(tempVault, '.git'), { recursive: true });
  mkdirSync(join(tempVault, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(tempVault, '__pycache__'), { recursive: true });
  mkdirSync(join(tempVault, '笔记目录', '中文笔记-assets'), { recursive: true });
  mkdirSync(join(tempVault, '空目录'), { recursive: true });
  mkdirSync(join(tempVault, '另一目录'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(tempVault, 'README.md'), '# 欢迎来到测试库\n', 'utf-8');
  writeFileSync(join(tempVault, '.DS_Store'), 'junk', 'utf-8');
  writeFileSync(join(tempVault, 'node_modules', 'pkg', 'README.md'), '# ignore\n', 'utf-8');
  writeFileSync(join(tempVault, '.obsidian', 'note.md'), '# ignore\n', 'utf-8');

  writeFileSync(
    join(tempVault, '笔记目录', '中文笔记.md'),
    '---\ntitle: 中文测试标题\ntags:\n  - 测试\n---\n\n# 不会覆盖 frontmatter\n\n## 第一节\n内容\n',
    'utf-8'
  );
  writeFileSync(
    join(tempVault, '笔记目录', '中文笔记-assets', '截图示例.png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  writeFileSync(join(tempVault, '另一目录', '目标文档.md'), '# 目标文档\n\n## 关键章节\n正文\n', 'utf-8');

  outsideSecret = join(outsideDir, '外部机密.md');
  writeFileSync(outsideSecret, '# 绝不能越界读取\n', 'utf-8');

  try {
    symlinkSync(outsideSecret, join(tempVault, '越界软链.md'));
  } catch {
    // 某些环境不允许软链时跳过
  }
});

afterAll(() => {
  invalidateVaultIndex();
  if (SAMPLE_ROOT && existsSync(SAMPLE_ROOT)) {
    rmSync(SAMPLE_ROOT, { recursive: true, force: true });
  }
  if (tempRoot && existsSync(tempRoot)) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('vault-scanner 安全边界与路径规范化', () => {
  test('isPathAllowed 阻止敏感目录与空字节路径', () => {
    expect(isPathAllowed(join(homedir(), '.ssh', 'id_rsa'))).toBe(false);
    expect(isPathAllowed(join(homedir(), '.aws', 'credentials'))).toBe(false);
    expect(isPathAllowed('/etc/shadow')).toBe(false);
    expect(isPathAllowed('/tmp/safe\0bad.md')).toBe(false);
    expect(isPathAllowed(join(tempVault, 'README.md'))).toBe(true);
  });

  test('isPathInsideRoot 精确拦截父级逃逸', () => {
    expect(isPathInsideRoot(join(tempVault, '笔记目录', '中文笔记.md'), tempVault)).toBe(true);
    expect(isPathInsideRoot(outsideSecret, tempVault)).toBe(false);
    expect(isPathInsideRoot(join(tempVault, '..', '越界目录', '外部机密.md'), tempVault)).toBe(false);
  });

  test('isOverlyBroadMountRoot 拒绝系统根与桌面顶层目录', () => {
    expect(isOverlyBroadMountRoot('/')).toBe(true);
    expect(isOverlyBroadMountRoot(homedir())).toBe(true);
    expect(isOverlyBroadMountRoot(join(homedir(), 'Desktop'))).toBe(true);
    expect(isOverlyBroadMountRoot(tempVault)).toBe(false);
  });

  test('resolveInputPath 支持普通路径、file:// 与 antigravity-file:// URI', () => {
    const filePath = join(tempVault, '笔记目录', '中文笔记.md');
    expect(resolveInputPath(filePath)).toBe(filePath);
    const fileUri = new URL(`file://${encodeURI(filePath)}`).toString();
    expect(resolveInputPath(fileUri)).toBe(filePath);
    const agyUri = `antigravity-file://12345678-1234-1234-1234-1234567890ab${encodeURI(filePath)}`;
    expect(resolveInputPath(agyUri)).toBe(filePath);
    expect(resolveInputPath('relative/path.md')).toBeNull();
    expect(resolveInputPath('')).toBeNull();
  });
});

describe('vault-scanner Vault 识别、目录树与 URI', () => {
  test('向上识别 .obsidian 目录', () => {
    const note = join(tempVault, '笔记目录', '中文笔记.md');
    const detected = detectVaultRoot(note);
    expect(detected.hasObsidianConfig).toBe(true);
    expect(detected.vaultRoot).toBe(tempVault);
    expect(detected.vaultName).toBe('测试知识库');
  });

  test('无 .obsidian 时回退到已知根目录或父目录', () => {
    const plainDir = join(tempRoot, '普通目录', '子目录');
    mkdirSync(plainDir, { recursive: true });
    const plainNote = join(plainDir, '普通笔记.md');
    writeFileSync(plainNote, '# 普通笔记\n', 'utf-8');

    const withKnown = detectVaultRoot(plainNote, [join(tempRoot, '普通目录')]);
    expect(withKnown.hasObsidianConfig).toBe(false);
    expect(withKnown.vaultRoot).toBe(join(tempRoot, '普通目录'));

    const fallback = detectVaultRoot(plainNote, []);
    expect(fallback.hasObsidianConfig).toBe(false);
    expect(fallback.vaultRoot).toBe(plainDir);
  });

  test('scanVaultTree 排除噪声目录/空目录且文件夹在前排序', () => {
    const tree = scanVaultTree(tempVault);
    const names = tree.map((n) => n.name);
    expect(names).not.toContain('.git');
    expect(names).not.toContain('.obsidian');
    expect(names).not.toContain('node_modules');
    expect(names).not.toContain('__pycache__');
    expect(names).not.toContain('.DS_Store');
    expect(names).not.toContain('空目录');

    // 目录排在文件之前
    const firstFileIdx = tree.findIndex((n) => !n.isDir);
    const lastDirIdx = tree.reduce((acc, n, i) => (n.isDir ? i : acc), -1);
    expect(lastDirIdx).toBeLessThan(firstFileIdx);
    expect(pickDefaultMarkdownFile(tree, [])).toBe(join(tempVault, 'README.md'));
  });

  test('buildObsidianUri 正确编码中文 Vault 名与相对路径', () => {
    const note = join(tempVault, '笔记目录', '中文笔记.md');
    const uri = buildObsidianUri(tempVault, note);
    expect(uri.startsWith('obsidian://open?vault=')).toBe(true);
    expect(uri).toContain(`vault=${encodeURIComponent('测试知识库')}`);
    expect(uri).toContain(`file=${encodeURIComponent('笔记目录/中文笔记.md')}`);
  });

  test('extractDocumentTitle 与 fingerprint 计算准确', () => {
    const note = join(tempVault, '笔记目录', '中文笔记.md');
    expect(extractDocumentTitle(note)).toBe('中文测试标题');
    const fp = computeDocumentFingerprint(note);
    expect(fp.exists).toBe(true);
    expect(fp.size).toBeGreaterThan(0);
    expect(computeDocumentFingerprint(note)).toBe(fp);
    expect(fp.fingerprint).toContain(`:${fp.size}:`);

    const content = readFileSync(note);
    const sha256 = createHash('sha256').update(content).digest('hex');
    expect(verifyFileContentMatches(note, content.byteLength, sha256)).toBe(true);
    expect(verifyFileContentMatches(note, content.byteLength + 1, sha256)).toBe(false);

    const record = buildMarkdownDocRecord(note, tempVault);
    expect(record?.relPath).toBe('笔记目录/中文笔记.md');
    expect(record?.title).toBe('中文测试标题');
  });
});

describe('vault-scanner WikiLink、相对图片解析与越界拦截', () => {
  test('parseRawLinkSyntax 正确拆解别名与锚点', () => {
    expect(parseRawLinkSyntax('[[目标文档#关键章节|自定义别名]]')).toEqual({
      target: '目标文档',
      heading: '关键章节',
      alias: '自定义别名',
      isWikiLink: true,
    });
    expect(parseRawLinkSyntax('![[截图示例.png|480]]')).toEqual({
      target: '截图示例.png',
      heading: undefined,
      alias: '480',
      isWikiLink: true,
    });
  });

  test('resolveWikiOrRelativeLink 支持 WikiLink、别名、锚点与中文图片', () => {
    const source = join(tempVault, '笔记目录', '中文笔记.md');

    const byWiki = resolveWikiOrRelativeLink({
      link: '[[目标文档#关键章节|去看目标]]',
      sourceFilePath: source,
      vaultRoot: tempVault,
    });
    expect(byWiki.found).toBe(true);
    expect(byWiki.isMarkdown).toBe(true);
    expect(byWiki.relPath).toBe('另一目录/目标文档.md');
    expect(byWiki.heading).toBe('关键章节');

    const byHeadingOnly = resolveWikiOrRelativeLink({
      link: '[[#第一节]]',
      sourceFilePath: source,
      vaultRoot: tempVault,
    });
    expect(byHeadingOnly.found).toBe(true);
    expect(byHeadingOnly.targetPath).toBe(source);
    expect(byHeadingOnly.heading).toBe('第一节');

    const byRelImg = resolveWikiOrRelativeLink({
      link: './中文笔记-assets/截图示例.png',
      sourceFilePath: source,
      vaultRoot: tempVault,
      buildAssetUrl: (abs) => `http://127.0.0.1:9999/asset?p=${encodeURIComponent(abs)}`,
    });
    expect(byRelImg.found).toBe(true);
    expect(byRelImg.isAsset).toBe(true);
    expect(byRelImg.relPath).toBe('笔记目录/中文笔记-assets/截图示例.png');
    expect(byRelImg.assetUrl).toContain('http://127.0.0.1:9999/asset?p=');

    const byShortImg = resolveWikiOrRelativeLink({
      link: '![[截图示例.png|480]]',
      sourceFilePath: source,
      vaultRoot: tempVault,
    });
    expect(byShortImg.found).toBe(true);
    expect(byShortImg.isAsset).toBe(true);
  });

  test('resolveWikiOrRelativeLink 严格拦截 ../ 越界与越界软链', () => {
    const source = join(tempVault, '笔记目录', '中文笔记.md');

    const escapeRel = resolveWikiOrRelativeLink({
      link: '../../越界目录/外部机密.md',
      sourceFilePath: source,
      vaultRoot: tempVault,
    });
    expect(escapeRel.found).toBe(false);

    const escapeAbs = resolveWikiOrRelativeLink({
      link: outsideSecret,
      sourceFilePath: source,
      vaultRoot: tempVault,
    });
    expect(escapeAbs.found).toBe(false);

    const escapeSymlink = resolveWikiOrRelativeLink({
      link: '../越界软链.md',
      sourceFilePath: source,
      vaultRoot: tempVault,
    });
    expect(escapeSymlink.found).toBe(false);

    const escapeExternal = resolveWikiOrRelativeLink({
      link: 'https://example.com/a.md',
      sourceFilePath: source,
      vaultRoot: tempVault,
    });
    expect(escapeExternal.found).toBe(false);
  });

  test('findMarkdownCandidatesInRoots 按精确文件名和字节数命中', () => {
    const target = join(tempVault, '笔记目录', '中文笔记.md');
    const size = readFileSync(target).byteLength;
    const hits = findMarkdownCandidatesInRoots([tempVault], '中文笔记.md', size);
    expect(hits).toContain(target);
    expect(findMarkdownCandidatesInRoots([tempVault], '中文笔记.md', size + 99)).toEqual([]);
  });
});

describe('vault-scanner 模拟样本：多级中文知识库总纲', () => {
  test('正确识别示例知识库 Vault (.obsidian) 与总纲目录树', () => {
    const detected = detectVaultRoot(SAMPLE_DOC);
    expect(detected.hasObsidianConfig).toBe(true);
    expect(detected.vaultRoot).toBe(SAMPLE_VAULT_ROOT);
    expect(detected.vaultName).toBe('示例知识库');

    const dirTree = scanVaultTree(SAMPLE_SERIES_DIR);
    const mdFiles = flattenMarkdownPaths(dirTree);
    expect(mdFiles.length).toBeGreaterThanOrEqual(31);
    expect(mdFiles.some((n) => n.name === '00-全集台账与实战学习总纲.md')).toBe(true);

    const uri = buildObsidianUri(SAMPLE_VAULT_ROOT, SAMPLE_DOC);
    expect(uri).toContain(encodeURIComponent('示例知识库'));
    expect(uri).toContain(encodeURIComponent('00-全集台账与实战学习总纲.md'));
  });

  test('正确解析总纲中的中文图片与跨目录相对 Markdown 链接', () => {
    const imgHit = resolveWikiOrRelativeLink({
      link: SAMPLE_IMG_REL,
      sourceFilePath: SAMPLE_DOC,
      vaultRoot: SAMPLE_VAULT_ROOT,
      buildAssetUrl: (abs) => `http://127.0.0.1:8080/vault/test/${encodeURIComponent(abs)}`,
    });
    expect(imgHit.found).toBe(true);
    expect(imgHit.isAsset).toBe(true);
    expect(imgHit.targetPath?.endsWith('01-主页首屏快照.jpg')).toBe(true);
    expect(imgHit.assetUrl).toBeTruthy();

    // 跨目录相对链接仍在 Vault 根内，应正常放行
    const privacyLink = resolveWikiOrRelativeLink({
      link: '../../../04-公共规范/基线说明.md',
      sourceFilePath: SAMPLE_DOC,
      vaultRoot: SAMPLE_VAULT_ROOT,
    });
    expect(privacyLink.found).toBe(true);
    expect(privacyLink.isMarkdown).toBe(true);

    // 越出 Vault 根的攻击必须拦截
    const evilEscape = resolveWikiOrRelativeLink({
      link: '../../../../../etc/hosts',
      sourceFilePath: SAMPLE_DOC,
      vaultRoot: SAMPLE_VAULT_ROOT,
    });
    expect(evilEscape.found).toBe(false);
  });

  test('v1.1.0 懒加载目录树、全库搜索与 fileKind/fileUri 性能验证', async () => {
    expect(classifyFileKind('a.md')).toBe('markdown');
    expect(classifyFileKind('a.mp4')).toBe('video');
    expect(classifyFileKind('a.ogg')).toBe('audio');
    expect(classifyFileKind('a.html')).toBe('html');
    expect(classifyFileKind('a.pdf')).toBe('pdf');
    expect(classifyFileKind('a.png')).toBe('image');
    expect(classifyFileKind('a.ts')).toBe('code');

    const activeRel = '09-知识笔记/调研/全集深度拆解/00-全集台账与实战学习总纲.md';
    const t0 = performance.now();
    const lazyTree = buildInitialLazyTree(SAMPLE_VAULT_ROOT, activeRel, 'all');
    const lazyMs = performance.now() - t0;
    expect(lazyTree.length).toBeGreaterThan(0);
    expect(lazyMs).toBeLessThan(200);

    // 确认顶层仅展开当前文件祖先路径，其余目录保持 loaded: false
    const loadedDirs = lazyTree.filter((n) => n.isDir && n.loaded === true);
    expect(loadedDirs.length).toBe(1);
    expect(loadedDirs[0].name).toBe('09-知识笔记');

    const dirRes = listVaultDirectory(SAMPLE_VAULT_ROOT, '', 'media');
    expect(dirRes.vaultRoot).toBe(SAMPLE_VAULT_ROOT);
    expect(Array.isArray(dirRes.entries)).toBe(true);

    const searchRes = searchVaultFiles(SAMPLE_VAULT_ROOT, '全集 首屏', 'media', 20);
    expect(searchRes.total).toBeGreaterThan(0);
    expect(searchRes.items.some((it) => it.name.includes('01-主页首屏快照.jpg'))).toBe(true);

    const imgLink = resolveWikiOrRelativeLink({
      link: SAMPLE_IMG_REL,
      sourceFilePath: SAMPLE_DOC,
      vaultRoot: SAMPLE_VAULT_ROOT,
      buildAssetUrl: (abs) => `http://127.0.0.1:8080/vault/test/${encodeURIComponent(abs)}`,
    });
    expect(imgLink.fileKind).toBe('image');
    expect(imgLink.fileUri?.startsWith('file://')).toBe(true);

    // v1.2.0 异步并发去重预热与严格性能基准
    await Promise.all([
      warmVaultIndexAsync(SAMPLE_VAULT_ROOT),
      warmVaultIndexAsync(SAMPLE_VAULT_ROOT),
    ]);
    const tFind = performance.now();
    const hit = findMarkdownCandidatesInRoots(
      [SAMPLE_VAULT_ROOT],
      '00-全集台账与实战学习总纲.md'
    );
    const findMs = performance.now() - tFind;
    expect(hit).toContain(SAMPLE_DOC);
    expect(findMs).toBeLessThan(20);

    const tList = performance.now();
    const rootList = listVaultDirectory(SAMPLE_VAULT_ROOT, '', 'all');
    const listMs = performance.now() - tList;
    expect(rootList.entries.length).toBeGreaterThan(0);
    expect(listMs).toBeLessThan(50);

    const tLazy = performance.now();
    const lazy2 = buildInitialLazyTree(SAMPLE_VAULT_ROOT, activeRel, 'all');
    const lazy2Ms = performance.now() - tLazy;
    expect(lazy2.length).toBeGreaterThan(0);
    expect(lazy2Ms).toBeLessThan(150);
  });
});
