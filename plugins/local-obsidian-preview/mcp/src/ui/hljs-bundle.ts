/**
 * 离线按需加载的 highlight.js 运行时包（含 40 门常用语言）
 *
 * 构建输出至 dist/vendor/hljs/hljs-bundle.js，仅在文档包含代码块时由
 * enhanceRenderedDocument 通过 /__vendor__/hljs/hljs-bundle.js 动态加载，
 * 避免拖慢主应用包首屏加载与解析。
 */

import hljs from 'highlight.js/lib/core';
import langBash from 'highlight.js/lib/languages/bash';
import langC from 'highlight.js/lib/languages/c';
import langCpp from 'highlight.js/lib/languages/cpp';
import langCsharp from 'highlight.js/lib/languages/csharp';
import langCss from 'highlight.js/lib/languages/css';
import langDart from 'highlight.js/lib/languages/dart';
import langDiff from 'highlight.js/lib/languages/diff';
import langDockerfile from 'highlight.js/lib/languages/dockerfile';
import langGo from 'highlight.js/lib/languages/go';
import langGradle from 'highlight.js/lib/languages/gradle';
import langGraphql from 'highlight.js/lib/languages/graphql';
import langGroovy from 'highlight.js/lib/languages/groovy';
import langHttp from 'highlight.js/lib/languages/http';
import langIni from 'highlight.js/lib/languages/ini';
import langJava from 'highlight.js/lib/languages/java';
import langJavascript from 'highlight.js/lib/languages/javascript';
import langJson from 'highlight.js/lib/languages/json';
import langKotlin from 'highlight.js/lib/languages/kotlin';
import langLess from 'highlight.js/lib/languages/less';
import langLua from 'highlight.js/lib/languages/lua';
import langMakefile from 'highlight.js/lib/languages/makefile';
import langMarkdown from 'highlight.js/lib/languages/markdown';
import langNginx from 'highlight.js/lib/languages/nginx';
import langObjectivec from 'highlight.js/lib/languages/objectivec';
import langPerl from 'highlight.js/lib/languages/perl';
import langPhp from 'highlight.js/lib/languages/php';
import langPlaintext from 'highlight.js/lib/languages/plaintext';
import langPowershell from 'highlight.js/lib/languages/powershell';
import langProperties from 'highlight.js/lib/languages/properties';
import langPython from 'highlight.js/lib/languages/python';
import langR from 'highlight.js/lib/languages/r';
import langRuby from 'highlight.js/lib/languages/ruby';
import langRust from 'highlight.js/lib/languages/rust';
import langScss from 'highlight.js/lib/languages/scss';
import langShell from 'highlight.js/lib/languages/shell';
import langSql from 'highlight.js/lib/languages/sql';
import langSwift from 'highlight.js/lib/languages/swift';
import langTypescript from 'highlight.js/lib/languages/typescript';
import langXml from 'highlight.js/lib/languages/xml';
import langYaml from 'highlight.js/lib/languages/yaml';

export interface LopHljsApi {
  highlightElement(codeEl: HTMLElement, lang?: string): void;
}

hljs.registerLanguage('bash', langBash);
hljs.registerLanguage('c', langC);
hljs.registerLanguage('cpp', langCpp);
hljs.registerLanguage('csharp', langCsharp);
hljs.registerLanguage('css', langCss);
hljs.registerLanguage('dart', langDart);
hljs.registerLanguage('diff', langDiff);
hljs.registerLanguage('dockerfile', langDockerfile);
hljs.registerLanguage('go', langGo);
hljs.registerLanguage('gradle', langGradle);
hljs.registerLanguage('graphql', langGraphql);
hljs.registerLanguage('groovy', langGroovy);
hljs.registerLanguage('http', langHttp);
hljs.registerLanguage('ini', langIni);
hljs.registerLanguage('java', langJava);
hljs.registerLanguage('javascript', langJavascript);
hljs.registerLanguage('json', langJson);
hljs.registerLanguage('kotlin', langKotlin);
hljs.registerLanguage('less', langLess);
hljs.registerLanguage('lua', langLua);
hljs.registerLanguage('makefile', langMakefile);
hljs.registerLanguage('markdown', langMarkdown);
hljs.registerLanguage('nginx', langNginx);
hljs.registerLanguage('objectivec', langObjectivec);
hljs.registerLanguage('perl', langPerl);
hljs.registerLanguage('php', langPhp);
hljs.registerLanguage('plaintext', langPlaintext);
hljs.registerLanguage('powershell', langPowershell);
hljs.registerLanguage('properties', langProperties);
hljs.registerLanguage('python', langPython);
hljs.registerLanguage('r', langR);
hljs.registerLanguage('ruby', langRuby);
hljs.registerLanguage('rust', langRust);
hljs.registerLanguage('scss', langScss);
hljs.registerLanguage('shell', langShell);
hljs.registerLanguage('sql', langSql);
hljs.registerLanguage('swift', langSwift);
hljs.registerLanguage('typescript', langTypescript);
hljs.registerLanguage('xml', langXml);
hljs.registerLanguage('yaml', langYaml);

const api: LopHljsApi = {
  highlightElement(codeEl: HTMLElement, lang?: string): void {
    if (codeEl.dataset.hljsDone === '1') return;
    const rawLang = (lang || codeEl.dataset.codeLang || '').trim().toLowerCase();
    const rawText = codeEl.textContent ?? '';
    if (rawLang && hljs.getLanguage(rawLang)) {
      try {
        codeEl.innerHTML = hljs.highlight(rawText, {
          language: rawLang,
          ignoreIllegals: true,
        }).value;
      } catch {
        // 高亮异常时保留已转义纯文本
      }
    }
    codeEl.dataset.hljsDone = '1';
  },
};

(window as unknown as { __LOP_HLJS__?: LopHljsApi }).__LOP_HLJS__ = api;
