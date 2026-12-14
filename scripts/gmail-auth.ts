import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { loadEnvConfig } from "@next/env";
import { google } from "googleapis";
import { getGoogleOAuthCredentials } from "../lib/env";
import { GMAIL_SCOPES } from "../lib/gmail";

loadEnvConfig(process.cwd());

const AUTH_TIMEOUT_MS = 5 * 60 * 1000;

function openBrowser(url: string): void {
  if (process.platform === "win32") {
    execFile("cmd", ["/c", "start", "", url], () => {});
  } else if (process.platform === "darwin") {
    execFile("open", [url], () => {});
  } else {
    execFile("xdg-open", [url], () => {});
  }
}

async function waitForOAuthCode(
  expectedState: string,
): Promise<{ code: string; redirectUri: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let authUrl = "";

    const server = createServer((req, res) => {
      if (!req.url) {
        res.writeHead(400).end("Missing URL");
        return;
      }

      const addr = server.address() as AddressInfo | null;
      const host = addr ? `http://127.0.0.1:${addr.port}` : "http://127.0.0.1";
      const url = new URL(req.url, host);

      if (url.pathname === "/start" && authUrl) {
        res.writeHead(302, {
          Location: authUrl,
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      if (url.pathname !== "/oauth2callback") {
        res.writeHead(404).end("Not found");
        return;
      }

      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");

      if (error) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end(`Authorization failed: ${error}`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          server.close();
          rejectPromise(new Error(`Google OAuth returned error: ${error}`));
        }
        return;
      }

      if (!code || state !== expectedState) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Invalid OAuth callback parameters.");
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          server.close();
          rejectPromise(new Error("Invalid OAuth callback code or state."));
        }
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Gmail authorization succeeded! You can close this window and check your terminal.");

      if (!settled) {
        settled = true;
        clearTimeout(timer);
        server.close();
        resolvePromise({ code, redirectUri: `${host}/oauth2callback` });
      }
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        server.close();
        rejectPromise(new Error("Timed out waiting for Google OAuth consent callback."));
      }
    }, AUTH_TIMEOUT_MS);

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      const redirectUri = `http://127.0.0.1:${addr.port}/oauth2callback`;
      const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = getGoogleOAuthCredentials();
      const oauth2Client = new google.auth.OAuth2(
        GOOGLE_CLIENT_ID,
        GOOGLE_CLIENT_SECRET,
        redirectUri,
      );

      authUrl = oauth2Client.generateAuthUrl({
        access_type: "offline",
        prompt: "consent",
        scope: [...GMAIL_SCOPES],
        state: expectedState,
      });

      const startUrl = `http://127.0.0.1:${addr.port}/start`;

      console.log("\n=== Gmail OAuth Setup ===");
      console.log(
        "Tip: Make sure your Google Cloud OAuth Consent Screen publishing status is set to 'In Production' (personal use) so refresh tokens do not expire after 7 days.\n",
      );
      console.log("Opening Google consent screen in your browser...");
      console.log(`If it does not open automatically, visit: ${startUrl}`);
      console.log("\nOr copy the full Google URL directly:\n");
      console.log(authUrl);
      console.log("");

      openBrowser(startUrl);
    });
  });
}

async function main() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = getGoogleOAuthCredentials();
  const state = randomBytes(16).toString("hex");
  const { code, redirectUri } = await waitForOAuthCode(state);

  const oauth2Client = new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    redirectUri,
  );
  const { tokens } = await oauth2Client.getToken(code);

  if (!tokens.refresh_token) {
    throw new Error(
      "Google did not return a refresh_token. Revoke previous app access at https://myaccount.google.com/permissions and run gmail:auth again.",
    );
  }

  oauth2Client.setCredentials(tokens);
  const gmail = google.gmail({ version: "v1", auth: oauth2Client });
  let emailAddress = "";
  try {
    const profile = await gmail.users.getProfile({ userId: "me" });
    emailAddress = profile.data.emailAddress ?? "";
  } catch {
    // Non-fatal if profile lookup fails
  }

  console.log("\nAuthorization successful! Add these to .env and Vercel:\n");
  console.log(`GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}`);
  if (emailAddress) {
    console.log(`GMAIL_ADDRESS=${emailAddress}`);
  }
  console.log("");
}

main().catch((err) => {
  console.error("Failed to authorize Gmail:", err);
  process.exit(1);
});
