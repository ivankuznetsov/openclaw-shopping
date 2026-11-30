#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { listName, shareTitle } from "../src/shopping-list.mjs";
import { localToderoState, snapshotRequestId } from "../src/todero-state.mjs";

class ShopperError extends Error {}

function mcpEndpoint() {
  let url;
  try { url = new URL(process.env.OPENCLAW_SHOPPING_TODERO_MCP_URL ?? "https://todero.app/mcp"); } catch {}
  const localHttp = url?.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !localHttp) || url.username || url.password || url.search || url.hash) {
    throw new ShopperError("The configured Todero endpoint must use HTTPS or local loopback HTTP.");
  }
  return url;
}

function selectedTitles(kind) {
  const name = listName(kind);
  const cli = fileURLToPath(new URL("../bin/wants.mjs", import.meta.url));
  const read = spawnSync(process.execPath, [cli, "list", "titles", name], {encoding: "utf8", maxBuffer: 32 * 1024 * 1024});
  let result;
  try { result = JSON.parse(read.stdout); } catch {}
  if (result?.error?.code === "not_found") return [];
  if (read.status !== 0 || !result?.ok || !Array.isArray(result.data?.titles)) {
    throw new ShopperError("Could not read your local list.");
  }
  const titles = result.data.titles.map(shareTitle);
  if (titles.length > 100 || titles.some(title => [...title].length > 500 || !title.trim())) {
    throw new ShopperError("Todero accepts up to 100 items with titles of 1 to 500 characters.");
  }
  return titles;
}

async function mcpTools(endpoint, bearer) {
  let id = 0;
  let version = "2025-06-18";
  async function post(method, params, notification = false) {
    const request = { jsonrpc: "2.0", method };
    if (!notification) request.id = ++id;
    if (params) request.params = params;
    const headers = {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: "Bearer " + bearer,
    };
    if (method !== "initialize") headers["MCP-Protocol-Version"] = version;
    const response = await fetch(endpoint, {
      method: "POST", headers, body: JSON.stringify(request),
      redirect: "error", signal: AbortSignal.timeout(20000),
    });
    if (response.status === 401 || response.status === 403) throw new ShopperError("Todero declined access. Check the connected account’s permissions.");
    if (response.status === 429) throw new ShopperError("Todero is busy. Try again later.");
    if (!response.ok) throw new Error("Todero request failed");
    if (notification) return;
    const rpc = await response.json();
    if (rpc.jsonrpc !== "2.0" || rpc.id !== request.id || rpc.error || !rpc.result) throw new Error("Invalid MCP reply");
    return rpc.result;
  }
  const hello = await post("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "openclaw-shopping", version: "1" } });
  if (!["2025-03-26", "2025-06-18", "2025-11-25"].includes(hello.protocolVersion) || !hello.capabilities?.tools) {
    throw new Error("No compatible tools");
  }
  version = hello.protocolVersion;
  await post("notifications/initialized", null, true);
  return async (name, args) => {
    const result = await post("tools/call", { name, arguments: args });
    if (result.isError) {
      if (result.structuredContent?.code === "snapshot_unavailable") {
        if (args.kind === "wishlist") throw new ShopperError("That wishlist is no longer shared as saved. Check it in Todero.");
        if (args.kind === "shopping") throw new ShopperError("That shopping list is no longer available as a private copy. Check it in Todero.");
        throw new ShopperError("That list is no longer available. Check it in Todero.");
      }
      throw new Error("Tool failed");
    }
    return result.structuredContent ?? JSON.parse(result.content.find(item => item.type === "text").text);
  };
}

function resultLink(record, kind, endpoint, state, owner) {
  const raw = owner ? record.owner_url : record.share_url;
  if (typeof raw !== "string" || raw.includes(state.bearer)) throw new Error("Invalid result link");
  const url = new URL(raw);
  if (url.origin !== endpoint.origin || url.username || url.password) throw new Error("Unexpected result origin");
  if (owner) {
    const agentLink = url.pathname === "/mcp/open" && !url.search && /^#[\w-]{43}$/.test(url.hash);
    const userLink = url.pathname === "/tasks" && !url.hash && url.search === "?list_id=" + record.list_id;
    if (!(state.agentAccount ? agentLink : userLink)) throw new Error("Invalid private list link");
  } else if (kind !== "wishlist" || url.search || url.hash || !/^\/lists\/shared\/[\w-]+$/.test(url.pathname)) {
    throw new Error("Invalid wishlist share link");
  }
  return url.href;
}

async function main(args) {
  const [action, ref] = args;
  const opening = action === "open";
  const isKind = value => value === "wishlist" || value === "shopping";
  if (!(opening ? args.length === 2 && (isKind(ref) || /^[1-9]\d*$/.test(ref)) : args.length === 1 && isKind(action))) {
    throw new ShopperError("Usage: todero-list.mjs wishlist|shopping or open wishlist|shopping|<list-id>");
  }
  const titles = opening ? null : selectedTitles(action);
  if (titles?.length === 0) return {ok: false, message: "Your " + listName(action).toLowerCase() + " is empty."};
  const endpoint = mcpEndpoint();
  let state;
  try {
    state = localToderoState(endpoint, !opening);
  } catch {
    throw new ShopperError(opening ? "No saved Todero list is available for this account." : "Could not securely access your local Todero connection.");
  }
  const tool = await mcpTools(endpoint, state.bearer);
  let accountId;
  if (!opening || (!state.agentAccount && isKind(ref))) {
    const account = await tool(state.agentAccount ? "create_account" : "account_info", {});
    accountId = account?.account_id;
    if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new Error("Invalid account receipt");
  }
  let listId;
  if (opening) {
    try {
      listId = isKind(ref) ? state.latest(ref, accountId) : Number(ref);
    } catch {
      throw new ShopperError("No saved Todero list is available for this account.");
    }
    if (!Number.isSafeInteger(listId) || listId <= 0) throw new ShopperError("A valid saved Todero list is required.");
  }
  const record = opening
    ? await tool("open_list", {list_id: listId})
    : await tool("save_list", {kind: action, titles, request_id: snapshotRequestId(action, titles)});
  if (!record || !Number.isSafeInteger(record.list_id) || record.list_id <= 0 || !isKind(record.list_type)) throw new Error("Invalid list receipt");
  if (opening && record.list_id !== listId) throw new Error("Wrong list ID");
  const expectedKind = opening ? ref : action;
  if (isKind(expectedKind) && record.list_type !== expectedKind) throw new Error("Wrong list type");
  if (!opening && action === "shopping" && record.share_url) throw new Error("Unexpected public link");
  const owner = opening || action === "shopping";
  const link = resultLink(record, record.list_type, endpoint, state, owner);
  const receipt = {ok: true, list_id: record.list_id, list_type: record.list_type};
  if (owner) {
    receipt.owner_url = link;
    receipt.message = (opening ? "Your private Todero link" : "Saved your shopping list to Todero. Your private link") + "\n" + link;
  } else {
    receipt.share_url = link;
    receipt.message = "Here’s your wishlist link.\n" + link;
  }
  if (!opening) {
    try {
      state.remember(action, record.list_id, accountId);
    } catch {
      receipt.message += "\nKeep list ID " + record.list_id + " to open it again.";
    }
  }
  return receipt;
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  // Remote error text can contain private data or arbitrary instructions.
  console.error(error instanceof ShopperError ? error.message : "Todero didn’t confirm the request. You can try again.");
  process.exitCode = 1;
}
