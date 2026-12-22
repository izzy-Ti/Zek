import { createServer, type Server } from "node:http";
import { loadEnvConfig } from "@next/env";
import { getEnv, getTelegramClientOptions } from "../lib/env";
import { handleMessage } from "../lib/handler";
import { runPersistentWorker, type WorkerStatus } from "../lib/poll";

loadEnvConfig(process.cwd());

async function main() {
  const config = getEnv();
  const metadata = getTelegramClientOptions();
  const controller = new AbortController();

  let status: WorkerStatus = "starting";
  let activeRunId = "";
  let updatedAt = new Date().toISOString();

  const onStatusChange = (nextStatus: WorkerStatus, runId: string) => {
    status = nextStatus;
    activeRunId = runId;
    updatedAt = new Date().toISOString();
  };

  let healthServer: Server | undefined;
  const rawPort = process.env.WORKER_HEALTH_PORT?.trim() || process.env.PORT?.trim();
  if (rawPort) {
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid PORT/WORKER_HEALTH_PORT value: ${rawPort}`);
    }
    healthServer = createServer((req, res) => {
      if (req.url === "/" || req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            mode: "worker",
            status,
            runId: activeRunId || undefined,
            updatedAt,
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    });
    await new Promise<void>((resolve, reject) => {
      healthServer!.once("error", reject);
      healthServer!.listen(port, "0.0.0.0", () => resolve());
    });
    console.log(`[worker] Health server listening on :${port}`);
  }

  const shutdown = (sig: string) => {
    if (controller.signal.aborted) {
      return;
    }
    console.log(`[worker] Received ${sig}, shutting down cleanly...`);
    controller.abort();
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  console.log(
    `[worker] Starting Zek persistent worker (device="${metadata.deviceModel}", system="${metadata.systemVersion}", app="${metadata.appVersion}", personal=${config.ENABLE_PERSONAL})`,
  );

  try {
    await runPersistentWorker(
      config,
      (message, context) =>
        handleMessage(message, config, {
          personalClient: context?.personalClient,
          notifyOwner: context?.notifyOwner,
          forwardGuestToOwner: context?.forwardGuestToOwner,
          sendToGuest: context?.sendToGuest,
          postToChannel: context?.postToChannel,
          ringOwner: context?.ringOwner,
        }),
      {
        signal: controller.signal,
        onStatusChange,
      },
    );
  } finally {
    if (healthServer) {
      await new Promise<void>((resolve) => {
        healthServer!.close(() => resolve());
      });
    }
    console.log("[worker] Stopped.");
  }
}

main().catch((err) => {
  console.error("[worker] Fatal startup error:", err);
  process.exit(1);
});
