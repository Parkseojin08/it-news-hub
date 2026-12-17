// 기다림·오류 표시와 화면 오류 대비
import { Component, useEffect, useState, type ReactNode } from "react";

/** 기다리는 중. 오래 걸리면 서버가 깨어나는 중일 수 있다고 알려 준다 (무료 서버는 쉬다가 깨어나는 데 1분 가까이 걸린다) */
export function Busy({ text }: { text: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="busy" role="status">
      <span className="spin" aria-hidden="true" />
      <div>
        <p>{text}</p>
        {slow && <p className="mut">오래 걸리네요. 서버가 쉬다가 깨어나는 중이면 1분 가까이 걸릴 수 있습니다.</p>}
      </div>
    </div>
  );
}

export function Alert({ text, onRetry }: { text: string | null; onRetry?: () => void }) {
  if (!text) return null;
  return (
    <div className="alert" role="alert">
      <span>{text}</span>
      {onRetry && (
        <button className="btn ghost sm" onClick={onRetry}>
          다시 시도
        </button>
      )}
    </div>
  );
}

interface BoundaryProps {
  children: ReactNode;
  /** 어느 화면인지 (안내 문구에 쓴다) */
  area: string;
}

/** 화면 일부에서 예상 못 한 오류가 나도 페이지 전체가 하얗게 되지 않게 그 부분만 안내한다 */
export class Boundary extends Component<BoundaryProps, { failed: boolean; key: number }> {
  state = { failed: false, key: 0 };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error(`[${this.props.area}]`, error);
  }
  render() {
    if (this.state.failed)
      return (
        <div className="crash" role="alert">
          <h2>{this.props.area} 화면을 그리다 문제가 생겼습니다</h2>
          <p className="mut">다시 시도해도 같으면 페이지를 새로고침하세요. 저장한 목록과 프로젝트는 그대로 있습니다.</p>
          <button className="btn" onClick={() => this.setState((s) => ({ failed: false, key: s.key + 1 }))}>
            다시 시도
          </button>
        </div>
      );
    return <div key={this.state.key}>{this.props.children}</div>;
  }
}
