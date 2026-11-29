// Pure webview HTML & CSP generator (zero `vscode` imports for direct unit testing).

import { randomBytes } from 'node:crypto';
import type { UiSurface } from './protocol.js';

export interface WebviewHtmlOptions {
  readonly cspSource: string;
  readonly nonce: string;
  readonly scriptUri: string;
  readonly styleUris: readonly string[];
  readonly title: string;
  readonly surface: UiSurface;
}

export function createNonce(): string {
  return randomBytes(16).toString('base64');
}

/**
 * Restrictive CSP for local ES module webviews:
 * - Zero network access (`default-src 'none'`, `connect-src 'none'`)
 * - Zero inline scripts or eval (`script-src 'nonce-...' ${cspSource}` allows the nonced module entry
 *   and its local static ES module imports from `localResourceRoots` only)
 * - Zero forms, base tag hijacking, or external styles/fonts/images
 */
export function buildContentSecurityPolicy(cspSource: string, nonce: string): string {
  return [
    "default-src 'none'",
    `style-src ${cspSource}`,
    `font-src ${cspSource}`,
    `img-src ${cspSource}`,
    `script-src 'nonce-${nonce}' ${cspSource}`,
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function renderWebviewHtml(options: WebviewHtmlOptions): string {
  const csp = buildContentSecurityPolicy(options.cspSource, options.nonce);
  const styles = options.styleUris
    .map((uri) => `  <link rel="stylesheet" href="${escapeHtmlAttr(uri)}">`)
    .join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
${styles}
  <title>${escapeHtmlAttr(options.title)}</title>
</head>
<body>
  <div id="root" data-surface="${escapeHtmlAttr(options.surface)}"></div>
  <script type="module" nonce="${escapeHtmlAttr(options.nonce)}" src="${escapeHtmlAttr(options.scriptUri)}"></script>
</body>
</html>`;
}
