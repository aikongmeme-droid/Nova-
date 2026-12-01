import { useEffect, useRef, useState } from 'react';
import { getEmotionSpec, getEmotionVideoUrl } from '../shared/emotions';

interface NovaVideoStageProps {
  emotionId: string;
  isSpeaking: boolean;
  isListening: boolean;
  transitionMs?: number;
  playbackRate?: number;
  preloadEmotions?: readonly string[];
}

const PORTRAIT_FALLBACK_SRC =
  '/assets/aistudio/file_0000000042408246b32d4c2715a7b0d9_131fd149.png';

const CORE_PRELOAD_EMOTIONS = [
  'warmwelcome',
  'activelistening',
  'reflectivelistening0',
  'readingthoughtfully',
  'friendlysmile',
  'genuinehappiness',
  'naturallaughter',
  'deepempathy',
  'genuinecuriosity',
  'reassuringconfidence',
];

export function NovaVideoStage({
  emotionId,
  isSpeaking,
  isListening,
  transitionMs = 520,
  playbackRate = 1,
  preloadEmotions = [],
}: NovaVideoStageProps) {
  const targetUrl = getEmotionVideoUrl(emotionId);
  const spec = getEmotionSpec(emotionId);
  const effectiveTransitionMs = Math.max(260, Math.min(950, Math.round(transitionMs)));
  const effectivePlaybackRate = Math.max(0.84, Math.min(1.12, playbackRate));

  const [activeLayer, setActiveLayer] = useState<'a' | 'b'>('a');
  const [videoReady, setVideoReady] = useState<boolean>(false);

  const videoARef = useRef<HTMLVideoElement | null>(null);
  const videoBRef = useRef<HTMLVideoElement | null>(null);
  const ambientARef = useRef<HTMLVideoElement | null>(null);
  const ambientBRef = useRef<HTMLVideoElement | null>(null);
  const currentUrlRef = useRef<string>('');
  const activeLayerRef = useRef<'a' | 'b'>('a');
  const prefetchedUrlsRef = useRef<Set<string>>(new Set());
  const playbackRateRef = useRef<number>(effectivePlaybackRate);
  playbackRateRef.current = effectivePlaybackRate;

  // Core video preloading
  useEffect(() => {
    const links: HTMLLinkElement[] = [];
    const timer = setTimeout(() => {
      for (const id of CORE_PRELOAD_EMOTIONS) {
        const url = getEmotionVideoUrl(id);
        if (prefetchedUrlsRef.current.has(url)) continue;
        prefetchedUrlsRef.current.add(url);
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = 'video';
        link.href = url;
        document.head.appendChild(link);
        links.push(link);
      }
    }, 900);

    return () => {
      clearTimeout(timer);
      for (const l of links) {
        l.remove();
      }
    };
  }, []);

  // Pre-warm upcoming emotion clips (e.g., secondary beat / sentence cues) before transition fires
  useEffect(() => {
    const links: HTMLLinkElement[] = [];
    for (const id of preloadEmotions) {
      if (!id) continue;
      const url = getEmotionVideoUrl(id);
      if (url === currentUrlRef.current || prefetchedUrlsRef.current.has(url)) continue;
      prefetchedUrlsRef.current.add(url);
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.as = 'video';
      link.href = url;
      document.head.appendChild(link);
      links.push(link);
    }
    return () => {
      for (const l of links) {
        l.remove();
      }
    };
  }, [preloadEmotions]);

  // Apply smooth playbackRate matching current emotion tempo to active & ambient videos
  useEffect(() => {
    const fg = activeLayer === 'a' ? videoARef.current : videoBRef.current;
    const amb = activeLayer === 'a' ? ambientARef.current : ambientBRef.current;
    if (fg) fg.playbackRate = effectivePlaybackRate;
    if (amb) amb.playbackRate = effectivePlaybackRate;
  }, [activeLayer, effectivePlaybackRate]);

  // Synchronized dual-layer crossfade for both foreground portrait AND ambient backdrop
  useEffect(() => {
    // First mount: populate Layer A cleanly without waiting for crossfade
    if (!currentUrlRef.current) {
      currentUrlRef.current = targetUrl;
      const fgA = videoARef.current;
      const ambA = ambientARef.current;
      if (fgA) {
        fgA.src = targetUrl;
        fgA.playbackRate = playbackRateRef.current;
        fgA.load();
        void fgA.play().catch(() => {});
      }
      if (ambA) {
        ambA.src = targetUrl;
        ambA.playbackRate = playbackRateRef.current;
        ambA.load();
        void ambA.play().catch(() => {});
      }
      return;
    }

    if (targetUrl === currentUrlRef.current) return;
    currentUrlRef.current = targetUrl;

    const nextLayer: 'a' | 'b' = activeLayerRef.current === 'a' ? 'b' : 'a';
    const nextVideo = nextLayer === 'a' ? videoARef.current : videoBRef.current;
    const nextAmbient = nextLayer === 'a' ? ambientARef.current : ambientBRef.current;
    if (!nextVideo) return;

    let cancelled = false;
    let fallbackPromoteTimer: number | null = null;
    let committed = false;

    const commitLayerSwitch = () => {
      if (cancelled || committed) return;
      committed = true;
      if (fallbackPromoteTimer !== null) {
        window.clearTimeout(fallbackPromoteTimer);
        fallbackPromoteTimer = null;
      }
      nextVideo.removeEventListener('canplay', commitLayerSwitch);
      nextVideo.removeEventListener('loadeddata', commitLayerSwitch);

      const targetRate = playbackRateRef.current;
      nextVideo.playbackRate = targetRate;
      void nextVideo.play().catch(() => {});
      if (nextAmbient) {
        nextAmbient.playbackRate = targetRate;
        void nextAmbient.play().catch(() => {});
      }

      const flip = () => {
        if (cancelled) return;
        activeLayerRef.current = nextLayer;
        setActiveLayer(nextLayer);
        setVideoReady(true);
      };

      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => flip());
      } else {
        flip();
      }
    };

    if (nextAmbient) {
      nextAmbient.src = targetUrl;
      nextAmbient.load();
    }

    nextVideo.src = targetUrl;
    nextVideo.addEventListener('canplay', commitLayerSwitch);
    nextVideo.addEventListener('loadeddata', commitLayerSwitch);
    nextVideo.load();

    if (nextVideo.readyState >= 2) {
      commitLayerSwitch();
    } else {
      // Safety net so slow networks or headless video decoders never stall a layer swap
      fallbackPromoteTimer = window.setTimeout(commitLayerSwitch, 600);
    }

    return () => {
      cancelled = true;
      if (fallbackPromoteTimer !== null) {
        window.clearTimeout(fallbackPromoteTimer);
      }
      nextVideo.removeEventListener('canplay', commitLayerSwitch);
      nextVideo.removeEventListener('loadeddata', commitLayerSwitch);
    };
  }, [targetUrl]);

  const transitionStyle = {
    transitionDuration: `${effectiveTransitionMs}ms`,
  };

  return (
    <div
      className="fixed inset-0 w-full h-[100dvh] overflow-hidden bg-[#05070a]"
      data-testid="nova-video-stage"
      data-emotion={spec.id}
      data-emotion-category={spec.category}
      data-emotion-label={spec.label}
      data-video-transition-ms={effectiveTransitionMs}
      data-video-rate={effectivePlaybackRate}
    >
      {/* Synchronized dual-layer ambient blurred backdrop for wide screens (crossfades smoothly with foreground) */}
      <video
        ref={ambientARef}
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
        aria-hidden="true"
        style={transitionStyle}
        className={`hidden md:block absolute inset-0 w-full h-full object-cover object-[50%_20%] scale-110 blur-3xl brightness-75 pointer-events-none transition-opacity ease-in-out will-change-[opacity] ${
          activeLayer === 'a' ? 'opacity-55' : 'opacity-0'
        }`}
      />
      <video
        ref={ambientBRef}
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
        aria-hidden="true"
        style={transitionStyle}
        className={`hidden md:block absolute inset-0 w-full h-full object-cover object-[50%_20%] scale-110 blur-3xl brightness-75 pointer-events-none transition-opacity ease-in-out will-change-[opacity] ${
          activeLayer === 'b' ? 'opacity-55' : 'opacity-0'
        }`}
      />

      {/* Instant portrait backdrop underneath video layers */}
      <img
        src={PORTRAIT_FALLBACK_SRC}
        alt="NOVA"
        referrerPolicy="no-referrer"
        className={`absolute inset-0 w-full h-full md:w-auto md:mx-auto md:aspect-[2/3] object-cover object-[50%_15%] transition-opacity duration-500 ${
          videoReady ? 'opacity-0' : 'opacity-100'
        }`}
      />

      {/* Primary sharp Video Layer A — silky opacity + subtle breath scale crossfade */}
      <video
        ref={videoARef}
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
        onLoadedData={() => setVideoReady(true)}
        onPlaying={() => setVideoReady(true)}
        style={transitionStyle}
        className={`absolute inset-0 w-full h-full md:w-auto md:mx-auto md:aspect-[2/3] object-cover object-[50%_15%] md:[mask-image:linear-gradient(to_right,transparent,black_12%,black_88%,transparent)] transition-[opacity,transform] ease-in-out will-change-[opacity,transform] ${
          activeLayer === 'a' ? 'opacity-100 scale-100 z-[1]' : 'opacity-0 scale-[1.015] z-0'
        }`}
      />

      {/* Primary sharp Video Layer B */}
      <video
        ref={videoBRef}
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
        onLoadedData={() => setVideoReady(true)}
        onPlaying={() => setVideoReady(true)}
        style={transitionStyle}
        className={`absolute inset-0 w-full h-full md:w-auto md:mx-auto md:aspect-[2/3] object-cover object-[50%_15%] md:[mask-image:linear-gradient(to_right,transparent,black_12%,black_88%,transparent)] transition-[opacity,transform] ease-in-out will-change-[opacity,transform] ${
          activeLayer === 'b' ? 'opacity-100 scale-100 z-[1]' : 'opacity-0 scale-[1.015] z-0'
        }`}
      />

      {/* Top and bottom dark edge scrims for legible HUD */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-36 z-[2] bg-gradient-to-b from-black/75 via-black/30 to-transparent"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-48 z-[2] bg-gradient-to-t from-black/85 via-black/40 to-transparent"
      />

      {/* Subtle ambient side vignette */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-[2] transition-opacity duration-700 ${
          isSpeaking || isListening ? 'opacity-100' : 'opacity-70'
        }`}
        style={{
          boxShadow: isSpeaking
            ? 'inset 0 0 110px rgba(36, 255, 130, 0.14)'
            : isListening
              ? 'inset 0 0 100px rgba(16, 185, 129, 0.18)'
              : 'inset 0 0 90px rgba(0, 0, 0, 0.45)',
        }}
      />
    </div>
  );
}
