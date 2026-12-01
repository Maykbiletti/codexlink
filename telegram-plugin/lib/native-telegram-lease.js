import { createHash } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const fail = code => Object.assign(new Error(code), { code });
const recoveries = new WeakMap();
const options = { bigint: true };
const maxPid = 2 ** 31 - 1;

function safeFs(action, fallback) {
  try { return action(); }
  catch (error) {
    if (error?.code?.startsWith("TELEGRAM_")) throw error;
    throw fail(fallback);
  }
}

function checkDirectory(path) {
  if (!lstatSync(path).isDirectory() || relative(path, realpathSync.native(path)) !== "") {
    throw fail("TELEGRAM_POLLER_LOCK_PATH_UNSAFE");
  }
}

function lockPaths({ codexHome, token }, initialize = false) {
  if (typeof token !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw fail("TELEGRAM_POLL_TOKEN_INVALID");
  if (typeof codexHome !== "string" || !isAbsolute(codexHome)) throw fail("TELEGRAM_POLLER_LOCK_HOME_INVALID");
  const home = realpathSync.native(codexHome);
  const channels = join(home, "channels");
  const root = join(channels, "telegram-poller-locks");
  for (const dir of [channels, root]) {
    if (initialize) mkdirSync(dir, { recursive: true, mode: 0o700 });
    checkDirectory(dir);
  }
  const digest = createHash("sha256").update(token).digest("hex");
  return {
    active: join(root, `${digest}.native.lock`),
    recovery: join(root, `${digest}.native-recovery.lock`),
    checkRoot() { checkDirectory(channels); checkDirectory(root); }
  };
}

function lockStat(path) {
  const stat = lstatSync(path, options);
  if (!stat.isFile() || stat.nlink !== 1n || relative(path, realpathSync.native(path)) !== "") {
    throw fail("TELEGRAM_POLLER_LOCK_CHANGED");
  }
  return stat;
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function sameRecord(left, right) {
  return sameFile(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function reserve(paths, path, conflict) {
  paths.checkRoot();
  let fd;
  try { fd = openSync(path, "wx", 0o600); }
  catch (error) { throw fail(error?.code === "EEXIST" ? conflict : "TELEGRAM_POLLER_LOCK_OPEN_FAILED"); }
  const release = () => safeFs(() => {
    try {
      paths.checkRoot();
      if (!sameFile(fstatSync(fd, options), lockStat(path))) throw fail("TELEGRAM_POLLER_LOCK_CHANGED");
      unlinkSync(path);
    } finally {
      closeSync(fd);
    }
  }, "TELEGRAM_POLLER_LOCK_RELEASE_FAILED");
  try {
    writeFileSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
  } catch {
    release();
    throw fail("TELEGRAM_POLLER_LOCK_WRITE_FAILED");
  }
  return release;
}

function assertNoRecovery(paths) {
  if (lstatSync(paths.recovery, { throwIfNoEntry: false })) throw fail("TELEGRAM_POLLER_RECOVERY_BUSY");
}

export function acquireNativeTelegramPollerLease(config, { initialize = true } = {}) {
  return safeFs(() => {
    const paths = lockPaths(config, initialize);
    assertNoRecovery(paths);
    const release = reserve(paths, paths.active, "TELEGRAM_POLLER_LOCKED");
    // A recovery can start between the first guard check and opening the lease.
    try { assertNoRecovery(paths); }
    catch (error) { release(); throw error; }
    return release;
  }, "TELEGRAM_POLLER_LOCK_OPEN_FAILED");
}

function readLease(paths) {
  paths.checkRoot();
  const stat = lockStat(paths.active);
  const buffer = Buffer.alloc(11); // Up to 10 decimal PID digits plus one newline.
  if (stat.size < 2n || stat.size > BigInt(buffer.length)) throw fail("TELEGRAM_POLLER_LOCK_RECORD_INVALID");
  const fd = openSync(paths.active, "r");
  try {
    if (!sameRecord(stat, fstatSync(fd, options))) throw fail("TELEGRAM_POLLER_LOCK_CHANGED");
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const match = /^([1-9][0-9]{0,9})\n$/.exec(buffer.subarray(0, read).toString("latin1"));
    if (!match || BigInt(read) !== stat.size || Number(match[1]) > maxPid) throw fail("TELEGRAM_POLLER_LOCK_RECORD_INVALID");
    if (!sameRecord(stat, lockStat(paths.active))) throw fail("TELEGRAM_POLLER_LOCK_CHANGED");
    return { stat, ownerPid: Number(match[1]) };
  } finally {
    closeSync(fd);
  }
}

function requireDeadOwner(pid) {
  try { process.kill(pid, 0); }
  catch (error) { if (error?.code === "ESRCH") return; }
  // Permission errors and reused PIDs are not proof that the old owner is gone.
  throw fail("TELEGRAM_POLLER_OWNER_NOT_DEAD");
}

export function inspectNativeTelegramRecovery(config) {
  return safeFs(() => {
    const paths = lockPaths(config);
    const snapshot = readLease(paths);
    requireDeadOwner(snapshot.ownerPid);
    const permit = Object.freeze({ ownerPid: snapshot.ownerPid });
    recoveries.set(permit, { paths, snapshot });
    return permit;
  }, "TELEGRAM_POLLER_RECOVERY_IO_FAILED");
}

export function releaseNativeTelegramStaleLease(permit, { confirmed = false } = {}) {
  if (confirmed !== true) throw fail("TELEGRAM_POLLER_RECOVERY_NOT_CONFIRMED");
  const recovery = recoveries.get(permit);
  if (!recovery) throw fail("TELEGRAM_POLLER_RECOVERY_INVALID");
  recoveries.delete(permit);
  return safeFs(() => {
    const { paths, snapshot } = recovery;
    const endRecovery = reserve(paths, paths.recovery, "TELEGRAM_POLLER_RECOVERY_BUSY");
    try {
      const current = readLease(paths);
      if (!sameRecord(snapshot.stat, current.stat) || snapshot.ownerPid !== current.ownerPid) {
        throw fail("TELEGRAM_POLLER_LOCK_CHANGED");
      }
      requireDeadOwner(current.ownerPid);
      paths.checkRoot();
      if (!sameRecord(current.stat, lockStat(paths.active))) throw fail("TELEGRAM_POLLER_LOCK_CHANGED");
      unlinkSync(paths.active);
    } finally {
      endRecovery();
    }
  }, "TELEGRAM_POLLER_RECOVERY_IO_FAILED");
}
