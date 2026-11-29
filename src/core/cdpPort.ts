/** WSL host 已选定的端口：不同于 LCEDA_CDP_PORT，它不是自动发现的一个候选。 */
export const HOST_CDP_PORT_ENV = "LCEDA_HOST_CDP_PORT";
export const HOST_CDP_UUID_ENV = "LCEDA_HOST_CDP_UUID";

export function isCdpPort(port: unknown, min = 1): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= min && port <= 65535;
}

export function parseCdpPort(raw: string | undefined, min = 1): number | undefined {
  const text = raw?.trim() ?? "";
  if (!/^\d+$/.test(text)) return undefined;
  const port = Number(text);
  return isCdpPort(port, min) ? port : undefined;
}
