import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError } from "./errors.mjs";

function hasTrailingSeparator(p) {
  return typeof p === "string" && p.length > 0 && (p.endsWith("/") || p.endsWith(path.sep));
}

function isUsableAbsoluteDir(value) {
  return typeof value === "string" && value.trim() !== "" && !value.includes("\0") && path.isAbsolute(value);
}

export function resolveDbPath({ flag, env = process.env, home, cwd } = {}) {
  const baseCwd = cwd || process.cwd();
  let chosen = null;
  if (flag !== undefined && flag !== null) {
    if (typeof flag !== "string" || flag.trim() === "") {
      throw new CliError("invalid_input", "--db requires a non-empty value");
    }
    if (flag.includes("\0")) {
      throw new CliError("invalid_input", "--db must not contain NUL bytes");
    }
    chosen = flag;
  } else if (env.OPENCLAW_SHOPPING_DB !== undefined) {
    if (typeof env.OPENCLAW_SHOPPING_DB !== "string" || env.OPENCLAW_SHOPPING_DB.trim() === "") {
      throw new CliError("invalid_input", "OPENCLAW_SHOPPING_DB must not be empty");
    }
    if (env.OPENCLAW_SHOPPING_DB.includes("\0")) {
      throw new CliError("invalid_input", "OPENCLAW_SHOPPING_DB must not contain NUL bytes");
    }
    chosen = env.OPENCLAW_SHOPPING_DB;
  }
  if (chosen) {
    const resolved = path.isAbsolute(chosen) ? path.normalize(chosen) : path.resolve(baseCwd, chosen);
    return hasTrailingSeparator(chosen) && !hasTrailingSeparator(resolved) ? `${resolved}${path.sep}` : resolved;
  }
  const homeDir = home || (isUsableAbsoluteDir(env.HOME) ? env.HOME : null) || os.homedir();
  const dataHome = isUsableAbsoluteDir(env.XDG_DATA_HOME)
    ? path.normalize(env.XDG_DATA_HOME)
    : path.join(homeDir, ".local", "share");
  return path.join(dataHome, "openclaw-shopping", "shopping.sqlite3");
}

function ioError(message) {
  return new CliError("io_error", message);
}

function realParent(parent, createParent, original, state = { hops: 0 }) {
  if (createParent) {
    const existed = fs.existsSync(parent);
    try {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      // Owner-only for directories this tool created; never chmod a
      // pre-existing user-owned parent.
      if (!existed) try { fs.chmodSync(parent, 0o700); } catch { /* filesystem may not support modes */ }
    } catch (e) {
      throw ioError(`cannot create directory for database path ${original}: ${e.message}`);
    }
  }
  try {
    return fs.realpathSync(parent);
  } catch (e) {
    if (e.code === "ELOOP") throw ioError(`symlink loop in database path ${original}`);
    if (e.code === "ENOENT" && !createParent) {
      // Resolve the nearest existing ancestor, following dangling directory symlinks.
      let cur = parent;
      const rest = [];
      while (true) {
        try {
          const rp = fs.realpathSync(cur);
          return path.join(rp, ...rest.reverse());
        } catch (e2) {
          if (e2.code === "ELOOP") throw ioError(`symlink loop in database path ${original}`);
          if (e2.code !== "ENOENT") throw ioError(`cannot resolve database path ${original}: ${e2.message}`);
          let lst;
          try {
            lst = fs.lstatSync(cur);
          } catch (e3) {
            if (e3.code === "ELOOP") throw ioError(`symlink loop in database path ${original}`);
            if (e3.code !== "ENOENT") throw ioError(`cannot resolve database path ${original}: ${e3.message}`);
            const up = path.dirname(cur);
            if (up === cur) throw ioError(`cannot resolve database path ${original}`);
            rest.push(path.basename(cur));
            cur = up;
            continue;
          }
          if (lst.isSymbolicLink()) {
            state.hops += 1;
            if (state.hops > 40) throw ioError(`symlink loop in database path ${original}`);
            let linkTarget;
            try {
              linkTarget = fs.readlinkSync(cur);
            } catch (e4) {
              throw ioError(`cannot read symlink in database path ${original}: ${e4.message}`);
            }
            const resolvedTarget = path.isAbsolute(linkTarget)
              ? path.normalize(linkTarget)
              : path.resolve(path.dirname(cur), linkTarget);
            const nextParent = rest.length ? path.join(resolvedTarget, ...rest.reverse()) : resolvedTarget;
            return realParent(nextParent, false, original, state);
          }
          throw ioError(`cannot resolve database path ${original}: ${e2.message}`);
        }
      }
    }
    throw ioError(`cannot resolve database path ${original}: ${e.message}`);
  }
}

export function canonicalizeDbPath(inputPath, { createParent = false, cwd } = {}) {
  if (typeof inputPath !== "string" || inputPath.trim() === "" || inputPath.includes("\0")) {
    throw new CliError("invalid_input", "database path must be a non-empty path without NUL bytes");
  }
  const original = inputPath;
  if (hasTrailingSeparator(inputPath)) {
    throw ioError(`database path ${original} is not a regular file`);
  }
  let abs = path.isAbsolute(inputPath)
    ? path.normalize(inputPath)
    : path.resolve(cwd || process.cwd(), inputPath);
  const state = { hops: 0 };
  for (let hop = 0; hop <= 40; hop++) {
    if (hasTrailingSeparator(abs)) {
      throw ioError(`database path ${original} is not a regular file`);
    }
    const parent = path.dirname(abs);
    const base = path.basename(abs);
    if (!base) throw ioError(`database path ${original} is not a regular file`);
    const rp = realParent(parent, createParent, original, state);
    const candidate = path.join(rp, base);
    let lst;
    try {
      lst = fs.lstatSync(candidate);
    } catch (e) {
      if (e.code === "ENOENT") return candidate;
      if (e.code === "ELOOP") throw ioError(`symlink loop in database path ${original}`);
      throw ioError(`cannot access database path ${original}: ${e.message}`);
    }
    if (lst.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = fs.realpathSync(candidate);
      } catch (e) {
        if (e.code === "ELOOP") throw ioError(`symlink loop in database path ${original}`);
        if (e.code === "ENOENT") {
          // Dangling link: follow the chain explicitly.
          let linkTarget;
          try {
            linkTarget = fs.readlinkSync(candidate);
          } catch (e2) {
            throw ioError(`cannot read symlink at database path ${original}: ${e2.message}`);
          }
          if (hasTrailingSeparator(linkTarget)) {
            throw ioError(`database path ${original} is not a regular file`);
          }
          abs = path.isAbsolute(linkTarget) ? linkTarget : path.resolve(rp, linkTarget);
          if (hop === 40) throw ioError(`symlink loop in database path ${original}`);
          continue;
        }
        throw ioError(`cannot resolve database path ${original}: ${e.message}`);
      }
      let st;
      try {
        st = fs.statSync(targetReal);
      } catch (e) {
        throw ioError(`cannot access database path ${original}: ${e.message}`);
      }
      if (!st.isFile()) throw ioError(`database path ${original} is not a regular file`);
      return targetReal;
    }
    if (lst.isFile()) {
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
    throw ioError(`database path ${original} is not a regular file`);
  }
  throw ioError(`symlink loop in database path ${original}`);
}
