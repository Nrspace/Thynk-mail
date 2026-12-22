export function interpolateVariables(
  html: string,
  variables: Record<string, string>
): string {
  return html.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    return variables[key] ?? match;
  });
}

export function extractVariables(html: string): string[] {
  const matches = html.match(/\{\{(\w+)\}\}/g) || [];
  return Array.from(new Set(matches.map((m) => m.replace(/\{\{|\}\}/g, ''))));
}

/**
 * Inserts `snippet` just before the closing </body> (case-insensitive). If the HTML has no
 * </body> at all — typical for a sequence / campaign pasted as a plain HTML fragment — the
 * snippet is appended instead. The old `html.replace('</body>', …)` silently did NOTHING in
 * that case, so those mails went out with no open-tracking pixel and no unsubscribe footer.
 */
function injectBeforeBodyEnd(html: string, snippet: string): string {
  const i = html.search(/<\/body\s*>/i);
  if (i === -1) return html + snippet;
  // Use the LAST </body> so a stray one inside a quoted/embedded block can't take the footer.
  const last = html.toLowerCase().lastIndexOf('</body');
  return html.slice(0, last) + snippet + html.slice(last);
}

export function addTrackingPixel(html: string, sendLogId: string, appUrl: string): string {
  const pixel = `<img src="${appUrl}/api/send/track?id=${sendLogId}&event=open" width="1" height="1" style="display:none" alt="" />`;
  return injectBeforeBodyEnd(html, pixel);
}

export function addClickTracking(html: string, sendLogId: string, appUrl: string): string {
  // Matches href="..." AND href='...' (the old regex only handled double quotes, so links written
  // with single quotes were skipped by our tracker and got rewritten by SES instead — which is why
  // Amazon SES showed a click while this tool showed 0), on any <a>, any letter case.
  return html.replace(
    /(<a\b[^>]*?\shref\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi,
    (match, pre: string, _q: string, rawUrl: string) => {
      // Don't wrap our own tracking / unsubscribe links twice.
      if (rawUrl.startsWith(`${appUrl}/api/send/track`) || rawUrl.startsWith(`${appUrl}/unsubscribe`)) return match;
      // Inside an HTML attribute '&' is written '&amp;' — undo that or the destination URL breaks.
      const url = rawUrl.replace(/&amp;/gi, '&');
      const encoded = encodeURIComponent(url);
      // ses:no-track tells Amazon SES not to apply its own click-tracking rewrite on top of this link
      // (otherwise SES wraps our already-tracked link a second time, producing a broken nested link).
      // SES strips this non-standard attribute before the email reaches the recipient.
      return `${pre}"${appUrl}/api/send/track?id=${sendLogId}&event=click&url=${encoded}" ses:no-track`;
    }
  );
}

export function addUnsubscribeFooter(
  html: string,
  sendLogId: string,
  appUrl: string
): string {
  const footer = `
<div style="text-align:center;padding:24px 0;font-family:sans-serif;font-size:12px;color:#888888;">
  <p>You received this email because you subscribed to our list.</p>
  <p><a href="${appUrl}/unsubscribe?id=${sendLogId}" style="color:#888888;" ses:no-track>Unsubscribe</a></p>
</div>`;
  return injectBeforeBodyEnd(html, footer);
}

export function buildFinalHtml(
  html: string,
  sendLogId: string,
  appUrl: string,
  variables: Record<string, string>
): string {
  let out = interpolateVariables(html, variables);
  out = addTrackingPixel(out, sendLogId, appUrl);
  out = addClickTracking(out, sendLogId, appUrl);
  out = addUnsubscribeFooter(out, sendLogId, appUrl);
  return out;
}
