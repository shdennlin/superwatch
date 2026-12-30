/** The webview document. Free of `vscode` imports so the CSP can be unit-tested.
 * One nonce script loaded from packaged media; `default-src 'none'`; extension-local
 * resources only via the webview's `cspSource`; no inline handlers or markup from data. */
export interface HtmlOptions {
  nonce: string;
  cspSource: string;
  scriptUri: string;
  styleUri: string;
}

export function dashboardHtml({ nonce, cspSource, scriptUri, styleUri }: HtmlOptions): string {
  const csp = [
    "default-src 'none'",
    `img-src ${cspSource}`,
    `font-src ${cspSource}`,
    `style-src ${cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Superwatch</title>
<link rel="stylesheet" href="${styleUri}">
</head>
<body>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
