// HomeBase 2 clips: latest recording plus persistent per-camera recording history.
// Historical lookup requires the recording name AND cipher ID captured from a push.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const VALID_SN = /^[A-Za-z0-9_-]{1,80}$/;
const VALID_RECORDING = /^(?:h264_|h265_)?\d{14}$/;

export function muxArgs({ codec, audio, fps, frames, missingFrames, durationMs }, videoIn, audioIn, out) {
  const hevc = codec === "h265";
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-fflags", "+genpts"];
  const rate = missingFrames > 0 && frames > 1 && durationMs > 0
    ? ((frames - 1) * 1000) / durationMs : fps;
  if (rate > 0) args.push("-r", String(Math.round(rate * 1000) / 1000));
  args.push("-f", hevc ? "hevc" : "h264", "-i", videoIn);
  if (audio?.length) args.push("-f", "aac", "-i", audioIn, "-map", "0:v", "-map", "1:a");
  args.push("-c", "copy");
  if (hevc) args.push("-tag:v", "hev1");
  args.push("-movflags", "+faststart", "-f", "mp4", out);
  return args;
}

export async function muxMp4(clip, out) {
  const { video, audio } = clip;
  const inputs = [`${out}.${clip.codec === "h265" ? "h265" : "h264"}`, `${out}.aac`];
  try {
    await fs.promises.writeFile(inputs[0], video);
    if (audio?.length) await fs.promises.writeFile(inputs[1], audio);
    await new Promise((resolve, reject) => execFile(
      "ffmpeg", muxArgs(clip, inputs[0], inputs[1], out), { timeout: 60_000 },
      (e, _stdout, stderr) => e
        ? reject(new Error(`ffmpeg: ${String(stderr || e.message).trim().slice(-200)}`))
        : resolve(),
    ));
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
  const history = new Map(); // sn -> Map(recording -> {recording, cipherId, at})
  const made = new Map();
  const builds = new Map(); // latest builds by sn
  const historicalBuilds = new Map(); // historical builds by sn/recording
  const historyFile = path.join(eventImageDir, "clip-history.json");

  // Read persisted metadata once. Invalid records are ignored rather than trusted.
  try {
    const stored = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    for (const [sn, records] of Object.entries(stored)) {
      if (!VALID_SN.test(sn) || !Array.isArray(records)) continue;
      const byName = new Map();
      for (const item of records) {
        if (!VALID_RECORDING.test(item?.recording ?? "")) continue;
        if (!Number.isSafeInteger(item.cipherId) || item.cipherId < 0) continue;
        if (!Number.isFinite(item.at) || item.at < 0) continue;
        byName.set(item.recording, { recording: item.recording, cipherId: item.cipherId, at: item.at });
      }
      if (byName.size) history.set(sn, byName);
    }
  } catch (e) {
    if (e.code !== "ENOENT") log(`clip history could not be loaded: ${e.message}`);
  }

  // Serialize writes; atomic rename prevents a partial JSON file on interruption.
  let writes = Promise.resolve();
  function persistHistory() {
    const snapshot = JSON.stringify(Object.fromEntries(
      [...history].map(([sn, records]) => [sn, [...records.values()]]),
    ));
    writes = writes.catch(() => {}).then(async () => {
      const temp = `${historyFile}.${randomUUID()}.tmp`;
      try {
        await fs.promises.writeFile(temp, snapshot, { mode: 0o600 });
        await fs.promises.rename(temp, historyFile);
      } finally {
        await fs.promises.rm(temp, { force: true });
      }
    });
    writes.catch((e) => log(`clip history write failed: ${e.message}`));
  }

  function noteRecording(ev) {
    const sn = ev?.deviceSn;
    const recording = ev?.payload?.p ?? ev?.payload?.file_path;
    const cipherId = Number(ev?.cipher);
    if (!VALID_SN.test(sn ?? "") || !VALID_RECORDING.test(recording ?? "")) return;
    if (ev?.cipher === undefined || !Number.isSafeInteger(cipherId) || cipherId < 0) return;
    if (latest.get(sn)?.recording === recording) return;
    const item = { recording, cipherId, at: Date.now() };
    latest.set(sn, item);
    const records = history.get(sn) ?? new Map();
    records.set(recording, item);
    history.set(sn, records);
    persistHistory();
  }

  async function cameraFor(sn) {
    if (!VALID_SN.test(sn ?? "")) return { status: 400, error: "invalid camera id" };
    try {
      const cam = (await eufy.getDevice(sn)).camera?.();
      if (typeof cam?.downloadRecording !== "function")
        return { status: 404, error: "no stored recordings on this device" };
      return { cam };
    } catch (e) {
      return { status: 404, error: String(e?.message ?? e) };
    }
  }

  async function build(sn, cam, item, file, isLatest) {
    const wait = item.at + (cfg.clipSettleMs ?? 30_000) - Date.now();
    if (wait > 0) await sleep(wait);
    const clip = await cam.downloadRecording({ recording: item.recording, cipherId: item.cipherId });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await mux(clip, tmp);
      await fs.promises.rename(tmp, file);
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
    if (isLatest) made.set(sn, item.recording);
    log(`/clip ${sn} -> recording ${item.recording}: ${clip.frames} frames, ${clip.missingFrames} missing, ${clip.durationMs} ms${clip.audio?.length ? ", with audio" : ""}`);
    return fs.promises.readFile(file);
  }

  function failure(e, sn, recording) {
    log(`/clip ${sn} -> recording ${recording} failed: ${e?.message ?? e}`);
    return e?.reason
      ? { status: 502, error: String(e.message), reason: e.reason }
      : { status: 500, error: String(e?.message ?? e) };
  }

  // Existing latest-clip API, preserved for the current dashboard tile.
  async function clipFor(sn) {
    const found = await cameraFor(sn);
    if (!found.cam) return found;
    const last = latest.get(sn);
    if (!last) return { status: 409, error: "no recording named by a push since the bridge started" };
    const file = path.join(eventImageDir, `last-clip-${sn}.mp4`);
    if (made.get(sn) === last.recording) {
      try { return { mp4: await fs.promises.readFile(file) }; }
      catch { made.delete(sn); }
    }
    let current = builds.get(sn);
    if (current?.recording !== last.recording) {
      const previous = current?.done.catch(() => {}) ?? Promise.resolve();
      const entry = { recording: last.recording };
      entry.done = previous.then(() => build(sn, found.cam, last, file, true));
      entry.done.finally(() => { if (builds.get(sn) === entry) builds.delete(sn); }).catch(() => {});
      builds.set(sn, (current = entry));
    }
    try { return { mp4: await current.done }; }
    catch (e) { return failure(e, sn, last.recording); }
  }

  // New direct lookup: only recordings whose cipher was captured are eligible.
  async function clipByRecording(sn, recording) {
    if (!VALID_SN.test(sn ?? "") || !VALID_RECORDING.test(recording ?? ""))
      return { status: 400, error: "invalid camera id or recording name" };
    const item = history.get(sn)?.get(recording);
    if (!item) return { status: 404, error: "recording/cipher not in captured history" };
    const found = await cameraFor(sn);
    if (!found.cam) return found;
    const file = path.join(eventImageDir, `clip-${sn}-${recording}.mp4`);
    try { return { mp4: await fs.promises.readFile(file) }; }
    catch { /* download on demand */ }
    const key = `${sn}/${recording}`;
    let pending = historicalBuilds.get(key);
    if (!pending) {
      pending = build(sn, found.cam, item, file, false);
      historicalBuilds.set(key, pending);
      pending.finally(() => { if (historicalBuilds.get(key) === pending) historicalBuilds.delete(key); }).catch(() => {});
    }
    try { return { mp4: await pending }; }
    catch (e) { return failure(e, sn, recording); }
  }

  // Safe metadata for an authenticated future route: do NOT expose cipher IDs.
  function listCapturedClips(sn) {
    if (!VALID_SN.test(sn ?? "")) return [];
    return [...(history.get(sn)?.values() ?? [])]
      .sort((a, b) => b.at - a.at)
      .map(({ recording, at }) => ({ recording, at }));
  }

  return { noteRecording, clipFor, clipByRecording, listCapturedClips };
}
