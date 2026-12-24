'use strict';
/* Turn whatever was pasted for an Apps Script web app into its /exec URL.
   Accepts the full URL (also the Workspace form /a/macros/<domain>/s/…),
   the URL with extra text or query around it, or just the Deployment ID. */
function scriptUrl(input) {
  const s = String(input || '').trim();
  const m = s.match(/https:\/\/script\.google\.com\/((?:a\/macros\/[^/\s]+\/|a\/[^/\s]+\/macros\/|macros\/)s\/[\w-]+)\/(exec|dev)\b/);
  if (m) {
    if (m[2] === 'dev') throw new Error('That is the test (/dev) link. Use Deploy → Manage deployments and copy the Web app URL that ends /exec.');
    return `https://script.google.com/${m[1]}/exec`;
  }
  if (/^AKfy[\w-]{20,}$/.test(s)) return `https://script.google.com/macros/s/${s}/exec`;
  if (/script\.google\.com\/(home\/projects|d)\//.test(s)) throw new Error('That is the link to the script editor. In the editor, Deploy → Manage deployments, then copy the Web app URL (it ends /exec).');
  const seen = s ? ` (got: "${s.slice(0, 60)}${s.length > 60 ? '…' : ''}")` : '';
  throw new Error('Paste the Web app URL from the deployment: it starts https://script.google.com/macros/s/ and ends /exec' + seen);
}
module.exports = { scriptUrl };
