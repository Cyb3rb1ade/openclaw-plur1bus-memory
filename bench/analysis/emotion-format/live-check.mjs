/**
 * live-check.mjs — Durchstich durch den INSTALLIERTEN Code (nicht den Worktree):
 * echte Zeilen aus der Produktions-DB, deployter Prompt, deployter Parser,
 * deploytes Tokenbudget. Rein lesend — kein Schreibzugriff auf die Datenbank.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// Installierte Erweiterung: PLUR1BUS_EXT (Verzeichnis) oder unter OPENCLAW_HOME.
const OPENCLAW_HOME = process.env.OPENCLAW_HOME || join(homedir(), ".openclaw");
const EXT = join(process.env.PLUR1BUS_EXT || join(OPENCLAW_HOME, "extensions/memory-lancedb-namespaced"), "lib");
const { buildEncodingPrompt, parseEncodingResponse } = await import(`${EXT}/encoding-llm.js`);
const { serializeEmotionalValence } = await import(`${EXT}/emotion.js`);

const KEY = (process.env.BENCH_KIMI_KEY || (process.env.BENCH_KIMI_KEY_FILE ? readFileSync(process.env.BENCH_KIMI_KEY_FILE, "utf8") : "")).trim();
if (!KEY) throw new Error("BENCH_KIMI_KEY oder BENCH_KIMI_KEY_FILE fehlt");
const MAX_TOKENS = 1500; // wie EMOTION_REFINE_ENCODING_MAX_TOKENS_DEFAULT im installierten index.js

// Die längsten Texte der Stichprobe — dort brach das alte Budget ab.
const rows = readFileSync("./sample.jsonl", "utf8").trim().split("\n").map(JSON.parse)
  .sort((a, b) => b.text.length - a.text.length).slice(0, 6);

for (const row of rows) {
  const res = await fetch("https://api.kimi.com/coding/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}`, "User-Agent": "gsd/2.77.0" },
    body: JSON.stringify({
      model: "kimi-for-coding-highspeed", max_tokens: MAX_TOKENS,
      messages: [
        { role: "system", content: "Du bewertest Erinnerungen eines persönlichen Assistenten. Antworte ausschließlich mit JSON." },
        { role: "user", content: buildEncodingPrompt(row.text) },
      ],
    }),
  });
  const body = await res.json();
  const choice = body?.choices?.[0];
  if (!choice) { console.log("ANTWORT:", JSON.stringify(body).slice(0, 400)); break; }
  const parsed = parseEncodingResponse(choice?.message?.content || "");
  const u = body?.usage || {};
  console.log(
    `len=${String(row.textLength ?? row.text.length).padStart(5)} finish=${String(choice?.finish_reason).padEnd(6)}`
    + ` compl=${String(u.completion_tokens).padStart(4)} denk=${String(u.completion_tokens_details?.reasoning_tokens ?? 0).padStart(4)}`
    + ` parse=${parsed.ok ? "ok " : "FEHL"} imp=${parsed.ok ? parsed.importance.toFixed(2) : "-"}`
    + ` valenz="${parsed.ok ? serializeEmotionalValence(parsed.emotion) : ""}"`,
  );
}
