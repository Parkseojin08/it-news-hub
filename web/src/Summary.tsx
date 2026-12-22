// 점검 결과 요약: 결론 한 줄, 상태별 수, 비율 막대
import type { PackageResult } from "./api";
import { STATE_LABEL, stateOf, type StateKey } from "./lib";
import { CountUp, useGrow } from "./motion";

const ALL: StateKey[] = ["mal", "kev", "vuln", "dep", "fail", "ok"];

interface Props {
  results: PackageResult[];
}

export function Summary({ results }: Props) {
  const count = Object.fromEntries(ALL.map((k) => [k, 0])) as Record<StateKey, number>;
  for (const r of results) count[stateOf(r)]++;
  const total = results.length;
  // 악성 패키지는 드물어 있을 때만 칸을 보여 준다
  const ORDER = ALL.filter((k) => k !== "mal" || count.mal > 0);
  const issues = count.mal + count.kev + count.vuln + count.dep;
  const bar = useGrow<HTMLDivElement>(results);

  const title =
    count.mal > 0
      ? `악성 패키지 ${count.mal}개가 설치돼 있습니다. 바로 바꾸거나 제거하세요`
      : count.kev > 0
      ? `${count.kev}개 패키지가 실제 공격에 쓰이는 취약점을 가지고 있습니다`
      : issues > 0
        ? `${total}개 중 ${issues}개 패키지에 조치가 필요합니다`
        : count.fail > 0
          ? `${count.fail}개는 확인하지 못했고, 나머지는 문제가 없습니다`
          : `${total}개 패키지 모두 알려진 문제가 없습니다`;

  return (
    <section className="sum" aria-label="점검 요약">
      <h2>{title}</h2>
      <dl className="figs">
        {ORDER.map((k) => (
          <div key={k} className={`fig f-${k} ${count[k] ? "has" : ""}`}>
            <dt>{STATE_LABEL[k]}</dt>
            <dd>
              <CountUp value={count[k]} />
            </dd>
          </div>
        ))}
      </dl>
      <div className="ratio" ref={bar} role="img" aria-label={ORDER.map((k) => `${STATE_LABEL[k]} ${count[k]}`).join(", ")}>
        {ORDER.filter((k) => count[k] > 0).map((k) => (
          <span key={k} className={`seg s-${k}`} style={{ flexGrow: count[k] }} />
        ))}
      </div>
    </section>
  );
}
