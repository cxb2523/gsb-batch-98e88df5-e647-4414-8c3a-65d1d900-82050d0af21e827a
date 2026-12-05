"use client";
import { useState } from "react";
import { NeutralToneMapping } from "three";
import { Canvas } from "@react-three/fiber";
import { useGLTF, Environment, Lightformer } from "@react-three/drei";
import { Physics } from "@react-three/rapier";
import Band, { invalidateBadgeArt, type BadgeArt } from "@/components/band";

useGLTF.preload("/assets/3d/card.glb");

if (typeof window !== "undefined") {
  const originalWarn = console.warn;
  console.warn = (...args: any[]) => {
    const msg = args[0];
    if (typeof msg === "string") {
      if (
        msg.includes("THREE.Clock") ||
        msg.includes("deprecated parameters") ||
        msg.includes("THREE.WebGLProgram")
      ) {
        return;
      }
    }
    originalWarn(...args);
  };
}

/** One switchable badge identity: name, role, headline, back text and the full image set. */
type BadgeConfig = {
  id: string;
  /** Short label shown on the switch button. */
  label: string;
  /** Sub-label (the person's role). */
  roleLabel: string;
  /** Accent colour for the active button dot. */
  accent: string;
  art: BadgeArt;
};

// At least two complete name / role / title / image combinations. The first is the
// original Daffa badge, so the default page keeps the original artwork and layout.
const BADGE_CONFIGS: BadgeConfig[] = [
  {
    id: "daffa",
    label: "Daffa Haidar",
    roleLabel: "Senior Software Engineer",
    accent: "#111111",
    art: {
      name: "Daffa Haidar N. Z.",
      role: "Senior Software Engineer",
      title: "Software Engineer",
      backText: "Core Team",
      photo: "/assets/images/daffa.png",
      logo: "/assets/images/company-logo.png",
      cardBackground: "/assets/images/card-texture.avif",
      lanyardFabric: "/assets/images/lanyard-texture.jpg",
    },
  },
  {
    id: "aiko",
    label: "Aiko Tanaka",
    roleLabel: "Product Designer",
    accent: "#ff6b5e",
    art: {
      name: "Aiko Tanaka",
      role: "Product Designer",
      title: "Design Lead",
      backText: "Design Guild",
      photo: "/assets/images/person-aiko.png",
      logo: "/assets/images/logo-aiko.png",
      cardBackground: "/assets/images/card-texture-aiko.png",
      lanyardFabric: "/assets/images/lanyard-texture-aiko.jpg",
    },
  },
  {
    id: "marcus",
    label: "Marcus Chen",
    roleLabel: "Creative Technologist",
    accent: "#f5b544",
    art: {
      name: "Marcus Chen",
      role: "Creative Technologist",
      title: "Creative Tech",
      backText: "Lab 07",
      photo: "/assets/images/person-marcus.png",
      logo: "/assets/images/logo-marcus.png",
      cardBackground: "/assets/images/card-texture-marcus.png",
      lanyardFabric: "/assets/images/lanyard-texture-marcus.jpg",
    },
  },
];

export default function Register() {
  const [activeId, setActiveId] = useState<string>(BADGE_CONFIGS[0].id);
  // Bumped by the cache-invalidation action so Band re-resolves after the cache is cleared.
  const [rebuildNonce, setRebuildNonce] = useState(0);
  const active = BADGE_CONFIGS.find((c) => c.id === activeId) ?? BADGE_CONFIGS[0];

  const rebuildArtwork = () => {
    invalidateBadgeArt();
    setRebuildNonce((n) => n + 1);
  };

  return (
    <div className="relative h-screen w-full overflow-hidden bg-white">
      <div className="flex h-screen w-full ">
        <Canvas
          camera={{ position: [0, 0, 13], fov: 25 }}
          // keeps texture colors true; the default ACES washed out the card photo
          gl={{ toneMapping: NeutralToneMapping }}
          // touch-action: none, or mobile browsers take a finger drag as a scroll/pull-to-refresh
          // and cancel the pointer, so the card can't be dragged by touch
          style={{ backgroundColor: "transparent", touchAction: "none" }}
        >
          <ambientLight intensity={Math.PI} />
          <Physics
            debug={false}
            interpolate
            gravity={[0, -40, 0]}
            timeStep={1 / 60}
          >
            <Band invalidateNonce={rebuildNonce} {...active.art} />
          </Physics>
          <Environment blur={0.75}>
            <Lightformer
              intensity={2}
              color="white"
              position={[0, -1, 5]}
              rotation={[0, 0, Math.PI / 3]}
              scale={[100, 0.1, 1]}
            />
            <Lightformer
              intensity={3}
              color="white"
              position={[-1, -1, 1]}
              rotation={[0, 0, Math.PI / 3]}
              scale={[100, 0.1, 1]}
            />
            <Lightformer
              intensity={3}
              color="white"
              position={[1, 1, 1]}
              rotation={[0, 0, Math.PI / 3]}
              scale={[100, 0.1, 1]}
            />
            <Lightformer
              intensity={10}
              color="white"
              position={[-10, 0, 14]}
              rotation={[0, Math.PI / 2, Math.PI / 3]}
              scale={[100, 10, 1]}
            />
          </Environment>
        </Canvas>
      </div>

      {/* Config switcher: overlay only; the wrapper lets pointer events through to the Canvas
          except on the panel itself, so dragging the badge keeps working everywhere else. */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center p-3 sm:p-5">
        <div
          data-testid="badge-config-switcher"
          className="pointer-events-auto w-full max-w-3xl rounded-2xl border border-black/10 bg-white/85 p-3 shadow-[0_12px_40px_rgba(0,0,0,0.18)] backdrop-blur-md sm:p-4"
        >
          <div className="mb-2.5 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-neutral-900 text-base font-black text-white">
                工
              </span>
              <div className="min-w-0 leading-tight">
                <h1 className="truncate text-sm font-extrabold tracking-wide text-neutral-900 sm:text-base">
                  工牌配置 <span className="font-semibold text-neutral-400">/ Badge</span>
                </h1>
                <p className="truncate text-[11px] text-neutral-500">
                  切换姓名 · 职位 · 标题 · 图片，卡面与挂绳即时重绘
                </p>
              </div>
            </div>
            <button
              type="button"
              data-testid="badge-cache-invalidate"
              onClick={rebuildArtwork}
              title="Dispose cached CanvasTextures and recompose the current config"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-neutral-300 bg-white px-3 py-1.5 text-xs font-bold text-neutral-700 transition hover:border-neutral-900 hover:bg-neutral-900 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
              <span className="hidden sm:inline">清除缓存重绘</span>
              <span className="sm:hidden">重绘</span>
            </button>
          </div>

          <div role="tablist" aria-label="工牌配置" className="grid grid-cols-3 gap-2">
            {BADGE_CONFIGS.map((c) => {
              const selected = c.id === activeId;
              return (
                <button
                  key={c.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`badge-config-${c.id}`}
                  data-config-id={c.id}
                  onClick={() => setActiveId(c.id)}
                  className={
                    "group flex items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2 sm:px-3 " +
                    (selected
                      ? "border-neutral-900 bg-neutral-900 text-white shadow-md"
                      : "border-neutral-200 bg-white/70 text-neutral-800 hover:border-neutral-400 hover:bg-white")
                  }
                >
                  <span
                    className="h-3 w-3 shrink-0 rounded-full ring-2 ring-white/40"
                    style={{ backgroundColor: c.accent }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 leading-tight">
                    <span className="block truncate text-[12px] font-extrabold sm:text-sm">
                      {c.label}
                    </span>
                    <span
                      className={
                        "mt-0.5 hidden truncate text-[10.5px] sm:block sm:text-[11px] " +
                        (selected ? "text-white/70" : "text-neutral-500")
                      }
                    >
                      {c.roleLabel}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          <p aria-live="polite" className="sr-only">
            当前工牌配置：{active.label}，{active.roleLabel}
          </p>
        </div>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center px-4">
        <p className="rounded-full bg-neutral-900/70 px-4 py-1.5 text-[11px] font-medium text-white/90 backdrop-blur-sm sm:text-xs">
          按住工牌拖动、甩出或旋转 · Drag, throw or spin the badge
        </p>
      </div>
    </div>
  );
}
