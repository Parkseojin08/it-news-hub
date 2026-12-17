// animejs 로 만든 작은 움직임. 움직임 줄이기 설정이면 아무것도 하지 않는다 (내용은 처음부터 보인다)
import { animate, svg } from "animejs";
import { useEffect, useRef } from "react";

export const reduced = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** 컨테이너 안에서 처음 보이는 [data-reveal] 요소를 차례로 띄운다. 이미 띄운 요소는 다시 움직이지 않는다 */
export function useReveal<T extends HTMLElement>(key: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || reduced()) return;
    const targets = [...el.querySelectorAll<HTMLElement>("[data-reveal]:not([data-shown])")];
    if (!targets.length) return;
    for (const t of targets) t.dataset.shown = "";
    const a = animate(targets, {
      opacity: { from: 0 },
      translateY: { from: 10 },
      duration: 460,
      delay: (_t?: unknown, i = 0) => Math.min(i, 14) * 32,
      ease: "outQuart",
    });
    return () => {
      a.complete();
    };
  }, [key]);
  return ref;
}

/** 0 에서 값까지 세어 올라간다 */
export function CountUp({ value }: { value: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || reduced() || value === 0) return;
    const o = { v: 0 };
    const a = animate(o, {
      v: value,
      duration: 900,
      ease: "outExpo",
      onUpdate: () => {
        el.textContent = String(Math.round(o.v));
      },
    });
    return () => {
      a.cancel();
      el.textContent = String(value);
    };
  }, [value]);
  return <span ref={ref}>{value}</span>;
}

/** 막대를 왼쪽에서 펼친다 */
export function useGrow<T extends HTMLElement>(key: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || reduced()) return;
    const a = animate(el.children, { scaleX: { from: 0 }, duration: 800, delay: (_t?: unknown, i = 0) => i * 70, ease: "outExpo" });
    return () => {
      a.complete();
    };
  }, [key]);
  return ref;
}

/** 의존성 나무 그림: 선을 그리고 마디를 띄운다 */
export function useTreeDraw<T extends SVGSVGElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || reduced()) return;
    const lines = svg.createDrawable(el.querySelectorAll<SVGPathElement>(".ln"));
    const a = animate(lines, { draw: ["0 0", "0 1"], duration: 900, delay: (_t?: unknown, i = 0) => i * 90, ease: "inOutQuad" });
    const b = animate(el.querySelectorAll(".nd"), { opacity: { from: 0 }, duration: 500, delay: (_t?: unknown, i = 0) => 250 + i * 90, ease: "outQuad" });
    return () => {
      a.complete();
      b.complete();
    };
  }, []);
  return ref;
}
