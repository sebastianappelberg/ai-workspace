// The built UI. Its fingerprinted assets never change, but each build removes
// the previous build's, so the page that names them must never be reused
// without asking: Safari otherwise guesses a freshness from Last-Modified and
// relaunches a home-screen app from an old page whose stylesheet is gone.
import { serveStatic } from "@hono/node-server/serve-static";
import type { Env, Hono, MiddlewareHandler } from "hono";
import { join } from "node:path";

export const pageCaching = "no-cache";
export const assetCaching = "public, max-age=31536000, immutable";

const asset = (path: string) => path.startsWith("/assets/");
/** Whether a path names a file rather than a page of the app. */
export const namesFile = (path: string) => asset(path) || /\.[^/]*$/.test(path);

/**
 * Serves `root`'s files, and its index.html for every other page. A missing
 * file is a 404: answered with the page, a stylesheet would be refused and
 * leave the app unstyled.
 */
export function serveBuiltUi<E extends Env>(app: Hono<E>, root = "./dist") {
  const files = serveStatic({ root }),
    page = serveStatic({ path: join(root, "index.html") });
  // Only a file it served gets the header; anything else goes on to `next`.
  const caching =
    (serve: MiddlewareHandler): MiddlewareHandler =>
    async (c, next) => {
      const response = await serve(c, next);
      if (response instanceof Response)
        response.headers.set(
          "Cache-Control",
          asset(c.req.path) ? assetCaching : pageCaching,
        );
      return response;
    };
  app.use("/*", caching(files));
  app.get(
    "*",
    async (c, next) => (namesFile(c.req.path) ? c.notFound() : next()),
    caching(page),
  );
}
