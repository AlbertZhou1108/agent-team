import { afterEach, describe, expect, it } from 'vitest';
import {
  getSupportedLanguage,
  highlightCode,
  languageFromPath,
} from '@/components/ui/code-block/highlighter';
import {
  clearMarkdownHighlightCache,
  getCachedHighlightedHtml,
  isAllowedTokenStyle,
  renderMarkdownCodeBlockHtml,
  requestHighlightedHtml,
} from '@/components/ai-elements/markdown-code-highlight';

describe('code-block highlighter & markdown caching', () => {
  afterEach(() => {
    clearMarkdownHighlightCache();
  });

  it('derives language from file paths, anchors, and known filenames', () => {
    expect(languageFromPath('web/src/App.vue')).toBe('vue');
    expect(languageFromPath('src/index.mts#L12-L20')).toBe('typescript');
    expect(languageFromPath('SCRIPTS/BUILD.MJS')).toBe('javascript');
    expect(languageFromPath('config/settings.yml')).toBe('yaml');
    expect(languageFromPath('Dockerfile')).toBe('bash');
    expect(languageFromPath('notes/unknown.customext')).toBe('plaintext');
    expect(getSupportedLanguage('ts')).toBe('typescript');
    expect(getSupportedLanguage('unknown-lang')).toBeNull();
  });

  it('highlights typescript and json with dual-theme css variables and returns null for unknown languages', async () => {
    const tsLines = await highlightCode('const total: number = 42;\n', 'typescript');
    expect(tsLines).not.toBeNull();
    const flatTokens = tsLines!.flat();
    expect(flatTokens.some((t) => t.content.includes('const') && t.htmlStyle?.['--shiki-light'] && t.htmlStyle?.['--shiki-dark'])).toBe(true);

    const jsonLines = await highlightCode('{"ok":true}', 'json');
    expect(jsonLines).not.toBeNull();
    expect(await highlightCode('plain text', 'nonexistent-lang')).toBeNull();
  });

  it('caches highlighted blocks, escapes code safely, and restricts token style whitelist', async () => {
    const code = 'export const answer = 42;\nconst tag = "<script>alert(1)</script>";';
    const first = renderMarkdownCodeBlockHtml(code, 'ts');
    expect(first.needsAsync).toBe(true);
    expect(first.html).toContain('data-code-copy="true"');
    expect(first.html).toContain('&lt;script&gt;');
    expect(first.html).not.toContain('<script>');

    const rendered = await requestHighlightedHtml(code, 'ts');
    expect(rendered).toContain('class="shiki-token"');
    expect(getCachedHighlightedHtml(code, 'typescript')).toBe(rendered);

    const second = renderMarkdownCodeBlockHtml(code, 'ts');
    expect(second.needsAsync).toBe(false);
    expect(second.html).toContain('--shiki-light:');
    expect(second.html).not.toContain('<script>');

    expect(isAllowedTokenStyle('--shiki-light:#D73A49;--shiki-dark:#F97583')).toBe(true);
    expect(isAllowedTokenStyle('background:url(javascript:alert(1))')).toBe(false);
    expect(isAllowedTokenStyle('--shiki-light:expression(alert(1))')).toBe(false);
  });
});
