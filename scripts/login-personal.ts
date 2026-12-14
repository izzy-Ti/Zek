import { PERSONAL_SESSION_KV_KEY } from "../lib/telegram";
import { runInteractiveTelegramLogin } from "./telegram-login-helper";

runInteractiveTelegramLogin({
  kvKey: PERSONAL_SESSION_KV_KEY,
  envVarName: "TG_PERSONAL_SESSION",
  accountLabel: "Owner Personal Account (read-only DM access)",
  warningNote:
    "Keep TG_PERSONAL_SESSION secret in .env and Vercel only—never commit or screenshot it.",
}).catch((error) => {
  console.error("Failed to log in personal account:", error);
  process.exit(1);
});
