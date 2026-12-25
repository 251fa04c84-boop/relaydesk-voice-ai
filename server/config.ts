export function resolveListenHost(configuredHost?: string, nodeEnv = process.env.NODE_ENV): string {
  const explicitHost = configuredHost?.trim();
  if (explicitHost) return explicitHost;
  return nodeEnv === 'production' ? '127.0.0.1' : '0.0.0.0';
}
