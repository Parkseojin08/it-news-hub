import { describe, expect, test } from "bun:test";
import { installedBy, nodeNeed } from "../src/nodeEngine";
import { parseNpmDoc } from "../src/npmRegistry";
import { scanPackages } from "../src/scan";
import { fakeVuln, mockFetch, npmRoute, osvRoute } from "./helpers";

const doc = (versions: Record<string, unknown>, latest: string) => ({ "dist-tags": { latest }, versions });
const v = (node?: unknown, extra: object = {}) => ({ ...(node === undefined ? {} : { engines: { node } }), ...extra });

describe("고친 버전이 요구하는 Node", () => {
  test("명령어(^권장)로 실제 설치될 버전: latest 가 범위 안이면 latest, 아니면 범위 안 최신 (deprecated 는 피함)", () => {
    expect(installedBy("1.2.0", parseNpmDoc(doc({ "1.2.0": v(), "1.3.0": v(), "1.4.0": v() }, "1.3.0")))).toBe("1.3.0");
    expect(installedBy("1.2.0", parseNpmDoc(doc({ "1.2.0": v(), "1.3.0": v(), "2.0.0": v() }, "2.0.0")))).toBe("1.3.0");
    expect(installedBy("1.2.0", parseNpmDoc(doc({ "1.2.0": v(), "1.3.0": v(undefined, { deprecated: "x" }) }, "9.0.0")))).toBe("1.2.0");
    expect(installedBy("1.2.0", parseNpmDoc(doc({}, "9.0.0")))).toBe("1.2.0");
  });

  test("요구가 높아질 때만 알린다", () => {
    const info = parseNpmDoc(doc({ "1.0.0": v(">=10"), "1.1.0": v("^18.17.0 || >=20"), "1.0.5": v(">=18") }, "1.1.0"));
    expect(nodeNeed("1.0.0", "1.1.0", info)).toEqual({ version: "1.1.0", requires: "^18.17.0 || >=20", min: "18.17.0" });
    const same = parseNpmDoc(doc({ "1.0.0": v(">=18"), "1.1.0": v(">=18") }, "1.1.0"));
    expect(nodeNeed("1.0.0", "1.1.0", same)).toBeNull();
  });

  test("정보가 없거나, 형식이 이상하거나, 아주 낮은 요구는 알리지 않는다", () => {
    for (const engines of [undefined, "아무말", "*", ">= 0.6", ">=12"]) {
      expect(nodeNeed("1.0.0", "1.1.0", parseNpmDoc(doc({ "1.0.0": v(), "1.1.0": v(engines) }, "1.1.0")))).toBeNull();
    }
    // 옛 패키지의 배열 표기
    const arr = parseNpmDoc(doc({ "1.0.0": {}, "1.1.0": { engines: ["node >= 20"] } }, "1.1.0"));
    expect(nodeNeed("1.0.0", "1.1.0", arr)).toBeNull();
    // 지금 버전에 표기가 없으면 새 요구로 본다
    expect(nodeNeed("1.0.0", "1.1.0", parseNpmDoc(doc({ "1.0.0": v(), "1.1.0": v(">=20") }, "1.1.0")))?.min).toBe("20.0.0");
  });

  test("점검 결과에는 취약한 패키지에만 붙는다", async () => {
    const d = doc({ "1.0.0": v(">=10"), "1.1.0": v(">=20") }, "1.1.0");
    const fetch = mockFetch(osvRoute({ "bad@1.0.0": ["GHSA-a"] }, { "GHSA-a": fakeVuln("GHSA-a", "bad", ["1.1.0"], { label: "HIGH" }) }), npmRoute({ bad: d, good: d }));
    const res = await scanPackages([{ name: "bad", version: "1.0.0" }, { name: "good", version: "1.0.0" }], { fetch, kevLookup: async () => new Set() });
    expect(res.find((x) => x.name === "bad")!.nodeNeed).toEqual({ version: "1.1.0", requires: ">=20", min: "20.0.0" });
    expect(res.find((x) => x.name === "good")!.nodeNeed).toBeUndefined();
  });
});
