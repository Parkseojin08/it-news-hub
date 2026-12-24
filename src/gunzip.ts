import { constants, gunzip } from "node:zlib";

/**
 * gzip 을 푼다. 푼 크기가 maxBytes 를 넘으면 거기서 멈춘다 (작은 파일이 수 GB 로 풀리는 압축 폭탄 대비).
 */
export function gunzipLimited(data: Uint8Array, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | "too_big" | "invalid"> {
  return new Promise((resolve) => {
    gunzip(data, { maxOutputLength: maxBytes, finishFlush: constants.Z_FINISH }, (err, out) => {
      if (!err) return resolve(new Uint8Array(out));
      resolve((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? "too_big" : "invalid");
    });
  });
}
