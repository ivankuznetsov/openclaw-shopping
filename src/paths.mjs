import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError } from "./errors.mjs";

export function resolveDbPath({ flag, env = process.env, home, cwd } = {}) {
  const baseCwd = cwd || process.cwd();
  let chosen = null;
  if (flag !== undefined && flag !== null) {
    if (flag === "") throw new CliError("invalid_input", "--db requires a non-empty value");
    chosen = flag;
  } else if (env.OPENCLAW_SHOPPING_DB !== undefined) {
    if (env.OPENCLAW_SHOPPING_DB === "") throw new CliError("invalid_input", "OPENCLAW_SHOPPING_DB must not be empty");
    chosen = env.OPENCLAW_SHOPPING_DB;
  }
  if (chosen) {
    return path.isAbsolute(chosen) ? path.normalize(chosen) : path.resolve(baseCwd, chosen);
  }
  const homeDir = home || env.HOME || os.homedir();
  const dataHome = env.XDG_DATA_HOME
    ? env.XDG_DATA_HOME
    : path.join(homeDir, ".local", "share");
  return path.join(dataHome, "openclaw-shopping", "shopping.sqlite3");
}

function ioError(message) {
  return new CliError("io_error", message);
}

function realParent(parent, createParent, original) {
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
      // Resolve the nearest existing ancestor, keep the rest literal.
      let cur = parent;
      const rest = [];
      while (true) {
        try {
          const rp = fs.realpathSync(cur);
          return path.join(rp, ...rest.reverse());
        } catch (e2) {
          if (e2.code === "ELOOP") throw ioError(`symlink loop in database path ${original}`);
          const up = path.dirname(cur);
          if (up === cur) throw ioError(`cannot resolve database path ${original}`);
          rest.push(path.basename(cur));
          cur = up;
        }
      }
    }
    throw ioError(`cannot resolve database path ${original}: ${e.message}`);
  }
}

export function canonicalizeDbPath(inputPath, { createParent = false, cwd } = {}) {
  const original = inputPath;
  let abs = path.isAbsolute(inputPath)
    ? path.normalize(inputPath)
    : path.resolve(cwd || process.cwd(), inputPath);
  for (let hop = 0; hop <= 40; hop++) {
    const parent = path.dirname(abs);
    const base = path.basename(abs);
    const rp = realParent(parent, createParent, original);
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
