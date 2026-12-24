-- 표는 서버(DATABASE_URL)만 읽고 쓴다. 브라우저에 공개되는 키(anon)와 로그인한 사용자(authenticated)는 쓸 일이 없다.
-- 지금은 RLS 가 켜져 있고 정책이 없어 막혀 있지만, 권한 자체는 모두 주어져 있었다.
-- 정책을 잘못 추가하거나 RLS 를 끄는 실수 하나로 전부 열리지 않도록 권한도 거둔다. (TRUNCATE 는 RLS 가 막지 않는다)
-- 역할이 없는 DB(테스트용 PGlite 등)에서는 아무것도 하지 않는다.
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema public from %I', r);
      execute format('revoke all on all sequences in schema public from %I', r);
      execute format('alter default privileges in schema public revoke all on tables from %I', r);
      execute format('alter default privileges in schema public revoke all on sequences from %I', r);
    end if;
  end loop;
end $$;
