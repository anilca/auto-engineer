import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adfToMarkdown, htmlToText } from '../src/jira/adf.ts';

test('converts common ADF nodes and collects urls/media', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Goal' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'See ' }, { type: 'text', text: 'spec', marks: [{ type: 'link', attrs: { href: 'https://x.atlassian.net/wiki/spaces/A/pages/42/Spec' } }] }, { type: 'text', text: ' now', marks: [{ type: 'strong' }] }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }, { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }] }] },
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'const a = 1;' }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { alt: 'screen.png' } }] },
      { type: 'table', content: [
        { type: 'tableRow', content: [{ type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'k' }] }] }, { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v' }] }] }] },
        { type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] }, { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b' }] }] }] },
      ] },
      { type: 'paragraph', content: [{ type: 'inlineCard', attrs: { url: 'https://github.com/o/r/pull/1' } }, { type: 'mention', attrs: { text: '@Ada' } }] },
    ],
  };
  const r = adfToMarkdown(doc);
  assert.match(r.markdown, /^## Goal/);
  assert.match(r.markdown, /\[spec\]\(https:\/\/x\.atlassian\.net\/wiki\/spaces\/A\/pages\/42\/Spec\)\*\* now\*\*/);
  assert.match(r.markdown, /- one\n- two/);
  assert.match(r.markdown, /```ts\nconst a = 1;\n```/);
  assert.match(r.markdown, /\| k \| v \|\n\| --- \| --- \|\n\| a \| b \|/);
  assert.match(r.markdown, /@Ada/);
  assert.deepEqual(r.media, ['screen.png']);
  assert.ok(r.urls.includes('https://github.com/o/r/pull/1'));
  assert.ok(r.urls.includes('https://x.atlassian.net/wiki/spaces/A/pages/42/Spec'));
});

test('handles empty and plain-string input', () => {
  assert.equal(adfToMarkdown(null).markdown, '');
  assert.equal(adfToMarkdown('hello https://a.b/c.').urls[0], 'https://a.b/c');
});

test('htmlToText strips tags and decodes entities', () => {
  assert.equal(htmlToText('<h1>T</h1><p>a &amp; b</p><ul><li>x</li></ul><script>bad()</script>'), '# T\na & b\n- x');
});
