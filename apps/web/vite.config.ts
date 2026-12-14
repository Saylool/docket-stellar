import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

const dataFiles = ["docket-store.json", "demo-session.json"] as const;

async function localData(file: typeof dataFiles[number]): Promise<Buffer | undefined> {
  try {
    return await readFile(new URL("../../" + file, import.meta.url));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function docketSnapshots(): Plugin {
  return {
    name: "docket-snapshots",
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const file = dataFiles.find((candidate) => request.url?.split("?")[0] === "/" + candidate);
        if (!file) return next();
        try {
          const data = await localData(file);
          if (!data && file === "demo-session.json") return next();
          response.statusCode = data ? 200 : 404;
          response.setHeader("Content-Type", "application/json");
          response.setHeader("Cache-Control", "no-store");
          response.end(data ?? JSON.stringify({ error: "Snapshot unavailable" }));
        } catch (error) {
          next(error);
        }
      });
    },
    async closeBundle() {
      for (const file of dataFiles) {
        const data = await localData(file);
        if (data) await writeFile(new URL("./dist/" + file, import.meta.url), data, { mode: 0o644 });
      }
    },
  };
}

export default defineConfig({
  base: "./",
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [docketSnapshots()],
});
