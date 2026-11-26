import type { GrammarState, HighlighterCore } from 'shiki/core';
import { createHighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

export interface HighlightedToken {
  content: string;
  htmlStyle?: Record<string, string>;
}

// 按需懒加载语言包，使用纯 JS 正则引擎避免桌面端/本地服务踩 WASM 路径坑。
const languages = {
  bash: () => import('shiki/langs/shellscript.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
};

const aliases: Record<string, keyof typeof languages> = {
  cc: 'cpp',
  cjs: 'javascript',
  cts: 'typescript',
  cxx: 'cpp',
  h: 'c',
  hpp: 'cpp',
  htm: 'html',
  js: 'javascript',
  json5: 'json',
  jsonc: 'json',
  jsonl: 'json',
  md: 'markdown',
  mjs: 'javascript',
  mts: 'typescript',
  patch: 'diff',
  py: 'python',
  rs: 'rust',
  sh: 'bash',
  shell: 'bash',
  shellscript: 'bash',
  svg: 'xml',
  ts: 'typescript',
  yml: 'yaml',
  zsh: 'bash',
};

const FILENAME_LANGUAGES: Record<string, keyof typeof languages> = {
  dockerfile: 'bash',
  makefile: 'bash',
  '.bashrc': 'bash',
  '.zshrc': 'bash',
};

let highlighter: Promise<HighlighterCore> | undefined;

function getHighlighter() {
  highlighter ??= createHighlighterCore({
    themes: [
      import('shiki/themes/github-light.mjs'),
      import('shiki/themes/github-dark.mjs'),
    ],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });

  return highlighter;
}

export function getSupportedLanguage(language: string): string | null {
  const name = String(language ?? '').trim().toLowerCase();
  if (!name) return null;
  if (name === 'ansi') return name;
  if (name in languages) return name as keyof typeof languages;
  return aliases[name] ?? null;
}

/** 从文件路径推导语法高亮语言标识；未识别后缀降级为 plaintext。 */
export function languageFromPath(filePath: string): string {
  const clean = String(filePath ?? '').trim().replace(/#.*$/, '');
  if (!clean) return 'plaintext';
  const base = clean.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (base in FILENAME_LANGUAGES) return FILENAME_LANGUAGES[base];
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return 'plaintext';
  const ext = base.slice(dot + 1);
  return getSupportedLanguage(ext) ?? 'plaintext';
}

export async function loadHighlighter(language: string) {
  const lang = getSupportedLanguage(language);
  if (!lang) return null;

  const shiki = await getHighlighter();
  if (lang !== 'ansi' && !shiki.getLoadedLanguages().includes(lang)) {
    await shiki.loadLanguage(languages[lang as keyof typeof languages]);
  }

  return {
    highlight(code: string, state?: GrammarState) {
      const tokenize = (text: string) =>
        shiki.codeToTokens(text, {
          lang,
          themes: { light: 'github-light', dark: 'github-dark' },
          defaultColor: false,
          grammarState: state,
        }).tokens;

      const tokens = lang === 'ansi'
        ? code.split('\n').flatMap(line => tokenize(line))
        : tokenize(code);

      return {
        lines: tokens.map(line =>
          line.map((token): HighlightedToken => ({
            content: token.content,
            htmlStyle: token.htmlStyle as Record<string, string> | undefined,
          })),
        ),
        state: shiki.getLastGrammarState(tokens),
      };
    },
  };
}

export type Highlighter = NonNullable<Awaited<ReturnType<typeof loadHighlighter>>>;

export async function highlightCode(code: string, language: string) {
  const loaded = await loadHighlighter(language);
  return loaded ? loaded.highlight(code).lines : null;
}
