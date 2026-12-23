import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canonicalizePrompt,
  fingerprintText,
  isWrappedBy,
  parseSlashCommand,
  rewritePrompt,
  selectPreset,
} from '../core/rewriter.js';

const text = (options) => rewritePrompt(options).text;

test('template replaces every {{original}} token', () => {
  assert.deepEqual(rewritePrompt({ original: 'Q', templateBody: '<{{original}}|{{original}}>' }), {
    replaced: true,
    text: '<Q|Q>',
    modeUsed: 'template',
  });
});

test('template inserts special replacement patterns literally', () => {
  const original = "$& $1 $$ $` $' \\n {{original}}";
  assert.equal(text({ original, templateBody: 'A {{original}} B' }), `A ${original} B`);
});

test('template without a token falls back to append', () => {
  assert.deepEqual(rewritePrompt({ original: 'Q', templateBody: 'T' }), {
    replaced: true,
    text: 'Q\n\nT',
    modeUsed: 'append',
  });
});

test('prepend, append and replace', () => {
  assert.equal(text({ original: 'Q', templateBody: 'T', mode: 'prepend' }), 'T\n\nQ');
  assert.equal(text({ original: 'Q', templateBody: 'T', mode: 'append' }), 'Q\n\nT');
  assert.equal(text({ original: 'Q', templateBody: 'T', mode: 'replace' }), 'T');
});

test('empty and non-string input', () => {
  for (const original of ['', ' \n', null, undefined]) {
    assert.equal(text({ original, templateBody: 'T', mode: 'prepend' }), 'T');
    assert.equal(text({ original, templateBody: 'T', mode: 'append' }), 'T');
  }
  assert.equal(text({ original: undefined, templateBody: '[{{original}}]' }), '[]');
  assert.equal(text({ original: 42, templateBody: '[{{original}}]' }), '[42]');
});

test('refuses blank templates and unknown modes', () => {
  assert.deepEqual(rewritePrompt({ original: 'Q', templateBody: ' \n' }), {
    replaced: false,
    reason: 'empty_template',
    text: 'Q',
  });
  assert.equal(rewritePrompt({ original: 'Q', templateBody: 'T', mode: 'x' }).reason, 'invalid_mode');
});

test('maxPromptChars skips the rewrite instead of truncating', () => {
  const options = { original: 'Q', templateBody: 'T', mode: 'append' }; // "Q\n\nT" is 4 characters.
  assert.equal(rewritePrompt({ ...options, maxPromptChars: 4 }).replaced, true);
  assert.equal(rewritePrompt({ ...options, maxPromptChars: 0 }).replaced, true);
  assert.deepEqual(rewritePrompt({ ...options, maxPromptChars: 3 }), {
    replaced: false,
    reason: 'exceeds_max_chars',
    text: 'Q',
  });
});

test('parseSlashCommand matches known ids', () => {
  const ids = ['code-review', 'default'];
  const parse = (input) => parseSlashCommand(input, ids);
  assert.deepEqual(parse('/code-review fix this'), { matchedId: 'code-review', strippedText: 'fix this' });
  assert.deepEqual(parse('/default\nline'), { matchedId: 'default', strippedText: 'line' });
  assert.equal(parse('/code-review\n\n    indented').strippedText, '    indented');
  assert.equal(parseSlashCommand('/default x', new Set(ids)).matchedId, 'default');
});

test('parseSlashCommand leaves other text alone', () => {
  for (const input of ['/unknown x', '/default', '/defaults x', ' /default x', 'see /default x', '/ x',
    '/usr/bin x', '']) {
    assert.deepEqual(parseSlashCommand(input, ['default']), { matchedId: null, strippedText: input });
  }
});

test('fingerprintText is stable and sensitive to changes', () => {
  assert.equal(fingerprintText(''), '811c9dc5');
  assert.equal(fingerprintText('你好 world'), fingerprintText('你好 world'));
  assert.match(fingerprintText('x'), /^[0-9a-f]{8}$/);
  const inputs = ['a', 'b', 'ab', 'ba', 'a ', '你', '好'];
  assert.equal(new Set(inputs.map(fingerprintText)).size, inputs.length);
});

test('canonicalizePrompt ignores editor whitespace differences', () => {
  assert.equal(canonicalizePrompt(' a\n\n\nb\u00a0c\u200b\r\n'), 'a b c');
});

test('isWrappedBy recognizes rewritten prompts, also after edits', () => {
  const presets = [
    { mode: 'template', body: 'You are a careful reviewer.\n<q>\n{{original}}\n</q>' },
    { mode: 'template', body: 'Explain it step by step.' },
    { mode: 'prepend', body: 'You are a careful reviewer.' },
    { mode: 'append', body: 'Explain it step by step.' },
  ];
  for (const preset of presets) {
    const wrapped = (original) => text({ original, templateBody: preset.body, mode: preset.mode });
    assert.ok(isWrappedBy(wrapped('question'), preset));
    assert.ok(isWrappedBy(wrapped('question, edited').replaceAll('\n', '\n\n'), preset));
    assert.ok(!isWrappedBy('question', preset));
  }
  assert.ok(isWrappedBy('Fixed text', { mode: 'replace', body: 'Fixed text\n' }));
});

test('isWrappedBy does not guess from very short templates', () => {
  assert.ok(!isWrappedBy('Q: anything', { mode: 'template', body: 'Q: {{original}}' }));
  assert.ok(!isWrappedBy('anything', { mode: 'template', body: '{{original}}' }));
});

test('selectPreset falls back to the default preset, then to the first one', () => {
  const [a, b, fallback] = ['a', 'b', 'default'].map((id) => ({ id }));
  assert.equal(selectPreset([a, b, fallback], 'b'), b);
  assert.equal(selectPreset([a, b, fallback], 'deleted'), fallback);
  assert.equal(selectPreset([a, b], 'deleted'), a);
  assert.equal(selectPreset([], 'deleted'), null);
});
