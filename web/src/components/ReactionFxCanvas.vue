<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";

type ParticleKind = "confetti" | "spark" | "petal" | "ember" | "bubble" | "emoji";

interface Particle {
  kind: ParticleKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  gravity: number;
  drag: number;
  size: number;
  color: string;
  alpha: number;
  life: number;
  maxLife: number;
  rot: number;
  vRot: number;
  flip: number;
  vFlip: number;
  wobblePhase: number;
  wobbleAmp: number;
  emoji?: string;
  prevX: number;
  prevY: number;
}

interface ShockRing {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  color: string;
  alpha: number;
  lineWidth: number;
}

const canvasRef = ref<HTMLCanvasElement | null>(null);
const particles: Particle[] = [];
const rings: ShockRing[] = [];
let rafId: number | null = null;
let lastTs = 0;
let cssW = 0;
let cssH = 0;
let dpr = 1;

const MAX_PARTICLES = 420;

const PALETTES: Record<string, string[]> = {
  cheer: ["#ff2e6b", "#fbbf24", "#22d3ee", "#a855f7", "#34d399", "#ffffff"],
  flower: ["#fda4af", "#f472b6", "#fbcfe8", "#fde047", "#ffffff"],
  fire: ["#ff4d00", "#ff9100", "#fde047", "#ff2e6b", "#ffffff"],
  heart: ["#ff2e6b", "#fb7185", "#e879f9", "#fda4af", "#ffffff"],
  clap: ["#fbbf24", "#fde047", "#22d3ee", "#f472b6", "#ffffff"],
  cheers: ["#fbbf24", "#fef08a", "#fcd34d", "#fffbeb", "#f59e0b"],
  laugh: ["#22d3ee", "#facc15", "#f472b6", "#4ade80", "#a78bfa"],
};

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function resizeCanvas() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  dpr = Math.min(2, window.devicePixelRatio || 1);
  cssW = rect.width;
  cssH = rect.height;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
}

function pushParticle(p: Omit<Particle, "prevX" | "prevY">) {
  if (particles.length >= MAX_PARTICLES) {
    particles.shift();
  }
  particles.push({ ...p, prevX: p.x, prevY: p.y });
}

function spawnFireworkBurst(cx: number, cy: number, colors: string[], count: number) {
  rings.push({
    x: cx,
    y: cy,
    radius: 8,
    maxRadius: Math.min(cssW, cssH) * rand(0.24, 0.38),
    color: pick(colors),
    alpha: 0.9,
    lineWidth: 5,
  });
  for (let i = 0; i < count; i++) {
    const ang = (Math.PI * 2 * i) / count + rand(-0.12, 0.12);
    const spd = rand(180, 520);
    pushParticle({
      kind: "spark",
      x: cx,
      y: cy,
      vx: Math.cos(ang) * spd,
      vy: Math.sin(ang) * spd,
      gravity: 220,
      drag: 0.96,
      size: rand(2.5, 4.8),
      color: pick(colors),
      alpha: 1,
      life: 0,
      maxLife: rand(0.65, 1.25),
      rot: 0,
      vRot: 0,
      flip: 0,
      vFlip: 0,
      wobblePhase: 0,
      wobbleAmp: 0,
    });
  }
}

function burst(kind: string, emoji: string, combo = 1) {
  resizeCanvas();
  if (cssW <= 0 || cssH <= 0) return;

  const colors = PALETTES[kind] ?? PALETTES.cheer;
  const mult = Math.min(2.2, 1 + Math.max(0, combo - 1) * 0.22);

  if (kind === "cheer") {
    // Dual bottom confetti cannons + center sky firework
    for (const side of [0.12, 0.88]) {
      const originX = cssW * side;
      const originY = cssH * 0.96;
      const baseAngle = side < 0.5 ? -Math.PI * 0.34 : -Math.PI * 0.66;
      const n = Math.round(28 * mult);
      for (let i = 0; i < n; i++) {
        const ang = baseAngle + rand(-0.42, 0.42);
        const spd = rand(420, 860);
        pushParticle({
          kind: "confetti",
          x: originX,
          y: originY,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          gravity: 520,
          drag: 0.978,
          size: rand(8, 15),
          color: pick(colors),
          alpha: 1,
          life: 0,
          maxLife: rand(1.6, 2.7),
          rot: rand(0, Math.PI * 2),
          vRot: rand(-9, 9),
          flip: rand(0, Math.PI * 2),
          vFlip: rand(6, 15),
          wobblePhase: rand(0, Math.PI * 2),
          wobbleAmp: rand(18, 45),
        });
      }
    }
    spawnFireworkBurst(cssW * rand(0.32, 0.68), cssH * rand(0.24, 0.44), colors, Math.round(26 * mult));
    for (const sp of ["🎉", "🎊", "🥳", "🌟"]) {
      for (let i = 0; i < 3; i++) {
        pushParticle({
          kind: "emoji",
          x: cssW * rand(0.15, 0.85),
          y: cssH + 20,
          vx: rand(-90, 90),
          vy: rand(-520, -320),
          gravity: 170,
          drag: 0.99,
          size: rand(28, 44),
          color: "#fff",
          alpha: 1,
          life: 0,
          maxLife: rand(1.6, 2.4),
          rot: rand(-0.3, 0.3),
          vRot: rand(-1.8, 1.8),
          flip: 0,
          vFlip: 0,
          wobblePhase: rand(0, 6.28),
          wobbleAmp: 20,
          emoji: sp,
        });
      }
    }
  } else if (kind === "flower") {
    // Lush sakura petal rain + soft pink ring
    rings.push({
      x: cssW * 0.5,
      y: cssH * 0.45,
      radius: 20,
      maxRadius: Math.max(cssW, cssH) * 0.48,
      color: "#f472b6",
      alpha: 0.65,
      lineWidth: 6,
    });
    const n = Math.round(48 * mult);
    for (let i = 0; i < n; i++) {
      pushParticle({
        kind: "petal",
        x: rand(-20, cssW + 20),
        y: rand(-cssH * 0.25, -10),
        vx: rand(-55, 75),
        vy: rand(110, 230),
        gravity: 22,
        drag: 0.995,
        size: rand(9, 17),
        color: pick(colors),
        alpha: 0.95,
        life: 0,
        maxLife: rand(2.2, 3.6),
        rot: rand(0, Math.PI * 2),
        vRot: rand(-4, 4),
        flip: rand(0, Math.PI * 2),
        vFlip: rand(3, 8),
        wobblePhase: rand(0, Math.PI * 2),
        wobbleAmp: rand(35, 85),
      });
    }
    for (let i = 0; i < 8; i++) {
      pushParticle({
        kind: "emoji",
        x: cssW * rand(0.1, 0.9),
        y: rand(-40, -10),
        vx: rand(-45, 45),
        vy: rand(140, 240),
        gravity: 18,
        drag: 0.995,
        size: rand(28, 42),
        color: "#fff",
        alpha: 1,
        life: 0,
        maxLife: rand(2.1, 3.2),
        rot: rand(-0.4, 0.4),
        vRot: rand(-1.5, 1.5),
        flip: 0,
        vFlip: 0,
        wobblePhase: rand(0, 6.28),
        wobbleAmp: 40,
        emoji: pick(["🌸", "🌺", "💮", "✨"]),
      });
    }
  } else if (kind === "fire") {
    // Fiery rising ember jet + lightning sparks + crimson shockwave
    rings.push({
      x: cssW * 0.5,
      y: cssH * 0.88,
      radius: 25,
      maxRadius: cssW * 0.55,
      color: "#ff5500",
      alpha: 0.95,
      lineWidth: 7,
    });
    const n = Math.round(54 * mult);
    for (let i = 0; i < n; i++) {
      pushParticle({
        kind: "ember",
        x: cssW * rand(0.05, 0.95),
        y: cssH + rand(0, 25),
        vx: rand(-110, 110),
        vy: rand(-680, -300),
        gravity: -40,
        drag: 0.985,
        size: rand(3, 7.5),
        color: pick(colors),
        alpha: 1,
        life: 0,
        maxLife: rand(0.9, 1.8),
        rot: 0,
        vRot: 0,
        flip: 0,
        vFlip: 0,
        wobblePhase: rand(0, 6.28),
        wobbleAmp: rand(25, 70),
      });
    }
    for (let i = 0; i < 10; i++) {
      pushParticle({
        kind: "emoji",
        x: cssW * rand(0.12, 0.88),
        y: cssH + 15,
        vx: rand(-80, 80),
        vy: rand(-540, -340),
        gravity: 90,
        drag: 0.99,
        size: rand(30, 48),
        color: "#fff",
        alpha: 1,
        life: 0,
        maxLife: rand(1.3, 2.0),
        rot: rand(-0.25, 0.25),
        vRot: rand(-1.2, 1.2),
        flip: 0,
        vFlip: 0,
        wobblePhase: rand(0, 6.28),
        wobbleAmp: 22,
        emoji: pick(["🔥", "⚡", "💥", "🤟"]),
      });
    }
  } else if (kind === "heart") {
    // Center fountain of glowing hearts + double neon shockwaves
    for (let r = 0; r < 2; r++) {
      rings.push({
        x: cssW * 0.5,
        y: cssH * 0.72,
        radius: 14 + r * 24,
        maxRadius: Math.min(cssW, cssH) * (0.36 + r * 0.14),
        color: r === 0 ? "#ff2e6b" : "#e879f9",
        alpha: 0.88,
        lineWidth: 5,
      });
    }
    const n = Math.round(28 * mult);
    for (let i = 0; i < n; i++) {
      const ang = -Math.PI * 0.5 + rand(-0.85, 0.85);
      const spd = rand(240, 640);
      pushParticle({
        kind: "spark",
        x: cssW * 0.5 + rand(-50, 50),
        y: cssH * 0.78,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        gravity: 160,
        drag: 0.97,
        size: rand(3, 6),
        color: pick(colors),
        alpha: 1,
        life: 0,
        maxLife: rand(0.9, 1.5),
        rot: 0,
        vRot: 0,
        flip: 0,
        vFlip: 0,
        wobblePhase: 0,
        wobbleAmp: 0,
      });
    }
    for (let i = 0; i < Math.round(14 * mult); i++) {
      const ang = -Math.PI * 0.5 + rand(-0.7, 0.7);
      const spd = rand(260, 520);
      pushParticle({
        kind: "emoji",
        x: cssW * 0.5 + rand(-60, 60),
        y: cssH * 0.84,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        gravity: 140,
        drag: 0.985,
        size: rand(26, 46),
        color: "#fff",
        alpha: 1,
        life: 0,
        maxLife: rand(1.4, 2.3),
        rot: rand(-0.3, 0.3),
        vRot: rand(-1.5, 1.5),
        flip: 0,
        vFlip: 0,
        wobblePhase: rand(0, 6.28),
        wobbleAmp: 24,
        emoji: pick(["❤️", "💖", "💕", "💘"]),
      });
    }
  } else if (kind === "cheers") {
    // Golden champagne fizz bubbles + star sparkles
    rings.push({
      x: cssW * 0.5,
      y: cssH * 0.85,
      radius: 16,
      maxRadius: cssW * 0.45,
      color: "#fbbf24",
      alpha: 0.78,
      lineWidth: 4,
    });
    const n = Math.round(42 * mult);
    for (let i = 0; i < n; i++) {
      pushParticle({
        kind: "bubble",
        x: cssW * rand(0.1, 0.9),
        y: cssH + rand(0, 30),
        vx: rand(-35, 35),
        vy: rand(-340, -180),
        gravity: -25,
        drag: 0.995,
        size: rand(5, 14),
        color: pick(colors),
        alpha: 0.85,
        life: 0,
        maxLife: rand(1.6, 2.8),
        rot: 0,
        vRot: 0,
        flip: 0,
        vFlip: 0,
        wobblePhase: rand(0, 6.28),
        wobbleAmp: rand(18, 45),
      });
    }
    for (let i = 0; i < 9; i++) {
      pushParticle({
        kind: "emoji",
        x: cssW * rand(0.15, 0.85),
        y: cssH + 20,
        vx: rand(-60, 60),
        vy: rand(-440, -280),
        gravity: 95,
        drag: 0.99,
        size: rand(30, 44),
        color: "#fff",
        alpha: 1,
        life: 0,
        maxLife: rand(1.6, 2.3),
        rot: rand(-0.25, 0.25),
        vRot: rand(-1.8, 1.8),
        flip: 0,
        vFlip: 0,
        wobblePhase: rand(0, 6.28),
        wobbleAmp: 20,
        emoji: pick(["🥂", "🍻", "🍾", "✨"]),
      });
    }
  } else {
    // Clap / Laugh / default: dual starbursts + bouncy emojis
    spawnFireworkBurst(cssW * 0.24, cssH * 0.42, colors, Math.round(20 * mult));
    spawnFireworkBurst(cssW * 0.76, cssH * 0.42, colors, Math.round(20 * mult));
    const sprites =
      kind === "laugh" ? ["😂", "🤣", "😆", "✨"] : kind === "clap" ? ["👏", "🌟", "✨", "🙌"] : [emoji, "✨"];
    for (let i = 0; i < Math.round(14 * mult); i++) {
      pushParticle({
        kind: "emoji",
        x: cssW * rand(0.12, 0.88),
        y: cssH + 20,
        vx: rand(-95, 95),
        vy: rand(-540, -320),
        gravity: 165,
        drag: 0.99,
        size: rand(28, 46),
        color: "#fff",
        alpha: 1,
        life: 0,
        maxLife: rand(1.5, 2.4),
        rot: rand(-0.35, 0.35),
        vRot: rand(-2.2, 2.2),
        flip: 0,
        vFlip: 0,
        wobblePhase: rand(0, 6.28),
        wobbleAmp: 25,
        emoji: pick(sprites),
      });
    }
  }

  // Extra grand finale firework on combo streaks >= 3
  if (combo >= 3) {
    spawnFireworkBurst(cssW * rand(0.25, 0.75), cssH * rand(0.2, 0.48), colors, 32);
  }

  ensureLoop();
}

function ensureLoop() {
  if (rafId !== null) return;
  lastTs = performance.now();
  rafId = requestAnimationFrame(tick);
}

function tick(now: number) {
  const dt = Math.min(0.045, Math.max(0.001, (now - lastTs) / 1000));
  lastTs = now;

  const canvas = canvasRef.value;
  if (!canvas) {
    rafId = null;
    return;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    rafId = null;
    return;
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  // Expanding neon shockwave rings
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  for (let i = rings.length - 1; i >= 0; i--) {
    const r = rings[i];
    r.radius += (r.maxRadius - r.radius) * Math.min(1, dt * 6.5) + 45 * dt;
    r.alpha -= dt * 1.45;
    if (r.alpha <= 0.02 || r.radius >= r.maxRadius) {
      rings.splice(i, 1);
      continue;
    }
    ctx.beginPath();
    ctx.arc(r.x, r.y, r.radius, 0, Math.PI * 2);
    ctx.strokeStyle = r.color;
    ctx.globalAlpha = Math.max(0, r.alpha);
    ctx.lineWidth = r.lineWidth * (0.4 + 0.6 * r.alpha);
    ctx.stroke();
  }
  ctx.restore();

  // Update & draw particles
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.life += dt;
    if (p.life >= p.maxLife) {
      particles.splice(i, 1);
      continue;
    }

    p.prevX = p.x;
    p.prevY = p.y;
    const damp = Math.pow(p.drag, dt * 60);
    p.vx *= damp;
    p.vy = p.vy * damp + p.gravity * dt;
    p.wobblePhase += dt * 4.5;
    p.x += (p.vx + Math.sin(p.wobblePhase) * p.wobbleAmp) * dt;
    p.y += p.vy * dt;
    p.rot += p.vRot * dt;
    p.flip += p.vFlip * dt;

    const t = p.life / p.maxLife;
    const fade = t < 0.12 ? t / 0.12 : t > 0.72 ? (1 - t) / 0.28 : 1;
    const alpha = Math.max(0, Math.min(1, p.alpha * fade));

    if (p.kind === "spark" || p.kind === "ember") {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = p.color;
      ctx.lineWidth = p.size;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(p.prevX, p.prevY);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * 0.45, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else if (p.kind === "confetti") {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.scale(1, Math.cos(p.flip));
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size * 0.5, -p.size * 0.28, p.size, p.size * 0.56);
      ctx.restore();
    } else if (p.kind === "petal") {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.scale(1, 0.45 + 0.55 * Math.abs(Math.cos(p.flip)));
      ctx.fillStyle = p.color;
      ctx.shadowColor = "#f472b6";
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.moveTo(0, -p.size * 0.6);
      ctx.bezierCurveTo(p.size * 0.6, -p.size * 0.2, p.size * 0.5, p.size * 0.5, 0, p.size * 0.65);
      ctx.bezierCurveTo(-p.size * 0.5, p.size * 0.5, -p.size * 0.6, -p.size * 0.2, 0, -p.size * 0.6);
      ctx.fill();
      ctx.restore();
    } else if (p.kind === "bubble") {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = alpha * 0.85;
      ctx.strokeStyle = p.color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(p.x - p.size * 0.3, p.y - p.size * 0.3, p.size * 0.22, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else if (p.kind === "emoji" && p.emoji) {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      const pop = t < 0.15 ? 0.6 + 0.55 * (t / 0.15) : 1.05 - 0.15 * t;
      ctx.scale(pop, pop);
      ctx.font = `${Math.round(p.size)}px "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = 10;
      ctx.fillText(p.emoji, 0, 0);
      ctx.restore();
    }
  }

  if (particles.length > 0 || rings.length > 0) {
    rafId = requestAnimationFrame(tick);
  } else {
    rafId = null;
  }
}

defineExpose({ burst });

onMounted(() => {
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);
});

onUnmounted(() => {
  window.removeEventListener("resize", resizeCanvas);
  if (rafId !== null) cancelAnimationFrame(rafId);
});
</script>

<template>
  <canvas
    ref="canvasRef"
    class="pointer-events-none absolute inset-0 w-full h-full z-20"
  />
</template>
