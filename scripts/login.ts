import { SESSION_KV_KEY } from "../lib/telegram";
import { runInteractiveTelegramLogin } from "./telegram-login-helper";

runInteractiveTelegramLogin({
  kvKey: SESSION_KV_KEY,
  envVarName: "TG_SESSION",
  accountLabel: "Zek Agent Account",
}).catch((error) => {
  console.error("Failed to log in:", error);
  process.exit(1);
});
