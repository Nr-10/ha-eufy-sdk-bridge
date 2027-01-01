import { test } from "node:test";
import assert from "node:assert/strict";

import { createStoredMediaRoutes } from "../src/routes/stored-media.mjs";

function setup(overrides = {}) {
  const ctx = {
    listCapturedClips: () => [],
    clipByRecording: async () => ({
      status: 404,
      error: "recording not found",
    }),
    ...overrides,
  };

  return createStoredMediaRoutes(ctx);
}

async function request(handler, url, method = "GET") {
  const result = {
    status: null,
    headers: {},
    body: null,
  };

  const res = {
    writeHead(status, headers = {}) {
      result.status = status;
      result.headers = headers;
    },
    end(body) {
      result.body = body;
    },
  };

  const req = { method, url };
  const parsedUrl = new URL(url, "http://localhost");

  await handler(req, res, {
    url: parsedUrl,
    sn: "CAM1",
  });

  return result;
}

function json(result) {
  return JSON.parse(result.body.toString());
}

test("history: returns multiple recordings", async () => {
  const recordings = [{ name: "20260101120000" }, { name: "20260101130000" }];

  const routes = setup({
    listCapturedClips: () => recordings,
  });

  const result = await request(routes.clipHistory, "/clip-history/CAM1");

  assert.equal(result.status, 200);
  assert.deepEqual(json(result).recordings, recordings);
});

test("history: returns an empty list", async () => {
  const routes = setup();

  const result = await request(routes.clipHistory, "/clip-history/CAM1");

  assert.equal(result.status, 200);
  assert.deepEqual(json(result).recordings, []);
});

test("history: rejects unsupported methods", async () => {
  const routes = setup();

  const result = await request(routes.clipHistory, "/clip-history/CAM1", "POST");

  assert.equal(result.status, 405);
});

test("history: handles unavailable history", async () => {
  const routes = setup({
    listCapturedClips: undefined,
  });

  const result = await request(routes.clipHistory, "/clip-history/CAM1");

  assert.equal(result.status, 404);
});

test("clip by name: rejects unsupported methods", async () => {
  const routes = setup();

  const result = await request(routes.clipByName, "/clip-by-name/CAM1/20260101120000", "POST");

  assert.equal(result.status, 405);
});

test("clip by name: rejects invalid recording names", async () => {
  let called = false;

  const routes = setup({
    clipByRecording: async () => {
      called = true;
      return {};
    },
  });

  const result = await request(routes.clipByName, "/clip-by-name/CAM1/invalid-name");

  assert.equal(result.status, 400);
  assert.equal(called, false);
});

test("clip by name: handles missing recordings", async () => {
  const routes = setup();

  const result = await request(routes.clipByName, "/clip-by-name/CAM1/20260101120000");

  assert.equal(result.status, 404);
});
test("clip by name: serves the requested MP4", async () => {
  const name = "20260101120000";
  const mp4 = Buffer.from("MP4 test data");
  const calls = [];

  const routes = setup({
    clipByRecording: async (sn, recordingName) => {
      calls.push({ sn, recordingName });
      return { mp4 };
    },
  });

  const result = await request(routes.clipByName, `/clip-by-name/CAM1/${name}`);

  assert.equal(result.status, 200);
  assert.equal(result.headers["content-type"], "video/mp4");
  assert.equal(result.headers["content-length"], mp4.length);
  assert.deepEqual(result.body, mp4);

  assert.deepEqual(calls, [{ sn: "CAM1", recordingName: name }]);
});
