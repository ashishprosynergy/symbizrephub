'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { scriptUrl } = require('../src/lib/scripturl');

test('scriptUrl accepts the web app link in its usual forms', () => {
  const id = 'AKfycbSampleDeployment_ID-1234567890abc';
  const want = `https://script.google.com/macros/s/${id}/exec`;
  assert.equal(scriptUrl(want), want);
  assert.equal(scriptUrl(`  Web app URL: ${want}?foo=1 \n`), want);
  assert.equal(scriptUrl(id), want);
  assert.equal(scriptUrl(`https://script.google.com/a/macros/example.org/s/${id}/exec`), `https://script.google.com/a/macros/example.org/s/${id}/exec`);
  assert.throws(() => scriptUrl(`https://script.google.com/macros/s/${id}/dev`), /\/dev/);
  assert.throws(() => scriptUrl('https://example.com/exec'), /Paste the Web app URL/);
});
