# DB 스키마

마이그레이션: `migrations/0001_init.sql`, `0002_advisory_match_queue.sql`, `0003_collect_schedule.sql`, `0004_projects_user_fk.sql`. 2026-12-15~17 Supabase `it-news-hub` 에 적용했다.
자세한 설명은 Notion `PROJECT / IT News Hub / DB 설계서`.

## 원칙

- 피드 항목은 제목, 링크, 출처, 게시 시각만 저장한다. 본문 컬럼이 없다.
- OSV·npm 데이터는 저장하지 않는다. KEV 만 사본을 둔다.
- 비회원 데이터는 저장하지 않는다.
- 서버는 `DATABASE_URL` 직접 연결로만 접근한다. 모든 테이블에 RLS 를 켜고 정책을 두지 않아 anon 키로는 접근할 수 없다.

## 엔티티 → 테이블

| 엔티티 | 테이블 | 키 | 주요 컬럼 |
| --- | --- | --- | --- |
| 출처 상태 | source_status | source_id | last_attempt_at, last_success_at, last_error |
| 뉴스 항목 | news_items | id, link(unique) | source_id, title, published_at, collected_at |
| 보안 권고 | advisories | id, link(unique) | source_id, title, published_at, advisory_id, cve_ids[], packages[], vulnerable_ranges(jsonb), match_pending, match_attempts, cwes[], product (한글 제목용 — 0007) |
| KEV 사본 | kev_entries | cve_id | vendor_project, product, vulnerability_name, date_added |
| 프로젝트 | projects | id(uuid) | user_id(auth.users.id 참조, 탈퇴 시 cascade 삭제 — 0004), name, notify_email |
| 의존성 | dependencies | (project_id, name, version) | |
| 점검 결과 | check_results | (project_id, package_name, installed_version) | status(none/change_required/resolved), required_version, result(jsonb) |
| (내 프로젝트 해당) | advisory_matches | (advisory_id, project_id) | matched_at |
| 보고 기록 | report_log | id, dedup_key(unique) | to_email, payload, state(pending/sent/failed), attempts, last_error, sent_at |

## 관계

```txt
projects 1─N dependencies
projects 1─N check_results
projects 1─N report_log
projects N─M advisories  (advisory_matches)
```

## 인덱스

| 테이블 | 인덱스 | 용도 |
| --- | --- | --- |
| news_items, advisories | (published_at desc, id desc) | 게시 시각 기준 조회용. 피드 목록은 `date_trunc(coalesce(published_at, collected_at))` 로 정렬해 이 인덱스를 쓰지 않는다 (timestamptz 의 date_trunc 는 IMMUTABLE 이 아니라 식 인덱스를 만들 수 없다). 항목 수가 수만 건 수준이라 순차 정렬로 충분하다. 커지면 정렬용 생성 열을 둔다 |
| advisories | GIN(packages) | 패키지 이름 대조 |
| dependencies | name | 새 권고의 패키지를 쓰는 프로젝트 찾기 |
| projects | user_id | 내 프로젝트 목록 |
| report_log | state (sent 제외 부분 인덱스) | 보내지 않은 기록 |
| advisories | id (match_pending 부분 인덱스) | 대조 대기 권고 |

## 예약 실행 (0003)

- 확장: `pg_cron`, `pg_net`. 함수 `public.trigger_collect()` 가 Vault 의 `collect_url`·`collect_token` 으로 `POST /api/collect` 를 비동기 호출한다. 토큰이 없으면 호출하지 않는다.
- 작업 `it-news-hub-collect`: `17,47 * * * *`. anon·authenticated 는 함수를 부를 수 없다.
