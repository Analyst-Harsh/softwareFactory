// Read-only web view: static page + SSE tail of .factory/runs/<id>/events.jsonl. Approvals stay in the CLI.
import {
  closeSync,
  existsSync,
  type FSWatcher,
  openSync,
  readSync,
  statSync,
  watch,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { listRuns, runDir } from "../state.js";
import { guiPage } from "./guiPage.js";

function tail(file: string, res: ServerResponse): () => void {
  let offset = 0;
  let partial = "";
  const pump = () => {
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size < offset) offset = 0; // truncated/replaced
    if (size === offset) return;
    const fd = openSync(file, "r");
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    closeSync(fd);
    offset = size;
    const lines = (partial + buf.toString("utf8")).split("\n");
    partial = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) res.write(`data: ${l}\n\n`);
  };
  pump();
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(file, pump);
  } catch {} // file may not exist yet: the poll below covers it
  const poll = setInterval(pump, 1000);
  return () => {
    clearInterval(poll);
    watcher?.close();
  };
}

export function startGui(opts: {
  repoRoot: string;
  port: number;
}): Promise<{ url: string; close(): void }> {
  const stops = new Set<() => void>();
  const server = createServer((req, res) => {
    try {
      route(req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    }
  });
  const route = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(guiPage);
    } else if (url.pathname === "/api/runs") {
      const runs = listRuns(opts.repoRoot).map(
        ({ id, workflow, requirement, status, createdAt, costUsd, note }) => ({
          id,
          workflow,
          requirement,
          status,
          createdAt,
          costUsd,
          note,
        }),
      );
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(runs));
    } else if (url.pathname === "/api/events") {
      const id = url.searchParams.get("run") || listRuns(opts.repoRoot)[0]?.id;
      if (!id || !/^[\w-]+$/.test(id)) return void res.writeHead(404).end("no run");
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`event: run\ndata: ${JSON.stringify(id)}\n\n`);
      const stop = tail(join(runDir(opts.repoRoot, id), "events.jsonl"), res);
      stops.add(stop);
      req.on("close", () => {
        stop();
        stops.delete(stop);
      });
    } else res.writeHead(404).end("not found");
  };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close() {
          for (const s of stops) s();
          server.closeAllConnections();
          server.close();
        },
      });
    });
  });
}
