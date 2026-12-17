import { startBotA } from "./main.js";

startBotA().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "bot-a failed to start";
  console.error(JSON.stringify({ level: "error", msg: message }));
  process.exit(1);
});
