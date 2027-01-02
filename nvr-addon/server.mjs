import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAllowedAddress } from "./security.mjs";

const PORT = Number(process.env.PORT || 8099);
const HOST = "0.0.0.0";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexFile = path.join(__dirname, "www", "index.html");

const server = http.createServer(async (req, res) => {
  if (!isAllowedAddress(req.socket.remoteAddress)) {
    res.writeHead(403, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });

    res.end("Forbidden");
    return;
  }
  
  const url = new URL(req.url, "http://localhost");

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, {
      "Content-Type": "text/plain; charset=utf-8",
      Allow: "GET, HEAD",
    });
    res.end("Method not allowed");
    return;
  }

  if (url.pathname === "/healthz") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });

    res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: true, service: "eufy-nvr" }));
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      const html = await fs.readFile(indexFile);

      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });

      res.end(req.method === "HEAD" ? undefined : html);
    } catch (error) {
      console.error("[nvr] Cannot load interface:", error.message);

      res.writeHead(500, {
        "Content-Type": "text/plain; charset=utf-8",
      });

      res.end("NVR interface unavailable");
    }

    return;
  }

  res.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8",
  });

  res.end("Not found");
});

server.listen(PORT, HOST, () => {
  console.log(`[nvr] Listening on ${HOST}:${PORT}`);
});
