// Pure two-way sync planner and wishlist-safe field sanitizer for Todero.
// Offline module: performs no network or process calls.
import { shareTitle } from "./shopping-list.mjs";

const PRIVATE_URL_PATH = /(?:^|\/)(?:checkouts?|cart|orders?|mcp\/open|account|auth|login|signin|sign-in|session|oauth|payment|billing)(?:\/|$)/i;
const PRIVATE_QUERY_PARAM = /^(?:token|access_token|auth|sig|signature|session|secret|key|password|checkout|order_token|api_key)$/i;
const SECRET_PATTERN = /\b(?:Bearer\s+[A-Za-z0-9._~-]{12,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{20,})\b/i;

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

export function syncableTitle(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = shareTitle(raw).replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/gu, " ").trim();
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
  const title = syncableTitle(item.title);
  const linkRes = syncableLink(item.link);
  const variantRes = syncableVariant(item.variant, kind);
  const notesRes = syncableNotes(item.notes);
  return {
    fields: {
      title,
      link: linkRes.value,
      variant: variantRes.value,
      notes: notesRes.value,
      bucket: localBucket(item.status),
    },
    omittedLink: linkRes.omitted,
    omittedNotes: notesRes.omitted,
    unsupportedVariant: variantRes.unsupported,
  };
}

export function remoteToSyncFields(remoteItem, kind) {
  const title = syncableTitle(remoteItem.title) ?? String(remoteItem.title ?? "").trim();
  const linkRes = syncableLink(remoteItem.link);
  const variantRes = syncableVariant(remoteItem.variant, kind);
  const notesRes = syncableNotes(remoteItem.notes);
  return {
    title,
    link: linkRes.value,
    variant: variantRes.value,
    notes: notesRes.value,
    bucket: remoteBucket(remoteItem),
  };
}

function normalizeMatchTitle(title) {
  return String(title ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
}

function eq(a, b) {
  return (a ?? null) === (b ?? null);
}

function sameFields(a, b) {
  return eq(a.title, b.title) && eq(a.link, b.link) && eq(a.variant, b.variant) && eq(a.notes, b.notes) && eq(a.bucket, b.bucket);
}

function fieldsToRemotePayload(fields, kind, { includeExternalId, itemId } = {}) {
  const payload = {
    title: fields.title,
    link: fields.link ?? null,
    notes: fields.notes ?? null,
    status: fields.bucket === "done" ? "done" : "todo",
    archived: fields.bucket === "archived",
  };
  if (kind === "wishlist") payload.variant = fields.variant ?? null;
  if (itemId != null) payload.item_id = itemId;
  if (includeExternalId != null) payload.external_id = includeExternalId;
  return payload;
}

function parseMillis(ts) {
  const ms = Date.parse(ts ?? "");
  return Number.isNaN(ms) ? 0 : ms;
}

// Compute a deterministic sync or pull plan between local wants items and
// remote Todero items. In mode="pull", no remote mutations are emitted.
export function planSync({ kind, localItems, remoteItems, syncState, mode = "sync" }) {
  const pullOnly = mode === "pull";
  const localById = new Map(localItems.map(item => [item.id, item]));
  const remoteById = new Map(remoteItems.map(item => [item.item_id, item]));
  const prevEntries = syncState?.items ?? {};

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
  const remoteDeletes = [];
  const unchanged = [];
  const conflicts = [];
  const warnings = [];

  // 3. Reconcile previously mapped items deleted on one side.
  for (const [localId, meta] of Object.entries(prevEntries)) {
    const local = localById.get(localId);
    const remote = remoteById.get(meta.todero_id);
    if (local && remote) continue;

    if (!local && remote) {
      matchedRemote.add(remote.item_id);
      const rFields = remoteToSyncFields(remote, kind);
      if (pullOnly) {
        if (rFields.bucket === "active") {
          localCreates.push({ todero_id: remote.item_id, fields: rFields, remote_updated_at: remote.updated_at });
        }
        continue;
      }
      if (meta.baseline && sameFields(rFields, meta.baseline)) {
        if (rFields.bucket !== "archived") {
          remoteDeletes.push({ local_id: localId, item_id: remote.item_id, external_id: remote.external_id ?? localId, archive: true });
        }
      } else if (rFields.bucket === "active") {
        // Remote was edited after local deletion; preserve the remote edit locally.
        localCreates.push({ todero_id: remote.item_id, fields: rFields, remote_updated_at: remote.updated_at });
        conflicts.push({
          local_id: localId,
          todero_id: remote.item_id,
          field: "item",
          winner: "remote",
          reason: "local_deleted_remote_modified",
        });
      }
      continue;
    }

    if (local && !remote) {
      matchedLocal.add(local.id);
      const lInfo = localToSyncFields(local, kind);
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

  // 4. Adopt unmapped active items that already match by identity (prevents
  //    duplication when first linking an existing Todero list).
  const unmappedActiveLocal = localItems.filter(item => !matchedLocal.has(item.id) && item.status === "active");
  const unmappedActiveRemote = remoteItems.filter(item => !matchedRemote.has(item.item_id) && remoteBucket(item) === "active");

  const localByTitleCount = new Map();
  for (const item of unmappedActiveLocal) {
    const key = normalizeMatchTitle(syncableTitle(item.title) ?? item.title);
    localByTitleCount.set(key, (localByTitleCount.get(key) ?? 0) + 1);
  }
  const remoteByTitleCount = new Map();
  for (const item of unmappedActiveRemote) {
    const key = normalizeMatchTitle(item.title);
    remoteByTitleCount.set(key, (remoteByTitleCount.get(key) ?? 0) + 1);
  }

  for (const local of unmappedActiveLocal) {
    const lInfo = localToSyncFields(local, kind);
    const lTitle = normalizeMatchTitle(lInfo.fields.title ?? local.title);
    let candidate = null;
    if (lInfo.fields.link) {
      candidate = unmappedActiveRemote.find(r =>
        !matchedRemote.has(r.item_id) &&
        normalizeMatchTitle(r.title) === lTitle &&
        syncableLink(r.link).value === lInfo.fields.link
      );
    }
    if (!candidate && localByTitleCount.get(lTitle) === 1 && remoteByTitleCount.get(lTitle) === 1) {
      candidate = unmappedActiveRemote.find(r => !matchedRemote.has(r.item_id) && normalizeMatchTitle(r.title) === lTitle);
    }
    if (candidate) {
      matchedLocal.add(local.id);
      matchedRemote.add(candidate.item_id);
      pairs.push({ local, remote: candidate, baseline: null, hadBaseline: false });
    }
  }

  // 5. Merge every matched pair (three-way merge when baseline exists, field-union when newly adopted).
  const fieldsList = kind === "wishlist" ? ["title", "link", "variant", "notes", "bucket"] : ["title", "link", "notes", "bucket"];

  for (const { local, remote, baseline, hadBaseline } of pairs) {
    const lInfo = localToSyncFields(local, kind);
    if (lInfo.omittedLink) warnings.push({ code: "private_link_omitted", local_id: local.id, title: local.title });
    if (lInfo.omittedNotes) warnings.push({ code: "private_notes_omitted", local_id: local.id, title: local.title });
    const lFields = lInfo.fields;
    const rFields = remoteToSyncFields(remote, kind);
    // wants represents remotely checked-off ("done") items as "archived" locally
    // (never inventing a purchase record). Treat archived local + done baseline
    // as unchanged so a later sync does not archive the checked-off Todero item.
    const effectiveLocalBucket = (local.status === "archived" && hadBaseline && baseline?.bucket === "done")
      ? "done"
      : lFields.bucket;
    const effectiveLocal = { ...lFields, bucket: effectiveLocalBucket };
    const merged = { ...effectiveLocal };

    for (const field of fieldsList) {
      const lv = effectiveLocal[field] ?? null;
      const rv = rFields[field] ?? null;
      if (eq(lv, rv)) {
        merged[field] = lv;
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
        // First-time link of an existing pair with no prior baseline:
        // preserve non-empty value if only one side has it; else timestamp tiebreak.
        if (lv !== null && rv === null) {
          merged[field] = lv;
        } else if (lv === null && rv !== null) {
          merged[field] = rv;
        } else {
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
      }
    }

    // Build local patch only for fields that differ from local (and protect local private links/notes).
    const localPatch = {};
    if (!eq(merged.title, lFields.title) && merged.title) localPatch.title = merged.title;
    if (!eq(merged.link, lFields.link)) {
      if (merged.link !== null || !lInfo.omittedLink) localPatch.link = merged.link;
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
        payload: fieldsToRemotePayload(merged, kind, { itemId: remote.item_id, includeExternalId: local.id }),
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

  // 6. Push remaining unmapped active local items (sync mode only).
  if (!pullOnly) {
    for (const local of localItems) {
      if (matchedLocal.has(local.id) || local.status !== "active") continue;
      const lInfo = localToSyncFields(local, kind);
      if (!lInfo.fields.title) {
        warnings.push({ code: "invalid_title_skipped", local_id: local.id });
        continue;
      }
      if (lInfo.omittedLink) warnings.push({ code: "private_link_omitted", local_id: local.id, title: local.title });
      if (lInfo.omittedNotes) warnings.push({ code: "private_notes_omitted", local_id: local.id, title: local.title });
      remoteUpserts.push({
        local_id: local.id,
        item_id: null,
        external_id: local.id,
        payload: fieldsToRemotePayload(lInfo.fields, kind, { includeExternalId: local.id }),
        baseline: lInfo.fields,
        reason: "create",
      });
    }
  }

  // 7. Pull remaining unmapped active remote items.
  for (const remote of remoteItems) {
    if (matchedRemote.has(remote.item_id)) continue;
    const rFields = remoteToSyncFields(remote, kind);
    if (rFields.bucket !== "active" || !rFields.title) continue;
    localCreates.push({
      todero_id: remote.item_id,
      fields: rFields,
      remote_updated_at: remote.updated_at,
    });
  }

  return { localCreates, localUpdates, remoteUpserts, remoteDeletes, unchanged, conflicts, warnings };
}
