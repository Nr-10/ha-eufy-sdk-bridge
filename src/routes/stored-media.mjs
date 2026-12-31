// Stored media routes: live still, last event, latest clip, historical clips.
import fs from "node:fs";
import path from "node:path";
import { storedThumbnailSeenAt } from "../stored-thumbnail.mjs";
import { cameraViews } from "../camera-views.mjs";
import { json } from "../http-util.mjs";

async function diskCopyNewerThan(file, since, jpeg) {
  try {
    if ((await fs.promises.stat(file)).mtimeMs <= since) return undefined;
    const disk = await fs.promises.readFile(file);
    return disk.equals(jpeg) ? undefined : disk;
  } catch {
    return undefined;
  }
}

export function createStoredMediaRoutes(ctx) {
  const { eufy, eventImageDir } = ctx;

  async function lastScreen(req, res, { sn, view, source }) {
    const file = path.join(eventImageDir, `last-live-${source.id}.jpg`);
    try {
      if (view !== 0) {
        const cam = (await eufy.getDevice(sn)).camera?.();
        if (!cameraViews(cam).includes(view))
          return json(res, 404, { error: "unsupported camera view", view });
      }
      const [jpeg, st] = await Promise.all([
        fs.promises.readFile(file),
        fs.promises.stat(file),
      ]);
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": jpeg.length,
        "x-saved-at": new Date(st.mtimeMs).toISOString(),
      });
      return res.end(jpeg);
    } catch {
      return json(res, 404, {
        error: "camera not watched yet — no last screen",
        deviceSn: sn,
      });
    }
  }

  async function eventImage(req, res, { sn }) {
    const file = path.join(eventImageDir, `last-event-${sn}.jpg`);
    try {
      const cam = (await eufy.getDevice(sn)).camera?.();
      if (!cam?.snapshotStored) {
        ctx.eventLog?.(`/event-image ${sn} → 404 no camera on device`);
        return json(res, 404, { error: "no camera on this device" });
      }
      const jpeg = await cam.snapshotStored();
      const seenAt = storedThumbnailSeenAt(ctx.state.storedThumbSeen, sn, jpeg);
      const newer = await diskCopyNewerThan(file, seenAt, jpeg);
      if (newer) {
        ctx.eventLog?.(
          `/event-image ${sn} → 200 local cover (${newer.length}B, from disk; newer than retained push thumbnail) — Last event served`,
        );
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": newer.length,
        });
        return res.end(newer);
      }
      fs.writeFile(file, jpeg, () => {});
      ctx.eventLog?.(
        `/event-image ${sn} → 200 live thumbnail (${jpeg.length}B) — Last event updated`,
      );
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": jpeg.length,
      });
      return res.end(jpeg);
    } catch (e) {
      try {
        const cached = await fs.promises.readFile(file);
        ctx.eventLog?.(
          `/event-image ${sn} → 200 cached thumbnail (${cached.length}B, from disk; live unavailable: ${e?.reason ?? e?.message ?? e}) — Last event served`,
        );
        ctx.autoHealEventImage?.(sn);
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": cached.length,
        });
        return res.end(cached);
      } catch {
        ctx.eventLog?.(
          `/event-image ${sn} → 404 no image (reason=${e?.reason ?? e?.message ?? e}) — Last event NOT updated`,
        );
        return json(res, 404, {
          error: String(e?.message ?? e),
          reason: e?.reason,
        });
      }
    }
  }

  function sendMp4(res, out) {
    res.writeHead(200, {
      "content-type": "video/mp4",
      "content-length": out.mp4.length,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    return res.end(out.mp4);
  }

  // Unchanged latest HomeBase 2 clip endpoint.
  async function clip(req, res, { sn }) {
    const out = (await ctx.clipFor?.(sn)) ?? {
      status: 404,
      error: "clips unavailable",
    };
    if (!out.mp4) {
      ctx.eventLog?.(`/clip ${sn} → ${out.status} ${out.reason ?? out.error}`);
      return json(res, out.status, { error: out.error, reason: out.reason });
    }
    return sendMp4(res, out);
  }

  // NEW: clips captured since historical recording tracking was enabled.
  // Intended path: GET /clip-history/<sn> (do not expose cipher IDs).
  async function clipHistory(req, res, { sn }) {
    if (req.method !== "GET")
      return json(res, 405, { error: "method not allowed" });
    if (typeof ctx.listCapturedClips !== "function")
      return json(res, 404, { error: "clip history unavailable" });
    return json(res, 200, { recordings: ctx.listCapturedClips(sn) });
  }

  // NEW: GET /clip-by-name/<sn>/<recording> (exact stored name, including h265_ prefix).
  async function clipByName(req, res, { url, sn }) {
    if (req.method !== "GET")
      return json(res, 405, { error: "method not allowed" });
    const parts = url.pathname.split("/");
    if (parts.length !== 4 || !parts[3])
      return json(res, 400, { error: "recording name required" });
    const name = parts[3].replace(/\.mp4$/, "");
    if (!/^(?:h264_|h265_)?\d{14}$/.test(name))
      return json(res, 400, { error: "invalid recording name" });
    const out = (await ctx.clipByRecording?.(sn, name)) ?? {
      status: 404,
      error: "direct clip lookup unavailable",
    };
    if (!out.mp4)
      return json(res, out.status ?? 500, {
        error: out.error,
        reason: out.reason,
      });
    return sendMp4(res, out);
  }

  // Existing HomeBase 3 recording list and download routes remain intact.
  async function recordings(req, res, { url, sn }) {
    const day = url.searchParams.get("day") ?? undefined;
    const out = (await ctx.listRecordings?.(sn, { day })) ?? {
      status: 404,
      error: "recordings unavailable",
    };
    if (!out.recordings) return json(res, out.status, { error: out.error });
    return json(res, 200, {
      recordings: out.recordings,
      ...(day !== undefined && { day }),
    });
  }

  async function recording(req, res, { url, sn }) {
    const name = url.pathname.split("/")[3]?.replace(/\.mp4$/, "") ?? "";
    const cipherId = Number(url.searchParams.get("cipher")) || 0;
    const out = (await ctx.recordingMp4?.(sn, name, { cipherId })) ?? {
      status: 404,
      error: "recordings unavailable",
    };
    if (!out.mp4)
      return json(res, out.status, { error: out.error, reason: out.reason });
    return sendMp4(res, out);
  }

  return {
    lastScreen,
    eventImage,
    clip,
    recordings,
    recording,
    clipHistory,
    clipByName,
  };
}
