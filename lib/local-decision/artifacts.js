// llama.cpp b12971 (b9fcf77a499205b15bed35b7b2f3495571bca8cf).
const RUNTIME_BASE = "https://github.com/ggml-org/llama.cpp/releases/download/b12971/";
const MODEL_BASE = "https://huggingface.co/";

function runtime(file, size, sha256, server) {
  return Object.freeze({ file, size, sha256, server, url: RUNTIME_BASE + file });
}

const RUNTIMES = Object.freeze({
  "linux-x64": runtime("llama-b12971-bin-ubuntu-x64.tar.gz", 23770820,
    "2a0c28bcf11fcd21335c6eac7d079e9072e40ca47e05bd67d7908cec28bdc1ab", "llama-b12971/llama-server"),
  "linux-arm64": runtime("llama-b12971-bin-ubuntu-arm64.tar.gz", 19311465,
    "143c6b6a6522af430474cd10cb3cf3cdf173f7c3fd1cc052190e187cfed6feaf", "llama-b12971/llama-server"),
  "darwin-arm64": runtime("llama-b12971-bin-macos-arm64.tar.gz", 17065965,
    "e9d5007b262ca8d363d7832d4e821a5be2bca89e28a675f4c5f02b55c6e7e3f2", "llama-b12971/llama-server"),
  "darwin-x64": runtime("llama-b12971-bin-macos-x64.tar.gz", 12778074,
    "5c168cf6cbdfa6f313794d63116f5d3d983da3ed5d43855a6cef3c3e9370c232", "llama-b12971/llama-server"),
  "win32-x64": runtime("llama-b12971-bin-win-cpu-x64.zip", 25598807,
    "d9daaf3bbfdcc69f6dfe10ec47f7eb25b5f525d72e12e365f0dcc82dd71ec832", "llama-server.exe"),
  "win32-arm64": runtime("llama-b12971-bin-win-cpu-arm64.zip", 13532909,
    "2ae3a92c78889a82ca6fa5bfbb5c636b11d6df56efd54fd78c5ac3ebe9e5335c", "llama-server.exe"),
});

/** Default model when the operator has not selected a model. */
export const DEFAULT_LOCAL_DECISION_MODEL = "d1-2b";

function model(id, model, repo, revision, file, size, sha256, { license, commercialUse, seconds, timeSeconds, licenseUrl }) {
  return Object.freeze({ id, model, revision, file, size, sha256, license, commercialUse, seconds, timeSeconds, licenseUrl,
    url: MODEL_BASE + repo + "/resolve/" + revision + "/" + file });
}

/** Pinned GGUF downloads and the model information displayed to operators. */
export const LOCAL_DECISION_MODELS = Object.freeze({
  "d1-2b": model("d1-2b", "LiquidAI d1-2B (Q4_K_M)", "LiquidAI/d1-2B-GGUF", "4a181094d1b6addfaa3a0956f78e7ab2aa406a0c",
    "d1-2B-Q4_K_M.gguf", 1099629888, "adca5789ad30ae6027e8e936749bb9f19673097492ab26fa1c5b69643ca50b4b",
    { license: "LFM Open License v1.0", commercialUse: false, seconds: 10, timeSeconds: 20,
      licenseUrl: "https://huggingface.co/LiquidAI/d1-2B-GGUF/blob/4a181094d1b6addfaa3a0956f78e7ab2aa406a0c/LICENSE" }),
  "kev-4b": model("kev-4b", "Kev-4B (Q4_K_M)", "ggml-org/Kev-4B-GGUF", "f4624b6bb7072f1bab726a622c1cad3f96030b9e",
    "Kev-4B-Q4_K_M.gguf", 3033489824, "33ae6b18926502b2209a1bf7d3b61a350d65938441515c686bb87d226a19eff9",
    { license: "Apache-2.0", commercialUse: true, seconds: 50, timeSeconds: 100 }),
});

/** Resolve a model ID against the pinned catalog. */
export function localDecisionModel(id = DEFAULT_LOCAL_DECISION_MODEL) {
  return Object.hasOwn(LOCAL_DECISION_MODELS, id) ? LOCAL_DECISION_MODELS[id] : null;
}

/** Resolve the pinned runtime for the current host (Linux requires glibc). */
export function runtimeArtifact({ platform = process.platform, arch = process.arch, glibc } = {}) {
  const entry = RUNTIMES[platform + "-" + arch];
  if (!entry || (platform === "linux" && !(glibc ?? process.report.getReport().header.glibcVersionRuntime))) return null;
  return entry;
}
