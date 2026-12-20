import type { Readable, Writable } from "node:stream";
import { CLIENT_NAMES, parseClients } from "./clients.js";
import type { Context } from "./commands.js";
import { runProxy } from "./proxy.js";
import { gatewayFor, gatewayUrl, UserError } from "./servers.js";
import { loadState } from "./state.js";

/** `mcp proxy`: kept apart from the other commands so an agent's every start loads only what the proxy needs. */
export async function proxy(ctx: Context, agent: string | undefined): Promise<number> {
  const [client] = parseClients(agent, "--agent");
  if (!client) throw new UserError("--agent is required");
  const link = loadState({ home: ctx.home, env: ctx.env, platform: ctx.platform }).agents[client];
  if (!link) throw new UserError(`${CLIENT_NAMES[client]} is not enabled on this machine. Run toolstile mcp setup.`);
  const saved = link.endpoint ?? `${link.server}/mcp`;
  const endpoint = gatewayUrl(saved);
  if (!endpoint)
    throw new UserError(`${CLIENT_NAMES[client]}'s saved gateway address is not HTTPS. Run toolstile mcp setup to enable it again.`);
  if (gatewayFor(link.server, endpoint) !== endpoint)
    throw new UserError(
      `${CLIENT_NAMES[client]}'s saved gateway address ${endpoint} is not one ${link.server} may use, so its token was not sent. Run toolstile mcp setup to enable it again.`,
    );
  await runProxy({
    endpoint,
    token: link.token,
    input: ctx.stdin as Readable,
    output: ctx.stdout as Writable,
    log: (message) => ctx.stderr.write(`toolstile: ${message}\n`),
    fetch: ctx.fetch,
  });
  return 0;
}
