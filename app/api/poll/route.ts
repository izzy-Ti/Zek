import { timingSafeEqual } from "node:crypto";
import { after, connection, type NextRequest } from "next/server";
import { getEnv } from "@/lib/env";
import { handleMessage } from "@/lib/handler";
import { runPollCycle } from "@/lib/poll";

export const maxDuration = 300;

function isAuthorized(provided: string | null, expected: string): boolean {
  if (!provided) {
    return false;
  }
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

export async function GET(request: NextRequest) {
  await connection();
  const key = request.nextUrl.searchParams.get("key");
  const config = getEnv();

  if (!isAuthorized(key, config.CRON_SECRET)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!config.ENABLE_POLLING) {
    return new Response("polling disabled (worker mode)", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  after(async () => {
    try {
      await runPollCycle(config, (message, context) =>
        handleMessage(message, config, {
          personalClient: context?.personalClient,
          notifyOwner: context?.notifyOwner,
          forwardGuestToOwner: context?.forwardGuestToOwner,
          sendToGuest: context?.sendToGuest,
          postToChannel: context?.postToChannel,
          ringOwner: context?.ringOwner,
        }),
      );
    } catch (err) {
      console.error("Poll cycle failed:", err);
    }
  });

  return new Response("ok", {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
