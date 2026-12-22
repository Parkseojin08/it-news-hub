-- 상위 패키지를 5개까지만 저장하던 예전 위치 정보를 새로 만든다 (D-42).
-- 레포와 연결된 프로젝트의 파일 sha 를 비우면 다음 수집 때 lock 파일을 다시 읽어 채운다. 점검 결과와 설정은 건드리지 않는다.
-- 새 서버 코드가 배포된 뒤에 적용한다 (먼저 적용하면 예전 코드가 다시 5개에서 자른다).
update projects set lock_files = (
  select jsonb_agg(f || '{"sha": null}'::jsonb order by n) from jsonb_array_elements(lock_files) with ordinality as t(f, n)
) where repo_id is not null and repo_installation_id is not null and jsonb_typeof(lock_files) = 'array' and jsonb_array_length(lock_files) > 0;
