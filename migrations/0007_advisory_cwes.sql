-- 보안 권고의 한글 제목을 만드는 데 쓰는 식별 정보 (본문 아님)
-- cwes: 취약점 종류 번호 (CWE-79 등). 출처가 준 순서 그대로
-- product: CISA KEV 의 제조사·제품 이름. npm 권고는 packages 를 쓰므로 null
alter table advisories add column if not exists cwes text[] not null default '{}';
alter table advisories add column if not exists product text;
