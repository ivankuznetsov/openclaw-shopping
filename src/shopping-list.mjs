import { invalid } from "./validate.mjs";

const listNames = {wishlist: "Wishlist", shopping: "Shopping list"};
const pastedLink = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?=[/?#]))\S+/giu;

export function listName(key) {
  if (!Object.hasOwn(listNames, key)) invalid("choose wishlist or shopping");
  return listNames[key];
}

function control(name, action, label) {
  const key = name === "Wishlist" ? "wish" : "list";
  return {blocks:[{type:"buttons", buttons:[{label, action:{type:"callback", value:`shopping ${action} ${key}`}}]}]};
}

export function saveConfirmation(list, created) {
  const name = Object.values(listNames).find(name => name.toLowerCase() === list?.toLowerCase());
  if (!name || typeof created !== "boolean") invalid("a successful card save is required");
  const label = name.toLowerCase();
  const message = created ? `Added to your ${label}.` : `Already on your ${label}.`;
  return {message, presentation:control(name, "view", `View ${label}`)};
}

export function listMessages(name, titles, share) {
  if (!titles.length) return [{message:`Your ${name.toLowerCase()} is empty.`}];
  const heading = (share ? "My " : "Your ") + name.toLowerCase();
  const pages = [];
  let page = heading;
  for (const title of titles) {
    // Titles can be pasted links, including private checkout or signed URLs.
    let line = title.replace(/\s+/gu, " ").trim();
    if (share) line = line.replace(pastedLink, "[link omitted]");
    const entry = "\n• " + line;
    if (page.length + entry.length > 3900) {
      pages.push({message:page});
      page = heading + " (continued)";
    }
    page += entry;
  }
  pages.push({message:page});
  if (!share) pages.at(-1).presentation = control(name, "share", "Prepare to share");
  return pages;
}
