import { createServer, type Server } from "node:http";

export function startHealthServer(opts: {
  port: number;
  ready: () => boolean;
}): Promise<Server> {
  const server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url.startsWith("/healthz")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.startsWith("/readyz")) {
      const ready = opts.ready();
      response.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
      response.end(JSON.stringify({ ready }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not_found" }));
  });
  return new Promise((resolve) => {
    server.listen(opts.port, "0.0.0.0", () => resolve(server));
  });
}
