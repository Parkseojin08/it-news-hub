-- GitHub App 레포 연결 (내 프로젝트를 레포의 package-lock.json 과 잇는다)

-- 회원이 접근할 수 있다고 GitHub 에서 확인한 App 설치.
-- 설치 확인: 콜백 code → 사용자 토큰 → GET /user 의 id 가 로그인한 계정의 GitHub id 와 같을 때만
-- GET /user/installations 결과를 저장한다. 사용자 토큰은 저장하지 않는다.
create table if not exists github_installations (
  installation_id  bigint not null,
  user_id          uuid not null references auth.users (id) on delete cascade,
  account_login    text not null,
  account_type     text not null,
  created_at       timestamptz not null default now(),
  primary key (installation_id, user_id)
);
create index if not exists github_installations_user_idx on github_installations (user_id);
alter table github_installations enable row level security;

-- 연결된 레포 (레포 이름이 바뀌어도 repo_id 로 찾는다). lock 파일 내용은 저장하지 않는다
alter table projects
  add column if not exists repo_installation_id bigint,
  add column if not exists repo_id              bigint,
  add column if not exists repo_full_name       text,
  add column if not exists repo_branch          text,
  add column if not exists lock_path            text,
  add column if not exists lock_sha             text,
  add column if not exists synced_at            timestamptz,
  add column if not exists sync_error           text;
create index if not exists projects_repo_idx on projects (repo_installation_id, repo_id) where repo_id is not null;
