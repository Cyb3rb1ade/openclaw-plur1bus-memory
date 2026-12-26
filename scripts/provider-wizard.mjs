#!/usr/bin/env node
/**
 * scripts/provider-wizard.mjs — i18n-konformer Provider-Wizard.
 *
 * Named exports (for tests): buildWizardOptions, formatWizardOption
 * When run directly: interactive wizard → JSON on stdout
 */

import { createInterface } from "node:readline/promises";
import { once } from "node:events";
import { stderr, stdin } from "node:process";
import { isMain } from "./lib/is-main.mjs";

// A specifier relative to this module, not a filesystem path: on win32 an
// absolute Windows path is no valid ESM specifier (ERR_UNSUPPORTED_ESM_URL_SCHEME).
const { t, resolveLocale } = await import("../lib/i18n.js");

const lang = resolveLocale();
const tone = "default";
// rl wird NICHT beim Import erstellt — nur in main() beim direkten CLI-Run

// Reihenfolge = Empfehlung: der lokale BGE-Reranker steht vorn (mehrsprachig,
// Apache 2.0, auf MIRACL vor Jina v2), Cohere ist die gehostete Alternative.
const RERANKER_OPTIONS = [
  { key: "local-transformers", i18nLabel: "setup.reranker.option.local_bge", i18nHelp: "setup.reranker.option.local_bge_help" },
  { key: "cohere",             i18nLabel: "setup.reranker.option.cohere",    i18nHelp: "setup.reranker.option.cohere_help" },
  { key: "disabled",           i18nLabel: "setup.reranker.option.disabled",  i18nHelp: "setup.reranker.option.disabled_help" },
  { key: "advanced",           i18nLabel: "setup.reranker.option.advanced",  i18nHelp: "setup.reranker.option.advanced_help" },
];

// Reihenfolge = Empfehlung (seit 7.13.0): Der Owner hat EmbeddingGemma 2 (Apache 2.0,
// q8) zum einheitlichen lokalen Standard erklärt, es steht vorn. Jina v5 Text Nano
// bleibt wählbar (CC BY-NC 4.0, mit Lizenzabfrage), OpenAI ist die gehostete
// Alternative, E5 der schlüssellose Notnagel, Jina v3 bleibt für Bestandsinstallationen.
const EMBEDDING_OPTIONS = [
  { key: "local-embeddinggemma-2", i18nLabel: "setup.embedding.option.local_embeddinggemma2", i18nHelp: "setup.embedding.option.local_embeddinggemma2_help" },
  { key: "local-jina-v5-nano", i18nLabel: "setup.embedding.option.local_jina_v5_nano", i18nHelp: "setup.embedding.option.local_jina_v5_nano_help" },
  { key: "openai",             i18nLabel: "setup.embedding.option.openai",   i18nHelp: "setup.embedding.option.openai_help" },
  { key: "local-transformers", i18nLabel: "setup.embedding.option.local_e5", i18nHelp: "setup.embedding.option.local_e5_help" },
  { key: "local-jina",         i18nLabel: "setup.embedding.option.local_jina", i18nHelp: "setup.embedding.option.local_jina_help" },
];

const ADVANCED_RERANKER_MODELS = [
  "Alibaba-NLP/gte-reranker-modernbert-base",
  "jinaai/jina-reranker-v2-base-multilingual",
];

export function buildWizardOptions(type, { lang: _l = "en" } = {}) {
  if (type === "reranker") return RERANKER_OPTIONS;
  if (type === "embedding") return EMBEDDING_OPTIONS;
  return [];
}

export function formatWizardOption(type, key, { lang: l = "en" } = {}) {
  const options = type === "reranker" ? RERANKER_OPTIONS : EMBEDDING_OPTIONS;
  const opt = options.find(o => o.key === key);
  if (!opt?.i18nLabel) return key;
  return t(opt.i18nLabel, { lang: l, tone: "default" });
}

// ─── CLI-Wizard: nur bei direktem Aufruf ─────────────────────────────────────

async function main() {
  // Prompts go to stderr like the other texts, stdout holds only the JSON.
  const rl = createInterface({ input: stdin, output: stderr });
  let inputClosed = false;
  rl.once("close", () => {
    inputClosed = true;
  });

  async function rejectWhenInputCloses(signal) {
    await once(rl, "close", { signal });
    throw new Error("Input ended before provider setup completed");
  }

  async function askLine(prompt) {
    if (inputClosed) throw new Error("Input ended before provider setup completed");
    const closeController = new AbortController();
    try {
      const answer = await Promise.race([
        rl.question(prompt),
        rejectWhenInputCloses(closeController.signal),
      ]);
      return answer.trim();
    } finally {
      closeController.abort();
    }
  }

  async function wizardEmbedding() {
    console.error(t("setup.embedding.title", { lang, tone }));
    console.error(t("setup.embedding.description", { lang, tone }));
    console.error("");
    for (let i = 0; i < EMBEDDING_OPTIONS.length; i++) {
      const opt = EMBEDDING_OPTIONS[i];
      console.error(`[${i + 1}] ${t(opt.i18nLabel, { lang, tone })}`);
      console.error(`    ${t(opt.i18nHelp, { lang, tone })}`);
    }
    let choice;
    while (true) {
      choice = await askLine("[1/2/3/4/5]: ");
      if (["1", "2", "3", "4", "5"].includes(choice)) break;
      console.error(t("setup.reranker.invalid_choice", { lang, tone }));
    }
    // Auswahl über den Schlüssel der Option, nicht über die Position.
    const selected = EMBEDDING_OPTIONS[Number(choice) - 1].key;
    if (selected === "openai") {
      console.error(t("setup.embedding.api_key_ask", { lang, tone }));
      const keyChoice = await askLine("[1/2]: ");
      if (keyChoice === "2") {
        const literal = await askLine("Enter key: ");
        return { provider: "openai", apiKey: literal, model: "text-embedding-3-large", dimensions: 3072 };
      }
      return { provider: "openai", apiKeyEnv: "OPENAI_API_KEY", model: "text-embedding-3-large", dimensions: 3072 };
    } else if (selected === "local-transformers") {
      return { provider: "local-transformers", model: "intfloat/multilingual-e5-small", dimensions: 384 };
    }
    if (selected === "local-embeddinggemma-2") {
      // Apache 2.0: no non-commercial acknowledgement. The prompts and the revision come from the pinned profile.
      return {
        embedding: {
          provider: "local-transformers",
          local: {
            model: "google/embeddinggemma-2",
            revision: "daa72c51243991dfcaf9f9137d2c573d8f7790c0",
            dimensions: 768,
          },
        },
        modelPreparation: { profile: "embeddinggemma-2-768" },
      };
    }
    console.error(t("setup.embedding.local_jina_license_confirm", { lang, tone }));
    const accepted = await askLine("[yes/no]: ");
    if (accepted !== "yes") {
      throw new Error(t("setup.embedding.local_jina_license_required", { lang, tone }));
    }
    if (selected === "local-jina-v5-nano") {
      return {
        embedding: {
          provider: "local-transformers",
          local: {
            model: "jinaai/jina-embeddings-v5-text-nano-retrieval",
            revision: "ac5d898c8d382b17167c33e5c8af644a3519b47d",
            dimensions: 768,
            queryPrefix: "Query: ",
            passagePrefix: "Document: ",
          },
        },
        modelPreparation: {
          profile: "jina-v5-nano-768",
          acceptNonCommercialLicense: true,
        },
      };
    }
    return {
      embedding: {
        provider: "local-transformers",
        local: {
          model: "jinaai/jina-embeddings-v3",
          revision: "68ed94909d564380f954be27ae2e133214c1adc9",
          dimensions: 1024,
          queryPrefix: "",
          passagePrefix: "",
        },
      },
      modelPreparation: {
        profile: "jina-v3-multilingual-1024",
        acceptNonCommercialLicense: true,
      },
    };
  }

  async function wizardReranker() {
    console.error(t("setup.reranker.title", { lang, tone }));
    console.error(t("setup.reranker.description", { lang, tone }));
    console.error("");
    for (let i = 0; i < RERANKER_OPTIONS.length; i++) {
      const opt = RERANKER_OPTIONS[i];
      console.error(`[${i + 1}] ${t(opt.i18nLabel, { lang, tone })}`);
      console.error(`    ${t(opt.i18nHelp, { lang, tone })}`);
    }
    let choice;
    while (true) {
      choice = await askLine("[1/2/3/4]: ");
      if (["1", "2", "3", "4"].includes(choice)) break;
      console.error(t("setup.reranker.invalid_choice", { lang, tone }));
    }
    // Auswahl über den Schlüssel der Option, nicht über die Position: die
    // Reihenfolge der Liste ist die Empfehlung und darf sich ändern.
    const selected = RERANKER_OPTIONS[Number(choice) - 1].key;
    if (selected === "cohere") {
      const keyChoice = await askLine("COHERE_API_KEY [1] env-ref / [2] literal: ");
      let cfg;
      if (keyChoice === "2") {
        const literal = await askLine("Enter key: ");
        cfg = { provider: "cohere", apiKey: literal, model: "rerank-v5.0-fast", candidates: 20, timeoutMs: 5000, fallbackOnError: true, fallbackProvider: "disabled" };
      } else {
        cfg = { provider: "cohere", apiKeyEnv: "COHERE_API_KEY", model: "rerank-v5.0-fast", candidates: 20, timeoutMs: 5000, fallbackOnError: true, fallbackProvider: "disabled" };
      }
      console.error(t("setup.reranker.cohere_fallback_ask", { lang, tone }));
      const fb = await askLine("[1/2]: ");
      if (fb === "2") {
        cfg.fallbackProvider = "local-transformers";
        cfg.fallbackModel = "woxpas-ai/bge-reranker-v2-m3-onnx";
        console.error(t("setup.reranker.lazy_load_notice", { lang, tone, vars: { sizeMb: "570" } }));
      }
      return cfg;
    } else if (selected === "local-transformers") {
      console.error(t("setup.reranker.local_cpu_warning", { lang, tone }));
      console.error(t("setup.reranker.lazy_load_notice", { lang, tone, vars: { sizeMb: "570" } }));
      return { provider: "local-transformers", model: "woxpas-ai/bge-reranker-v2-m3-onnx", candidates: 20, timeoutMs: 5000, fallbackOnError: true };
    } else if (selected === "disabled") {
      return { provider: "disabled", enabled: false, candidates: 20 };
    } else {
      for (let i = 0; i < ADVANCED_RERANKER_MODELS.length; i++) {
        console.error(`  [${String.fromCharCode(97 + i)}] ${ADVANCED_RERANKER_MODELS[i]}`);
      }
      let idx;
      while (idx === undefined) {
        const adv = await askLine("[a/b]: ");
        const candidateIndex = ["a", "b"].indexOf(adv);
        if (candidateIndex !== -1) {
          idx = candidateIndex;
        } else {
          console.error(t("setup.reranker.invalid_advanced_choice", { lang, tone }));
        }
      }
      console.error(t("setup.reranker.local_cpu_warning", { lang, tone }));
      return { provider: "local-transformers", model: ADVANCED_RERANKER_MODELS[idx], candidates: 20, timeoutMs: 5000, fallbackOnError: true };
    }
  }

  try {
    const embeddingChoice = await wizardEmbedding();
    const embedding = embeddingChoice.embedding || embeddingChoice;
    const reranker = await wizardReranker();
    process.stdout.write(JSON.stringify({
      embedding,
      reranker,
      ...(embeddingChoice.modelPreparation
        ? { modelPreparation: embeddingChoice.modelPreparation }
        : {}),
    }, null, 2) + "\n");
  } finally {
    rl.close();
  }
}

if (isMain(import.meta.url)) {
  main().then(() => process.exit(0)).catch(e => {
    console.error(`[wizard] Fehler: ${e.message}`);
    process.exit(1);
  });
}
