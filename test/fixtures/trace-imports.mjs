// Preloaded with --import: records every module the CLI loads, one URL per line.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const log = process.env.TOOLSTILE_TRACE_IMPORTS;
registerHooks({
  load(url, context, nextLoad) {
    if (log) appendFileSync(log, `${url}\n`);
    return nextLoad(url, context);
  },
});
