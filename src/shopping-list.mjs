import { invalid } from "./validate.mjs";

const MAX_LIST_PAGE_UNITS = 3900;
const listNames = Object.assign(Object.create(null), { wishlist: "Wishlist", shopping: "Shopping list" });
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_OR_BIDI = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const pastedLink = /(?:(?:^|(?<=[\s(\[<{"'_,:;]))[a-z][a-z0-9+.-]*:\/\/\S+|(?:^|(?<=[\s(\[<{"']))(?:mailto|tel):[^\s)\]>]+|(?:^|(?<=[\s(\[<{"']))\/\/(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}\S*|\bwww\.\S+|\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?::\d{1,5})?(?=[/?#])\S+|\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}:\d{1,5}\S*|\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?[/?#]\S*|\b(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}\S*)/giu;

export function listName(key) {
  if (typeof key !== "string" || !Object.hasOwn(listNames, key)) invalid("choose wishlist or shopping");
  return listNames[key];
}

function canonicalListName(name) {
  if (typeof name !== "string") invalid("choose Wishlist or Shopping list");
  const lower = name.trim().toLowerCase();
  const match = Object.values(listNames).find(n => n.toLowerCase() === lower);
  if (!match) invalid("choose Wishlist or Shopping list");
  return match;
}

function listButton(name, action, label) {
  const key = name === "Wishlist" ? "wish" : "list";
  return { label, action: { type: "callback", value: `shopping ${action} ${key}` } };
}

function controls(...buttons) {
  return { blocks: [{ type: "buttons", buttons }] };
}

function cleanTitleText(title) {
  if (typeof title !== "string") invalid("list item title must be a string");
  return title.replace(ANSI_ESCAPE, "").replace(CONTROL_OR_BIDI, " ").replace(/\s+/gu, " ").trim();
}

export function shareTitle(title) {
  return cleanTitleText(title).replace(pastedLink, match => {
    let candidate = match;
    let trailing = "";
    while (candidate.length > 0 && /[)\]}>]$/.test(candidate)) {
      const ch = candidate.slice(-1);
      const open = ch === ")" ? "(" : ch === "]" ? "[" : ch === "}" ? "{" : "<";
      const opens = candidate.split(open).length - 1;
      const closes = candidate.split(ch).length - 1;
      if (opens >= closes) break;
      trailing = ch + trailing;
      candidate = candidate.slice(0, -1);
    }
    return "[link omitted]" + trailing;
  });
}

export function saveConfirmation(list, created) {
  if (typeof list !== "string" || typeof created !== "boolean") invalid("a successful card save is required");
  const name = Object.values(listNames).find(n => n.toLowerCase() === list.toLowerCase());
  if (!name) invalid("a successful card save is required");
  const label = name.toLowerCase();
  const message = created ? `Added to your ${label}.` : `Already on your ${label}.`;
  return { message, presentation: controls(listButton(name, "view", `View ${label}`)) };
}

function splitUtf16Safe(text, maxUnits) {
  const chunks = [];
  let rest = text;
  while (rest.length > maxUnits) {
    let cut = maxUnits;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export function listMessages(name, titles, share) {
  const canonical = canonicalListName(name);
  if (!Array.isArray(titles)) invalid("list titles must be an array");
  if (!titles.length) return [{ message: `Your ${canonical.toLowerCase()} is empty.` }];
  const heading = (share ? "My " : "Your ") + canonical.toLowerCase();
  const contHeading = heading + " (continued)";
  const pages = [];
  let page = heading;
  let pageHasItems = false;

  for (const title of titles) {
    // Titles can be pasted links, including private checkout or signed URLs.
    const line = share ? shareTitle(title) : cleanTitleText(title);
    const maxFirstChunk = MAX_LIST_PAGE_UNITS - contHeading.length - "\n• ".length;
    const chunks = line.length <= maxFirstChunk ? [line] : splitUtf16Safe(line, maxFirstChunk);
    for (let i = 0; i < chunks.length; i += 1) {
      const entry = (i === 0 ? "\n• " : "\n  ") + chunks[i];
      if (pageHasItems && page.length + entry.length > MAX_LIST_PAGE_UNITS) {
        pages.push({ message: page });
        page = contHeading;
        pageHasItems = false;
      }
      page += entry;
      pageHasItems = true;
    }
  }
  pages.push({ message: page });
  if (!share) {
    const toderoLabel = canonical === "Wishlist" ? "Share to Todero" : "Save to Todero";
    pages.at(-1).presentation = controls(listButton(canonical, "share", "Share"), listButton(canonical, "todero", toderoLabel));
  }
  return pages;
}
