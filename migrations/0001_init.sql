-- IT News Hub 최소 스키마 (docs/schema.md 참고)
-- 로컬 마이그레이션 파일이다. 원격 DB 에 자동 적용하지 않는다.
-- 피드 항목은 제목, 링크, 출처, 게시 시각만 저장한다. 본문 컬럼은 두지 않는다.

begin;

-- 출처 상태: 출처별 마지막 시도·성공 시각
create table if not exists source_status (
  source_id        text primary key,
  last_attempt_at  timestamptz,
  last_success_at  timestamptz,
  last_error       text
);

-- 뉴스 항목
create table if not exists news_items (
  id            bigserial primary key,
  source_id     text not null,
  title         text not null,
  link          text not null unique,
  published_at  timestamptz,
  collected_at  timestamptz not null default now()
);
create index if not exists news_items_published_idx on news_items (published_at desc nulls last, id desc);

-- 보안 권고 (GitHub Advisory, KISA KNVD, CISA KEV)
-- advisory_id / cve_ids / packages 는 본문이 아니라 "내 프로젝트 해당" 대조와 영역 분류용 식별 정보다.
create table if not exists advisories (
  id            bigserial primary key,
  source_id     text not null,
  title         text not null,
  link          text not null unique,
  published_at  timestamptz,
  advisory_id   text,
  cve_ids       text[] not null default '{}',
  packages      text[] not null default '{}',
  collected_at  timestamptz not null default now()
);
create index if not exists advisories_published_idx on advisories (published_at desc nulls last, id desc);
create index if not exists advisories_packages_idx on advisories using gin (packages);

-- CISA KEV 사본
create table if not exists kev_entries (
  cve_id              text primary key,
  vendor_project      text not null,
  product             text not null,
  vulnerability_name  text not null,
  date_added          date not null
);

-- 회원 프로젝트 (회원 = Supabase Auth 사용자. user_id 는 auth.users.id)
create table if not exists projects (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null,
  name          text not null,
  notify_email  text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists projects_user_idx on projects (user_id);

-- 의존성 (마지막으로 올린 lock 파일 기준)
create table if not exists dependencies (
  project_id  uuid not null references projects(id) on delete cascade,
  name        text not null,
  version     text not null,
  primary key (project_id, name, version)
);
create index if not exists dependencies_name_idx on dependencies (name);

-- 점검 결과와 상태 (none / change_required / resolved)
create table if not exists check_results (
  project_id         uuid not null references projects(id) on delete cascade,
  package_name       text not null,
  installed_version  text not null,
  status             text not null check (status in ('none', 'change_required', 'resolved')),
  required_version   text,
  result             jsonb not null,
  checked_at         timestamptz not null default now(),
  primary key (project_id, package_name, installed_version)
);

-- 권고와 회원 프로젝트의 "내 프로젝트 해당" 표시
create table if not exists advisory_matches (
  advisory_id  bigint not null references advisories(id) on delete cascade,
  project_id   uuid not null references projects(id) on delete cascade,
  matched_at   timestamptz not null default now(),
  primary key (advisory_id, project_id)
);

-- 보고 기록 (발송 기록). dedup_key 로 같은 내용 두 번 발송을 막는다.
create table if not exists report_log (
  id            bigserial primary key,
  project_id    uuid not null references projects(id) on delete cascade,
  package_name  text not null,
  dedup_key     text not null unique,
  to_email      text,
  payload       jsonb not null,
  state         text not null default 'pending' check (state in ('pending', 'sent', 'failed')),
  attempts      int not null default 0,
  last_error    text,
  created_at    timestamptz not null default now(),
  sent_at       timestamptz
);
create index if not exists report_log_unsent_idx on report_log (state) where state <> 'sent';

-- 서버는 DATABASE_URL(직접 접속)로만 접근한다. Supabase 의 공개 API(anon 키)로는 읽거나 쓰지 못하도록
-- RLS 를 켜고 정책을 두지 않는다.
alter table source_status    enable row level security;
alter table news_items       enable row level security;
alter table advisories       enable row level security;
alter table kev_entries      enable row level security;
alter table projects         enable row level security;
alter table dependencies     enable row level security;
alter table check_results    enable row level security;
alter table advisory_matches enable row level security;
alter table report_log       enable row level security;

commit;
