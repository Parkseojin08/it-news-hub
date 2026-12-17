-- 회원 프로젝트 대조 재시도 (리뷰 H-5, docs/issues.md D-21)
-- 새 권고를 "대조 대기"로 두고, 재점검이 성공해 그 권고가 결과에 나올 때까지 수집마다 다시 시도한다.
-- vulnerable_ranges 는 GitHub 권고의 영향 버전 범위다 (본문이 아닌 식별 정보).

alter table advisories add column if not exists vulnerable_ranges jsonb not null default '[]'::jsonb;
alter table advisories add column if not exists match_pending boolean not null default false;
alter table advisories add column if not exists match_attempts int not null default 0;

create index if not exists advisories_match_pending_idx on advisories (id) where match_pending;
