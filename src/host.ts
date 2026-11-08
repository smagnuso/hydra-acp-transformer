import { createJiti } from "jiti";
import { existsSync } from "node:fs";
import { isTransformerDefinition, type Context, type SetupContext } from "./lib.js";
import { TransformerBridge } from "./bridge.js";
import { loadHostConfig } from "./config.js";
import { logger, setDebug } from "./util/log.js";
import { watchConfigPath } from "./util/watch.js";

const log = logger("host");

interface UserDefinition {
  setup?: (ctx: SetupContext) => void | Promise<void>;
  hooks: Partial<Record<string, (event: unknown, ctx: Context) => unknown | Promise<unknown>>>;
}

/** Load and validate a user config file via jiti.
 *
 * Returns the parsed UserDefinition if the file exists and exports a valid
 * defineTransformer result, or undefined on any error (missing file, malformed
 * export, import failure). Designed to be testable in isolation. */
export async function loadUserScript(
  path: string,
): Promise<UserDefinition | undefined> {
  const jiti = createJiti(import.meta.url, { interopDefault: true });
  return loadWith(jiti, path);
}

async function loadWith(
  jiti: ReturnType<typeof createJiti>,
  path: string,
): Promise<UserDefinition | undefined> {
  if (!existsSync(path)) {
    log.warn(`config file not found at ${path}, idling`);
    return undefined;
  }
  try {
    const mod = await jiti.import<Record<string, unknown>>(path);
    const raw = mod.default;
    if (!isTransformerDefinition(raw)) {
      log.error(`transformer config at ${path} does not export a valid defineTransformer result`);
      return undefined;
    }
    return raw as unknown as UserDefinition;
  } catch (err) {
    log.error(`failed to load transformer config: ${(err as Error).message}`);
    return undefined;
  }
}

export interface ReloadTriggers {
  stop: () => void;
}

/** Run `reload` on SIGHUP and whenever the config file changes (the only
 * trigger on Windows, where SIGHUP cannot be sent). */
export function installReloadTriggers(
  configPath: string,
  reload: (reason: string) => void | Promise<void>,
  debounceMs?: number,
): ReloadTriggers {
  const onSighup = (): void => {
    void reload("SIGHUP");
  };
  const watcher = watchConfigPath({
    path: configPath,
    debounceMs,
    onChange: () => {
      void reload("config file changed");
    },
    onError: (err) => log.warn(`config watcher error: ${err.message}`),
  });
  process.on("SIGHUP", onSighup);
  return {
    stop: (): void => {
      watcher.stop();
      process.off("SIGHUP", onSighup);
    },
  };
}

export async function runHost(): Promise<void> {
  const config = loadHostConfig();
  setDebug(config.debug);

  const jiti = createJiti(import.meta.url, { interopDefault: true });

  const loadUserScriptFromDisk = (path: string) => loadWith(jiti, path);

  function bustJitiCache(path: string): void {
    delete (jiti as unknown as { cache: Record<string, unknown> }).cache[path];
  }

  function buildBridge(def: UserDefinition | undefined): TransformerBridge {
    const definition = def ?? { hooks: {} };
    return new TransformerBridge({
      daemonWsUrl: config.hydraWsUrl,
      httpUrl: config.hydraDaemonUrl,
      token: config.hydraToken,
      clientName: process.env.HYDRA_ACP_TRANSFORMER_NAME ?? "transformer",
      definition,
    });
  }

  const initialDef = await loadUserScriptFromDisk(config.configPath);
  if (!initialDef) {
    log.info("no transformer config found, idling");
  }

  const bridge = buildBridge(initialDef);
  bridge.start();

  const reload = async (reason: string): Promise<void> => {
    log.info(`${reason}: reloading transformer from ${config.configPath}`);
    bustJitiCache(config.configPath);
    const newDef = await loadUserScriptFromDisk(config.configPath);
    if (!newDef) {
      log.warn("reload failed or config missing, keeping old hooks");
      return;
    }
    bridge.replaceDefinition(newDef as UserDefinition);
    log.info("transformer reload complete");
  };
  const triggers = installReloadTriggers(config.configPath, reload);

  const shutdown = (sig: string): void => {
    log.info(`${sig} received — shutting down`);
    triggers.stop();
    bridge.stop();
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  const transformerName = process.env.HYDRA_ACP_TRANSFORMER_NAME ?? "transformer";
  log.info(
    `hydra-acp-transformer up; name=${transformerName} config=${config.configPath} daemon=${config.hydraDaemonUrl}`,
  );
}
