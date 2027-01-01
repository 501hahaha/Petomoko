import { BrowserWindow, session, type Session } from "electron";
import { randomUUID } from "node:crypto";
import type { PetState } from "../pet/PetStateMachine";
import type { ProtectedPetFrame, ProtectedPetPlaybackInfo } from "../settings/types";
import { protectedPetByteStream, type ProtectedPetPackage } from "./petStoreProtectedBundle";

const ORIGIN = "penguin-protected://player";
const PAGE = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; media-src \'self\'"><video muted loop playsinline></video>';

interface Playback {
  id: string;
  bundle: ProtectedPetPackage;
  key: Buffer;
  assetIndex: number;
  window?: BrowserWindow;
  takingFrame: boolean;
}

export class ProtectedPetMedia {
  private active?: Playback;
  private decoderSession?: Session;

  private setupSession(): Session {
    if (this.decoderSession) return this.decoderSession;
    const decoder = session.fromPartition("penguin-protected-video", { cache: false });
    decoder.setPermissionCheckHandler(() => false);
    decoder.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    decoder.protocol.handle("penguin-protected", (request) => this.response(request));
    this.decoderSession = decoder;
    return decoder;
  }

  private response(request: Request): Response {
    const playback = this.active;
    if (!playback || request.method !== "GET") return new Response(null, { status: 404 });
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (request.url === `${ORIGIN}/${playback.id}/page`) {
      return new Response(PAGE, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
    }
    if (request.url !== `${ORIGIN}/${playback.id}/media`) return new Response(null, { status: 404 });
    const asset = playback.bundle.header.assets[playback.assetIndex];
    const range = request.headers.get("range");
    const match = range?.match(/^bytes=(\d{1,10})-(\d{0,10})$/);
    const start = match ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(Number(match[2]), asset.size - 1) : asset.size - 1;
    if ((range && !match) || start > end) {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${asset.size}` } });
    }
    const body = protectedPetByteStream(playback.bundle, playback.key, playback.assetIndex, start, end);
    return new Response(body, {
      status: range ? 206 : 200,
      headers: {
        ...headers, "Content-Type": "video/webm", "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1),
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${asset.size}` } : {}),
      },
    });
  }

  async start(bundle: ProtectedPetPackage, key: Buffer, state: string): Promise<ProtectedPetPlaybackInfo | null> {
    this.stop();
    const exact = bundle.header.assets.findIndex((asset) => asset.state === state);
    const assetIndex = exact < 0 ? bundle.header.assets.findIndex((asset) => asset.state === "idle") : exact;
    if (assetIndex < 0) { key.fill(0); return null; }
    const playback: Playback = { id: randomUUID(), bundle, key, assetIndex, takingFrame: false };
    this.active = playback;
    try {
      const window = new BrowserWindow({
        show: false, skipTaskbar: true, width: 32, height: 32,
        webPreferences: {
          session: this.setupSession(), sandbox: true, contextIsolation: true, nodeIntegration: false,
          devTools: false, backgroundThrottling: false,
        },
      });
      playback.window = window;
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event) => event.preventDefault());
      window.webContents.once("render-process-gone", () => this.stop(playback.id));
      await window.loadURL(`${ORIGIN}/${playback.id}/page`);
      const url = JSON.stringify(`${ORIGIN}/${playback.id}/media`);
      const info = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const video = document.querySelector('video');
        const timer = setTimeout(() => reject(Error('decode-timeout')), 7000);
        video.onerror = () => { clearTimeout(timer); reject(Error('decode-error')); };
        video.onloadeddata = () => {
          clearTimeout(timer);
          const width = video.videoWidth, height = video.videoHeight;
          if (width < 1 || height < 1 || width > 2048 || height > 2048 ||
              !Number.isFinite(video.duration) || video.duration <= 0) return reject(Error('invalid-media'));
          const scale = Math.min(1, 360 / Math.max(width, height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(width * scale));
          canvas.height = Math.max(1, Math.round(height * scale));
          window.frameState = { ctx: canvas.getContext('2d', { willReadFrequently:true }), seen: -1 };
          resolve({ width:canvas.width, height:canvas.height, sourceWidth:width, sourceHeight:height, durationMs:video.duration*1000 });
        };
        video.src = ${url};
        video.play().catch(() => { clearTimeout(timer); reject(Error('decode-play')); });
      })`, true) as Omit<ProtectedPetPlaybackInfo, "id">;
      if (this.active !== playback) return null;
      return { ...info, id: playback.id };
    } catch {
      this.stop(playback.id);
      return null;
    }
  }

  async frame(id: string): Promise<ProtectedPetFrame | null> {
    const playback = this.active;
    if (!playback?.window || playback.id !== id || playback.takingFrame) return null;
    playback.takingFrame = true;
    try {
      const frame = await playback.window.webContents.executeJavaScript(`(() => {
        const video = document.querySelector('video'), frame = window.frameState;
        if (!frame || video.readyState < 2 || video.currentTime === frame.seen) return null;
        frame.seen = video.currentTime;
        const ctx = frame.ctx, { width, height } = ctx.canvas;
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(video, 0, 0, width, height);
        return { time:frame.seen, rgba:ctx.getImageData(0, 0, width, height).data };
      })()`) as ProtectedPetFrame | null;
      return this.active === playback ? frame : null;
    } catch {
      this.stop(id);
      return null;
    } finally { playback.takingFrame = false; }
  }

  stop(id?: string): void {
    const playback = this.active;
    if (!playback || (id !== undefined && playback.id !== id)) return;
    this.active = undefined;
    playback.key.fill(0);
    if (playback.window && !playback.window.isDestroyed()) playback.window.destroy();
  }
}
