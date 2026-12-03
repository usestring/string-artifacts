import { LINKS_TAG, openingLength, STORAGE_TAG } from "../content";

/** `html` as the content host serves a person a page that saves nothing: its storage script after its opening, then `closing`. */
export function asServed(html: string, closing = LINKS_TAG): string {
  const at = openingLength(html);
  return `${html.slice(0, at)}${STORAGE_TAG}${html.slice(at)}${closing}`;
}

/** A served page without its storage script, for a page whose script carries what a viewer saved. */
export const withoutStorage = (html: string): string => html.replace(/<script data-string-artifacts="storage"[^>]*>[\s\S]*?<\/script>/, "");

/** A served page without its error reporter, which page_errors.test.ts covers. */
export const withoutReporter = (html: string): string => html.replace(/<script data-string-artifacts="errors">[\s\S]*?<\/script>/, "");
