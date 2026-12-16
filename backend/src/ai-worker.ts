import { separateVideoToInstrumentalM4a } from "./ai-separator.ts";

type WorkerJob = {
  songId: number;
  videoPath: string;
  outputPath: string;
  modelPath: string;
  threads?: number;
};

process.on("message", async (msg: WorkerJob) => {
  if (!msg || typeof msg.songId !== "number") return;
  try {
    let lastSent = -1;
    await separateVideoToInstrumentalM4a(msg.videoPath, msg.outputPath, msg.modelPath, {
      intraOpNumThreads: msg.threads ?? 2,
      onProgress: (p) => {
        const pct = Math.round(p.progress * 100);
        if (pct !== lastSent) {
          lastSent = pct;
          process.send?.({
            type: "progress",
            songId: msg.songId,
            progress: p.progress,
          });
        }
      },
    });
    process.send?.({
      type: "done",
      songId: msg.songId,
      outputPath: msg.outputPath,
    });
  } catch (err) {
    process.send?.({
      type: "error",
      songId: msg.songId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
