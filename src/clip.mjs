// HomeBase 2: latest clip, persistent push metadata, and bounded historical MP4 cache.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_CACHE_BYTES = 1024 ** 3;
const SN = /^[A-Za-z0-9_-]{1,80}$/;
const RECORDING = /^(?:h264_|h265_)?\d{14}$/;

export function muxArgs(
  { codec, audio, fps, frames, missingFrames, durationMs },
  videoIn,
  audioIn,
  out,
) {
  const hevc = codec === "h265";
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-fflags",
    "+genpts",
  ];
  const rate =
    missingFrames > 0 && frames > 1 && durationMs > 0
      ? ((frames - 1) * 1000) / durationMs
      : fps;
  if (rate > 0) args.push("-r", String(Math.round(rate * 1000) / 1000));
  args.push("-f", hevc ? "hevc" : "h264", "-i", videoIn);
  if (audio?.length)
    args.push("-f", "aac", "-i", audioIn, "-map", "0:v", "-map", "1:a");
  args.push("-c", "copy");
  if (hevc) args.push("-tag:v", "hev1");
  args.push("-movflags", "+faststart", "-f", "mp4", out);
  return args;
}

export async function muxMp4(clip, out) {
  const inputs = [
    `${out}.${clip.codec === "h265" ? "h265" : "h264"}`,
    `${out}.aac`,
  ];
  try {
    await fs.promises.writeFile(inputs[0], clip.video);
    if (clip.audio?.length) await fs.promises.writeFile(inputs[1], clip.audio);
    await new Promise((resolve, reject) =>
      execFile(
        "ffmpeg",
        muxArgs(clip, inputs[0], inputs[1], out),
        { timeout: 60_000 },
        (err, _stdout, stderr) =>
          err
            ? reject(
                new Error(
                  `ffmpeg: ${String(stderr || err.message).slice(-200)}`,
                ),
              )
            : resolve(),
      ),
    );
  } catch (e) {
    await fs.promises.rm(out, { force: true });
    throw e;
  } finally {
    for (const f of inputs) await fs.promises.rm(f, { force: true });
  }
}

export function createClips(ctx) {
  const { cfg, eufy, eventImageDir } = ctx;
  const mux = ctx.muxClip ?? muxMp4;
  const log = (...args) => ctx.eventLog?.(...args);
  const latest = new Map();
  const history = new Map();
  const made = new Map();
  const builds = new Map();
  const historicalBuilds = new Map();
  const activeFiles = new Set();
  const historyFile = path.join(eventImageDir, "clip-history.json");
  let cacheQueue = Promise.resolve();
  let writes = Promise.resolve();

  try {
    const saved = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    for (const [sn, items] of Object.entries(saved)) {
      if (!SN.test(sn) || !Array.isArray(items)) continue;
      const entries = new Map();
      for (const item of items) {
        if (
          !RECORDING.test(item?.recording ?? "") ||
          !Number.isSafeInteger(item.cipherId) ||
          item.cipherId < 0 ||
          !Number.isFinite(item.at) ||
          item.at < 0
        )
          continue;
        entries.set(item.recording, item);
      }
      if (entries.size) history.set(sn, entries);
    }
  } catch (e) {
    if (e.code !== "ENOENT") log(`clip history load failed: ${e.message}`);
  }

  function persistHistory() {
    const data = JSON.stringify(
      Object.fromEntries(
        [...history].map(([sn, items]) => [sn, [...items.values()]]),
      ),
    );
    writes = writes
      .catch(() => {})
      .then(async () => {
        const tmp = `${historyFile}.${randomUUID()}.tmp`;
        try {
          await fs.promises.writeFile(tmp, data, { mode: 0o600 });
          await fs.promises.rename(tmp, historyFile);
        } finally {
          await fs.promises.rm(tmp, { force: true });
        }
      });
    writes.catch((e) => log(`clip history write failed: ${e.message}`));
  }

  function noteRecording(ev) {
    const sn = ev?.deviceSn;
    const recording = ev?.payload?.p ?? ev?.payload?.file_path;
    const cipherId = Number(ev?.cipher);
    if (
      !SN.test(sn ?? "") ||
      !RECORDING.test(recording ?? "") ||
      ev?.cipher === undefined ||
      !Number.isSafeInteger(cipherId) ||
      cipherId < 0
    )
      return;
    if (latest.get(sn)?.recording === recording) return;
    const item = { recording, cipherId, at: Date.now() };
    latest.set(sn, item);
    const items = history.get(sn) ?? new Map();
    items.set(recording, item);
    history.set(sn, items);
    persistHistory();
  }

  async function cameraFor(sn) {
    if (!SN.test(sn ?? "")) return { status: 400, error: "invalid camera id" };
    try {
      const cam = (await eufy.getDevice(sn)).camera?.();
      return typeof cam?.downloadRecording === "function"
        ? { cam }
        : { status: 404, error: "no stored recordings on this device" };
    } catch (e) {
      return { status: 404, error: String(e?.message ?? e) };
    }
  }

  const cacheFile = (sn, recording) =>
    path.join(eventImageDir, `clip-${sn}-${recording}.mp4`);

  // Only files with our historical cache prefix are eligible for deletion.
  async function cacheEntries() {
    const names = await fs.promises.readdir(eventImageDir);
    const entries = [];
    for (const name of names) {
      if (!/^clip-[A-Za-z0-9_-]{1,80}-(?:h264_|h265_)?\d{14}\.mp4$/.test(name))
        continue;
      const file = path.join(eventImageDir, name);
      try {
        const stat = await fs.promises.stat(file);
        if (stat.isFile())
          entries.push({ file, size: stat.size, age: stat.mtimeMs });
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    return entries;
  }

  async function cacheSize() {
    return (await cacheEntries()).reduce((sum, item) => sum + item.size, 0);
  }

  // Serialize cleanup with completed builds; never remove a file being built or served.
  async function cleanupCache(protectedFiles = new Set()) {
    const entries = (await cacheEntries()).sort((a, b) => a.age - b.age);
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    for (const item of entries) {
      if (total <= MAX_CACHE_BYTES) break;
      if (activeFiles.has(item.file) || protectedFiles.has(item.file)) continue;
      try {
        await fs.promises.rm(item.file);
        total -= item.size;
        log(`historical clip cache: removed ${path.basename(item.file)}`);
      } catch (e) {
        if (e.code !== "ENOENT") log(`cache cleanup failed: ${e.message}`);
      }
    }
    return total;
  }

  function enforceCacheLimit(protectedFiles = new Set()) {
    cacheQueue = cacheQueue
      .catch(() => {})
      .then(() => cleanupCache(protectedFiles));
    return cacheQueue;
  }

  async function build(sn, cam, item, file, isLatest) {
    activeFiles.add(file);
    try {
      const wait = item.at + (cfg.clipSettleMs ?? 30_000) - Date.now();
      if (wait > 0) await sleep(wait);
      const clip = await cam.downloadRecording({
        recording: item.recording,
        cipherId: item.cipherId,
      });
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await mux(clip, tmp);
        await fs.promises.rename(tmp, file);
      } finally {
        await fs.promises.rm(tmp, { force: true });
      }
      if (isLatest) made.set(sn, item.recording);
      log(
        `/clip ${sn} -> recording ${item.recording}: ${clip.frames} frames, ${clip.missingFrames} missing, ${clip.durationMs} ms${clip.audio?.length ? ", with audio" : ""}`,
      );
      const mp4 = await fs.promises.readFile(file);
      if (!isLatest) await enforceCacheLimit(new Set([file]));
      return mp4;
    } finally {
      activeFiles.delete(file);
    }
  }

  function failure(e, sn, recording) {
    log(`/clip ${sn} -> recording ${recording} failed: ${e?.message ?? e}`);
    return e?.reason
      ? { status: 502, error: String(e.message), reason: e.reason }
      : { status: 500, error: String(e?.message ?? e) };
  }

  async function clipFor(sn) {
    const found = await cameraFor(sn);
    if (!found.cam) return found;
    const item = latest.get(sn);
    if (!item)
      return {
        status: 409,
        error: "no recording named by a push since the bridge started",
      };
    const file = path.join(eventImageDir, `last-clip-${sn}.mp4`);
    if (made.get(sn) === item.recording) {
      try {
        return { mp4: await fs.promises.readFile(file) };
      } catch {
        made.delete(sn);
      }
    }
    let current = builds.get(sn);
    if (current?.recording !== item.recording) {
      const previous = current?.done.catch(() => {}) ?? Promise.resolve();
      const entry = { recording: item.recording };
      entry.done = previous.then(() => build(sn, found.cam, item, file, true));
      entry.done
        .finally(() => {
          if (builds.get(sn) === entry) builds.delete(sn);
        })
        .catch(() => {});
      builds.set(sn, (current = entry));
    }
    try {
      return { mp4: await current.done };
    } catch (e) {
      return failure(e, sn, item.recording);
    }
  }

  async function clipByRecording(sn, recording) {
    if (!SN.test(sn ?? "") || !RECORDING.test(recording ?? ""))
      return { status: 400, error: "invalid camera id or recording name" };
    const item = history.get(sn)?.get(recording);
    if (!item)
      return { status: 404, error: "recording/cipher not in captured history" };
    const found = await cameraFor(sn);
    if (!found.cam) return found;
    const file = cacheFile(sn, recording);
    activeFiles.add(file);
    try {
      try {
        const mp4 = await fs.promises.readFile(file);
        await fs.promises.utimes(file, new Date(), new Date());
        return { mp4 };
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const key = `${sn}/${recording}`;
      let pending = historicalBuilds.get(key);
      if (!pending) {
        pending = build(sn, found.cam, item, file, false);
        historicalBuilds.set(key, pending);
        pending
          .finally(() => {
            if (historicalBuilds.get(key) === pending)
              historicalBuilds.delete(key);
          })
          .catch(() => {});
      }
      return { mp4: await pending };
    } catch (e) {
      return failure(e, sn, recording);
    } finally {
      activeFiles.delete(file);
    }
  }

  function listCapturedClips(sn) {
    if (!SN.test(sn ?? "")) return [];
    return [...(history.get(sn)?.values() ?? [])]
      .sort((a, b) => b.at - a.at)
      .map(({ recording, at }) => ({ recording, at }));
  }

  // Startup cleanup is best effort and never touches HomeBase storage.
  void enforceCacheLimit().catch((e) =>
    log(`initial cache cleanup failed: ${e.message}`),
  );
  return {
    noteRecording,
    clipFor,
    clipByRecording,
    listCapturedClips,
    cacheSize,
    cleanupCache,
    enforceCacheLimit,
  };
}
