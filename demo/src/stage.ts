interface Ball {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  hue: number;
  sat: number;
  light: number;
  trail: Array<{ x: number; y: number }>;
}

interface Ripple {
  x: number;
  y: number;
  r: number;
  maxR: number;
  alpha: number;
  color: string;
}

interface ScopeBucket {
  startMs: number;
  maxDtMs: number;
  marker?: string;
  markerAccent?: string;
  isSupacsv?: boolean;
}

export interface FrameProbeResult {
  maxFrameDeltaMs: number;
  droppedFrames: number;
}

export interface StageHudState {
  status: string;
  fps: number;
  lastFrameMs: number;
  stalled: boolean;
  running: boolean;
}

const BALL_PALETTE: ReadonlyArray<[number, number, number]> = [
  [217, 94, 62],
  [199, 92, 60],
  [187, 88, 54],
  [226, 86, 68],
  [162, 76, 52],
  [210, 92, 66],
];

const SCOPE_HEIGHT = 82;
const STALL_THRESHOLD_MS = 24;
const TARGET_FRAME_MS = 16.67;
const BUCKET_MS = 22;
const MIN_BALL_SPEED = 140;
const MAX_BALL_SPEED = 420;

export class BouncingStage {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private width = 960;
  private height = 272;
  private dpr = 1;
  private balls: Array<Ball> = [];
  private ripples: Array<Ripple> = [];
  private buckets: Array<ScopeBucket> = [];
  private rafId = 0;
  private lastTs = 0;
  private stallFlash = 0;
  private smoothFps = 60;
  private reducedMotion = false;
  private pointer: { x: number; y: number; active: boolean } = { x: 0, y: 0, active: false };

  private activeProbe: {
    label: string;
    isSupacsv: boolean;
    runIndex?: number;
    totalRuns?: number;
    maxFrameDeltaMs: number;
    droppedFrames: number;
  } | null = null;
  private pendingMarker: { label: string; accent: string } | null = null;
  private onHud?: (state: StageHudState) => void;
  private lastHudPush = 0;
  private resizeObserver: ResizeObserver;

  constructor(canvas: HTMLCanvasElement, onHud?: (state: StageHudState) => void) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      throw new Error("Could not acquire 2D canvas context");
    }
    this.ctx = ctx;
    this.onHud = onHud;
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.resize();
    this.initBalls();
    this.bindPointer();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
  }

  start(): void {
    if (this.rafId) {
      return;
    }
    this.lastTs = performance.now();
    const tick = (now: number) => {
      this.step(now);
      this.draw();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  pause(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  destroy(): void {
    this.pause();
    this.resizeObserver.disconnect();
  }

  beginProbe(
    label: string,
    accent: string,
    isSupacsv: boolean,
    options: { showMarker?: boolean; runIndex?: number; totalRuns?: number } = {}
  ): void {
    const { showMarker = true, runIndex, totalRuns } = options;
    this.activeProbe = {
      label,
      isSupacsv,
      runIndex,
      totalRuns,
      maxFrameDeltaMs: 0,
      droppedFrames: 0,
    };
    if (showMarker) {
      this.pendingMarker = { label, accent };
    }
    this.emitHud(TARGET_FRAME_MS, true);
  }

  endProbe(): FrameProbeResult {
    const probe = this.activeProbe;
    this.activeProbe = null;
    this.pendingMarker = null;
    this.emitHud(TARGET_FRAME_MS, true);
    if (!probe) {
      return { maxFrameDeltaMs: 0, droppedFrames: 0 };
    }
    return {
      maxFrameDeltaMs: probe.maxFrameDeltaMs,
      droppedFrames: probe.droppedFrames,
    };
  }

  clearTimeline(): void {
    this.pendingMarker = null;
    this.buckets = [];
    this.stallFlash = 0;
  }

  private bindPointer(): void {
    const toLocal = (e: PointerEvent) => {
      const rect = this.canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    this.canvas.addEventListener("pointermove", (e) => {
      const pos = toLocal(e);
      const inPlay = pos.y < this.height - SCOPE_HEIGHT;
      this.pointer.x = pos.x;
      this.pointer.y = pos.y;
      this.pointer.active = inPlay;
    });

    this.canvas.addEventListener("pointerleave", () => {
      this.pointer.active = false;
    });

    this.canvas.addEventListener("pointerdown", (e) => {
      const pos = toLocal(e);
      if (pos.y >= this.height - SCOPE_HEIGHT) {
        return;
      }
      this.emitPulse(pos.x, pos.y);
    });
  }

  private emitPulse(x: number, y: number): void {
    if (!this.reducedMotion) {
      this.ripples.push({
        x,
        y,
        r: 8,
        maxR: 130,
        alpha: 0.55,
        color: "#60a5fa",
      });
    }
    const radius = 190;
    for (const b of this.balls) {
      const dx = b.x - x;
      const dy = b.y - y;
      const dist = Math.hypot(dx, dy) || 1;
      if (dist < radius) {
        const strength = (1 - dist / radius) * 260;
        b.vx += (dx / dist) * strength;
        b.vy += (dy / dist) * strength;
      }
    }
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const nextW = Math.max(320, Math.round(rect.width));
    const nextH = Math.max(240, Math.round(rect.height));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = nextW;
    this.height = nextH;
    this.canvas.width = Math.round(nextW * this.dpr);
    this.canvas.height = Math.round(nextH * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    const playBottom = this.height - SCOPE_HEIGHT;
    for (const ball of this.balls) {
      ball.x = Math.min(Math.max(ball.r + 4, ball.x), this.width - ball.r - 4);
      ball.y = Math.min(Math.max(ball.r + 4, ball.y), playBottom - ball.r - 4);
    }
  }

  private initBalls(): void {
    const playH = this.height - SCOPE_HEIGHT;
    const count = 14;
    const speedScale = this.reducedMotion ? 0.35 : 1;
    this.balls = [];

    for (let i = 0; i < count; i++) {
      const r = 8 + (i % 4) * 2.2;
      const angle = (i / count) * Math.PI * 2 + 0.55;
      const speed = (175 + (i % 5) * 32) * speedScale;
      const [hue, sat, light] = BALL_PALETTE[i % BALL_PALETTE.length]!;
      const col = i % 7;
      const row = Math.floor(i / 7);
      const x = ((col + 0.7) / 7.4) * this.width;
      const y = ((row + 0.65) / 2.3) * playH;
      this.balls.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        r,
        hue,
        sat,
        light,
        trail: [],
      });
    }
  }

  private recordBucket(now: number, rawDt: number): void {
    const maxBuckets = Math.max(100, Math.floor((this.width - 28) / 5));
    const last = this.buckets[this.buckets.length - 1];
    const hasMarker = this.pendingMarker !== null;

    if (!last || hasMarker || now - last.startMs >= BUCKET_MS || rawDt > STALL_THRESHOLD_MS) {
      const bucket: ScopeBucket = {
        startMs: now,
        maxDtMs: rawDt,
        isSupacsv: this.activeProbe?.isSupacsv,
      };
      if (this.pendingMarker) {
        bucket.marker = this.pendingMarker.label;
        bucket.markerAccent = this.pendingMarker.accent;
        this.pendingMarker = null;
      }
      this.buckets.push(bucket);
      if (this.buckets.length > maxBuckets) {
        this.buckets.splice(0, this.buckets.length - maxBuckets);
      }
    } else {
      if (rawDt > last.maxDtMs) {
        last.maxDtMs = rawDt;
      }
      if (this.activeProbe?.isSupacsv) {
        last.isSupacsv = true;
      }
    }
  }

  private step(now: number): void {
    const rawDt = Math.max(1, now - this.lastTs);
    this.lastTs = now;

    const stalled = rawDt > STALL_THRESHOLD_MS;
    if (stalled) {
      this.stallFlash = Math.min(1, this.stallFlash + Math.min(1, rawDt / 150));
    } else {
      // Recover cool sphere colors swiftly once the main thread frees up.
      this.stallFlash = Math.max(0, this.stallFlash - rawDt * 0.0045);
    }

    if (this.activeProbe) {
      if (rawDt > this.activeProbe.maxFrameDeltaMs) {
        this.activeProbe.maxFrameDeltaMs = rawDt;
      }
      if (stalled) {
        this.activeProbe.droppedFrames += Math.max(1, Math.round(rawDt / TARGET_FRAME_MS) - 1);
      }
    }

    const instFps = Math.min(240, 1000 / rawDt);
    this.smoothFps = stalled ? instFps : this.smoothFps * 0.85 + instFps * 0.15;

    this.recordBucket(now, rawDt);

    if (now - this.lastHudPush > 75 || stalled) {
      this.emitHud(rawDt, false);
      this.lastHudPush = now;
    }

    const dtSec = Math.min(rawDt, 40) / 1000;
    const playBottom = this.height - SCOPE_HEIGHT;
    const minSpeed = this.reducedMotion ? 55 : MIN_BALL_SPEED;
    const maxSpeed = this.reducedMotion ? 160 : MAX_BALL_SPEED;

    for (const b of this.balls) {
      if (!this.reducedMotion) {
        b.trail.push({ x: b.x, y: b.y });
        if (b.trail.length > 14) {
          b.trail.shift();
        }
      }

      // Soft pointer repulsion makes UI responsiveness tactile while parsing.
      if (this.pointer.active && !this.reducedMotion) {
        const dx = b.x - this.pointer.x;
        const dy = b.y - this.pointer.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 1 && dist < 110) {
          const push = (1 - dist / 110) * 900 * dtSec;
          b.vx += (dx / dist) * push;
          b.vy += (dy / dist) * push;
        }
      }

      // Gentle speed normalization after bursts so motion stays silky.
      const speed = Math.hypot(b.vx, b.vy);
      if (speed > maxSpeed) {
        const damp = 1 - Math.min(0.12, dtSec * 3.2);
        b.vx *= damp;
        b.vy *= damp;
      } else if (speed > 0 && speed < minSpeed) {
        const boost = 1 + Math.min(0.08, dtSec * 2.0);
        b.vx *= boost;
        b.vy *= boost;
      }

      b.x += b.vx * dtSec;
      b.y += b.vy * dtSec;

      let hitWall = false;
      let rx = b.x;
      let ry = b.y;
      if (b.x - b.r < 0) {
        b.x = b.r;
        b.vx = Math.abs(b.vx);
        hitWall = true;
        rx = 1;
      } else if (b.x + b.r > this.width) {
        b.x = this.width - b.r;
        b.vx = -Math.abs(b.vx);
        hitWall = true;
        rx = this.width - 1;
      }

      if (b.y - b.r < 0) {
        b.y = b.r;
        b.vy = Math.abs(b.vy);
        hitWall = true;
        ry = 1;
      } else if (b.y + b.r > playBottom) {
        b.y = playBottom - b.r;
        b.vy = -Math.abs(b.vy);
        hitWall = true;
        ry = playBottom - 1;
      }

      if (hitWall && !this.reducedMotion && this.ripples.length < 28) {
        this.ripples.push({
          x: rx,
          y: ry,
          r: b.r * 0.6,
          maxR: b.r * 3.1,
          alpha: 0.3,
          color: `hsl(${b.hue} ${b.sat}% ${b.light}%)`,
        });
      }
    }

    for (let i = 0; i < this.balls.length; i++) {
      const a = this.balls[i]!;
      for (let j = i + 1; j < this.balls.length; j++) {
        const b = this.balls[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const minDist = a.r + b.r;
        const distSq = dx * dx + dy * dy;
        if (distSq <= 0 || distSq >= minDist * minDist) {
          continue;
        }
        const dist = Math.sqrt(distSq);
        const nx = dx / dist;
        const ny = dy / dist;
        const overlap = (minDist - dist) * 0.5;
        a.x -= nx * overlap;
        a.y -= ny * overlap;
        b.x += nx * overlap;
        b.y += ny * overlap;

        const dvx = a.vx - b.vx;
        const dvy = a.vy - b.vy;
        const relVel = dvx * nx + dvy * ny;
        if (relVel > 0) {
          const massA = a.r * a.r;
          const massB = b.r * b.r;
          const impulse = (2 * relVel) / (massA + massB);
          a.vx -= impulse * massB * nx;
          a.vy -= impulse * massB * ny;
          b.vx += impulse * massA * nx;
          b.vy += impulse * massA * ny;
        }
      }
    }

    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const rip = this.ripples[i]!;
      rip.r += dtSec * 140;
      rip.alpha -= dtSec * 1.1;
      if (rip.alpha <= 0 || rip.r >= rip.maxR) {
        this.ripples.splice(i, 1);
      }
    }
  }

  private draw(): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const playH = h - SCOPE_HEIGHT;

    ctx.fillStyle = "#090e1a";
    ctx.fillRect(0, 0, w, h);

    const bgGrad = ctx.createRadialGradient(w * 0.5, -36, 10, w * 0.5, playH * 0.45, w * 0.7);
    bgGrad.addColorStop(
      0,
      this.stallFlash > 0.08
        ? `rgba(239, 68, 68, ${0.18 * this.stallFlash})`
        : "rgba(37, 99, 235, 0.16)"
    );
    bgGrad.addColorStop(1, "rgba(9, 14, 26, 0)");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, playH);

    // Subtle precision grid inside the playfield.
    ctx.strokeStyle = "rgba(148, 163, 184, 0.05)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    const step = 40;
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, playH);
    }
    for (let y = step; y < playH; y += step) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
    }
    ctx.stroke();

    // Subtle cursor field ring when hovering the canvas.
    if (this.pointer.active && !this.reducedMotion) {
      const pGrad = ctx.createRadialGradient(
        this.pointer.x,
        this.pointer.y,
        4,
        this.pointer.x,
        this.pointer.y,
        74
      );
      pGrad.addColorStop(0, "rgba(96, 165, 250, 0.14)");
      pGrad.addColorStop(1, "rgba(96, 165, 250, 0)");
      ctx.fillStyle = pGrad;
      ctx.beginPath();
      ctx.arc(this.pointer.x, this.pointer.y, 74, 0, Math.PI * 2);
      ctx.fill();
    }

    // Soft proximity filaments between nearby spheres.
    const linkRgb = this.stallFlash > 0.2 ? "248, 113, 113" : "96, 165, 250";
    ctx.lineWidth = 1;
    for (let i = 0; i < this.balls.length; i++) {
      const a = this.balls[i]!;
      for (let j = i + 1; j < this.balls.length; j++) {
        const b = this.balls[j]!;
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        if (dist < 104) {
          ctx.strokeStyle = `rgba(${linkRgb}, ${(1 - dist / 104) * 0.14})`;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
    }

    for (const rip of this.ripples) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, rip.alpha);
      ctx.strokeStyle = rip.color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(rip.x, rip.y, rip.r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    const blend = Math.min(1, this.stallFlash * 1.15);
    for (const b of this.balls) {
      const hue = blend > 0.2 ? 4 : b.hue;
      const sat = blend > 0.2 ? 90 : b.sat;
      const light = blend > 0.2 ? 60 : b.light;

      if (b.trail.length > 1) {
        for (let i = 1; i < b.trail.length; i++) {
          const p0 = b.trail[i - 1]!;
          const p1 = b.trail[i]!;
          const ratio = i / b.trail.length;
          ctx.strokeStyle = `hsla(${hue}, ${sat}%, ${light}%, ${ratio * 0.22})`;
          ctx.lineWidth = b.r * 1.1 * ratio;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
      }

      const halo = ctx.createRadialGradient(b.x, b.y, b.r * 0.2, b.x, b.y, b.r * 2.25);
      halo.addColorStop(0, `hsla(${hue}, ${sat}%, ${light}%, 0.26)`);
      halo.addColorStop(1, `hsla(${hue}, ${sat}%, ${light}%, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r * 2.25, 0, Math.PI * 2);
      ctx.fill();

      const sphere = ctx.createRadialGradient(
        b.x - b.r * 0.34,
        b.y - b.r * 0.34,
        b.r * 0.1,
        b.x,
        b.y,
        b.r
      );
      sphere.addColorStop(0, `hsl(${hue}, ${sat}%, ${Math.min(96, light + 30)}%)`);
      sphere.addColorStop(0.55, `hsl(${hue}, ${sat}%, ${light}%)`);
      sphere.addColorStop(1, `hsl(${hue}, ${sat}%, ${Math.max(24, light - 24)}%)`);
      ctx.fillStyle = sphere;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();
    }

    if (this.stallFlash > 0.03) {
      ctx.save();
      ctx.strokeStyle = `rgba(248, 113, 113, ${0.55 * this.stallFlash})`;
      ctx.lineWidth = 3;
      ctx.strokeRect(1.5, 1.5, w - 3, playH - 3);
      ctx.restore();
    }

    this.drawOscilloscope(playH);
  }

  private drawOscilloscope(top: number): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = SCOPE_HEIGHT;
    const bottom = top + h;

    ctx.fillStyle = "#060a13";
    ctx.fillRect(0, top, w, h);

    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, top + 0.5);
    ctx.lineTo(w, top + 0.5);
    ctx.stroke();

    const markerBaselineY = top + 14;
    const waveTop = top + 22;
    const baselineY = bottom - 8;

    const ref60Y = baselineY - this.dtToBarHeight(TARGET_FRAME_MS);
    ctx.save();
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = "rgba(52, 211, 153, 0.25)";
    ctx.beginPath();
    ctx.moveTo(14, ref60Y);
    ctx.lineTo(w - 14, ref60Y);
    ctx.stroke();
    ctx.restore();

    const barPitch = 5;
    const barW = 3.2;
    const rightEdge = w - 14;
    const n = this.buckets.length;
    let hasVisibleMarker = false;

    const markerDraws: Array<{ x: number; label: string; accent: string }> = [];
    const spikeDraws: Array<{ x: number; y: number; dtMs: number }> = [];

    for (let i = n - 1; i >= 0; i--) {
      const bucket = this.buckets[i]!;
      const x = rightEdge - (n - 1 - i) * barPitch - barW;
      if (x < 14) {
        break;
      }

      if (bucket.marker) {
        hasVisibleMarker = true;
        markerDraws.push({
          x,
          label: bucket.marker,
          accent: bucket.markerAccent ?? "#cbd5e1",
        });
      }

      const barH = this.dtToBarHeight(bucket.maxDtMs);
      const y = baselineY - barH;
      if (bucket.maxDtMs > 50) {
        ctx.fillStyle = "#f43f5e";
      } else if (bucket.maxDtMs > STALL_THRESHOLD_MS) {
        ctx.fillStyle = "#f59e0b";
      } else if (bucket.isSupacsv) {
        ctx.fillStyle = "#3b82f6";
      } else {
        ctx.fillStyle = "rgba(52, 211, 153, 0.72)";
      }
      ctx.fillRect(x, y, barW, barH);

      if (bucket.maxDtMs > 42) {
        spikeDraws.push({ x: x + barW * 0.5, y, dtMs: bucket.maxDtMs });
      }
    }

    if (!hasVisibleMarker) {
      ctx.fillStyle = "rgba(148, 163, 184, 0.68)";
      ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      ctx.textAlign = "left";
      ctx.fillText("Frame time (16.7 ms = 60 fps)", 14, markerBaselineY);
    }

    markerDraws.reverse();
    let lastMarkerRight = 10;
    for (const m of markerDraws) {
      ctx.strokeStyle = m.accent;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(m.x + 0.5, waveTop);
      ctx.lineTo(m.x + 0.5, baselineY);
      ctx.stroke();
      ctx.globalAlpha = 1;

      ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Inter", sans-serif';
      const labelW = ctx.measureText(m.label).width;
      const drawX = Math.min(m.x + 4, w - 14 - labelW);
      if (drawX >= lastMarkerRight) {
        ctx.fillStyle = m.accent;
        ctx.textAlign = "left";
        ctx.fillText(m.label, drawX, markerBaselineY);
        lastMarkerRight = drawX + labelW + 10;
      }
    }

    let lastSpikeLabelX = Infinity;
    for (const s of spikeDraws) {
      if (lastSpikeLabelX - s.x < 64) {
        continue;
      }
      lastSpikeLabelX = s.x;
      const text = `${Math.round(s.dtMs)}\u00A0ms`;
      ctx.font = '600 10px ui-monospace, "SF Mono", Menlo, monospace';
      const labelW = ctx.measureText(text).width + 8;
      const pillX = Math.max(14, Math.min(w - 14 - labelW, s.x - labelW * 0.5));
      const pillY = Math.max(waveTop + 2, s.y - 16);

      ctx.fillStyle = "rgba(6, 10, 19, 0.85)";
      ctx.fillRect(pillX, pillY, labelW, 14);
      ctx.fillStyle = "#fda4af";
      ctx.textAlign = "center";
      ctx.fillText(text, pillX + labelW * 0.5, pillY + 10.5);
    }
  }

  private dtToBarHeight(dtMs: number): number {
    const maxBarH = SCOPE_HEIGHT - 42;
    if (dtMs <= 24) {
      return Math.max(2, (dtMs / 24) * 11);
    }
    const extra = Math.log10(dtMs / 24) / Math.log10(1500 / 24);
    return Math.min(maxBarH, 11 + Math.max(0, extra) * (maxBarH - 11));
  }

  private emitHud(rawDt: number, force: boolean): void {
    if (!this.onHud) {
      return;
    }
    if (!force && !this.rafId) {
      return;
    }
    const stalled = rawDt > STALL_THRESHOLD_MS;
    let status: string;
    if (this.activeProbe) {
      const iterSuffix =
        this.activeProbe.runIndex !== undefined && this.activeProbe.totalRuns !== undefined
          ? ` (${this.activeProbe.runIndex}/${this.activeProbe.totalRuns})`
          : "";
      status = `Parsing with ${this.activeProbe.label}${iterSuffix}`;
    } else if (stalled) {
      status = `Main thread blocked for ${Math.round(rawDt)}\u00A0ms`;
    } else {
      status = "Main thread free";
    }
    this.onHud({
      status,
      fps: Math.max(1, Math.round(this.smoothFps)),
      lastFrameMs: rawDt,
      stalled,
      running: this.activeProbe !== null,
    });
  }
}
