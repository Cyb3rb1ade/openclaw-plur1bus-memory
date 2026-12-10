// Resolve hook: appends every resolved URL of a media module (spec v2 15.1) to the file named by MEDIA_SPY_LOG.
import { appendFileSync } from "node:fs";

const MEDIA = /\/(lib\/media\/|engine\/store\/media-db\.js|engine\/capture\/media-intake\.js|engine\/jobs\/media-|lib\/providers\/embedding-media-inference\.js|lib\/local-inference\/(litert-install|litert-output|media-probe)\.js)/;

export async function resolve(specifier, context, next) {
  const out = await next(specifier, context);
  if (MEDIA.test(out.url) && process.env.MEDIA_SPY_LOG) appendFileSync(process.env.MEDIA_SPY_LOG, `${out.url}\n`);
  return out;
}
