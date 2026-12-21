-- 레포 프로젝트 하나에 lock 파일 여러 개 (client·server 처럼 나뉜 레포)
-- [{path, format, sha, packages, error}] . lock 파일 내용은 저장하지 않는다.
-- lock_path·lock_sha(0005, 파일 하나)는 쓰지 않는다. 있으면 lock_files 로 옮긴다.
alter table projects add column if not exists lock_files jsonb not null default '[]'::jsonb;
update projects
  set lock_files = jsonb_build_array(jsonb_build_object('path', lock_path, 'format', null, 'sha', lock_sha, 'packages', null, 'error', null)),
      lock_path = null, lock_sha = null
  where lock_path is not null and lock_files = '[]'::jsonb;
