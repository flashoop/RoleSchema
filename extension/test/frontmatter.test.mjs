import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePresetMarkdown } from '../core/frontmatter.js';

test('parses standard frontmatter and body', () => {
  const { meta, body } = parsePresetMarkdown(
    '---\nid: demo\ntitle: Demo Title\nmode: template\ntags: [a, b-c]\n---\nHello\n{{original}}\n',
  );
  assert.deepEqual(meta, { id: 'demo', title: 'Demo Title', mode: 'template', tags: ['a', 'b-c'] });
  assert.equal(body, 'Hello\n{{original}}\n');
});

test('strips matching quotes and keeps colons in values', () => {
  const { meta } = parsePresetMarkdown(
    '---\na: "double: quoted"\nb: \'single\'\nc: plain: with colon\nd: it\'s fine\n---\nx',
  );
  assert.deepEqual(meta, { a: 'double: quoted', b: 'single', c: 'plain: with colon', d: "it's fine" });
});

test('parses inline arrays with quotes and empty arrays', () => {
  const { meta } = parsePresetMarkdown('---\ntags: ["a, b", \'c\', d]\nnone: []\n---\nx');
  assert.deepEqual(meta, { tags: ['a, b', 'c', 'd'], none: [] });
});

test('parses block lists, comments and blank lines', () => {
  const { meta } = parsePresetMarkdown(
    '---\n# comment\ntags:\n  - one\n  - "two"\n- three\n\nid: demo\nempty:\n---\nx',
  );
  assert.deepEqual(meta, { tags: ['one', 'two', 'three'], id: 'demo', empty: '' });
});

test('drops leading blank body lines but preserves indentation and later "---" lines', () => {
  const { body } = parsePresetMarkdown('---\nid: a\n---\n\n  \n  indented\n---\nrest');
  assert.equal(body, '  indented\n---\nrest');
});

test('returns text without frontmatter unchanged', () => {
  for (const text of ['', 'Just text', '\n---\nid: a\n---\n', '--- not a fence\n']) {
    assert.deepEqual(parsePresetMarkdown(text), { meta: {}, body: text });
  }
});

test('rejects malformed frontmatter', () => {
  const cases = {
    'missing closing': '---\nid: a\nbody',
    'expected "key: value"': '---\nnot a pair\n---\nx',
    'duplicate key': '---\nid: a\nid: b\n---\nx',
    'without a parent': '---\n- item\n---\nx',
    'unterminated inline array': '---\ntags: [a, b\n---\nx',
    'unterminated quoted': '---\ntitle: "abc\n---\nx',
    'empty array item': '---\ntags: [a,,b]\n---\nx',
    'multi-line scalars': '---\ntitle: |\n---\nx',
  };
  for (const [message, text] of Object.entries(cases)) {
    assert.throws(() => parsePresetMarkdown(text), new RegExp(message), message);
  }
  assert.throws(() => parsePresetMarkdown(null), TypeError);
});
