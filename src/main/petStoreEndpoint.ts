export function resolvePetStoreBaseUrl(raw: string | undefined, isPackaged: boolean): URL | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (isPackaged ? url.protocol !== "https:" || loopback : url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      return null;
    }
    return new URL(url.origin);
  } catch {
    return null;
  }
}

export function selectPetStoreEndpoint(options: {
  isPackaged: boolean;
  publicOrigin?: string;
  developmentOrigin?: string;
  pilotEnabled?: boolean;
  pilotOrigin?: string;
}): { baseUrl?: string; privatePilot: boolean } {
  if (options.isPackaged) return { baseUrl: options.publicOrigin, privatePilot: false };
  if (options.pilotEnabled) return { baseUrl: options.pilotOrigin, privatePilot: true };
  return { baseUrl: options.developmentOrigin, privatePilot: false };
}
