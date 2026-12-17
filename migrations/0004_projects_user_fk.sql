-- 회원 탈퇴 시 프로젝트·의존성·점검 결과·보고 기록(메일 주소 포함)을 함께 지운다 (리뷰 LOW, 개인정보 잔존 방지)
-- projects 를 지우면 나머지는 기존 on delete cascade 로 지워진다.
alter table projects
  add constraint projects_user_id_fkey foreign key (user_id) references auth.users (id) on delete cascade;
