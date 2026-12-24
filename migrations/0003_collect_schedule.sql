-- 수집 예약기 (리뷰 H-1, docs/issues.md D-22)
-- GitHub Actions 예약 실행은 늦거나 빠진다 (켠 뒤 21시간 동안 자동 실행 2회).
-- Supabase 의 pg_cron + pg_net 으로 30분마다 수집 API 를 한 번 더 부른다. GitHub Actions 는 그대로 둔다.
-- 서버는 출처별 주기와 동시 실행을 스스로 판단하므로 두 예약기가 겹쳐도 수집은 한 번만 돈다.
--
-- 비밀값은 이 파일에 넣지 않는다. Vault 에 다음 이름으로 넣는다 (SQL 편집기에서 사용자가 실행):
--   select vault.create_secret('<COLLECT_TOKEN 과 같은 값>', 'collect_token');
-- collect_url 은 공개 주소라 아래에서 넣는다. 2026-12-24 Vercel 주소로 바꿨다 (vault.update_secret, D-49). 토큰이 없으면 아무것도 호출하지 않는다.

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'collect_url') then
    perform vault.create_secret('https://it-news-hub-api.onrender.com', 'collect_url', '수집 API 기준 주소 (공개 값)');
  end if;
end $$;

create or replace function public.trigger_collect()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  tok text;
  base text;
  req bigint;
begin
  select decrypted_secret into tok from vault.decrypted_secrets where name = 'collect_token';
  select decrypted_secret into base from vault.decrypted_secrets where name = 'collect_url';
  if tok is null or base is null then
    return null; -- 토큰을 넣기 전에는 호출하지 않는다
  end if;
  -- 비동기 요청. Render 가 잠들어 있어도 이 요청이 깨운다. 응답을 기다리지 않는다.
  select net.http_post(
    url := rtrim(base, '/') || '/api/collect',
    headers := jsonb_build_object('x-collect-token', tok, 'content-type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  ) into req;
  return req;
end;
$$;

-- API 키(anon, authenticated)로는 부를 수 없게 한다
revoke all on function public.trigger_collect() from public, anon, authenticated;

-- 매시 17분, 47분 (GitHub Actions 의 7·37분과 겹치지 않게)
select cron.schedule('it-news-hub-collect', '17,47 * * * *', $$select public.trigger_collect()$$);
