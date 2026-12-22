-- 레포 하나 = 프로젝트 하나를 DB 에서도 지킨다 (회원마다).
-- 앱은 저장 전에 확인하지만, 인스턴스가 둘 이상이면 동시에 들어온 요청이 둘 다 통과할 수 있다.
-- 이미 겹친 프로젝트가 있으면 실패한다. 먼저 아래로 확인하고 하나만 남긴 뒤 적용한다.
--   select user_id, repo_id, count(*) from projects where repo_id is not null group by 1, 2 having count(*) > 1;
create unique index if not exists projects_user_repo_uidx on projects (user_id, repo_id) where repo_id is not null;
