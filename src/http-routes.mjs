h// HTTP routes for the Eufy bridge, including captured HomeBase 2 clips.
import {
  cameraView,
  requestedView,
  requestedOutputResolution,
} from "./camera-views.mjs";
import { json, html, statusPage } from "./http-util.mjs";
import { createStreamClients } from "./routes/stream-clients.mjs";
import { createTalkbackRoute } from "./routes/talkback.mjs";
import { createSnapshotRoute } from "./routes/snapshot.mjs";
import { createStoredMediaRoutes } from "./routes/stored-media.mjs";
import { createStreamRoute } from "./routes/stream.mjs";

export function createHttpHandler(ctx) {
  const { cfg, SCHEMA_VERSION } = ctx;
  const { openStreamClient, dropClient, deviceModel } =
    createStreamClients(ctx);
  const { flags } = ctx.state;
  const {
    streaming,
    idleSuspended,
    activeStreams,
    lastPullAttempt,
    rtspLastActive,
  } = ctx.state;
  const openFeeds = new Map();
  const failedLeases = new WeakSet();
  const dropWhenIdle = new WeakSet();
  const shared = {
    openStreamClient,
    dropClient,
    deviceModel,
    streaming,
    idleSuspended,
    activeStreams,
    lastPullAttempt,
    rtspLastActive,
    openFeeds,
    failedLeases,
    dropWhenIdle,
  };
  const talkback = createTalkbackRoute(ctx, shared);
  const snapshot = createSnapshotRoute(ctx);
  const media = createStoredMediaRoutes(ctx);
  const stream = createStreamRoute(ctx, shared);

  return async function handleHttp(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const [, kind, sn] = url.pathname.split("/");
    if (url.pathname === "/healthz") {
      return json(res, 200, {
        ok: true,
        schemaVersion: SCHEMA_VERSION,
        bridgeId: ctx.bridgeId,
        auth: ctx.authStatus(),
        sessionLost: flags.sessionLost,
        streaming: [...streaming],
        idleSuspended: [...idleSuspended],
        streamIdleMs: cfg.streamIdleMs,
        pushConnected: flags.pushConnected,
        pushIdleSec: flags.pushConnected
          ? 0
          : Math.round((Date.now() - flags.pushSince) / 1000),
        imageVault: flags.imageVault,
      });
    }
    if (url.pathname === "/" || url.pathname === "") {
      return html(
        res,
        200,
        statusPage({
          ready: flags.ready,
          auth: ctx.authStatus(),
          sessionLost: flags.sessionLost,
          pushConnected: flags.pushConnected,
          pushIdleSec: flags.pushConnected
            ? 0
            : Math.round((Date.now() - flags.pushSince) / 1000),
          streaming: [...streaming],
          idleSuspended: [...idleSuspended],
          bridgeId: ctx.bridgeId,
        }),
      );
    }
    if (!flags.ready)
      return json(res, 503, {
        error: "not authenticated",
        auth: ctx.authStatus(),
      });
    if (kind === "talkback" && sn && req.method === "POST")
      return talkback(req, res, { sn });

    let view = 0;
    let outputResolution;
    if (
      (kind === "stream" ||
        kind === "snapshot" ||
        kind === "audio" ||
        kind === "last-screen") &&
      sn
    ) {
      try {
        view = requestedView(url.searchParams);
        outputResolution = requestedOutputResolution(url.searchParams);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    const source = cameraView(sn, view, outputResolution);
    const route = { url, kind, sn, view, outputResolution, source };

    if (kind === "snapshot" && sn) return snapshot(req, res, route);
    if (kind === "last-screen" && sn) return media.lastScreen(req, res, route);
    if (kind === "event-image" && sn) return media.eventImage(req, res, route);
    if (kind === "clip" && sn) return media.clip(req, res, route);
    if (kind === "recordings" && sn) return media.recordings(req, res, route);
    if (kind === "recording" && sn) return media.recording(req, res, route);

    // New historical clip endpoints. WARNING: ready is not user authorization.
    // Do not expose this bridge to untrusted networks without an auth proxy.
    if (kind === "clip-history" && sn)
      return media.clipHistory(req, res, route);
    if (kind === "clip-by-name" && sn) return media.clipByName(req, res, route);

    if ((kind === "stream" || kind === "audio") && sn)
      return stream(req, res, route);
    return json(res, 404, { error: "not found" });
  };
}
ttps://github.com/Nr-10/ha-eufy-sdk-bridge/blob/homebase2-history-test/src/http-routes.mjs
