import type * as CoreConfig from "../../../src/core/config.ts";

/** Keep synthetic SDK tests off real OS, process, profile and environment probes. */
export function syntheticConfig(config: typeof CoreConfig): typeof CoreConfig {
  return {
    ...config,
    loadConfig: (env, overrides) =>
      config.loadConfig(env, overrides, {
        detect: {
          kind: "linux-native",
          probes: {
            platform: "linux",
            env: {},
            readText: () => null,
            exists: () => false,
            runText: () => null,
          },
        },
        exists: () => false,
      }),
  };
}
