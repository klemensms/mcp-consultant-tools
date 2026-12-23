/**
 * New text for an event that is a Teams meeting. Outlook decides from the body:
 * when an update leaves the join URL out of it, the Teams meeting is switched
 * off and its link is gone for good (switching it on again issues a new link).
 * So the block Outlook wrote is lifted out of the current body and put under
 * the new text.
 */
import { JSDOM } from 'jsdom';

/** The heading Outlook opens the block with, not a sentence that mentions Teams. */
const isHeading = (text: string) => /^Microsoft Teams\b/i.test(text) && text.length <= 40;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function textToHtml(text: string): string {
  return escapeHtml(text)
    .replace(/https?:\/\/[^\s<>()]+[^\s<>().,;:!?]/g, (url) => `<a href="${url}">${url}</a>`)
    .replace(/ {2}/g, ' &nbsp;')
    .replace(/\r?\n/g, '<br>');
}

/** The Teams block in an event body, as HTML, or null when it is not recognised. */
function findTeamsBlock(html: string, joinUrl: string): string | null {
  const { document } = new JSDOM(html).window;
  const links = Array.from(document.querySelectorAll('a')).filter((a) => a.getAttribute('href') === joinUrl);
  const link = links[links.length - 1];
  if (!link) return null;

  // The last heading before the link: an older, dead block may sit above the live one.
  const walker = document.createTreeWalker(document.body, 4 /* SHOW_TEXT */);
  let heading: Node | null = null;
  for (let node = walker.nextNode(); node && !link.contains(node); node = walker.nextNode()) {
    if (isHeading((node.textContent ?? '').trim())) heading = node;
  }
  if (!heading) return null;

  // The smallest element that holds both, and its child where the block starts.
  let start: Node = heading;
  while (!start.parentNode!.contains(link)) start = start.parentNode!;
  const holder = start.parentNode as Element;
  if (holder.classList.contains('me-email-text')) {
    return holder.outerHTML;
  }
  const block = document.createElement('div');
  for (let node: Node | null = start; node; node = node.nextSibling) {
    block.appendChild(node.cloneNode(true));
  }
  return block.outerHTML;
}

/** The body to send, as HTML: the new text, then the Teams block, or at least the join link. */
export function bodyWithTeamsBlock(newText: string, currentHtml: string, joinUrl: string): string {
  const url = escapeHtml(joinUrl);
  const block = findTeamsBlock(currentHtml, joinUrl)
    ?? `<div>Microsoft Teams meeting<br>Join: <a href="${url}">${url}</a></div>`;
  return `<html><body><div>${textToHtml(newText)}</div><br>${block}</body></html>`;
}
