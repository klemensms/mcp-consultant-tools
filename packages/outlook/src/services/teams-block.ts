/**
 * New text for an event that is a Teams meeting. Outlook decides from the body:
 * when an update leaves the join URL out of it, the Teams meeting is switched
 * off and its link is gone for good (switching it on again issues a new link).
 * So the block Outlook wrote is lifted out of the current body and put under
 * the new text.
 */
import { JSDOM } from 'jsdom';

/** The heading Outlook opens the block with, in any language; a longer line is a sentence that mentions Teams. */
const isHeading = (text: string) => /Microsoft\s+Teams/i.test(text) && text.length <= 40;
const isRule = (node: Node | null) => /^_{10,}$/.test((node?.textContent ?? '').trim());

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The URL without the punctuation after it: a closing bracket belongs to it only when it opened there. */
function trimUrl(match: string): string {
  let url = match;
  for (;;) {
    const unopened = [['(', ')'], ['[', ']']].some(([open, close]) => url.endsWith(close) && url.split(close).length > url.split(open).length);
    if (!unopened && !/[.,;:!?'\u2019*]$/.test(url)) return url;
    url = url.slice(0, -1);
  }
}

function textToHtml(text: string): string {
  let html = '';
  let done = 0;
  for (const match of text.matchAll(/https?:\/\/(?:(?!\]\()[^\s<>"\u201c\u201d])+/g)) {
    const url = trimUrl(match[0]);
    html += escapeHtml(text.slice(done, match.index)) + `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
    done = match.index + url.length;
  }
  return (html + escapeHtml(text.slice(done))).replace(/ {2}/g, ' &nbsp;').replace(/\r?\n/g, '<br>');
}

/** The Teams block in an event body, as HTML, or null when it is not recognised. */
function findTeamsBlock(html: string, joinUrl: string): string | null {
  const { document } = new JSDOM(html).window;
  const isJoinLink = (a: Element) => a.getAttribute('href') === joinUrl;
  const link = Array.from(document.querySelectorAll('a')).filter(isJoinLink).pop();
  if (!link) return null;

  // The last heading before the link: an older, dead block may sit above the live one.
  const walker = document.createTreeWalker(document.body, 4 /* SHOW_TEXT */);
  let heading: Node | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const before = Boolean(link.compareDocumentPosition(node) & 2 /* PRECEDING */);
    if (before && isHeading((node.textContent ?? '').trim())) heading = node;
  }
  if (!heading) return null;

  // The smallest element that holds both, or Outlook's own container around it.
  let holder = heading.parentElement!;
  while (!holder.contains(link)) holder = holder.parentElement!;
  holder = holder.closest<HTMLElement>('.me-email-text') ?? holder;
  let start: Node = heading;
  while (start.parentNode !== holder) start = start.parentNode!;
  let above = start.previousSibling;
  while (above && !above.textContent?.trim()) above = above.previousSibling;
  if (above && isRule(above)) start = above;

  // Outlook's own container is kept to its end. Elsewhere the block ends with its last Teams link or rule; what follows is old text.
  const isTeamsPart = (node: Node) =>
    isRule(node) ||
    (node.nodeType === 1 &&
      [node as Element, ...Array.from((node as Element).querySelectorAll('a'))].some((el) =>
        /^https:\/\/([^/]*\bteams\.|aka\.ms\/)/i.test(el.getAttribute('href') ?? '')
      ));
  const nodes: Node[] = [];
  let length = 0;
  for (let node: Node | null = start; node; node = node.nextSibling) {
    nodes.push(node);
    if (holder.classList.contains('me-email-text') || isTeamsPart(node) || node.contains(link)) length = nodes.length;
  }
  const block = holder === document.body ? document.createElement('div') : (holder.cloneNode(false) as Element);
  block.append(...nodes.slice(0, length).map((node) => node.cloneNode(true)));
  return Array.from(block.querySelectorAll('a')).some(isJoinLink) ? block.outerHTML : null;
}

/**
 * The body to send, as HTML: the new text, then the Teams block. When the block
 * is not recognised only the join link goes in, which is all Outlook needs;
 * complete is false then.
 */
export function bodyWithTeamsBlock(newText: string, currentHtml: string, joinUrl: string): { html: string; complete: boolean } {
  const url = escapeHtml(joinUrl);
  const found = findTeamsBlock(currentHtml, joinUrl);
  const block = found ?? `<div>Microsoft Teams meeting<br>Join: <a href="${url}">${url}</a></div>`;
  return { html: `<html><body><div>${textToHtml(newText)}</div><br>${block}</body></html>`, complete: found !== null };
}
