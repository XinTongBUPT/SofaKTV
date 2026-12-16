import { EventEmitter } from "node:events";
import type { MpvState } from "./mpv-controller.ts";

export type WebPlayerCommand =
  | {
      action: "load";
      song_id: number | null;
      stream_url: string;
      vocal_channel: "L" | "R" | "both";
    }
  | { action: "pause"; paused: boolean }
  | { action: "stop" }
  | { action: "replay" }
  | { action: "seek"; position: number }
  | { action: "volume"; volume: number }
  | { action: "channel"; channel: "L" | "R" | "both" }
  | { action: "pitch"; pitch: number }
  | { action: "vocal_reduce"; vocal_reduce: boolean }
  | { action: "eq"; eq: { low: number; mid: number; high: number } | null }
  | {
      action: "lyrics";
      show_lyrics?: boolean;
      lyrics_offset?: number;
      query?: string;
      candidate_index?: number;
      custom_text?: string;
      clear_custom?: boolean;
      plain_step?: number;
    }
  | { action: "video_lead"; video_lead: number }
  | { action: "fullscreen"; fullscreen: boolean };

/**
 * In-browser HTML5 <video> + Web Audio controller used when playback_mode="web".
 * Implements the same surface as MpvController so Orchestrator, control routes,
 * and mobile phone remotes work identically without popping an external mpv window.
 */
export class WebPlayerController extends EventEmitter {
  private ready = false;
  private vocalChannelDefault: "L" | "R";
  private currentChannel: "L" | "R" | "both" = "both";
  private currentFile: string | null = null;
  private currentSongId: number | null = null;
  private pausedState = false;
  private position = 0;
  private duration = 0;
  private volume = 100;
  private pitchSemitones = 0;
  private vocalReduce = false;
  private showLyrics = true;
  private lyricsOffset = 0;
  private videoLead = 0;
  private fullscreen = false;
  private endedSongId: number | null = null;

  constructor(opts: { vocalChannelDefault: "L" | "R" }) {
    super();
    this.vocalChannelDefault = opts.vocalChannelDefault;
  }

  isPaused(): boolean {
    return this.pausedState;
  }

  isReady(): boolean {
    return this.ready;
  }

  async start(): Promise<void> {
    this.ready = true;
  }

  async shutdown(): Promise<void> {
    this.ready = false;
  }

  setCurrentSongId(songId: number | null): void {
    this.currentSongId = songId;
  }

  async loadFile(
    path: string,
    vocalChannel?: "L" | "R",
  ): Promise<void> {
    if (!this.ready) await this.start();
    if (vocalChannel) this.vocalChannelDefault = vocalChannel;
    this.currentFile = path;
    this.pausedState = false;
    this.position = 0;
    this.duration = 0;
    this.pitchSemitones = 0;
    this.vocalReduce = false;
    this.lyricsOffset = 0;
    this.videoLead = 0;
    this.endedSongId = null;
    this.currentChannel = "both";

    const streamUrl =
      this.currentSongId !== null
        ? `/api/stream/${this.currentSongId}`
        : path;

    this.emit("web.command", {
      action: "load",
      song_id: this.currentSongId,
      stream_url: streamUrl,
      vocal_channel: this.currentChannel,
    } satisfies WebPlayerCommand);
    this.emit("audio-detected");
    this.emit("track-started", { channel: this.currentChannel });
  }

  async setChannel(ch: "L" | "R" | "both"): Promise<void> {
    this.currentChannel = ch;
    if (ch !== "both" && this.vocalReduce) {
      this.vocalReduce = false;
      this.emit("vocal-reduce-changed", { vocal_reduce: false });
    }
    this.emit("channel-changed", { channel: ch });
    this.emit("web.command", {
      action: "channel",
      channel: ch,
    } satisfies WebPlayerCommand);
  }

  async toggleVocal(): Promise<"L" | "R"> {
    const next: "L" | "R" = this.currentChannel === "L" ? "R" : "L";
    await this.setChannel(next);
    return next;
  }

  async setPitch(semitones: number): Promise<number> {
    const clamped = Math.max(-6, Math.min(6, Math.round(semitones)));
    this.pitchSemitones = clamped;
    this.emit("pitch-changed", { pitch: clamped });
    this.emit("web.command", {
      action: "pitch",
      pitch: clamped,
    } satisfies WebPlayerCommand);
    return clamped;
  }

  getPitch(): number {
    return this.pitchSemitones;
  }

  async setVocalReduce(on: boolean): Promise<boolean> {
    if (on && this.currentChannel !== "both") {
      this.currentChannel = "both";
      this.emit("channel-changed", { channel: "both" });
      this.emit("web.command", {
        action: "channel",
        channel: "both",
      } satisfies WebPlayerCommand);
    }
    this.vocalReduce = on;
    this.emit("vocal-reduce-changed", { vocal_reduce: on });
    this.emit("web.command", {
      action: "vocal_reduce",
      vocal_reduce: on,
    } satisfies WebPlayerCommand);
    return on;
  }

  getVocalReduce(): boolean {
    return this.vocalReduce;
  }

  async setLyricsControl(opts: {
    show_lyrics?: boolean;
    lyrics_offset?: number;
    offset_delta?: number;
    query?: string;
    candidate_index?: number;
    custom_text?: string;
    clear_custom?: boolean;
    plain_step?: number;
  }): Promise<{ show_lyrics: boolean; lyrics_offset: number }> {
    if (typeof opts.show_lyrics === "boolean") {
      this.showLyrics = opts.show_lyrics;
    }
    if (typeof opts.lyrics_offset === "number" && Number.isFinite(opts.lyrics_offset)) {
      this.lyricsOffset = Math.max(-30, Math.min(30, Math.round(opts.lyrics_offset * 10) / 10));
    } else if (typeof opts.offset_delta === "number" && Number.isFinite(opts.offset_delta)) {
      this.lyricsOffset = Math.max(
        -30,
        Math.min(30, Math.round((this.lyricsOffset + opts.offset_delta) * 10) / 10),
      );
    }
    this.emit("lyrics-changed", {
      show_lyrics: this.showLyrics,
      lyrics_offset: this.lyricsOffset,
    });
    this.emit("web.command", {
      action: "lyrics",
      show_lyrics: this.showLyrics,
      lyrics_offset: this.lyricsOffset,
      ...(opts.query !== undefined ? { query: opts.query } : {}),
      ...(typeof opts.candidate_index === "number"
        ? { candidate_index: opts.candidate_index }
        : {}),
      ...(opts.custom_text !== undefined ? { custom_text: opts.custom_text } : {}),
      ...(opts.clear_custom ? { clear_custom: true } : {}),
      ...(typeof opts.plain_step === "number" ? { plain_step: opts.plain_step } : {}),
    } satisfies WebPlayerCommand);
    return { show_lyrics: this.showLyrics, lyrics_offset: this.lyricsOffset };
  }

  getLyricsControl(): { show_lyrics: boolean; lyrics_offset: number } {
    return { show_lyrics: this.showLyrics, lyrics_offset: this.lyricsOffset };
  }

  async setVideoLead(opts: {
    video_lead?: number;
    delta?: number;
  }): Promise<number> {
    if (typeof opts.video_lead === "number" && Number.isFinite(opts.video_lead)) {
      this.videoLead = Math.max(0, Math.min(4, Math.round(opts.video_lead * 10) / 10));
    } else if (typeof opts.delta === "number" && Number.isFinite(opts.delta)) {
      this.videoLead = Math.max(
        0,
        Math.min(4, Math.round((this.videoLead + opts.delta) * 10) / 10),
      );
    }
    this.emit("video-lead-changed", { video_lead: this.videoLead });
    this.emit("web.command", {
      action: "video_lead",
      video_lead: this.videoLead,
    } satisfies WebPlayerCommand);
    return this.videoLead;
  }

  getVideoLead(): number {
    return this.videoLead;
  }

  async pause(): Promise<void> {
    this.pausedState = true;
    this.emit("paused");
    this.emit("web.command", {
      action: "pause",
      paused: true,
    } satisfies WebPlayerCommand);
  }

  async resume(): Promise<void> {
    this.pausedState = false;
    this.emit("resumed");
    this.emit("web.command", {
      action: "pause",
      paused: false,
    } satisfies WebPlayerCommand);
  }

  async seekTo(seconds: number): Promise<void> {
    this.position = Math.max(0, seconds);
    this.emit("web.command", {
      action: "seek",
      position: this.position,
    } satisfies WebPlayerCommand);
  }

  async setVolume(vol: number): Promise<void> {
    this.volume = Math.max(0, Math.min(300, vol));
    this.emit("web.command", {
      action: "volume",
      volume: this.volume,
    } satisfies WebPlayerCommand);
  }

  async replay(): Promise<void> {
    this.position = 0;
    this.pausedState = false;
    this.emit("resumed");
    this.emit("web.command", { action: "replay" } satisfies WebPlayerCommand);
  }

  async stop(): Promise<void> {
    this.currentFile = null;
    this.currentSongId = null;
    this.pausedState = false;
    this.position = 0;
    this.duration = 0;
    this.emit("web.command", { action: "stop" } satisfies WebPlayerCommand);
  }

  async setEq(
    bands: { low: number; mid: number; high: number } | null,
  ): Promise<void> {
    this.emit("web.command", {
      action: "eq",
      eq: bands,
    } satisfies WebPlayerCommand);
  }

  async setFullscreen(on: boolean): Promise<void> {
    this.fullscreen = on;
    this.emit("web.command", {
      action: "fullscreen",
      fullscreen: on,
    } satisfies WebPlayerCommand);
  }

  async isFullscreen(): Promise<boolean> {
    return this.fullscreen;
  }

  /** Called by the /tv browser player to sync playback time/pause state. */
  reportProgress(info: {
    song_id: number | null;
    position: number;
    duration: number;
    paused: boolean;
  }): void {
    if (
      this.currentSongId !== null &&
      info.song_id !== null &&
      info.song_id !== this.currentSongId
    ) {
      return;
    }
    this.position = Number.isFinite(info.position) ? Math.max(0, info.position) : 0;
    this.duration = Number.isFinite(info.duration) ? Math.max(0, info.duration) : 0;
    if (info.paused !== this.pausedState) {
      this.pausedState = info.paused;
      this.emit(info.paused ? "paused" : "resumed");
    }
  }

  /** Called by the /tv browser player when <video> finishes playing a song. */
  reportEnded(songId: number | null): void {
    if (this.currentSongId !== null && songId !== this.currentSongId) return;
    if (songId !== null && this.endedSongId === songId) return;
    this.endedSongId = songId;
    this.emit("track-ended");
  }

  async getState(): Promise<
    Partial<MpvState> & { stream_url?: string | null; video_lead?: number }
  > {
    return {
      current_file: this.currentFile,
      stream_url:
        this.currentSongId !== null ? `/api/stream/${this.currentSongId}` : null,
      paused: this.pausedState,
      position: this.position,
      duration: this.duration,
      volume: this.volume,
      vocal_channel: this.currentChannel,
      pitch: this.pitchSemitones,
      vocal_reduce: this.vocalReduce,
      show_lyrics: this.showLyrics,
      lyrics_offset: this.lyricsOffset,
      video_lead: this.videoLead,
    };
  }
}
