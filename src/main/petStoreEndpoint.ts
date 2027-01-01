export const DEFAULT_PET_STORE_ORIGIN = "https://api.qiebanpet.ltd";

export function resolvePetStoreBaseUrl(raw: string | undefined, isPackaged: boolean): URL | null {
  // Reject credentials, paths and even empty query/fragment delimiters before URL normalization.
  if (!raw?.trim() || !/^https?:\/\/[^/\\@?#\s]+\/?$/i.test(raw.trim())) return null;
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    const host = url.hostname.replace(/\.$/, "");
    const localHttp = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    if (isPackaged && (localHttp || host.endsWith(".localhost") || /^127\./.test(host)
      || /^\[::ffff:7f[0-9a-f]{2}:/.test(host) || host === "0.0.0.0" || host === "[::]")) return null;
    if (url.protocol !== "https:" && (isPackaged || !localHttp || url.protocol !== "http:")) return null;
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
  // Only an omitted override uses the official store. Empty or invalid values stay disabled.
  if (options.isPackaged) return { baseUrl: options.publicOrigin ?? DEFAULT_PET_STORE_ORIGIN, privatePilot: false };
  if (options.pilotEnabled) return { baseUrl: options.pilotOrigin, privatePilot: true };
  return { baseUrl: options.developmentOrigin ?? DEFAULT_PET_STORE_ORIGIN, privatePilot: false };
}
