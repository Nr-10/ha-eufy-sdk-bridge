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
  const recordings = [
    { name: "20260101120000" },
    { name: "20260101130000" },
  ];

  const routes = setup({
    listCapturedClips: () => recordings,
  });

  const result = await request(
    routes.clipHistory,
    "/clip-history/CAM1",
  );

  assert.equal(result.status, 200);
  assert.deepEqual(json(result).recordings, recordings);
});

test("history: returns an empty list", async () => {
  const routes = setup();

  const result = await request(
    routes.clipHistory,
    "/clip-history/CAM1",
  );

  assert.equal(result.status, 200);
  assert.deepEqual(json(result).recordings, []);
});

test("history: rejects unsupported methods", async () => {
  const routes = setup();

  const result = await request(
    routes.clipHistory,
    "/clip-history/CAM1",
    "POST",
  );

  assert.equal(result.status, 405);
});

test("history: handles unavailable history", async () => {
  const routes = setup({
    listCapturedClips: undefined,
  });

  const result = await request(
    routes.clipHistory,
    "/clip-history/CAM1",
  );

  assert.equal(result.status, 404);
});

test("clip by name: rejects unsupported methods", async () => {
  const routes = setup();

  const result = await request(
    routes.clipByName,
    "/clip-by-name/CAM1/20260101120000",
    "POST",
  );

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

  const result = await request(
    routes.clipByName,
    "/clip-by-name/CAM1/invalid-name",
  );

  assert.equal(result.status, 400);
  assert.equal(called, false);
});

test("clip by name: handles missing recordings", async () => {
  const routes = setup();

  const result = await request(
    routes.clipByName,
    "/clip-by-name/CAM1/20260101120000",
  );

  assert.equal(result.status, 404);
});
