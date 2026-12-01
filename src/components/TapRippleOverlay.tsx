import { useEffect, useRef, useState } from 'react';
import {
  RIPPLE_DURATION_MS,
  type TapRippleItem,
  appendTapRipple,
  createTapRipple,
  pruneExpiredRipples,
  resolveRippleTone,
} from '../utils/tapRipple';

export function TapRippleOverlay() {
  const [ripples, setRipples] = useState<TapRippleItem[]>([]);
  const nextIdRef = useRef<number>(1);
  const timersRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const prefersReducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReducedMotion) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) {
        return;
      }

      const now = Date.now();
      const tone = resolveRippleTone(event.target);
      const id = nextIdRef.current++;
      const ripple = createTapRipple({
        id,
        x: event.clientX,
        y: event.clientY,
        tone,
        now,
      });
      if (!ripple) return;

      setRipples((prev) =>
        appendTapRipple(pruneExpiredRipples(prev, now), ripple)
      );

      const timer = window.setTimeout(() => {
        timersRef.current.delete(id);
        setRipples((prev) => prev.filter((item) => item.id !== id));
      }, RIPPLE_DURATION_MS + 40);

      timersRef.current.set(id, timer);
    };

    window.addEventListener('pointerdown', handlePointerDown, { passive: true });
    const activeTimers = timersRef.current;

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      for (const timer of activeTimers.values()) {
        window.clearTimeout(timer);
      }
      activeTimers.clear();
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      data-testid="tap-ripple-layer"
      className="fixed inset-0 z-[70] pointer-events-none overflow-hidden select-none"
    >
      {ripples.map((ripple) => {
        const isAccent = ripple.tone === 'accent';
        return (
          <span
            key={ripple.id}
            data-testid="tap-ripple"
            data-tone={ripple.tone}
            className={`fixed top-0 left-0 pointer-events-none ${
              isAccent ? 'w-[96px] h-[96px]' : 'w-[88px] h-[88px]'
            }`}
            style={{
              transform: `translate3d(${ripple.x - ripple.size / 2}px, ${
                ripple.y - ripple.size / 2
              }px, 0)`,
            }}
          >
            <span
              className={`nova-tap-ripple-outer absolute inset-0 rounded-full ${
                isAccent
                  ? 'nova-tap-ripple-outer--accent'
                  : 'nova-tap-ripple-outer--surface'
              }`}
            />
            <span
              className={`nova-tap-ripple-core absolute inset-[28%] rounded-full ${
                isAccent
                  ? 'nova-tap-ripple-core--accent'
                  : 'nova-tap-ripple-core--surface'
              }`}
            />
          </span>
        );
      })}
    </div>
  );
}
