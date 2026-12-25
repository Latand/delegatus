import { NextRequest } from "next/server";

import { GET } from "./route";

/* The tokens route behind a port of its own, beside a request that touches
   nothing; it prints the port. The test hands down the state directory. */
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request =>
  new URL(request.url).pathname === "/ping" ? new Response("pong") : GET(new NextRequest(request)) });
console.log(server.port);
