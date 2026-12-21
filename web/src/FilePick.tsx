// lock 파일 고르기: 끌어 놓기 영역과 작은 버튼
import { useId, useState } from "react";
import { useTreeDraw } from "./motion";

interface PickProps {
  onFile: (f: File) => void;
  disabled?: boolean;
}

/** 같은 파일을 다시 골라도 onChange 가 일어나도록 선택을 비운다 */
const take = (e: React.ChangeEvent<HTMLInputElement>, onFile: (f: File) => void) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (f) onFile(f);
};

export function FileButton({ onFile, disabled, label }: PickProps & { label: string }) {
  const id = useId();
  return (
    <label className={`btn ${disabled ? "off" : ""}`} htmlFor={id}>
      {label}
      <input id={id} className="sr" type="file" accept=".json,.lock,.yaml,.yml,application/json" disabled={disabled} onChange={(e) => take(e, onFile)} />
    </label>
  );
}

/** 의존성 나무: 맨 위 lock 파일에서 패키지로 갈라지고, 하나가 실제 공격 중 */
const NODES = [
  { x: 40, y: 170, w: 96, t: "react", k: "" },
  { x: 150, y: 170, w: 96, t: "express", k: "" },
  { x: 260, y: 170, w: 96, t: "lodash", k: "kev" },
  { x: 370, y: 170, w: 96, t: "semver", k: "" },
];

function Tree() {
  const ref = useTreeDraw<SVGSVGElement>();
  return (
    <svg ref={ref} className="tree" viewBox="0 0 506 230" aria-hidden="true">
      {NODES.map((n) => (
        <path key={n.t} className="ln" d={`M253 74 V122 H${n.x + n.w / 2} V170`} fill="none" />
      ))}
      <g className="nd">
        <rect x="163" y="30" width="180" height="44" rx="2" className="root" />
        <text x="253" y="57" textAnchor="middle">package-lock.json</text>
      </g>
      {NODES.map((n) => (
        <g className="nd" key={n.t}>
          <rect x={n.x} y={n.y} width={n.w} height="36" rx="2" className={n.k || "pk"} />
          <text x={n.x + n.w / 2} y={n.y + 23} textAnchor="middle">
            {n.t}
          </text>
        </g>
      ))}
    </svg>
  );
}

export function DropZone({ onFile, disabled }: PickProps) {
  const id = useId();
  const [over, setOver] = useState(false);
  return (
    <label
      htmlFor={id}
      className={`drop ${over ? "over" : ""} ${disabled ? "off" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const f = e.dataTransfer.files?.[0];
        if (f && !disabled) onFile(f);
      }}
    >
      <Tree />
      <span className="drop-t">lock 파일을 끌어 놓거나 눌러서 고르세요</span>
      <span className="drop-s">파일 내용은 점검에만 쓰고, 비회원은 패키지 목록만 이 브라우저에 남깁니다</span>
      <input id={id} className="sr" type="file" accept=".json,.lock,.yaml,.yml,application/json" disabled={disabled} onChange={(e) => take(e, onFile)} />
    </label>
  );
}
