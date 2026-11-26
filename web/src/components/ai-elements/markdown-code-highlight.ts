import createDOMPurify from 'dompurify';
import {
  getSupportedLanguage,
  loadHighlighter,
  type HighlightedToken,
} from '@/components/ui/code-block/highlighter';

const MAX_CACHE_ENTRIES = 300;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const TOKEN_STYLE_RE = /^--shiki-light:#[0-9a-fA-F]{3,8};--shiki-dark:#[0-9a-fA-F]{3,8}$/;

const htmlCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();

export function escapeHtmlText(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function cacheKey(code: string, language: string): string {
  return `${language}\0${code}`;
}

function setCached(key: string, html: string) {
  if (htmlCache.has(key)) htmlCache.delete(key);
  htmlCache.set(key, html);
  if (htmlCache.size > MAX_CACHE_ENTRIES) {
    const oldest = htmlCache.keys().next().value;
    if (oldest !== undefined) htmlCache.delete(oldest);
  }
}

export function clearMarkdownHighlightCache() {
  htmlCache.clear();
  inflight.clear();
}

export function tokensToSafeHtml(lines: HighlightedToken[][]): string {
  return lines
    .map((line) =>
      line
        .map((token) => {
          const text = escapeHtmlText(token.content);
          const light = token.htmlStyle?.['--shiki-light'];
          const dark = token.htmlStyle?.['--shiki-dark'];
          if (light && dark && HEX_COLOR_RE.test(light) && HEX_COLOR_RE.test(dark)) {
            return `<span class="shiki-token" style="--shiki-light:${light};--shiki-dark:${dark}">${text}</span>`;
          }
          return text;
        })
        .join(''),
    )
    .join('\n');
}

export function getCachedHighlightedHtml(code: string, language: string): string | null {
  const normalized = getSupportedLanguage(language);
  if (!normalized) return null;
  const hit = htmlCache.get(cacheKey(code, normalized));
  return hit ?? null;
}

export function requestHighlightedHtml(code: string, language: string): Promise<string | null> {
  const normalized = getSupportedLanguage(language);
  if (!normalized) return Promise.resolve(null);
  const key = cacheKey(code, normalized);
  const existing = htmlCache.get(key);
  if (existing !== undefined) return Promise.resolve(existing);
  const pending = inflight.get(key);
  if (pending) return pending;

  const job = loadHighlighter(normalized)
    .then((highlighter) => {
      if (!highlighter) return null;
      const clean = code.endsWith('\n') ? code.slice(0, -1) : code;
      const rendered = tokensToSafeHtml(highlighter.highlight(clean).lines);
      setCached(key, rendered);
      return rendered;
    })
    .catch(() => null)
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, job);
  return job;
}

export function renderMarkdownCodeBlockHtml(code: string, rawLang = ''): {
  html: string;
  needsAsync: boolean;
  normalizedLang: string | null;
} {
  const displayLang = String(rawLang ?? '').trim().split(/\s+/)[0] || '';
  const normalizedLang = getSupportedLanguage(displayLang);
  const cached = normalizedLang ? getCachedHighlightedHtml(code, normalizedLang) : null;
  const cleanCode = code.endsWith('\n') ? code.slice(0, -1) : code;
  const bodyHtml = cached ?? escapeHtmlText(cleanCode);
  const langBadge = displayLang
    ? `<span class="md-code-lang" data-code-lang="${escapeHtmlText(displayLang)}">${escapeHtmlText(displayLang)}</span>`
    : '<span class="md-code-lang">text</span>';

  const html = `<div class="md-code-block"><div class="md-code-header">${langBadge}<button type="button" class="md-code-copy" data-code-copy="true" aria-label="复制代码">复制</button></div><pre><code>${bodyHtml}</code></pre></div>`;
  return {
    html,
    needsAsync: Boolean(normalizedLang && cached === null),
    normalizedLang,
  };
}

export function isAllowedTokenStyle(styleValue: string): boolean {
  return TOKEN_STYLE_RE.test(styleValue);
}

let purifierHookRegistered = false;

function registerTokenHook(purifier: ReturnType<typeof createDOMPurify>) {
  purifier.addHook('uponSanitizeAttribute', (node, data) => {
    if (
      node.nodeName === 'SPAN'
      && (node as Element).getAttribute?.('class') === 'shiki-token'
      && data.attrName === 'style'
      && isAllowedTokenStyle(data.attrValue)
    ) {
      data.forceKeepAttr = true;
    }
  });
}

function resolvePurifier(): ReturnType<typeof createDOMPurify> {
  const instance = createDOMPurify as unknown as ReturnType<typeof createDOMPurify>;
  if (!instance.isSupported) {
    throw new Error('当前 DOM 环境不支持 DOMPurify');
  }
  if (!purifierHookRegistered) {
    purifierHookRegistered = true;
    registerTokenHook(instance);
  }
  return instance;
}

/** 统一净化 Markdown 渲染产物：允许站内文件芯片、代码复制按钮和严格校验过的双主题 shiki token 颜色变量。 */
export function sanitizeMarkdownHtml(rawHtml: string): string {
  return resolvePurifier().sanitize(rawHtml, {
    ADD_ATTR: ['data-file-ref', 'data-code-copy', 'data-code-lang'],
  });
}
