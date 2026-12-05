// Pure additive, deduplicated two-way sync planner and wishlist-safe field
// sanitizer for Todero. Offline module: performs no network or process calls.
const PRIVATE_URL_PATH = /(?:^|\/)(?:checkouts?|cart|orders?|mcp\/open|account|auth|login|signin|sign-in|session|oauth|payment|billing)(?:\/|$)/i;
const PRIVATE_QUERY_PARAM = /^(?:token|access_token|auth|sig|signature|session|secret|key|password|checkout|order_token|api_key)$/i;
const TRACKING_QUERY_PARAM = /^(?:utm_[a-z0-9_]+|_gsid|fbclid|gclid|gbraid|wbraid|msclkid|dclid|ttclid|yclid|igshid|srsltid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok|ref|ref_src)$/i;
const SECRET_PATTERN = /\b(?:Bearer\s+[A-Za-z0-9._~-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{20,})\b/i;
const EMBEDDED_ANY_URL = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?=[/?#]))\S+/giu;

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".localhost")) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = ipv4.slice(1).map(Number);
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function luhnValid(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function looksLikePaymentOrSecret(text) {
  if (SECRET_PATTERN.test(text)) return true;
  for (const match of text.matchAll(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g)) {
    const digits = match[0].replace(/[ -]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return true;
  }
  return false;
}

function cleanRawTitle(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/gu, " ").trim();
}

function sanitizeTitleUrls(raw) {
  let extractedLink = null;
  let omittedLink = false;
  const text = String(raw ?? "").replace(EMBEDDED_ANY_URL, match => {
    let candidate = match;
    let trailing = "";
    while (candidate.length > 0 && /[.,;:!?)]$/.test(candidate)) {
      if (candidate.endsWith(")") && (candidate.match(/\(/g)?.length ?? 0) >= (candidate.match(/\)/g)?.length ?? 0)) {
        break;
      }
      trailing = candidate.slice(-1) + trailing;
      candidate = candidate.slice(0, -1);
    }
    const checked = syncableLink(candidate);
    if (!checked.omitted && checked.value) {
      if (!extractedLink) extractedLink = checked.value;
      return checked.value + trailing;
    }
    omittedLink = true;
    return "[link omitted]" + trailing;
  });
  return { text, extractedLink, omittedLink };
}

export function syncableTitle(raw) {
  if (typeof raw !== "string") return null;
  const { text } = sanitizeTitleUrls(raw);
  const cleaned = cleanRawTitle(text);
  if (!cleaned || [...cleaned].length > 500) return null;
  return cleaned;
}

export function syncableLink(raw) {
  if (raw === null || raw === undefined) return { value: null, omitted: false };
  if (typeof raw !== "string") return { value: null, omitted: true };
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, omitted: false };
  if (trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) return { value: null, omitted: true };
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { value: null, omitted: true };
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
    return { value: null, omitted: true };
  }
  if (isPrivateHost(url.hostname)) return { value: null, omitted: true };
  if (PRIVATE_URL_PATH.test(url.pathname)) return { value: null, omitted: true };
  for (const [key] of url.searchParams) {
    if (PRIVATE_QUERY_PARAM.test(key)) return { value: null, omitted: true };
  }
  return { value: url.href, omitted: false };
}

export function canonicalMatchUrl(raw) {
  const checked = syncableLink(raw);
  if (!checked.value) return null;
  const url = new URL(checked.value);
  let host = url.hostname.toLowerCase();
  if (host.startsWith("www.") && host.slice(4).includes(".")) host = host.slice(4);
  const port = url.port ? `:${url.port}` : "";
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const kept = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (TRACKING_QUERY_PARAM.test(key)) continue;
    kept.push([key, value]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  const query = kept.length ? "?" + new URLSearchParams(kept).toString() : "";
  return `https://${host}${port}${pathname}${query}`;
}

export function normalizeMatchTitle(title) {
  return String(title ?? "")
    .replace(EMBEDDED_ANY_URL, " ")
    .replace(/\[link omitted\]/gi, " ")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function syncableVariant(raw, kind) {
  if (kind !== "wishlist") return { value: null, unsupported: raw != null && String(raw).trim() !== "" };
  if (raw === null || raw === undefined) return { value: null, unsupported: false };
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return { value: null, unsupported: false };
  if ([...cleaned].length > 500) return { value: [...cleaned].slice(0, 500).join(""), unsupported: false };
  return { value: cleaned, unsupported: false };
}

export function syncableNotes(raw) {
  if (raw === null || raw === undefined) return { value: null, omitted: false };
  const cleaned = String(raw).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
  if (!cleaned) return { value: null, omitted: false };
  if (looksLikePaymentOrSecret(cleaned)) return { value: null, omitted: true };
  if ([...cleaned].length > 2000) return { value: [...cleaned].slice(0, 2000).join(""), omitted: false };
  return { value: cleaned, omitted: false };
}

export function localBucket(status) {
  if (status === "active") return "active";
  if (status === "purchased") return "done";
  return "archived";
}

export function remoteBucket(remoteItem) {
  if (remoteItem.archived) return "archived";
  if (remoteItem.status === "done") return "done";
  return "active";
}

export function localToSyncFields(item, kind) {
  const rawTitle = typeof item.title === "string" ? item.title : "";
  const titleUrlInfo = sanitizeTitleUrls(rawTitle);
  const cleanedTitle = cleanRawTitle(titleUrlInfo.text);
  const title = cleanedTitle && [...cleanedTitle].length <= 500 ? cleanedTitle : null;

  const explicitLink = syncableLink(item.link);
  const link = explicitLink.value ?? titleUrlInfo.extractedLink ?? null;
  const omittedLink = explicitLink.omitted || titleUrlInfo.omittedLink;

  const variantRes = syncableVariant(item.variant, kind);
  const notesRes = syncableNotes(item.notes);
  return {
    fields: {
      title,
      link,
      variant: variantRes.value,
      notes: notesRes.value,
      bucket: localBucket(item.status),
    },
    omittedLink,
    omittedNotes: notesRes.omitted,
    unsupportedVariant: variantRes.unsupported,
  };
}

export function remoteToSyncFields(remoteItem, kind) {
  const rawTitle = cleanRawTitle(remoteItem.title);
  const titleUrlInfo = sanitizeTitleUrls(rawTitle);
  const explicitLink = syncableLink(remoteItem.link);
  const link = explicitLink.value ?? titleUrlInfo.extractedLink ?? null;
  const variantRes = syncableVariant(remoteItem.variant, kind);
  const notesRes = syncableNotes(remoteItem.notes);
  return {
    title: rawTitle,
    link,
    variant: variantRes.value,
    notes: notesRes.value,
    bucket: remoteBucket(remoteItem),
  };
}

function eq(a, b) {
  return (a ?? null) === (b ?? null);
}

function sameFields(a, b) {
  return eq(a.title, b.title) && eq(a.link, b.link) && eq(a.variant, b.variant) && eq(a.notes, b.notes) && eq(a.bucket, b.bucket);
}

function fieldsToRemoteCreatePayload(fields, kind, { includeExternalId } = {}) {
  const payload = {
    title: fields.title,
    link: fields.link ?? null,
    notes: fields.notes ?? null,
    status: fields.bucket === "done" ? "done" : "todo",
    archived: fields.bucket === "archived",
  };
  if (kind === "wishlist") payload.variant = fields.variant ?? null;
  if (includeExternalId != null) payload.external_id = includeExternalId;
  return payload;
}

function fieldsToRemoteUpdatePayload(merged, rFields, remote, kind, { itemId, includeExternalId } = {}) {
  const payload = {};
  if (itemId != null) payload.item_id = itemId;
  if (includeExternalId != null) payload.external_id = includeExternalId;
  if (sameFields(merged, rFields)) return payload;

  payload.title = eq(merged.title, rFields.title) ? remote.title : merged.title;
  if (!eq(merged.link, rFields.link)) payload.link = merged.link ?? null;
  if (kind === "wishlist" && !eq(merged.variant, rFields.variant)) payload.variant = merged.variant ?? null;
  if (!eq(merged.notes, rFields.notes)) payload.notes = merged.notes ?? null;
  if (!eq(merged.bucket, rFields.bucket)) {
    payload.status = merged.bucket === "done" ? "done" : "todo";
    payload.archived = merged.bucket === "archived";
  }
  return payload;
}

function parseMillis(ts) {
  const ms = Date.parse(ts ?? "");
  return Number.isNaN(ms) ? 0 : ms;
}

function normalizeOptionalText(value) {
  if (value === null || value === undefined) return null;
  const cleaned = String(value).replace(/\s+/gu, " ").trim().toLowerCase();
  return cleaned || null;
}

// Compute a deterministic, additive, deduplicated sync or pull plan between
// local wants items and remote Todero items.
// - In mode="pull", no remote mutations are emitted.
// - In mode="sync", existing Todero items are NEVER archived or deleted;
//   explicit remote removal happens only via `todero-list.mjs remove`.
export function planSync({ kind, localItems, remoteItems, syncState, mode = "sync" }) {
  const pullOnly = mode === "pull";
  const localById = new Map(localItems.map(item => [item.id, item]));
  const remoteById = new Map(remoteItems.map(item => [item.item_id, item]));
  const prevEntries = syncState?.items ?? {};

  const localInfoById = new Map(localItems.map(item => [item.id, localToSyncFields(item, kind)]));
  const remoteFieldsById = new Map(remoteItems.map(item => [item.item_id, remoteToSyncFields(item, kind)]));

  const matchedLocal = new Set();
  const matchedRemote = new Set();
  const pairs = []; // { local, remote, baseline, hadBaseline }

  // 1. Match items previously recorded in local sync state.
  for (const [localId, meta] of Object.entries(prevEntries)) {
    const local = localById.get(localId);
    const remote = remoteById.get(meta.todero_id);
    if (local && remote) {
      matchedLocal.add(local.id);
      matchedRemote.add(remote.item_id);
      pairs.push({ local, remote, baseline: meta.baseline, hadBaseline: true });
    }
  }

  // 2. Match items linked via Todero's external_id (e.g. fresh/recovered state).
  for (const remote of remoteItems) {
    if (matchedRemote.has(remote.item_id) || !remote.external_id) continue;
    const local = localById.get(remote.external_id);
    if (!local || matchedLocal.has(local.id)) continue;
    matchedLocal.add(local.id);
    matchedRemote.add(remote.item_id);
    const prev = prevEntries[local.id];
    pairs.push({ local, remote, baseline: prev?.baseline ?? null, hadBaseline: Boolean(prev?.baseline) });
  }

  const localCreates = [];
  const localUpdates = [];
  const remoteUpserts = [];
  const remoteDeletes = []; // Always empty during sync/pull; explicit removal only.
  const unchanged = [];
  const conflicts = [];
  const warnings = [];

  // 3. Reconcile previously mapped items missing on one side.
  //    - If deleted locally (!local && remote): NEVER archive/delete in Todero;
  //      leave remote unmatched so step 4 can re-adopt or step 7 can re-pull it.
  //    - If deleted remotely (local && !remote): archive unchanged local copy.
  for (const [localId, meta] of Object.entries(prevEntries)) {
    const local = localById.get(localId);
    const remote = remoteById.get(meta.todero_id);
    if (local && remote) continue;

    if (local && !remote) {
      matchedLocal.add(local.id);
      const lInfo = localInfoById.get(local.id);
      if (local.status === "active") {
        if (meta.baseline && sameFields(lInfo.fields, meta.baseline)) {
          localUpdates.push({
            local_id: local.id,
            todero_id: null,
            dropMapping: true,
            patch: {},
            bucketAction: "archive",
            baseline: null,
          });
        } else {
          // Local was edited after remote delete: keep local item, drop stale mapping, report conflict.
          conflicts.push({
            local_id: local.id,
            todero_id: meta.todero_id,
            field: "item",
            winner: "local",
            reason: "remote_deleted_local_modified",
          });
        }
      }
    }
  }

  // 4. Adopt & deduplicate unmapped active local items against all unmapped
  //    non-archived remote items (active AND done/received, preferring active).
  //    Tier priority: canonical product URL first, then normalized title.
  const unmappedActiveLocal = localItems.filter(item => !matchedLocal.has(item.id) && item.status === "active");
  const unmappedNonArchivedRemote = remoteItems.filter(
    item => !matchedRemote.has(item.item_id) && remoteBucket(item) !== "archived"
  );

  function pickBestRemote(candidates, lCanonicalUrl, lNormTitle) {
    if (!candidates.length) return null;
    const sorted = [...candidates].sort((a, b) => {
      const aActive = remoteBucket(a) === "active" ? 0 : 1;
      const bActive = remoteBucket(b) === "active" ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      const aTitleMatch = lNormTitle && normalizeMatchTitle(a.title) === lNormTitle ? 0 : 1;
      const bTitleMatch = lNormTitle && normalizeMatchTitle(b.title) === lNormTitle ? 0 : 1;
      if (aTitleMatch !== bTitleMatch) return aTitleMatch - bTitleMatch;
      const aUrl = canonicalMatchUrl(remoteFieldsById.get(a.item_id).link);
      const bUrl = canonicalMatchUrl(remoteFieldsById.get(b.item_id).link);
      const aCompat = (!lCanonicalUrl || !aUrl || aUrl === lCanonicalUrl) ? 0 : 1;
      const bCompat = (!lCanonicalUrl || !bUrl || bUrl === lCanonicalUrl) ? 0 : 1;
      return aCompat - bCompat;
    });
    return sorted[0];
  }

  // Pass 4a: canonical normalized product URL match.
  for (const local of unmappedActiveLocal) {
    if (matchedLocal.has(local.id)) continue;
    const lFields = localInfoById.get(local.id).fields;
    const lUrl = canonicalMatchUrl(lFields.link);
    if (!lUrl) continue;
    const lNormTitle = normalizeMatchTitle(lFields.title ?? local.title);
    const urlMatches = unmappedNonArchivedRemote.filter(
      r => !matchedRemote.has(r.item_id) && canonicalMatchUrl(remoteFieldsById.get(r.item_id).link) === lUrl
    );
    const candidate = pickBestRemote(urlMatches, lUrl, lNormTitle);
    if (candidate) {
      matchedLocal.add(local.id);
      matchedRemote.add(candidate.item_id);
      pairs.push({ local, remote: candidate, baseline: null, hadBaseline: false });
    }
  }

  // Pass 4b: normalized title match (punctuation/em-dash/case/URL-insensitive).
  for (const local of unmappedActiveLocal) {
    if (matchedLocal.has(local.id)) continue;
    const lFields = localInfoById.get(local.id).fields;
    const lNormTitle = normalizeMatchTitle(lFields.title ?? local.title);
    if (!lNormTitle) continue;
    const lUrl = canonicalMatchUrl(lFields.link);
    const titleMatches = unmappedNonArchivedRemote.filter(
      r => !matchedRemote.has(r.item_id) && normalizeMatchTitle(r.title) === lNormTitle
    );
    const candidate = pickBestRemote(titleMatches, lUrl, lNormTitle);
    if (candidate) {
      matchedLocal.add(local.id);
      matchedRemote.add(candidate.item_id);
      pairs.push({ local, remote: candidate, baseline: null, hadBaseline: false });
    }
  }

  // 5. Merge every matched pair.
  //    - Newly adopted (!hadBaseline): preserve every non-empty Todero field
  //      (title, link, variant, notes, status/bucket); only fill fields missing
  //      (null) in Todero from OpenClaw.
  //    - Previously synced (hadBaseline): three-way per-field merge, never
  //      archiving an existing non-archived Todero item during sync.
  const fieldsList = kind === "wishlist" ? ["title", "link", "variant", "notes", "bucket"] : ["title", "link", "notes", "bucket"];

  for (const { local, remote, baseline, hadBaseline } of pairs) {
    const lInfo = localInfoById.get(local.id);
    if (lInfo.omittedLink) warnings.push({ code: "private_link_omitted", local_id: local.id, title: local.title });
    if (lInfo.omittedNotes) warnings.push({ code: "private_notes_omitted", local_id: local.id, title: local.title });
    const lFields = lInfo.fields;
    const rFields = remoteFieldsById.get(remote.item_id);
    // wants represents remotely checked-off ("done") items as "archived" locally
    // (never inventing a purchase record). Treat archived local + done baseline
    // as unchanged so a later sync does not archive the checked-off Todero item.
    const effectiveLocalBucket = (local.status === "archived" && hadBaseline && baseline?.bucket === "done")
      ? "done"
      : lFields.bucket;
    const effectiveLocal = { ...lFields, bucket: effectiveLocalBucket };
    const merged = { ...effectiveLocal };
    const sameRawTitle = cleanRawTitle(local.title) === rFields.title;

    for (const field of fieldsList) {
      const lv = effectiveLocal[field] ?? null;
      const rv = rFields[field] ?? null;
      if (eq(lv, rv)) {
        merged[field] = lv;
        continue;
      }

      if (field === "title" && sameRawTitle) {
        merged.title = rv;
        continue;
      }

      if (pullOnly) {
        if (hadBaseline && baseline) {
          const bv = baseline[field] ?? null;
          const lChanged = !eq(lv, bv);
          const rChanged = !eq(rv, bv);
          if (rChanged && !lChanged) {
            merged[field] = rv;
          } else if (lChanged && !rChanged) {
            merged[field] = lv;
          } else {
            merged[field] = rv;
            conflicts.push({ local_id: local.id, todero_id: remote.item_id, field, winner: "remote", local_value: lv, remote_value: rv });
          }
        } else {
          merged[field] = rv !== null ? rv : lv;
        }
        continue;
      }

      if (hadBaseline && baseline) {
        if (field === "link" && lInfo.omittedLink && rv !== null) {
          merged.link = rv;
          continue;
        }
        if (field === "notes" && lInfo.omittedNotes && rv !== null) {
          merged.notes = rv;
          continue;
        }
        const bv = baseline[field] ?? null;
        const lChanged = !eq(lv, bv);
        const rChanged = !eq(rv, bv);
        if (lChanged && !rChanged) {
          merged[field] = lv;
        } else if (!lChanged && rChanged) {
          merged[field] = rv;
        } else {
          // Both changed the same field differently: newer timestamp wins, report conflict.
          const winner = parseMillis(local.updated_at) > parseMillis(remote.updated_at) ? "local" : "remote";
          merged[field] = winner === "local" ? lv : rv;
          conflicts.push({
            local_id: local.id,
            todero_id: remote.item_id,
            field,
            winner,
            local_value: lv,
            remote_value: rv,
          });
        }
      } else {
        // First-time link / adoption: NEVER overwrite existing non-empty Todero
        // fields; only fill in fields that are missing (null) in Todero.
        if (rv !== null) {
          merged[field] = rv;
          if (lv !== null) {
            const minorTitleDiff = field === "title" && normalizeMatchTitle(lv) === normalizeMatchTitle(rv);
            const minorLinkDiff = field === "link" && canonicalMatchUrl(lv) !== null && canonicalMatchUrl(lv) === canonicalMatchUrl(rv);
            if (!minorTitleDiff && !minorLinkDiff) {
              conflicts.push({
                local_id: local.id,
                todero_id: remote.item_id,
                field,
                winner: "remote",
                local_value: lv,
                remote_value: rv,
              });
            }
          }
        } else {
          merged[field] = lv;
        }
      }
    }

    // Never archive an existing non-archived Todero item during sync.
    if (!pullOnly && rFields.bucket !== "archived" && merged.bucket === "archived") {
      merged.bucket = rFields.bucket;
    }

    // Build local patch only for fields that differ from stored local fields (and protect local private links/notes).
    const storedLocalLink = syncableLink(local.link);
    const localPatch = {};
    if (!eq(merged.title, lFields.title) && !eq(merged.title, cleanRawTitle(local.title)) && merged.title) {
      localPatch.title = merged.title;
    }
    if (!eq(merged.link, storedLocalLink.value)) {
      if (merged.link !== null || !storedLocalLink.omitted) localPatch.link = merged.link;
    }
    if (kind === "wishlist" && !eq(merged.variant, lFields.variant)) {
      localPatch.variant = merged.variant;
    }
    if (!eq(merged.notes, lFields.notes)) {
      if (merged.notes !== null || !lInfo.omittedNotes) localPatch.notes = merged.notes;
    }

    let bucketAction = null;
    if (!eq(merged.bucket, effectiveLocalBucket)) {
      if (merged.bucket === "active" && local.status === "archived") {
        bucketAction = "reopen";
      } else if ((merged.bucket === "archived" || merged.bucket === "done") && local.status === "active") {
        bucketAction = "archive";
      }
    }

    const needsLocal = Object.keys(localPatch).length > 0 || bucketAction !== null;
    const needsRemote = !pullOnly && (!sameFields(merged, rFields) || remote.external_id !== local.id);

    const savedBaseline = pullOnly ? rFields : merged;
    if (needsLocal) {
      localUpdates.push({
        local_id: local.id,
        todero_id: remote.item_id,
        patch: localPatch,
        bucketAction,
        baseline: savedBaseline,
        remote_updated_at: remote.updated_at,
      });
    }
    if (needsRemote) {
      remoteUpserts.push({
        local_id: local.id,
        item_id: remote.item_id,
        external_id: local.id,
        payload: fieldsToRemoteUpdatePayload(merged, rFields, remote, kind, {
          itemId: remote.item_id,
          includeExternalId: local.id,
        }),
        baseline: merged,
        reason: sameFields(merged, rFields) ? "bind" : "update",
      });
    }
    if (!needsLocal && !needsRemote) {
      unchanged.push({
        local_id: local.id,
        todero_id: remote.item_id,
        baseline: savedBaseline,
        remote_updated_at: remote.updated_at,
        local_updated_at: local.updated_at,
      });
    }
  }

  // 6. Push remaining unmapped active local items (sync mode only), skipping any
  //    duplicate already represented on the non-archived Todero list or queued.
  if (!pullOnly) {
    const remoteRepresented = remoteItems
      .filter(r => remoteBucket(r) !== "archived")
      .map(r => ({
        canonicalUrl: canonicalMatchUrl(remoteFieldsById.get(r.item_id).link),
        normTitle: normalizeMatchTitle(r.title),
      }));

    for (const local of localItems) {
      if (matchedLocal.has(local.id) || local.status !== "active") continue;
      const lInfo = localInfoById.get(local.id);
      if (!lInfo.fields.title) {
        warnings.push({ code: "invalid_title_skipped", local_id: local.id });
        continue;
      }
      if (lInfo.omittedLink) warnings.push({ code: "private_link_omitted", local_id: local.id, title: local.title });
      if (lInfo.omittedNotes) warnings.push({ code: "private_notes_omitted", local_id: local.id, title: local.title });

      const lUrl = canonicalMatchUrl(lInfo.fields.link);
      const lNormTitle = normalizeMatchTitle(lInfo.fields.title);
      const alreadyOnRemote = remoteRepresented.some(entry =>
        (lUrl && entry.canonicalUrl && entry.canonicalUrl === lUrl) ||
        (lNormTitle && entry.normTitle && entry.normTitle === lNormTitle && (!lUrl || !entry.canonicalUrl || entry.canonicalUrl === lUrl))
      );
      if (alreadyOnRemote) continue;

      remoteUpserts.push({
        local_id: local.id,
        item_id: null,
        external_id: local.id,
        payload: fieldsToRemoteCreatePayload(lInfo.fields, kind, { includeExternalId: local.id }),
        baseline: lInfo.fields,
        reason: "create",
      });
      remoteRepresented.push({ canonicalUrl: lUrl, normTitle: lNormTitle });
    }
  }

  // 7. Pull remaining unmapped active remote items into local wants, skipping
  //    exact duplicates already present locally (while leaving Todero untouched).
  const archivedBySync = new Set(
    localUpdates.filter(u => u.bucketAction === "archive").map(u => u.local_id)
  );
  const localRepresented = localItems
    .filter(i => i.status === "active" && !archivedBySync.has(i.id))
    .map(i => {
      const f = localInfoById.get(i.id).fields;
      return {
        canonicalUrl: canonicalMatchUrl(f.link),
        normTitle: normalizeMatchTitle(f.title ?? i.title),
        variant: normalizeOptionalText(f.variant),
        notes: normalizeOptionalText(f.notes),
      };
    });

  for (const remote of remoteItems) {
    if (matchedRemote.has(remote.item_id)) continue;
    const rFields = remoteFieldsById.get(remote.item_id);
    if (rFields.bucket !== "active" || !rFields.title) continue;

    const rUrl = canonicalMatchUrl(rFields.link);
    const rNormTitle = normalizeMatchTitle(rFields.title);
    const rVariant = normalizeOptionalText(rFields.variant);
    const rNotes = normalizeOptionalText(rFields.notes);
    const alreadyInLocal = localRepresented.some(entry =>
      (rUrl && entry.canonicalUrl && entry.canonicalUrl === rUrl) ||
      (
        rNormTitle && entry.normTitle && entry.normTitle === rNormTitle &&
        (!rUrl || !entry.canonicalUrl || entry.canonicalUrl === rUrl) &&
        (!rVariant || !entry.variant || entry.variant === rVariant) &&
        (!rNotes || !entry.notes || entry.notes === rNotes)
      )
    );
    if (alreadyInLocal) continue;

    localCreates.push({
      todero_id: remote.item_id,
      fields: rFields,
      remote_updated_at: remote.updated_at,
    });
    localRepresented.push({ canonicalUrl: rUrl, normTitle: rNormTitle, variant: rVariant, notes: rNotes });
  }

  return { localCreates, localUpdates, remoteUpserts, remoteDeletes, unchanged, conflicts, warnings };
}
