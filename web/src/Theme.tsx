// 밝은/어두운 화면 전환. 고른 값은 이 브라우저에 남기고, 고르기 전에는 기기 설정을 따른다
// (처음 그릴 때 깜빡이지 않도록 index.html 의 짧은 스크립트가 저장된 값을 먼저 적용한다)
import { animate } from "animejs";
import { useEffect, useRef, useState } from "react";
import { reduced } from "./motion";

type Mode = "light" | "dark";
const KEY = "theme";

const current = (): Mode => {
  const set = document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

/** 브라우저 주소창 색을 화면 바탕색에 맞춘다 */
const syncMeta = () => {
  const bg = getComputedStyle(document.body).backgroundColor;
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) m.content = bg;
};

export function ThemeToggle() {
  const [mode, setMode] = useState<Mode>(current);
  const icon = useRef<SVGSVGElement>(null);

  // 직접 고르기 전에는 기기 설정이 바뀌면 따라간다
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const on = () => {
      if (!document.documentElement.dataset.theme) setMode(mq.matches ? "dark" : "light");
    };
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  useEffect(syncMeta, [mode]);

  const flip = () => {
    const next: Mode = mode === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // 저장이 막힌 브라우저에서는 이번 방문에만 적용된다
    }
    setMode(next);
    if (icon.current && !reduced()) animate(icon.current, { rotate: { from: -90 }, opacity: { from: 0 }, duration: 450, ease: "outBack" });
  };

  const dark = mode === "dark";
  return (
    <button className="icon-btn" onClick={flip} aria-label={dark ? "밝은 화면으로 바꾸기" : "어두운 화면으로 바꾸기"} title={dark ? "밝은 화면" : "어두운 화면"}>
      <svg ref={icon} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        {dark ? (
          // 해: 누르면 밝은 화면
          <>
            <circle cx="12" cy="12" r="4.5" />
            <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8" />
          </>
        ) : (
          // 달: 누르면 어두운 화면
          <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
        )}
      </svg>
    </button>
  );
}
